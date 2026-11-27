const { randomUUID } = require('node:crypto');
const db = require('../config/database');

const RESOURCES = new Set(['auth', 'public', 'portal', 'dashboard', 'products', 'stock', 'suppliers', 'purchases', 'patients', 'insurers', 'search', 'notifications', 'support', 'sales', 'cash', 'reports', 'accounting', 'admin', 'alerts', 'subscription', 'v1', 'platform', 'settings']);
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const utcDateTime = date => date.toISOString().slice(0, 23).replace('T', ' ');
const errorCode = error => /^[A-Z0-9_]{1,40}$/.test(error?.code || '') ? error.code : 'MONITORING_ERROR';

function createCollector(pool, { enabled = false, capacity = 20000, batchSize = 500 } = {}) {
    let queue = [], pending = null, flushing = false, cleaning = false, dropped = 0;
    let lastFlush = null, lastError = null, lastCleanup = null, cleanupError = null, cleanupBacklog = false;

    function record(req, status, durationMs, now = new Date()) {
        const path = (req.originalUrl || '').split('?')[0];
        if (!enabled) return;
        const api = path === '/api' || path.startsWith('/api/');
        const segment = api ? path.split('/')[2] : 'web', method = String(req.method || '').toUpperCase();
        const id = Number(req.tenantId);
        const event = {
            organization: Number.isSafeInteger(id) && id > 0 ? id : 0,
            at: utcDateTime(now),
            method: METHODS.has(method) ? method : 'OTHER',
            resource: api ? (RESOURCES.has(segment) ? segment : 'other') : 'web',
            status,
            duration: Math.min(4294967295, Math.max(0, Math.round(durationMs)))
        };
        if (queue.length + (pending?.events.length || 0) >= capacity) {
            dropped += 1;
            if ((dropped & (dropped - 1)) === 0) console.error(`Suivi HTTP : ${dropped} événement(s) perdu(s), mémoire saturée.`);
            return;
        }
        queue.push(event);
    }

    function middleware(req, res, next) {
        if (!enabled) return next();
        const start = process.hrtime.bigint();
        let finished = false;
        const complete = status => {
            if (finished) return;
            finished = true;
            record(req, status, Number(process.hrtime.bigint() - start) / 1e6);
        };
        res.once('finish', () => complete(res.statusCode));
        res.once('close', () => { if (!res.writableFinished) complete(499); });
        next();
    }

    async function flush() {
        if (!enabled || flushing) return;
        flushing = true;
        try {
            for (let iteration = 0; iteration < 8 && (pending || queue.length); iteration += 1) {
                if (!pending) pending = { id: randomUUID(), events: queue.splice(0, batchSize) };
                let connection;
                try {
                    connection = await pool.getConnection();
                    await connection.beginTransaction();
                    let inserted = true;
                    try {
                        await connection.execute('INSERT INTO platform_http_batches(batch_id,created_at) VALUES(?,?)', [pending.id, utcDateTime(new Date())]);
                    } catch (error) {
                        if (error.code !== 'ER_DUP_ENTRY') throw error;
                        inserted = false;
                    }
                    if (inserted) {
                        const placeholders = pending.events.map(() => '(?,?,?,?,?,?)').join(',');
                        await connection.execute(
                            `INSERT INTO platform_http_events(organization_id,occurred_at,method,resource,status,duration_ms) VALUES ${placeholders}`,
                            pending.events.flatMap(event => [event.organization, event.at, event.method, event.resource, event.status, event.duration])
                        );
                        const daily = new Map();
                        for (const event of pending.events) {
                            const day = event.at.slice(0, 10), key = `${day}|${event.organization}`;
                            const row = daily.get(key) || { day, organization: event.organization, requests: 0, successes: 0, clientErrors: 0, serverErrors: 0, other: 0, duration: 0 };
                            row.requests += 1;
                            if (event.status >= 500) row.serverErrors += 1;
                            else if (event.status >= 400) row.clientErrors += 1;
                            else if (event.status >= 200 && event.status < 300) row.successes += 1;
                            else row.other += 1;
                            row.duration += event.duration;
                            daily.set(key, row);
                        }
                        for (const row of daily.values()) await connection.execute(
                            `INSERT INTO platform_http_daily(day,organization_id,requests,successes,client_errors,server_errors,other,duration_total_ms)
                             VALUES(?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE requests=requests+VALUES(requests),successes=successes+VALUES(successes),
                             client_errors=client_errors+VALUES(client_errors),server_errors=server_errors+VALUES(server_errors),
                             other=other+VALUES(other),duration_total_ms=duration_total_ms+VALUES(duration_total_ms)`,
                            [row.day, row.organization, row.requests, row.successes, row.clientErrors, row.serverErrors, row.other, row.duration]
                        );
                    }
                    await connection.commit();
                    connection.release(); connection = null;
                    pending = null; lastFlush = new Date().toISOString(); lastError = null;
                } catch (error) {
                    if (connection) {
                        try { await connection.rollback(); connection.release(); }
                        catch (rollbackError) { console.error('Suivi HTTP : annulation impossible :', errorCode(rollbackError)); connection.destroy(); }
                    }
                    const code = errorCode(error);
                    if (lastError !== code) console.error('Suivi HTTP : écriture impossible :', code);
                    lastError = code;
                    break;
                }
            }
        } finally {
            flushing = false;
        }
    }

    async function cleanup() {
        if (!enabled || cleaning) return;
        cleaning = true;
        try {
            cleanupBacklog = false;
            for (const sql of [
                'DELETE FROM platform_http_events WHERE occurred_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 30 DAY) LIMIT 5000',
                'DELETE FROM platform_http_daily WHERE day<DATE_SUB(UTC_DATE(),INTERVAL 364 DAY) LIMIT 5000',
                'DELETE FROM platform_http_batches WHERE created_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 366 DAY) LIMIT 5000'
            ]) {
                let affected = 0;
                for (let i = 0; i < 20; i += 1) {
                    const [result] = await pool.execute(sql);
                    affected = result.affectedRows;
                    if (affected < 5000) break;
                }
                if (affected === 5000) cleanupBacklog = true;
            }
            lastCleanup = new Date().toISOString(); cleanupError = null;
            if (cleanupBacklog) console.error('Suivi HTTP : suppression des données expirées en retard ; nouvelle tentative au prochain cycle.');
        } catch (error) {
            const code = errorCode(error);
            if (cleanupError !== code) console.error('Suivi HTTP : suppression des données expirées impossible :', code);
            cleanupError = code;
        } finally { cleaning = false; }
    }

    function health() {
        return { enabled, buffered: queue.length + (pending?.events.length || 0), dropped, last_flush: lastFlush, last_error: lastError, last_cleanup: lastCleanup, cleanup_error: cleanupError, cleanup_backlog: cleanupBacklog };
    }

    return { middleware, record, flush, cleanup, health };
}

const collector = createCollector(db.sqlMonitor.rawPool, { enabled: process.env.MONITORING_HTTP_ENABLED === 'true' });
if (process.env.MONITORING_HTTP_ENABLED === 'true' && process.env.NODE_ENV !== 'test') {
    const flushTimer = setInterval(() => { collector.flush(); }, 5000);
    const cleanupTimer = setInterval(() => { collector.cleanup(); }, 60000);
    flushTimer.unref(); cleanupTimer.unref();
    collector.cleanup();
}

module.exports = { ...collector, createCollector };
