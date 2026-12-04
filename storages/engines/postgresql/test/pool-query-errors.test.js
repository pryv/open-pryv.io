/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const helpers = require('../../../test/helpers');
const { DatabasePG } = require('../src/DatabasePG.ts');

// A statement the server refuses (a duplicate key, a trigger's refusal, a
// division by zero, a statement cancelled by its time limit) leaves its
// connection fit for the next statement: the client goes back to the pool
// instead of being closed, so a burst of ordinary errors does not reopen as
// many connections. A connection that really failed is still discarded and the
// pool recovers. Each pool here holds one connection, so the backend pid tells
// whether the connection was kept.
describe('[PGQE] PostgreSQL pool: failed statements and the connection', function () {
  this.timeout(20000);
  const opened = [];

  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
    await helpers.dependencies.init();
    const { _internals } = require('../src/_internals.ts');
    if (!_internals.getLogger) _internals.set('getLogger', helpers.getLogger);
  });

  after(async () => {
    for (const db of opened) await db.close().catch(() => {});
  });

  /** A one-connection DatabasePG, with a count of the connections its pool opened. */
  async function open () {
    const db = new DatabasePG({ ...helpers.state.config, max: 1 });
    opened.push(db);
    await db.waitForConnection();
    const connects = { count: 0 };
    db.pool.on('connect', () => { connects.count++; });
    return { db, connects };
  }

  async function pid (db) {
    return (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  }

  async function failure (promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    assert.fail('the statement was expected to fail');
  }

  it('[PGQE1] a duplicate-key error keeps the connection', async () => {
    const { db, connects } = await open();
    await db.query('CREATE TEMP TABLE pgqe1 (id int PRIMARY KEY)');
    await db.query('INSERT INTO pgqe1 (id) VALUES ($1)', [1]);
    const before = await pid(db);
    for (let i = 0; i < 5; i++) {
      const err = await failure(db.query('INSERT INTO pgqe1 (id) VALUES ($1)', [1]));
      assert.strictEqual(err.code, '23505');
    }
    assert.strictEqual(await pid(db), before, 'same backend');
    assert.strictEqual(connects.count, 0, 'no connection opened');
    // The session's temporary table is still there: the very same session.
    assert.strictEqual((await db.query('SELECT count(*)::int AS c FROM pgqe1')).rows[0].c, 1);
  });

  it('[PGQE2] a text without parameters that opened a transaction is rolled back before the connection is reused', async () => {
    const { db, connects } = await open();
    await db.query('CREATE TEMP TABLE pgqe2 (id int PRIMARY KEY)');
    const before = await pid(db);
    const err = await failure(db.query('BEGIN; INSERT INTO pgqe2 (id) VALUES (1); SELECT 1/0; COMMIT'));
    assert.strictEqual(err.code, '22012');
    // An aborted transaction left open would refuse this (25P02).
    assert.strictEqual((await db.query('SELECT count(*)::int AS c FROM pgqe2')).rows[0].c, 0, 'the insert was rolled back');
    assert.strictEqual(await pid(db), before, 'same backend');
    assert.strictEqual(connects.count, 0, 'no connection opened');
    // Any spelling: lowercase, a comment inside the statement.
    const err2 = await failure(db.query('start /* pgqe2 */ transaction; insert into pgqe2 (id) values (2); select 1/0; commit'));
    assert.strictEqual(err2.code, '22012');
    assert.strictEqual((await db.query('SELECT count(*)::int AS c FROM pgqe2')).rows[0].c, 0, 'the second insert was rolled back');
    assert.strictEqual(await pid(db), before, 'same backend');
  });

  it('[PGQE6] a client released inside a failed transaction is rolled back by the next statement, not left refusing every one', async () => {
    const { db, connects } = await open();
    const before = await pid(db);
    // A holder that leaks its transaction: released without a rollback.
    const leaked = await db.getClient();
    await leaked.query('BEGIN');
    await failure(leaked.query('SELECT 1/0'));
    leaked.release();
    const err = await failure(db.query('SELECT $1::int AS v', [1]));
    assert.strictEqual(err.code, '25P02', 'the first statement meets the aborted transaction');
    assert.strictEqual((await db.query('SELECT $1::int AS v', [2])).rows[0].v, 2, 'the next one is served');
    assert.strictEqual(await pid(db), before, 'healed by a rollback, same backend');
    assert.strictEqual(connects.count, 0, 'no connection opened');
  });

  it('[PGQE7] a parameter that cannot be serialised discards the client (pg never completes that exchange)', async () => {
    const { db } = await open();
    const before = await pid(db);
    const circular = {};
    circular.self = circular;
    const err = await failure(db.query('SELECT $1::jsonb AS v', [circular]));
    assert.strictEqual(err.severity, undefined, 'a client-side error, no server severity');
    // Reused, that client would never answer again: bound each wait. The
    // statement right after the discard may fail once while pg replaces the
    // connection ("Connection terminated unexpectedly", the same with the
    // pool's own `query`); the one after is served.
    let after = 'no answer';
    for (let attempt = 0; attempt < 2 && typeof after !== 'number'; attempt++) {
      after = await Promise.race([
        pid(db).catch((e) => 'failed: ' + e.message),
        new Promise((resolve) => setTimeout(() => resolve('no answer'), 3000))
      ]);
    }
    assert.strictEqual(typeof after, 'number', 'a statement is served: ' + after);
    assert.notStrictEqual(after, before, 'on a new connection');
  });

  it('[PGQE10] a parameter that cannot be serialised does not break the next statement of another connection', async () => {
    // pg's message serializer is shared by every connection of the process:
    // before pg-protocol 1.15 a failed parameter left its bytes in it, sent in
    // front of the next message of any connection.
    const { db: failing } = await open();
    const { db: other } = await open();
    await pid(other); // a warm, idle connection
    const circular = {};
    circular.self = circular;
    await failure(failing.query('SELECT $1::jsonb AS v', [circular]));
    assert.strictEqual((await other.query('SELECT $1::int AS v', [7])).rows[0].v, 7, 'the other connection is served');
    assert.strictEqual(typeof await pid(other), 'number');
  });

  it('[PGQE3] a statement cancelled by statement_timeout keeps the connection', async () => {
    const { db, connects } = await open();
    await db.query('SET statement_timeout = 100');
    const before = await pid(db);
    const err = await failure(db.query('SELECT pg_sleep(2)'));
    assert.strictEqual(err.code, '57014');
    assert.ok(err.statementText?.includes('pg_sleep'), 'the cancelled statement keeps its text for the log');
    assert.strictEqual(await pid(db), before, 'same backend');
    assert.strictEqual(connects.count, 0, 'no connection opened');
  });

  it('[PGQE4] a backend terminated during a statement is discarded and the pool recovers', async () => {
    const { db } = await open();
    const { db: admin } = await open();
    const before = await pid(db);
    const sleeping = failure(db.query('SELECT pg_sleep(10)'));
    const started = Date.now();
    while ((await admin.query("SELECT count(*)::int AS c FROM pg_stat_activity WHERE pid = $1 AND state = 'active'", [before])).rows[0].c === 0) {
      if (Date.now() - started > 5000) assert.fail('the statement never started');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await admin.query('SELECT pg_terminate_backend($1)', [before]);
    const err = await sleeping;
    assert.ok(err != null);
    const after = await pid(db);
    assert.notStrictEqual(after, before, 'a new connection');
    assert.ok(db.pool.totalCount <= 1, 'within the pool bound');
  });

  it('[PGQE5] a streamed read whose statement the server refuses rolls back and keeps the connection', async () => {
    const { db, connects } = await open();
    const before = await pid(db);
    const err = await failure((async () => {
      // eslint-disable-next-line no-unused-vars
      for await (const _row of db.queryIterable('SELECT 1 / (g - 3) AS v FROM generate_series(1, 5) g', [], 2)) { /* reads */ }
    })());
    assert.strictEqual(err.code, '22012');
    assert.strictEqual(await pid(db), before, 'same backend');
    assert.strictEqual(connects.count, 0, 'no connection opened');
    assert.strictEqual(db.pool.totalCount, db.pool.idleCount, 'the client came back');
  });

  it('[PGQE8] a streamed read whose DECLARE the server refuses rolls back and keeps the connection', async () => {
    const { db, connects } = await open();
    const before = await pid(db);
    const err = await failure((async () => {
      // eslint-disable-next-line no-unused-vars
      for await (const _row of db.queryIterable('SELECT * FROM pgqe8_no_such_table', [], 2)) { /* reads */ }
    })());
    assert.strictEqual(err.code, '42P01');
    assert.strictEqual(await pid(db), before, 'same backend');
    assert.strictEqual(connects.count, 0, 'no connection opened');
  });

  it('[PGQE9] a store transaction whose BEGIN fails gives its client back', async () => {
    const { LocalTransactionPG } = require('../src/dataStore/LocalTransactionPG.ts');
    const refused = new Error('connection lost');
    const released = [];
    const tx = new LocalTransactionPG({
      getClient: async () => ({
        query: async () => { throw refused; },
        release: (e) => { released.push(e); }
      })
    });
    await assert.rejects(tx.init(), refused);
    assert.deepStrictEqual(released, [refused], 'released once, with the error (discarded)');
    assert.strictEqual(tx.client, null);
  });
});
