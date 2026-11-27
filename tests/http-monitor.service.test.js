const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createCollector } = require('../src/services/http-monitor.service');

test('HTTP capture stores only allowed metadata and counts each finished or interrupted request once', async () => {
    const calls = [];
    const connection = {
        beginTransaction: async () => {},
        execute: async (sql, values) => { calls.push({ sql, values }); return [{ affectedRows: 1 }]; },
        commit: async () => {}, rollback: async () => {}, release: () => {}
    };
    const collector = createCollector({ getConnection: async () => connection }, { enabled: true });
    const req = { originalUrl: '/api/patients/private-name?token=secret', method: 'GET', tenantId: 42 };
    const res = new EventEmitter(); res.statusCode = 200; res.writableFinished = true;
    collector.middleware(req, res, () => {});
    res.emit('finish'); res.emit('close');
    const interrupted = new EventEmitter(); interrupted.writableFinished = false;
    collector.middleware({ originalUrl: '/api/untrusted-private-value', method: 'POST' }, interrupted, () => {});
    interrupted.emit('close'); interrupted.emit('finish');
    collector.record({ originalUrl: '/private-page?secret=hidden', method: 'GET' }, 200, 1);
    await collector.flush();
    const insert = calls.find(call => call.sql.startsWith('INSERT INTO platform_http_events'));
    assert.equal(insert.values.length, 18);
    assert.equal(insert.values[0], 42);
    assert.equal(insert.values[2], 'GET');
    assert.equal(insert.values[3], 'patients');
    assert.equal(insert.values[4], 200);
    assert.equal(insert.values[6], 0);
    assert.equal(insert.values[9], 'other');
    assert.equal(insert.values[10], 499);
    assert.equal(insert.values[15], 'web');
    assert.doesNotMatch(JSON.stringify(insert.values), /private|secret|token/);
    assert.equal(collector.health().buffered, 0);
    assert.equal(calls.filter(call => call.sql.startsWith('INSERT INTO platform_http_daily')).length, 2);
});

test('HTTP batch retries preserve the batch identity after an uncertain commit', async t => {
    t.mock.method(console, 'error', () => {});
    let attempts = 0;
    const batchIds = [], statements = [];
    const connection = {
        beginTransaction: async () => { attempts += 1; },
        execute: async (sql, values) => {
            statements.push(sql);
            if (sql.startsWith('INSERT INTO platform_http_batches')) {
                batchIds.push(values[0]);
                if (attempts === 2) throw Object.assign(Error('duplicate'), { code: 'ER_DUP_ENTRY' });
            }
            return [{ affectedRows: 1 }];
        },
        commit: async () => { if (attempts === 1) throw Object.assign(Error('connection lost'), { code: 'ECONNRESET' }); },
        rollback: async () => {}, release: () => {}
    };
    const collector = createCollector({ getConnection: async () => connection }, { enabled: true });
    collector.record({ originalUrl: '/api/products', method: 'GET' }, 500, 7);
    await collector.flush();
    assert.equal(collector.health().buffered, 1);
    assert.equal(collector.health().last_error, 'ECONNRESET');
    await collector.flush();
    assert.equal(batchIds[0], batchIds[1]);
    assert.equal(statements.filter(sql => sql.startsWith('INSERT INTO platform_http_events')).length, 1);
    assert.equal(collector.health().buffered, 0);
    assert.equal(collector.health().last_error, null);
});

test('collector reports bounded-buffer drops instead of hiding them', async t => {
    t.mock.method(console, 'error', () => {});
    const collector = createCollector({}, { enabled: true, capacity: 1 });
    collector.record({ originalUrl: '/api/auth/login', method: 'POST' }, 401, 1);
    collector.record({ originalUrl: '/api/auth/login', method: 'POST' }, 401, 1);
    assert.equal(collector.health().buffered, 1);
    assert.equal(collector.health().dropped, 1);
});
