const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const rateLimit = require('../src/middleware/rate-limit');

test('rate limit ignores an inherited max value', async t => {
    Object.defineProperty(Object.prototype, 'max', { configurable: true, value: 1 });
    t.after(() => { delete Object.prototype.max; });

    const app = express();
    app.use(rateLimit({ windowMs: 60_000, standardHeaders: false, legacyHeaders: false }));
    app.get('/', (req, res) => res.sendStatus(200));
    const server = app.listen(0);
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise(resolve => server.once('listening', resolve));

    const url = `http://127.0.0.1:${server.address().port}/`;
    for (let request = 0; request < 5; request += 1) {
        assert.equal((await fetch(url)).status, 200);
    }
    assert.equal((await fetch(url)).status, 429);
});
