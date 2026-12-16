/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const cuid = require('cuid');
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
const userLocalDirectory = require('../../../test/helpers').userLocalDirectory;
const { SqliteStorage: Storage } = require('storages/engines/sqlite/src/userSQLite/Storage.ts');

/**
 * [SQPS] One removal call of the SQLite audit engine is one synchronous
 * block of the event loop: it removes at most 500 records whatever the limit
 * asked (the caller calls again), and updates the access / action listing
 * for the records it removed only. The chain rows a removal reads after a
 * seq are read from that seq, not from the start of the chain.
 */
describe('[SQPS] SQLite audit removal: one call is bounded', function () {
  this.timeout(30_000);
  let storage, userId, db;

  before(async () => {
    await userLocalDirectory.init();
    storage = new Storage(uniqueName('audit-test-', 19));
    await storage.init();
    userId = cuid();
    db = await storage.forUser(userId);
  });

  after(async () => {
    storage?.close();
    if (userId != null) await userLocalDirectory.deleteUserDirectory(userId);
  });

  it('[SQPS1] a call removes at most 500 records, whatever its limit; the next calls go on', async () => {
    for (let i = 0; i < 600; i++) {
      await db.createEvent({
        id: 'sqps-' + String(i).padStart(4, '0'),
        streamIds: ['access-sqps-' + (i % 7), 'action-events.get'],
        type: 'audit-log/pryv-api',
        time: 1765000000 + i,
        created: 1765000000 + i,
        createdBy: 'system',
        modified: 1765000000 + i,
        modifiedBy: 'system'
      });
    }
    const boundary = { time: 1765000600, id: '' };
    assert.deepStrictEqual(await db.pruneThrough(boundary, 1000), { removed: 500 });
    assert.deepStrictEqual((await db.getAllAccesses()).map((r) => r.term).sort(), [0, 1, 2, 3, 4, 5, 6].map((n) => 'access-sqps-' + n));
    assert.deepStrictEqual(await db.pruneThrough(boundary, 1000), { removed: 100 });
    assert.deepStrictEqual(await db.pruneThrough(boundary, 1000), { removed: 0 });
    assert.strictEqual(await db.countEvents(), 0);
    assert.deepStrictEqual([await db.getAllAccesses(), await db.getAllActions()], [[], []]);
  });

  it('[SQPS2] the chain rows after a seq are read from that seq (a range on the key), not from seq 1', async () => {
    const statements = [];
    const prepare = db.db.prepare;
    db.db.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      const all = statement.all;
      statement.all = function (...args) { statements.push({ sql, args }); return all.apply(this, args); };
      return statement;
    };
    try {
      await db.auditChainRows(5, 10);
    } finally {
      db.db.prepare = prepare;
    }
    assert.strictEqual(statements.length, 1);
    const plan = db.db.prepare('EXPLAIN QUERY PLAN ' + statements[0].sql).all(...statements[0].args).map((r) => r.detail);
    assert.ok(plan.some((d) => /^SEARCH c USING INTEGER PRIMARY KEY \(rowid>\?\)/.test(d)) && !plan.includes('SCAN c'), JSON.stringify(plan));
  });

  it('[SQPS3] a read bounded by a window (`through`) ranges the time index on the window only: the cutoff is a filter', async () => {
    for (let i = 0; i < 20; i++) {
      await db.createEvent({
        id: 'sqps3-' + String(i).padStart(4, '0'),
        streamIds: ['access-sqps3', 'action-events.get'],
        type: 'audit-log/pryv-api',
        time: 1766000000 + i,
        created: 1766000000 + i,
        createdBy: 'system',
        modified: 1766000000 + i,
        modifiedBy: 'system'
      });
    }
    const statements = [];
    const prepare = db.db.prepare;
    db.db.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      const get = statement.get;
      statement.get = function (...args) { statements.push({ sql, args }); return get.apply(this, args); };
      return statement;
    };
    let read;
    try {
      read = await db.pruneRange(1766000015, 100, null, { time: 1766000004, id: 'sqps3-0004' });
    } finally {
      db.db.prepare = prepare;
    }
    assert.deepStrictEqual([read.count, read.first.id, read.last.id], [5, 'sqps3-0000', 'sqps3-0004']);
    assert.strictEqual(statements.length, 3);
    for (const { sql, args } of statements) {
      // One upper bound on `time` usable by the index: the window's; the cutoff carries the unary plus.
      assert.ok(/\+time < @before/.test(sql) && !/(^|[^+])\btime < @before/.test(sql), sql);
      const plan = db.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map((r) => r.detail);
      assert.ok(plan.some((d) => /^SEARCH events USING (COVERING )?INDEX events_time \(time<\?\)/.test(d)), JSON.stringify(plan));
    }
  });

  it('[SQPS4] a removal by seq removes at most 100 records a call, whatever its limit; the next calls go on', async () => {
    const chainedId = cuid();
    const chained = await storage.forUser(chainedId);
    storage.useAuditChain(true);
    try {
      let p;
      for (let i = 0; i < 130; i++) {
        p = await chained.createEvent({
          id: 'sqps4-' + String(i).padStart(4, '0'),
          streamIds: ['access-sqps4', 'action-events.get'],
          type: 'audit-log/pryv-api',
          time: 1767000000 + i,
          created: 1767000000 + i,
          createdBy: 'system',
          modified: 1767000000 + i,
          modifiedBy: 'system'
        });
        assert.strictEqual(p?.seq, i + 1, 'chained');
      }
      // The cut's anchor: a removal by seq goes only while it is stored.
      await chained.writeCheckpoint({ seq: 130, rowHash: p.rowHash, timeMs: 1768000000000, reason: 'prune', keyId: null, signature: null });
      assert.deepStrictEqual(await chained.pruneChainedThrough(130, 1768000000, 1000), { removed: 100 });
      assert.deepStrictEqual((await chained.auditChainRows(null, 1))[0].seq, 101, 'lowest seq first');
      assert.deepStrictEqual(await chained.pruneChainedThrough(130, 1768000000, 1000), { removed: 30 });
      assert.deepStrictEqual(await chained.pruneChainedThrough(130, 1768000000, 1000), { removed: 0 });
      assert.strictEqual(await chained.countEvents(), 0);
    } finally {
      storage.useAuditChain(false);
      await storage.deleteUser(chainedId);
    }
  });
});
