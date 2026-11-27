const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../src/config/database');
const routes = require('../src/routes/monitoring.routes');
const { createCollector } = require('../src/services/http-monitor.service');
const { createMonitor } = require('../src/services/sql-monitor.service');

async function listen(t, role) {
    const app = express();
    app.use((req, res, next) => { req.staff = { role }; next(); });
    app.use('/monitoring', routes);
    app.use((error, req, res, next) => res.status(500).json({ error: error.message }));
    const server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/monitoring`;
}

test('monitoring report rejects unauthorized roles and invalid filters', async t => {
    const original = db.execute;
    let queries = 0;
    db.execute = async () => { queries += 1; return [[], []]; };
    t.after(() => { db.execute = original; });
    const viewer = await listen(t, 'VIEWER');
    assert.equal((await fetch(`${viewer}/report?start=2026-01-01&end=2026-01-31`)).status, 403);
    assert.equal((await fetch(`${viewer}/clients`)).status, 403);
    assert.equal((await fetch(`${viewer}/sql/status`)).status, 403);
    assert.equal((await fetch(`${viewer}/sessions/status`)).status, 403);
    const support = await listen(t, 'SUPPORT');
    for (const query of [
        'start=2026-02-30&end=2026-03-01',
        'start=2026-03-01&end=2026-02-01',
        'start=2024-01-01&end=2026-01-01',
        'start=2026-01-01&end=2026-01-31&client=1x',
        'start=2026-01-01&end=2026-01-31&client=1&client=2',
        'start=2026-01-01&end=2026-01-31&client=18446744073709551616',
        'start=9999-12-31&end=9999-12-31'
    ]) assert.equal((await fetch(`${support}/report?${query}`)).status, 400);
    assert.equal(queries, 0);
});

test('report applies the selected client and period to recorded and snapshot metrics', async t => {
    const original = db.execute, calls = [];
    db.execute = async (sql, values) => {
        calls.push({ sql, values });
        if (sql.startsWith('SELECT id FROM organizations')) return [[{ id: 42 }], []];
        if (sql.includes('FROM products')) return [[{ products: 4, low_stock: 1 }], []];
        if (sql.includes('FROM users')) return [[{ total: 3, active: 2 }], []];
        return [[], []];
    };
    t.after(() => { db.execute = original; });
    const url = await listen(t, 'SUPPORT');
    const response = await fetch(`${url}/report?start=2026-01-01&end=2026-01-31&client=42`);
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.deepEqual(report.stock, { products: 4, low_stock: 1 });
    assert.deepEqual(report.users, { total: 3, active: 2 });
    assert.equal(calls.length, 8);
    for (const call of calls.slice(1, 5)) assert.deepEqual(call.values, ['2026-01-01', '2026-01-31', '42', '42']);
    for (const call of calls.slice(5)) assert.deepEqual(call.values, ['42', '42']);
});

test('report queries run against the isolated MySQL test database', {
    skip: process.env.MONITORING_MYSQL_INTEGRATION !== 'true'
}, async t => {
    const connection = await db.sqlMonitor.rawPool.getConnection(), original = db.execute, originalMonitor = db.sqlMonitor;
    t.after(async () => { db.execute = original; db.sqlMonitor = originalMonitor; connection.release(); await db.end(); });
    const [database] = await connection.execute('SELECT DATABASE() name');
    assert.equal(database[0].name, 'redams_stk_test');
    for (const statement of [
        'CREATE TEMPORARY TABLE organizations (id BIGINT UNSIGNED PRIMARY KEY, name VARCHAR(180))',
        'CREATE TEMPORARY TABLE organization_settings (organization_id BIGINT UNSIGNED, currency CHAR(3))',
        'CREATE TEMPORARY TABLE tenant_traffic_daily (organization_id BIGINT UNSIGNED, day DATE, requests INT, client_errors INT, server_errors INT)',
        'CREATE TEMPORARY TABLE sales_invoices (id BIGINT UNSIGNED PRIMARY KEY, organization_id BIGINT UNSIGNED, created_at DATETIME, status VARCHAR(30), total_amount DECIMAL(14,2))',
        'CREATE TEMPORARY TABLE sales_payments (invoice_id BIGINT UNSIGNED, created_at DATETIME, amount DECIMAL(14,2))',
        'CREATE TEMPORARY TABLE cash_movements (organization_id BIGINT UNSIGNED, created_at DATETIME, movement_type VARCHAR(30), amount DECIMAL(14,2))',
        'CREATE TEMPORARY TABLE products (organization_id BIGINT UNSIGNED, is_active BOOLEAN, quantity_on_hand DECIMAL(14,3), reorder_level DECIMAL(14,3))',
        'CREATE TEMPORARY TABLE subscriptions (id BIGINT UNSIGNED, organization_id BIGINT UNSIGNED, status VARCHAR(30))',
        'CREATE TEMPORARY TABLE users (organization_id BIGINT UNSIGNED, is_active BOOLEAN)',
        "INSERT INTO organizations VALUES (42,'Client A'),(43,'Client B')",
        "INSERT INTO organization_settings VALUES (42,'XAF'),(43,'EUR')",
        "INSERT INTO tenant_traffic_daily VALUES (42,'2026-01-02',10,2,1),(43,'2026-01-02',4,0,1)",
        "INSERT INTO sales_invoices VALUES (1,42,'2026-01-02','issued',100),(2,42,'2026-01-03','cancelled',99),(3,43,'2026-01-02','paid',50)",
        "INSERT INTO sales_payments VALUES (1,'2026-01-02',80),(3,'2026-01-02',50)",
        "INSERT INTO cash_movements VALUES (42,'2026-01-02','sale',80),(42,'2026-01-03','refund',10),(43,'2026-01-02','sale',50)",
        'INSERT INTO products VALUES (42,1,1,2),(42,1,5,2),(43,1,3,1)',
        "INSERT INTO subscriptions VALUES (1,42,'trialing'),(2,42,'active'),(3,43,'active')",
        'INSERT INTO users VALUES (42,1),(42,0),(43,1)'
    ]) await connection.query(statement);
    const schema = fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8');
    for (const name of ['platform_http_batches', 'platform_http_events', 'platform_http_daily', 'platform_sql_batches', 'platform_sql_events', 'platform_sql_daily']) {
        const statement = schema.split(/;\s*(?:\r?\n|$)/).find(value => value.trim().startsWith(`CREATE TABLE IF NOT EXISTS ${name} (`));
        assert.ok(statement);
        await connection.query(statement.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TEMPORARY TABLE'));
    }
    db.execute = connection.execute.bind(connection);
    const url = await listen(t, 'PLATFORM_ADMIN');
    const response = await fetch(`${url}/report?start=2026-01-01&end=2026-01-31&client=42`);
    assert.equal(response.status, 200, await response.clone().text());
    const report = await response.json();
    assert.equal(Number(report.traffic[0].requests), 10);
    assert.equal(Number(report.traffic[0].client_errors), 2);
    assert.equal(Number(report.sales[0].total), 100);
    assert.equal(report.sales[0].currency, 'XAF');
    assert.equal(Number(report.payments[0].total), 80);
    assert.deepEqual(report.cash.map(row => [row.movement_type, Number(row.total)]), [['refund', 10], ['sale', 80]]);
    assert.equal(Number(report.stock.products), 2);
    assert.equal(Number(report.stock.low_stock), 1);
    assert.equal(Number(report.users.active), 1);
    assert.deepEqual(report.subscriptions.map(row => [row.status, Number(row.total)]), [['active', 1]]);
    const allResponse = await fetch(`${url}/report?start=2026-01-01&end=2026-01-31`);
    assert.equal(allResponse.status, 200, await allResponse.clone().text());
    const all = await allResponse.json();
    assert.deepEqual(all.sales.map(row => [row.currency, Number(row.total)]), [['EUR', 50], ['XAF', 100]]);
    assert.equal(Number(all.traffic[0].requests), 14);

    const pool = {
        getConnection: async () => ({
            beginTransaction: () => connection.beginTransaction(),
            execute: (...args) => connection.execute(...args),
            commit: () => connection.commit(), rollback: () => connection.rollback(),
            release: () => {}, destroy: () => connection.destroy()
        }),
        execute: (...args) => connection.execute(...args)
    };
    const collector = createCollector(pool, { enabled: true });
    const now = new Date(), day = now.toISOString().slice(0, 10);
    collector.record({ originalUrl: '/api/products/secret?token=secret', method: 'GET', tenantId: 42 }, 200, 15, now);
    collector.record({ originalUrl: '/api/auth/login', method: 'POST' }, 401, 20, now);
    await collector.flush();
    assert.equal(collector.health().buffered, 0);
    assert.equal(collector.health().last_error, null);
    const liveResponse = await fetch(`${url}/http/live?granularity=minute&client=42`);
    assert.equal(liveResponse.status, 200, await liveResponse.clone().text());
    const live = await liveResponse.json();
    assert.ok(!Number.isNaN(Date.parse(live.server_now)));
    assert.equal(Number(live.totals.requests), 1);
    assert.equal(Number(live.totals.successes), 1);
    collector.record({ originalUrl: '/api/products', method: 'GET', tenantId: 42 }, 302, 5, new Date(now.getTime() - 61000));
    await collector.flush();
    const seconds = await (await fetch(`${url}/http/live?granularity=second&client=42`)).json();
    const minutes = await (await fetch(`${url}/http/live?granularity=minute&client=42`)).json();
    assert.equal(Number(seconds.totals.requests), 1);
    assert.equal(Number(minutes.totals.requests), 2);
    assert.equal(Number(minutes.totals.other), 1);
    const eventResponse = await fetch(`${url}/http/events?start=${day}&end=${day}&client=unidentified&outcome=error`);
    assert.equal(eventResponse.status, 200, await eventResponse.clone().text());
    const events = await eventResponse.json();
    assert.equal(events.total, 1);
    assert.equal(events.items[0].status, 401);
    assert.match(events.items[0].recommendation, /identifiants/);
    assert.doesNotMatch(JSON.stringify(events), /token=secret/);
    const dailyResponse = await fetch(`${url}/http/daily?start=${day}&end=${day}`);
    assert.equal(dailyResponse.status, 200, await dailyResponse.clone().text());
    const daily = await dailyResponse.json();
    assert.equal(Number(daily.items[0].requests), 3);
    assert.equal(Number(daily.items[0].client_errors), 1);
    collector.record({ originalUrl: '/api/products', method: 'GET', tenantId: 42 }, 200, 1, new Date(now.getTime() - 31 * 86400000));
    collector.record({ originalUrl: '/api/products', method: 'GET', tenantId: 42 }, 200, 1, new Date(now.getTime() - 367 * 86400000));
    await collector.flush();
    const oldDay = new Date(now.getTime() - 31 * 86400000).toISOString().slice(0, 10);
    const expiredResponse = await fetch(`${url}/http/events?start=${oldDay}&end=${oldDay}`);
    assert.equal((await expiredResponse.json()).total, 0);
    await collector.cleanup();
    assert.equal(collector.health().cleanup_error, null);
    const [[remaining]] = await connection.execute('SELECT COUNT(*) total FROM platform_http_events');
    assert.equal(remaining.total, 3);
    const [[aggregate]] = await connection.execute('SELECT SUM(requests) total FROM platform_http_daily');
    assert.equal(Number(aggregate.total), 4);

    const sqlPool = {
        execute: (...args) => connection.execute(...args),
        query: (...args) => connection.query(...args),
        getConnection: async () => ({
            query: (...args) => connection.query(...args), execute: (...args) => connection.execute(...args),
            beginTransaction: () => connection.beginTransaction(), commit: () => connection.commit(),
            rollback: () => connection.rollback(), release: () => {}, destroy: () => connection.destroy()
        })
    };
    const sqlMonitor = createMonitor(sqlPool, { enabled: true });
    db.sqlMonitor = sqlMonitor;
    await new Promise((resolve, reject) => sqlMonitor.middleware({ tenantId: 42 }, null, () => (async () => {
        await sqlPool.execute('SELECT ? value', ['private-value']);
        await assert.rejects(sqlPool.execute('SELECT * FROM a_missing_test_table'), { code: 'ER_NO_SUCH_TABLE' });
        const tx = await sqlPool.getConnection();
        await tx.beginTransaction();
        await tx.execute("INSERT INTO organizations VALUES (99,'rollback test')");
        await tx.rollback();
        tx.release();
    })().then(resolve, reject)));
    await sqlMonitor.flush();
    assert.equal(sqlMonitor.health().last_error, null);
    assert.equal(sqlMonitor.health().buffered, 0);
    const [[rolledBack]] = await connection.execute('SELECT COUNT(*) total FROM organizations WHERE id=99');
    assert.equal(rolledBack.total, 0);
    const sqlLiveResponse = await fetch(`${url}/sql/live?granularity=minute&client=42`);
    assert.equal(sqlLiveResponse.status, 200, await sqlLiveResponse.clone().text());
    const sqlLive = await sqlLiveResponse.json();
    assert.equal(Number(sqlLive.totals.requests), 5);
    assert.equal(Number(sqlLive.totals.successes), 4);
    assert.equal(Number(sqlLive.totals.errors), 1);
    const sqlEventsResponse = await fetch(`${url}/sql/events?start=${day}&end=${day}&client=42&outcome=error`);
    assert.equal(sqlEventsResponse.status, 200, await sqlEventsResponse.clone().text());
    const sqlEvents = await sqlEventsResponse.json();
    assert.equal(sqlEvents.total, 1);
    assert.equal(sqlEvents.items[0].error_code, 'ER_NO_SUCH_TABLE');
    assert.match(sqlEvents.items[0].recommendation, /migrations/);
    assert.doesNotMatch(JSON.stringify(sqlEvents), /private-value|a_missing_test_table/i);
    const sqlDailyResponse = await fetch(`${url}/sql/daily?start=${day}&end=${day}&client=42`);
    assert.equal(sqlDailyResponse.status, 200, await sqlDailyResponse.clone().text());
    const sqlDaily = await sqlDailyResponse.json();
    assert.equal(Number(sqlDaily.items[0].requests), 5);
    assert.equal(Number(sqlDaily.items[0].errors), 1);
    assert.equal((await fetch(`${url}/sql/events?start=${day}&end=${day}&outcome=other`)).status, 400);
    await connection.execute("INSERT INTO platform_sql_events(organization_id,occurred_at,operation,success,error_code,duration_ms) VALUES(42,DATE_SUB(UTC_TIMESTAMP(),INTERVAL 31 DAY),'QUERY',1,'',1)");
    await connection.execute("INSERT INTO platform_sql_daily(day,organization_id,requests,successes,errors,duration_total_ms) VALUES(DATE_SUB(UTC_DATE(),INTERVAL 367 DAY),42,1,1,0,1)");
    await sqlMonitor.cleanup();
    assert.equal(sqlMonitor.health().cleanup_error, null);
    const [[sqlRemaining]] = await connection.execute('SELECT COUNT(*) total FROM platform_sql_events');
    assert.equal(sqlRemaining.total, 5);
    const [[sqlAggregate]] = await connection.execute('SELECT SUM(requests) total FROM platform_sql_daily');
    assert.equal(Number(sqlAggregate.total), 5);
});
