/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { createId: cuid } = require('@paralleldrive/cuid2');
const helpers = require('../../../test/helpers');
const { DatabasePG } = require('../src/DatabasePG.ts');
const { AuditStoragePG } = require('../src/AuditStoragePG.ts');
const { AUDIT_CHAIN_LOCK_CLASS, _setAuditChainLockTimeoutTestOnly, _setAuditChainQueueCapTestOnly } = require('../src/UserAuditDatabasePG.ts');
const { auditChainTrouble, auditChainUnchainedBy, auditChainQueue } = require('storages/interfaces/auditStorage/auditChain.ts');
const { UNINDEXED_USER_ERRCODE } = require('../src/unindexedWritesGuard.ts');

/**
 * The locks of a chained audit write on PostgreSQL: the wait for the trail's
 * lock is bounded and then the record is written outside the chain (never
 * lost); that bound does not apply to the record's own insert; a busy trail
 * holds one client of the pool; an answer lost after the commit is not a
 * failed write.
 */
describe('[PGCL] PostgreSQL audit chain: locks and the pool', function () {
  this.timeout(30_000);
  let db, storage, previousTimeout;
  const trails = [];

  function auditRow (id, time) {
    return {
      id,
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: ['access-chain-test', 'action-events.get'],
      time,
      endTime: time,
      created: time,
      modified: time,
      type: 'audit-log/pryv-api',
      content: { action: 'events.get' }
    };
  }
  const trail = () => { const id = 'pg-chainlock-' + cuid(); trails.push(id); return id; };

  /** Another client of its own, holding `sql` (a lock) until `release()`. */
  async function holdWith (sql, params, releaseSql) {
    const client = await db.getClient();
    await client.query(sql, params);
    return async () => {
      try { await client.query(releaseSql); } finally { client.release(); }
    };
  }

  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
    await helpers.dependencies.init();
    const { _internals } = require('../src/_internals.ts');
    if (!_internals.getLogger) _internals.set('getLogger', helpers.getLogger);
    // The pool of an audit storage: five clients.
    db = new DatabasePG({ ...helpers.state.config, max: 5 });
    await db.waitForConnection();
    storage = new AuditStoragePG(db, undefined, { seesUsersIndex: true });
    await storage.init();
    storage.useAuditChain(true);
    previousTimeout = _setAuditChainLockTimeoutTestOnly(300);
  });

  after(async () => {
    if (previousTimeout != null) _setAuditChainLockTimeoutTestOnly(previousTimeout);
    if (db == null) return;
    for (const id of trails) {
      for (const table of ['audit_events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) await db.query(`DELETE FROM ${table} WHERE user_id = $1`, [id]);
      await db.query('DELETE FROM users_index WHERE user_id = $1', [id]);
    }
    storage.close();
  });

  it('[PGCL1] the trail\'s lock not obtained in time: the record is written once outside the chain, counted, the chain resumes after', async () => {
    const userId = trail();
    const userDb = await storage.forUser(userId);
    await userDb.createEvent(auditRow(cuid(), 1765000000));
    const head = await userDb.auditChainHead();
    const unchained = auditChainTrouble.unchained;
    const lockTimeouts = auditChainUnchainedBy['lock-timeout'];
    const release = await holdWith('SELECT pg_advisory_lock($1, hashtext($2))', [AUDIT_CHAIN_LOCK_CLASS, userId], 'SELECT pg_advisory_unlock_all()');
    const id = cuid();
    let res;
    try {
      const t0 = Date.now();
      res = await userDb.createEvent(auditRow(id, 1765000001));
      assert.ok(Date.now() - t0 >= 250, 'waited for the lock timeout');
    } finally {
      await release();
    }
    assert.strictEqual(res, undefined, 'written outside the chain');
    assert.strictEqual(auditChainTrouble.unchained, unchained + 1);
    assert.strictEqual(auditChainUnchainedBy['lock-timeout'], lockTimeouts + 1, 'counted with its reason');
    assert.strictEqual(await userDb.countEvents(), 2);
    assert.deepStrictEqual((await userDb.auditUnchainedRows(null, 10)).map((e) => e.id), [id]);
    assert.deepStrictEqual(await userDb.auditChainHead(), head);
    const next = await userDb.createEvent(auditRow(cuid(), 1765000002));
    assert.strictEqual(next.seq, head.seq + 1);
  });

  it('[PGCL2] the lock timeout of the chain does not bound the record\'s own insert: a users-index row held longer is waited for, the record chained', async () => {
    const userId = trail();
    await db.query('INSERT INTO users_index (username, user_id) VALUES ($1, $1) ON CONFLICT DO NOTHING', [userId]);
    storage.refuseUnindexedUsers(true);
    try {
      const userDb = await storage.forUser(userId);
      const unchained = auditChainTrouble.unchained;
      // FOR UPDATE conflicts with the FOR KEY SHARE of the guarded insert.
      const client = await db.getClient();
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM users_index WHERE user_id = $1 FOR UPDATE', [userId]);
      const write = userDb.createEvent(auditRow(cuid(), 1765000000));
      write.catch(() => {}); // awaited below; a rejection is the failure checked there
      await new Promise((resolve) => setTimeout(resolve, 900)); // three times the lock timeout
      await client.query('COMMIT');
      client.release();
      const position = await write;
      assert.strictEqual(position?.seq, 1, 'stored and chained');
      assert.strictEqual(auditChainTrouble.unchained, unchained);
      assert.strictEqual(await userDb.countEvents(), 1);
    } finally {
      storage.refuseUnindexedUsers(false);
    }
  });

  it('[PGCL3] a trail waiting for its lock holds one client of the pool: another trail\'s write goes through at once', async () => {
    const busy = trail();
    const other = trail();
    _setAuditChainLockTimeoutTestOnly(3000);
    const release = await holdWith('SELECT pg_advisory_lock($1, hashtext($2))', [AUDIT_CHAIN_LOCK_CLASS, busy], 'SELECT pg_advisory_unlock_all()');
    let waiting = [];
    try {
      const busyDb = await storage.forUser(busy);
      waiting = Array.from({ length: 10 }, () => busyDb.createEvent(auditRow(cuid(), 1765000000)));
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(auditChainQueue.depth >= 10, 'the writes of the busy trail are queued');
      const t0 = Date.now();
      const position = await (await storage.forUser(other)).createEvent(auditRow(cuid(), 1765000000));
      const elapsed = Date.now() - t0;
      assert.strictEqual(position.seq, 1);
      assert.ok(elapsed < 1000, 'the other trail waited ' + elapsed + ' ms');
    } finally {
      await release();
      // A queued write computes its wait budget from the value current at its
      // turn: the budget goes back once every queued write is done.
      await Promise.allSettled(waiting);
      _setAuditChainLockTimeoutTestOnly(300);
    }
    const positions = await Promise.all(waiting);
    assert.ok(positions.filter((p) => p != null).length >= 9, 'the queued writes are chained once the lock is free');
    assert.strictEqual(await (await storage.forUser(busy)).countEvents(), 10);
  });

  it('[PGCL5] the trail\'s lock held: 20 queued writes are all stored once, outside the chain, within about one wait budget; another trail is not delayed; the chain resumes after', async () => {
    const userId = trail();
    const other = trail();
    const userDb = await storage.forUser(userId);
    await userDb.createEvent(auditRow(cuid(), 1765000000));
    const head = await userDb.auditChainHead();
    const before = { ...auditChainUnchainedBy };
    const release = await holdWith('SELECT pg_advisory_lock($1, hashtext($2))', [AUDIT_CHAIN_LOCK_CLASS, userId], 'SELECT pg_advisory_unlock_all()');
    let results, elapsed, otherElapsed;
    const ids = Array.from({ length: 20 }, () => cuid());
    try {
      const t0 = Date.now();
      const writes = ids.map((id, i) => userDb.createEvent(auditRow(id, 1765000001 + i)));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const o0 = Date.now();
      await (await storage.forUser(other)).createEvent(auditRow(cuid(), 1765000000));
      otherElapsed = Date.now() - o0;
      results = await Promise.all(writes);
      elapsed = Date.now() - t0;
    } finally {
      await release();
    }
    // Budget 300 ms: one budget for the lot, not twenty.
    assert.ok(elapsed < 1500, '20 writes took ' + elapsed + ' ms');
    assert.ok(otherElapsed < 1000, 'the other trail waited ' + otherElapsed + ' ms');
    assert.ok(results.every((r) => r === undefined), 'all written outside the chain');
    assert.strictEqual(await userDb.countEvents(), 21, 'each stored exactly once');
    assert.deepStrictEqual((await userDb.auditUnchainedRows(null, 100)).map((e) => e.id).sort(), [...ids].sort());
    assert.deepStrictEqual(await userDb.auditChainHead(), head);
    assert.strictEqual(auditChainUnchainedBy['lock-timeout'] + auditChainUnchainedBy['queue-wait'] - before['lock-timeout'] - before['queue-wait'], 20);
    assert.ok(auditChainUnchainedBy['queue-wait'] - before['queue-wait'] >= 1, 'the budget spent in the queue is counted');
    const next = await userDb.createEvent(auditRow(cuid(), 1765000100));
    assert.strictEqual(next.seq, head.seq + 1);
  });

  it('[PGCL6] the trail\'s queue full: the record is written at once outside the chain and the queue, never refused', async () => {
    const userId = trail();
    const userDb = await storage.forUser(userId);
    await userDb.createEvent(auditRow(cuid(), 1765000000));
    const previousCap = _setAuditChainQueueCapTestOnly(3);
    const before = auditChainUnchainedBy['queue-full'];
    const release = await holdWith('SELECT pg_advisory_lock($1, hashtext($2))', [AUDIT_CHAIN_LOCK_CLASS, userId], 'SELECT pg_advisory_unlock_all()');
    userDb.chainQueueDepthMax = 0;
    let results;
    try {
      results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => userDb.createEvent(auditRow(cuid(), 1765000001 + i))));
    } finally {
      await release();
      _setAuditChainQueueCapTestOnly(previousCap);
    }
    assert.ok(results.every((r) => r.status === 'fulfilled'), 'none refused');
    assert.strictEqual(await userDb.countEvents(), 11);
    assert.strictEqual(auditChainUnchainedBy['queue-full'] - before, 7);
    assert.ok(userDb.chainQueueDepthMax <= 3, 'depth ' + userDb.chainQueueDepthMax);
  });

  it('[PGCL7] a write outside the chain that fails is the record\'s own failure: a duplicate id is refused (lock timeout, full queue), a refused record is not counted', async () => {
    const userId = trail();
    const userDb = await storage.forUser(userId);
    const id = cuid();
    await userDb.createEvent(auditRow(id, 1765000000));
    const head = await userDb.auditChainHead();
    const trouble = { ...auditChainTrouble };
    const by = { ...auditChainUnchainedBy };
    // The trail's lock held: the duplicate goes to the fallback by lock timeout.
    let release = await holdWith('SELECT pg_advisory_lock($1, hashtext($2))', [AUDIT_CHAIN_LOCK_CLASS, userId], 'SELECT pg_advisory_unlock_all()');
    try {
      await assert.rejects(userDb.createEvent(auditRow(id, 1765000001)), (err) => err.code === '23505');
    } finally {
      await release();
    }
    // The queue full (cap 1, one write waiting on the held lock): the duplicate goes straight to the fallback.
    const previousCap = _setAuditChainQueueCapTestOnly(1);
    release = await holdWith('SELECT pg_advisory_lock($1, hashtext($2))', [AUDIT_CHAIN_LOCK_CLASS, userId], 'SELECT pg_advisory_unlock_all()');
    const waitingId = cuid();
    try {
      const waiting = userDb.createEvent(auditRow(waitingId, 1765000002));
      waiting.catch(() => {}); // awaited below, before the lock is released
      await assert.rejects(userDb.createEvent(auditRow(id, 1765000003)), (err) => err.code === '23505');
      assert.strictEqual(await waiting, undefined, 'the waiting write went outside the chain (lock timeout)');
    } finally {
      await release();
      _setAuditChainQueueCapTestOnly(previousCap);
    }
    // The users-index refusal on a fallback path: thrown, nothing counted.
    storage.refuseUnindexedUsers(true);
    release = await holdWith('SELECT pg_advisory_lock($1, hashtext($2))', [AUDIT_CHAIN_LOCK_CLASS, userId], 'SELECT pg_advisory_unlock_all()');
    try {
      await assert.rejects(userDb.createEvent(auditRow(cuid(), 1765000004)), (err) => err.code === UNINDEXED_USER_ERRCODE);
    } finally {
      await release();
      storage.refuseUnindexedUsers(false);
    }
    assert.strictEqual(auditChainTrouble.unchained, trouble.unchained + 1, 'only the waiting write is counted');
    assert.strictEqual(auditChainUnchainedBy['lock-timeout'], by['lock-timeout'] + 1);
    assert.strictEqual(auditChainUnchainedBy['queue-full'], by['queue-full']);
    assert.strictEqual(await userDb.countEvents(), 2);
    assert.deepStrictEqual((await userDb.auditUnchainedRows(null, 10)).map((e) => e.id), [waitingId]);
    assert.deepStrictEqual(await userDb.auditChainHead(), head);
  });

  it('[PGCL4] the answer of a committed chained write lost (connection dropped after the commit): the record is not reported as failed', async () => {
    const userId = trail();
    const userDb = await storage.forUser(userId);
    const withTransaction = db.withTransaction;
    db.withTransaction = async function (fn) {
      await withTransaction.call(this, fn);
      throw new Error('Connection terminated unexpectedly');
    };
    let res;
    try {
      res = await userDb.createEvent(auditRow(cuid(), 1765000000));
    } finally {
      db.withTransaction = withTransaction;
    }
    assert.strictEqual(res, undefined);
    assert.strictEqual(await userDb.countEvents(), 1);
    const head = await userDb.auditChainHead();
    assert.strictEqual(head.seq, 1, 'the record is in the chain (the commit happened)');
    assert.deepStrictEqual(await userDb.auditUnchainedRows(null, 10), []);
  });
});
