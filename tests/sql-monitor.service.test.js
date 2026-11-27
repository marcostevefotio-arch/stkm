const test = require('node:test');
const assert = require('node:assert/strict');
const { createMonitor } = require('../src/services/sql-monitor.service');
const fs = require('node:fs');
const path = require('node:path');

function fakePool() {
    const writes = [];
    const connection = () => ({
        async query() { return [['query result']]; },
        async execute(sql, values) {
            if (sql.startsWith('INSERT INTO platform_sql_')) writes.push({ sql, values });
            else if (sql === 'bad') throw Object.assign(Error('secret'), { code: 'ER_DUP_ENTRY' });
            return [{ affectedRows: 1 }];
        },
        async beginTransaction() {}, async commit() {}, async rollback() {}, release() {}, destroy() {}
    });
    return {
        writes,
        async query() { return [['pool query']]; },
        async execute(sql) {
            if (sql === 'bad') throw Object.assign(Error('secret'), { code: 'ER_DUP_ENTRY' });
            return [['pool execute']];
        },
        async getConnection() { return connection(); }
    };
}

test('SQL capture attributes concurrent pool and transaction calls without SQL text or values', async () => {
    const pool = fakePool(), monitor = createMonitor(pool, { enabled: true });
    const run = (req, callback) => new Promise((resolve, reject) => monitor.middleware(req, null, () => callback().then(resolve, reject)));
    await Promise.all([
        run({ tenantId: 42 }, async () => {
            assert.deepEqual(await pool.execute('SELECT private FROM patients WHERE token=?', ['secret']), [['pool execute']]);
            const connection = await pool.getConnection();
            await connection.beginTransaction();
            await assert.rejects(connection.execute('bad', ['secret']), { code: 'ER_DUP_ENTRY' });
            await connection.rollback();
            connection.release();
        }),
        run({ tenantId: 43 }, async () => { await pool.query('secret', ['private']); })
    ]);
    await pool.execute('outside request');
    assert.equal(monitor.health().in_flight, 0);
    assert.equal(monitor.health().buffered, 6);
    await monitor.flush();
    const insert = pool.writes.find(call => call.sql.startsWith('INSERT INTO platform_sql_events'));
    const rows = Array.from({ length: insert.values.length / 6 }, (_, index) => insert.values.slice(index * 6, index * 6 + 6));
    assert.equal(rows.length, 6);
    assert.equal(rows.filter(row => row[0] === 42).length, 4);
    assert.equal(rows.filter(row => row[0] === 43).length, 1);
    assert.equal(rows.filter(row => row[0] === 0).length, 1);
    assert.ok(rows.some(row => row[2] === 'EXECUTE' && row[3] === 0 && row[4] === 'ER_DUP_ENTRY'));
    assert.ok(rows.some(row => row[2] === 'BEGIN'));
    assert.ok(rows.some(row => row[2] === 'ROLLBACK'));
    assert.doesNotMatch(JSON.stringify(insert.values), /secret|private|patients/);
    assert.equal(monitor.health().buffered, 0);
});

test('SQL monitoring preserves synchronous exceptions and sanitizes unexpected error codes', async () => {
    const pool = fakePool();
    pool.query = () => { throw Object.assign(Error('private'), { code: 'SECRET_VALUE' }); };
    const monitor = createMonitor(pool, { enabled: true });
    assert.throws(() => pool.query('secret'), /private/);
    await monitor.flush();
    const insert = pool.writes.find(call => call.sql.startsWith('INSERT INTO platform_sql_events'));
    assert.equal(insert.values[3], 0);
    assert.equal(insert.values[4], 'OTHER_ERROR');
    assert.doesNotMatch(JSON.stringify(insert.values), /secret|private/i);
});

test('SQL in-flight operations keep the client known when emitted and report saturation', async t => {
    t.mock.method(console, 'error', () => {});
    const pool = fakePool();
    let finish;
    pool.execute = () => new Promise(resolve => { finish = resolve; });
    const monitor = createMonitor(pool, { enabled: true, capacity: 1 });
    const req = { tenantId: 42 };
    let operation;
    monitor.middleware(req, null, () => { operation = pool.execute('secret'); });
    assert.equal(monitor.health().in_flight, 1);
    req.tenantId = 43;
    finish(['result']);
    await operation;
    await pool.query('another');
    assert.equal(monitor.health().in_flight, 0);
    assert.equal(monitor.health().dropped, 1);
    await monitor.flush();
    const insert = pool.writes.find(call => call.sql.startsWith('INSERT INTO platform_sql_events'));
    assert.equal(insert.values[0], 42);
});

test('SQL attribution survives concurrent Express requests and body parsing', async t => {
    const express = require('express');
    const pool = fakePool(), monitor = createMonitor(pool, { enabled: true }), app = express();
    app.use(monitor.middleware, express.json());
    app.post('/', async (req, res, next) => {
        try {
            await pool.query('before authentication');
            req.tenantId = req.body.client;
            await pool.execute('after authentication');
            res.sendStatus(204);
        } catch (error) { next(error); }
    });
    const server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const responses = await Promise.all([42, 43].map(client => fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client })
    })));
    assert.deepEqual(responses.map(response => response.status), [204, 204]);
    await monitor.flush();
    const values = pool.writes.find(call => call.sql.startsWith('INSERT INTO platform_sql_events')).values;
    const ids = Array.from({ length: values.length / 6 }, (_, index) => values[index * 6]).sort((a, b) => a - b);
    assert.deepEqual(ids, [0, 0, 42, 43]);
});

test('SQL batch retries do not duplicate events after an uncertain commit', async t => {
    t.mock.method(console, 'error', () => {});
    const pool = fakePool(), acquire = pool.getConnection;
    let attempts = 0;
    const ids = [], writes = pool.writes;
    pool.getConnection = async () => {
        const connection = await acquire();
        const execute = connection.execute;
        connection.execute = async (sql, values) => {
            if (sql.startsWith('INSERT INTO platform_sql_batches')) {
                ids.push(values[0]);
                if (attempts === 2) throw Object.assign(Error('duplicate'), { code: 'ER_DUP_ENTRY' });
            }
            return execute(sql, values);
        };
        connection.beginTransaction = async () => { attempts += 1; };
        connection.commit = async () => { if (attempts === 1) throw Object.assign(Error('unknown commit'), { code: 'ECONNRESET' }); };
        return connection;
    };
    const monitor = createMonitor(pool, { enabled: true });
    await pool.query('example');
    await monitor.flush();
    assert.equal(monitor.health().buffered, 1);
    assert.equal(monitor.health().last_error, 'ECONNRESET');
    await monitor.flush();
    assert.equal(ids[0], ids[1]);
    assert.equal(writes.filter(call => call.sql.startsWith('INSERT INTO platform_sql_events')).length, 1);
    assert.equal(monitor.health().buffered, 0);
});

test('real MySQL pool and transactional connections preserve results and do not monitor collector writes', {
    skip: process.env.MONITORING_MYSQL_INTEGRATION !== 'true'
}, async t => {
    assert.equal(process.env.DB_NAME, 'redams_stk_test');
    const mysql = require('mysql2/promise');
    const pool = mysql.createPool({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
        password: process.env.DB_PASSWORD, database: process.env.DB_NAME, connectionLimit: 1 });
    t.after(() => pool.end());
    const monitor = createMonitor(pool, { enabled: true });
    const setup = await monitor.rawPool.getConnection();
    const [[database]] = await setup.execute('SELECT DATABASE() name');
    assert.equal(database.name, 'redams_stk_test');
    const schema = fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8');
    for (const name of ['platform_sql_batches', 'platform_sql_events', 'platform_sql_daily']) {
        const sql = schema.split(/;\s*(?:\r?\n|$)/).find(value => value.trim().startsWith(`CREATE TABLE IF NOT EXISTS ${name} (`));
        assert.ok(sql);
        await setup.query(sql.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TEMPORARY TABLE'));
    }
    await setup.query('CREATE TEMPORARY TABLE monitor_test_data (id INT PRIMARY KEY)');
    setup.release();
    await new Promise((resolve, reject) => monitor.middleware({ tenantId: 7 }, null, () => (async () => {
        const [[result]] = await pool.execute('SELECT ? value', [17]);
        assert.equal(result.value, 17);
        const conn = await pool.getConnection();
        await conn.beginTransaction();
        await conn.query('INSERT INTO monitor_test_data VALUES (?)', [1]);
        await conn.rollback();
        conn.release();
    })().then(resolve, reject)));
    assert.equal(monitor.health().buffered, 4);
    await monitor.flush();
    assert.equal(monitor.health().buffered, 0);
    assert.equal(monitor.health().last_error, null);
    const inspect = await monitor.rawPool.getConnection();
    const [[saved]] = await inspect.execute('SELECT COUNT(*) total, SUM(organization_id=7) attributed FROM platform_sql_events');
    const [[data]] = await inspect.execute('SELECT COUNT(*) total FROM monitor_test_data');
    assert.equal(saved.total, 4);
    assert.equal(Number(saved.attributed), 4);
    assert.equal(data.total, 0);
    inspect.release();
});
