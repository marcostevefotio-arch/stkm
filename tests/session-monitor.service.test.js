const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { createSessionMonitor } = require('../src/services/session-monitor.service');

test('tracking errors are reported without blocking an otherwise valid login', async t => {
    t.mock.method(console, 'error', () => {});
    const oldSecret = process.env.JWT_SECRET, oldExpiry = process.env.JWT_EXPIRES_IN;
    process.env.JWT_SECRET = 'session-test-secret';
    process.env.JWT_EXPIRES_IN = '8h';
    t.after(() => {
        if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret;
        if (oldExpiry === undefined) delete process.env.JWT_EXPIRES_IN; else process.env.JWT_EXPIRES_IN = oldExpiry;
    });
    const monitor = createSessionMonitor({ getConnection: async () => { throw Object.assign(Error('private'), { code: 'ECONNREFUSED' }); } }, { enabled: true });
    const token = await monitor.issueToken({ id: 7, organization_id: 42, password_version: 3 });
    assert.equal(jwt.verify(token, process.env.JWT_SECRET).pv, 3);
    assert.equal(monitor.health().failed_writes, 1);
    assert.equal(monitor.health().last_error, 'ECONNREFUSED');
});

test('concurrent logout requests finalize the same session only once', async () => {
    let closed = false, completed = 0, tail = Promise.resolve();
    const pool = {
        async getConnection() {
            let unlock;
            return {
                async beginTransaction() {},
                async execute(sql) {
                    if (sql.startsWith('SELECT organization_id')) {
                        assert.match(sql, /FOR UPDATE/);
                        const previous = tail;
                        tail = new Promise(resolve => { unlock = resolve; });
                        await previous;
                        return [[{ organization_id: 42, day: '2026-01-01', is_open: !closed, duration_ms: 1000 }]];
                    }
                    if (sql.startsWith('UPDATE platform_user_sessions')) closed = true;
                    if (sql.startsWith('UPDATE platform_user_session_daily')) completed += 1;
                    return [{ affectedRows: 1 }];
                },
                async commit() { unlock(); }, async rollback() { if (unlock) unlock(); }, release() {}, destroy() {}
            };
        }
    };
    const monitor = createSessionMonitor(pool, { enabled: true });
    assert.deepEqual(await Promise.all([monitor.finish('session', 7), monitor.finish('session', 7)]), [true, true]);
    assert.equal(completed, 1);
});

test('session recording, expiry, logout and retention use isolated MySQL temporary tables', {
    skip: process.env.MONITORING_MYSQL_INTEGRATION !== 'true'
}, async t => {
    assert.equal(process.env.DB_NAME, 'redams_stk_test');
    const mysql = require('mysql2/promise'), express = require('express'), bcrypt = require('bcryptjs');
    const db = require('../src/config/database');
    const singleton = require('../src/services/session-monitor.service');
    const auth = require('../src/routes/auth.routes');
    const monitoring = require('../src/routes/monitoring.routes');
    const pool = mysql.createPool({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
        password: process.env.DB_PASSWORD, database: process.env.DB_NAME, connectionLimit: 1 });
    const connection = await pool.getConnection();
    const [[database]] = await connection.execute('SELECT DATABASE() name');
    assert.equal(database.name, 'redams_stk_test');
    const schema = fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8');
    for (const name of ['platform_user_sessions', 'platform_user_session_daily']) {
        const sql = schema.split(/;\s*(?:\r?\n|$)/).find(value => value.trim().startsWith(`CREATE TABLE IF NOT EXISTS ${name} (`));
        assert.ok(sql);
        await connection.query(sql.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TEMPORARY TABLE'));
    }
    const testPool = {
        execute: (...args) => connection.execute(...args),
        getConnection: async () => ({
            execute: (...args) => connection.execute(...args),
            beginTransaction: () => connection.beginTransaction(), commit: () => connection.commit(),
            rollback: () => connection.rollback(), release: () => {}, destroy: () => connection.destroy()
        })
    };
    const monitor = createSessionMonitor(testPool, { enabled: true });
    const original = { execute: db.execute, issueToken: singleton.issueToken, finish: singleton.finish, health: singleton.health,
        secret: process.env.JWT_SECRET, expiry: process.env.JWT_EXPIRES_IN };
    process.env.JWT_SECRET = 'session-test-secret'; process.env.JWT_EXPIRES_IN = '8h';
    const hash = await bcrypt.hash('SessionPass123!', 4);
    db.execute = (sql, values) => sql.includes('u.password_hash') && sql.includes('FROM users u JOIN organizations')
        ? Promise.resolve([[{ id: 7, organization_id: 42, full_name: 'Test', email: 'test@example.com', password_hash: hash, password_version: 0, role: 'OWNER', is_active: 1, organization_status: 'active' }], []])
        : connection.execute(sql, values);
    singleton.issueToken = monitor.issueToken; singleton.finish = monitor.finish; singleton.health = monitor.health;
    const app = express(); app.use(express.json()); app.use('/auth', auth);
    app.use('/monitoring', (req, res, next) => { req.staff = { role: 'SUPPORT' }; next(); }, monitoring);
    app.use((error, req, res, next) => res.status(500).json({ error: error.message }));
    const server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        db.execute = original.execute; singleton.issueToken = original.issueToken; singleton.finish = original.finish; singleton.health = original.health;
        if (original.secret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = original.secret;
        if (original.expiry === undefined) delete process.env.JWT_EXPIRES_IN; else process.env.JWT_EXPIRES_IN = original.expiry;
        connection.release(); await pool.end(); await db.end();
    });
    const base = `http://127.0.0.1:${server.address().port}`, day = new Date().toISOString().slice(0, 10);
    const previousDay = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'test@example.com', password: 'SessionPass123!' }) });
    assert.equal(login.status, 200, await login.clone().text());
    const { token } = await login.json(), claims = jwt.verify(token, process.env.JWT_SECRET);
    assert.match(claims.jti, /^[a-f0-9-]{36}$/);
    const now = Math.floor(Date.now() / 1000), expired = randomUUID();
    assert.equal(await monitor.start({ id: 8, organization_id: 42 }, { jti: expired, iat: now - 120, exp: now - 60 }), true);
    assert.equal(await monitor.start({ id: 9, organization_id: 43 }, { jti: randomUUID(), iat: now - 100, exp: now + 100 }), true);
    const report = async client => {
        const response = await fetch(`${base}/monitoring/sessions/report?start=${previousDay}&end=${day}&client=${client}`);
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
    };
    const before = await report(42);
    assert.equal(Number(before.logins), 2);
    assert.equal(Number(before.completed), 1);
    assert.equal(Number(before.duration_total_ms), 60000);
    assert.equal(Number(before.ongoing), 1);
    assert.ok(before.last_login_at);
    const logout = () => fetch(`${base}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await logout()).status, 204);
    assert.equal((await logout()).status, 204);
    const after = await report(42);
    assert.equal(Number(after.logins), 2);
    assert.equal(Number(after.completed), 2);
    assert.equal(Number(after.ongoing), 0);
    assert.ok(Number(after.duration_total_ms) >= 60000);
    assert.equal((await fetch(`${base}/auth/logout`, { method: 'POST', headers: { Authorization: 'Bearer invalid' } })).status, 401);
    const other = await report(43);
    assert.equal(Number(other.logins), 1);
    assert.equal(Number(other.completed), 0);
    assert.equal(Number(other.ongoing), 1);
    await monitor.cleanup();
    const final = await report(42);
    assert.equal(Number(final.completed), Number(after.completed));
    assert.equal(Number(final.duration_total_ms), Number(after.duration_total_ms));
    assert.equal(monitor.health().cleanup_error, null);
    const longOpen = randomUUID(), longClosed = randomUUID(), expiredYear = randomUUID();
    assert.equal(await monitor.start({ id: 10, organization_id: 42 }, { jti: longOpen, iat: now - 31 * 86400, exp: now + 86400 }), true);
    assert.equal(await monitor.start({ id: 11, organization_id: 42 }, { jti: longClosed, iat: now - 31 * 86400, exp: now - 86400 }), true);
    assert.equal(await monitor.start({ id: 12, organization_id: 42 }, { jti: expiredYear, iat: now - 367 * 86400, exp: now - 366 * 86400 }), true);
    await monitor.cleanup();
    const [remaining] = await connection.execute('SELECT session_id FROM platform_user_sessions WHERE session_id IN (?,?,?)', [longOpen, longClosed, expiredYear]);
    assert.deepEqual(remaining.map(row => row.session_id), [longOpen]);
    const [[oldDaily]] = await connection.execute('SELECT COUNT(*) total FROM platform_user_session_daily WHERE day<DATE_SUB(UTC_DATE(),INTERVAL 364 DAY)');
    assert.equal(oldDaily.total, 0);
    assert.equal(monitor.health().cleanup_error, null);
});
