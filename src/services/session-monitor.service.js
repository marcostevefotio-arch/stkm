const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const db = require('../config/database');

const utcDateTime = date => date.toISOString().slice(0, 23).replace('T', ' ');
const errorCode = error => /^[A-Z0-9_]{1,40}$/.test(error?.code || '') ? error.code : 'MONITORING_ERROR';

function createSessionMonitor(pool, { enabled = false } = {}) {
    let failedWrites = 0, lastError = null, lastFailure = null, lastCleanup = null, cleanupError = null, cleanupBacklog = false, cleaning = false;

    function failure(error, operation) {
        failedWrites += 1;
        lastError = errorCode(error);
        lastFailure = new Date().toISOString();
        console.error(`Suivi des sessions : ${operation} impossible :`, lastError);
    }

    async function transaction(operation, action) {
        let connection;
        try {
            connection = await pool.getConnection();
            await connection.beginTransaction();
            await action(connection);
            await connection.commit();
            connection.release(); connection = null;
            return true;
        } catch (error) {
            if (connection) {
                try { await connection.rollback(); connection.release(); }
                catch (rollbackError) { console.error('Suivi des sessions : annulation impossible :', errorCode(rollbackError)); connection.destroy(); }
            }
            failure(error, operation);
            return false;
        }
    }

    async function start(account, claims) {
        if (!enabled) return true;
        if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) || claims.exp <= claims.iat ||
            !Number.isFinite(new Date(claims.exp * 1000).getTime())) {
            failure({ code: 'INVALID_SESSION_EXPIRY' }, 'enregistrement');
            return false;
        }
        const started = utcDateTime(new Date(claims.iat * 1000)), expires = utcDateTime(new Date(claims.exp * 1000));
        return transaction('enregistrement', async connection => {
            await connection.execute(
                'INSERT INTO platform_user_sessions(session_id,organization_id,user_id,started_at,expires_at) VALUES(?,?,?,?,?)',
                [claims.jti, account.organization_id, account.id, started, expires]
            );
            await connection.execute(
                `INSERT INTO platform_user_session_daily(day,organization_id,logins,completed,duration_total_ms,last_login_at)
                 VALUES(?,?,1,0,0,?) ON DUPLICATE KEY UPDATE logins=logins+1,last_login_at=GREATEST(last_login_at,VALUES(last_login_at))`,
                [started.slice(0, 10), account.organization_id, started]
            );
        });
    }

    async function issueToken(account) {
        const options = { expiresIn: process.env.JWT_EXPIRES_IN || '8h' };
        if (enabled) options.jwtid = randomUUID();
        const token = jwt.sign({ sub: account.id, pv: Number(account.password_version || 0) }, process.env.JWT_SECRET, options);
        if (enabled) await start(account, jwt.decode(token));
        return token;
    }

    async function finish(sessionId, userId) {
        if (!enabled || !sessionId) return true;
        return transaction('déconnexion', async connection => {
            const [rows] = await connection.execute(
                `SELECT organization_id,DATE_FORMAT(started_at,'%Y-%m-%d') day,ended_at IS NULL is_open,
                        GREATEST(0,TIMESTAMPDIFF(MICROSECOND,started_at,LEAST(expires_at,UTC_TIMESTAMP(3))) DIV 1000) duration_ms
                 FROM platform_user_sessions WHERE session_id=? AND user_id=? FOR UPDATE`, [sessionId, userId]
            );
            if (!rows.length || !Number(rows[0].is_open)) return;
            await connection.execute(
                'UPDATE platform_user_sessions SET ended_at=GREATEST(started_at,LEAST(expires_at,UTC_TIMESTAMP(3))) WHERE session_id=?',
                [sessionId]
            );
            await connection.execute(
                'UPDATE platform_user_session_daily SET completed=completed+1,duration_total_ms=duration_total_ms+? WHERE day=? AND organization_id=?',
                [rows[0].duration_ms, rows[0].day, rows[0].organization_id]
            );
        });
    }

    async function cleanup() {
        if (!enabled || cleaning) return;
        cleaning = true;
        try {
            cleanupBacklog = false;
            let count = 0;
            for (let iteration = 0; iteration < 10; iteration += 1) {
                const succeeded = await transaction('expiration', async connection => {
                    const [rows] = await connection.execute(
                        `SELECT session_id,organization_id,DATE_FORMAT(started_at,'%Y-%m-%d') day,
                                GREATEST(0,TIMESTAMPDIFF(MICROSECOND,started_at,expires_at) DIV 1000) duration_ms
                         FROM platform_user_sessions WHERE ended_at IS NULL AND expires_at<=UTC_TIMESTAMP(3)
                         ORDER BY expires_at LIMIT 500 FOR UPDATE`
                    );
                    count = rows.length;
                    if (!count) return;
                    await connection.execute(
                        `UPDATE platform_user_sessions SET ended_at=expires_at WHERE ended_at IS NULL AND session_id IN (${rows.map(() => '?').join(',')})`,
                        rows.map(row => row.session_id)
                    );
                    const daily = new Map();
                    for (const row of rows) {
                        const key = `${row.day}|${row.organization_id}`;
                        const value = daily.get(key) || { day: row.day, organization: row.organization_id, count: 0, duration: 0n };
                        value.count += 1;
                        value.duration += BigInt(row.duration_ms);
                        daily.set(key, value);
                    }
                    for (const value of daily.values()) await connection.execute(
                        'UPDATE platform_user_session_daily SET completed=completed+?,duration_total_ms=duration_total_ms+? WHERE day=? AND organization_id=?',
                        [value.count, value.duration.toString(), value.day, value.organization]
                    );
                });
                if (!succeeded) { cleanupError = lastError; return; }
                if (count < 500) break;
            }
            if (count === 500) cleanupBacklog = true;
            for (const sql of [
                'DELETE FROM platform_user_sessions WHERE ended_at IS NOT NULL AND started_at<DATE_SUB(UTC_TIMESTAMP(),INTERVAL 30 DAY) LIMIT 5000',
                'DELETE FROM platform_user_session_daily WHERE day<DATE_SUB(UTC_DATE(),INTERVAL 364 DAY) LIMIT 5000'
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
            if (cleanupBacklog) console.error('Suivi des sessions : expiration ou suppression en retard ; nouvelle tentative au prochain cycle.');
        } catch (error) {
            failure(error, 'nettoyage');
            cleanupError = lastError;
        } finally { cleaning = false; }
    }

    function health() {
        return { enabled, failed_writes: failedWrites, last_error: lastError, last_failure: lastFailure, last_cleanup: lastCleanup, cleanup_error: cleanupError, cleanup_backlog: cleanupBacklog };
    }

    return { start, issueToken, finish, cleanup, health };
}

const monitor = createSessionMonitor(db, { enabled: process.env.MONITORING_SESSIONS_ENABLED === 'true' });
if (process.env.MONITORING_SESSIONS_ENABLED === 'true' && process.env.NODE_ENV !== 'test') {
    const timer = setInterval(() => { monitor.cleanup(); }, 60000);
    timer.unref();
    monitor.cleanup();
}

module.exports = { ...monitor, createSessionMonitor };
