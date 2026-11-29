/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { DBrqlite, RqliteAuthError, RqliteNoAnswerError } = require('../src/DBrqlite.ts');
const { basicAuthHeader } = require('../src/auth.ts');

// The platform database client sends HTTP basic credentials when configured,
// and a 401 is its own error, never sent again.
describe('[RQAU9] rqlite client credentials', () => {
  const auth = { username: 'pryv', password: 'a-long-random-password-0123456789' };
  let calls;
  let originalFetch;

  function stubFetch (respond) {
    calls = [];
    originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
      calls.push({ url, headers: opts?.headers ?? {} });
      return respond(url);
    };
  }
  const okRows = () => ({
    ok: true,
    status: 200,
    async json () { return { results: [{ columns: ['value'], values: [['v']] }] }; },
    async text () { return ''; }
  });
  const status = (code, body = '') => () => ({
    ok: false,
    status: code,
    async json () { return {}; },
    async text () { return body; }
  });

  afterEach(() => { if (originalFetch) global.fetch = originalFetch; originalFetch = null; });

  it('[RQAU9A] sends the Authorization header on /db/execute and /db/query when configured', async () => {
    stubFetch(okRows);
    const db = new DBrqlite('http://localhost:4001', { auth });
    await db.setPlatformKv('k', 'v');
    assert.equal(await db.getPlatformKv('k'), 'v');
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /\/db\/execute/);
    assert.match(calls[1].url, /\/db\/query/);
    for (const call of calls) {
      assert.equal(call.headers.Authorization, basicAuthHeader(auth));
      assert.equal(call.headers['Content-Type'], 'application/json');
    }
  });

  it('[RQAU9B] sends no Authorization header without credentials', async () => {
    stubFetch(okRows);
    for (const db of [new DBrqlite('http://localhost:4001'), new DBrqlite('http://localhost:4001', { auth: null })]) {
      await db.setPlatformKv('k', 'v');
      await db.getPlatformKv('k');
    }
    assert.equal(calls.length, 4);
    for (const call of calls) assert.equal(call.headers.Authorization, undefined);
  });

  it('[RQAU9C] a 401 on a read raises RqliteAuthError once: no retry, the read wait not used', async () => {
    stubFetch(status(401, 'remote query not authorized'));
    const db = new DBrqlite('http://localhost:4001', { auth, readWaitMs: 3000 });
    const started = Date.now();
    await assert.rejects(db.getPlatformKv('k'), (err) => {
      assert(err instanceof RqliteAuthError, String(err));
      assert(!(err instanceof RqliteNoAnswerError));
      assert.match(err.message, /rqlite refused the credentials \(HTTP 401\)/);
      assert.match(err.message, /storages\.engines\.rqlite\.auth/);
      assert(!err.message.includes(auth.password), 'the message never holds the password');
      return true;
    });
    assert.equal(calls.length, 1);
    assert(Date.now() - started < 1000, 'the read wait was not used');
  });

  it('[RQAU9D] a 401 on a write raises RqliteAuthError once; init does not wait on it', async () => {
    stubFetch(status(401));
    const db = new DBrqlite('http://localhost:4001', { auth });
    await assert.rejects(db.setPlatformKv('k', 'v'), RqliteAuthError);
    assert.equal(calls.length, 1);
    calls.length = 0;
    const started = Date.now();
    await assert.rejects(db.init(), RqliteAuthError);
    assert.equal(calls.length, 1);
    assert(Date.now() - started < 1000);
  });

  it('[RQAU9E] without credentials, a 401 says this core sends none', async () => {
    stubFetch(status(401));
    const db = new DBrqlite('http://localhost:4001');
    await assert.rejects(db.getPlatformKv('k'), (err) => {
      assert(err instanceof RqliteAuthError);
      assert.match(err.message, /requires credentials \(HTTP 401\) and this core sends none/);
      return true;
    });
  });

  it('[RQAU9F] a 503 is still a "no answer" (unchanged)', async () => {
    stubFetch(status(503));
    const db = new DBrqlite('http://localhost:4001', { auth, readWaitMs: 0 });
    await assert.rejects(db.getPlatformKv('k'), RqliteNoAnswerError);
  });
});
