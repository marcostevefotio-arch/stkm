const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');

const KNOWN_ERRORS = new Set([
    'ER_DUP_ENTRY', 'ER_NO_REFERENCED_ROW_2', 'ER_ROW_IS_REFERENCED_2',
    'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_ACCESS_DENIED_ERROR',
    'ER_DBACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR', 'ER_NO_SUCH_TABLE',
    'ER_BAD_FIELD_ERROR', 'ER_PARSE_ERROR', 'ER_CON_COUNT_ERROR',
    'PROTOCOL_CONNECTION_LOST', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'
]);
const timestamp = date => date.toISOString().slice(0, 23).replace('T', ' ');
const errorCode = error => KNOWN_ERRORS.has(error?.code) ? error.code : 'OTHER_ERROR';

function createMonitor(pool, { enabled = false, capacity = 20000, batchSize = 500 } = {}) {
    const context = new AsyncLocalStorage();
    const rawPool = { execute: pool.execute.bind(pool), getConnection: pool.getConnection.bind(pool) };
    const wrapped = new WeakSet();
    let queue = [], pending = null, flushing = false, cleaning = false, dropped = 0, inFlight = 0;
    let lastFlush = null, lastError = null, lastCleanup = null, cleanupError = null, cleanupBacklog = false;

    function middleware(req, res, next) {
        if (!enabled) return next();
        context.run(req, next);
    }

    function enqueue(event) {
        if (queue.length + (pending?.events.length || 0) >= capacity) {
            dropped += 1;
            if ((dropped & (dropped - 1)) === 0) console.error(`Suivi SQL : ${dropped} événement(s) perdu(s), mémoire saturée.`);
            return;
        }
        queue.push(event);
    }

    function wrap(target, methods) {
        if (wrapped.has(target)) return;
        wrapped.add(target);
        for (const [name, operation] of Object.entries(methods)) {
            const original = target[name];
            target[name] = function (...args) {
                const req = context.getStore(), id = Number(req?.tenantId);
                const organization = Number.isSafeInteger(id) && id > 0 ? id : 0;
                const start = process.hrtime.bigint();
                inFlight += 1;
                const complete = (success, error) => {
                    inFlight -= 1;
                    enqueue({
                        organization, at: timestamp(new Date()), operation,
                        success: success ? 1 : 0, code: success ? '' : errorCode(error),
                        duration: Math.min(4294967295, Math.max(0, Math.round(Number(process.hrtime.bigint() - start) / 1e6)))
                    });
                };
                let result;
                try { result = original.apply(this, args); }
                catch (error) { complete(false, error); throw error; }
                return result.then(value => { complete(true); return value; }, error => { complete(false, error); throw error; });
            };
        }
    }

    if (enabled) {
        wrap(pool, { query: 'QUERY', execute: 'EXECUTE' });
        const getConnection = pool.getConnection;
        pool.getConnection = function (...args) {
            return getConnection.apply(this, args).then(connection => {
                wrap(connection, { query: 'QUERY', execute: 'EXECUTE', beginTransaction: 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' });
                return connection;
            });
        };
    }

    async function flush() {
        if (!enabled || flushing) return;
        flushing = true;
        try {
            for (let iteration = 0; iteration < 8 && (pending || queue.length); iteration += 1) {
                if (!pending) pending = { id: randomUUID(), events: queue.splice(0, batchSize) };
                let connection;
                try {
                    connection = await rawPool.getConnection();
                    await connection.beginTransaction();
                    let inserted = true;
                    try {
                        await connection.execute('INSERT INTO platform_sql_batches(batch_id,created_at) VALUES(?,?)', [pending.id, timestamp(new Date())]);
                    } catch (error) {
                        if (error.code !== 'ER_DUP_ENTRY') throw error;
                        inserted = false;
                    }
                    if (inserted) {
                        const placeholders = pending.events.map(() => '(?,?,?,?,?,?)').join(',');
                        await connection.execute(
                            `INSERT INTO platform_sql_events(organization_id,occurred_at,operation,success,error_code,duration_ms) VALUES ${placeholders}`,
                            pending.events.flatMap(event => [event.organization, event.at, event.operation, event.success, event.code, event.duration])
                        );
                        const daily = new Map();
                        for (const event of pending.events) {
                            const day = event.at.slice(0, 10), key = `${day}|${event.organization}`;
                            const row = daily.get(key) || { day, organization: event.organization, requests: 0, successes: 0, errors: 0, duration: 0 };
                            row.requests += 1;
                            if (event.success) row.successes += 1; else row.errors += 1;
                            row.duration += event.duration;
                            daily.set(key, row);
                        }
                        for (const row of daily.values()) await connection.execute(
                            `INSERT INTO platform_sql_daily(day,organization_id,requests,successes,errors,duration_total_ms)
                             VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE requests=requests+VALUES(requests),successes=successes+VALUES(successes),
                             errors=errors+VALUES(errors),duration_total_ms=duration_total_ms+VALUES(duration_total_ms)`,
                            [row.day, row.organization, row.requests, row.successes, row.errors, row.duration]
                        );
                    }
                    await connection.commit();
                    connection.release(); connection = null;
                    pending = null; lastFlush = new Date().toISOString(); lastError = null;
                } catch (error) {
                    if (connection) {
                        try { await connection.rollback(); connection.release(); }
                        catch (rollbackError) { console.error('Suivi SQL : annulation impossible :', errorCode(rollbackError)); connection.destroy(); }
                    }
                    const code = errorCode(error);
                    if (lastError !== code) console.error('Suivi SQL : écriture impossible :', code);
                    lastError = code;
                    break;
                }
            }
        } finally { flushing = false; }
    }

    async function cleanup() {
        if (!enabled || cleaning) return;
        cleaning = true;
        try {
            cleanupBacklog = false;
            for (const sql of [
                'DELETE FROM platform_sql_events WHERE occurred_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 30 DAY) LIMIT 5000',
                'DELETE FROM platform_sql_daily WHERE day<DATE_SUB(UTC_DATE(),INTERVAL 364 DAY) LIMIT 5000',
                'DELETE FROM platform_sql_batches WHERE created_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 366 DAY) LIMIT 5000'
            ]) {
                let affected = 0;
                for (let i = 0; i < 20; i += 1) {
                    const [result] = await rawPool.execute(sql);
                    affected = result.affectedRows;
                    if (affected < 5000) break;
                }
                if (affected === 5000) cleanupBacklog = true;
            }
            lastCleanup = new Date().toISOString(); cleanupError = null;
            if (cleanupBacklog) console.error('Suivi SQL : suppression des données expirées en retard ; nouvelle tentative au prochain cycle.');
        } catch (error) {
            const code = errorCode(error);
            if (cleanupError !== code) console.error('Suivi SQL : suppression des données expirées impossible :', code);
            cleanupError = code;
        } finally { cleaning = false; }
    }

    function health() {
        return { enabled, in_flight: inFlight, buffered: queue.length + (pending?.events.length || 0), dropped, last_flush: lastFlush, last_error: lastError, last_cleanup: lastCleanup, cleanup_error: cleanupError, cleanup_backlog: cleanupBacklog };
    }

    return { middleware, flush, cleanup, health, rawPool };
}

module.exports = { createMonitor };
