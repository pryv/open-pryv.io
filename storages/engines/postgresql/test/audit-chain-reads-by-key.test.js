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

/**
 * [PGAK] The reads of an account's audit chain (an import batch's duplicate
 * check and its read of the chain's end, `auditChainRows`,
 * `auditChainRowsOf`, `auditUnchainedRows`) go by the account's keys whatever
 * the statistics of the shared tables. Given the account's id as a bare
 * parameter, the planner estimates an account it has no statistics for (one
 * loaded since the last `ANALYZE`, while the known accounts fill the most
 * common values of `user_id`) at one row, and reads its whole chain by
 * `user_id` alone: an import then slows until each batch imports one record.
 * The plans' shapes are asserted in that stale state and after `ANALYZE`, not
 * timings, with many small accounts beside the large ones, as on a core in
 * use: the planner then counts the average account at a few rows, and a page
 * of the chain joined to its records by a plain join read all of the
 * account's records.
 */
describe('[PGAK] PostgreSQL audit chain reads: by key whatever the statistics', function () {
  this.timeout(120_000);
  let db, storage;
  const trails = [];
  const trail = (tag) => { const id = 'pg-' + tag + '-' + cuid(); trails.push(id); return id; };
  // Enough small accounts that the planner counts the average account at a few rows.
  const SMALL_ACCOUNTS = 2000;
  const SMALL_PREFIX = 'pg-pgaksmall-' + cuid() + '-';

  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
    await helpers.dependencies.init();
    const { _internals } = require('../src/_internals.ts');
    if (!_internals.getLogger) _internals.set('getLogger', helpers.getLogger);
    db = new DatabasePG(helpers.state.config);
    await db.waitForConnection();
    storage = new AuditStoragePG(db, undefined, { seesUsersIndex: true });
    await storage.init();
    storage.useAuditChain(true);
  });

  after(async () => {
    if (db == null) return;
    for (const id of trails) {
      for (const table of ['audit_events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) await db.query(`DELETE FROM ${table} WHERE user_id = $1`, [id]);
    }
    for (const table of ['audit_events', 'audit_chain']) await db.query(`DELETE FROM ${table} WHERE user_id LIKE $1`, [SMALL_PREFIX + '%']);
    for (const t of ['audit_events', 'audit_chain']) await db.query(`ALTER TABLE ${t} ALTER COLUMN user_id SET STATISTICS -1`);
    await db.query('ANALYZE audit_events');
    await db.query('ANALYZE audit_chain');
    storage.close();
  });

  /** A stand-in row hash (64 hex characters; the reads checked here do not verify them). */
  const HASH = (k) => `encode(sha256(('pgak' || (${k})::text)::bytea), 'hex')`;

  /** `n` chained records of `userId` (ids `<tag>-1` to `<tag>-n`), records and chain rows, written by SQL; with the head. */
  async function chainBySql (userId, tag, n) {
    await db.query("INSERT INTO audit_events (user_id, eventid, stream_ids, time, end_time, type, content, trashed, created, created_by, modified, modified_by) SELECT $1, $2 || '-' || g, 'access-pgak action-events.get', 1765000000 + g, 1765000000 + g, 'audit-log/pryv-api', '{\"action\":\"events.get\"}'::jsonb, false, 1, 'system', 1, 'system' FROM generate_series(1, $3::int) g", [userId, tag, n]);
    await db.query("INSERT INTO audit_chain (user_id, seq, eventid, origin, prev_hash, row_hash, chain_version) SELECT $1, g, $2 || '-' || g, 'live', " + HASH('g - 1') + ', ' + HASH('g') + ', 1 FROM generate_series(1, $3::int) g', [userId, tag, n]);
    await db.query('INSERT INTO audit_chain_head (user_id, seq, row_hash, pre_chain_count, started_ms, updated_ms) VALUES ($1, $2::bigint, ' + HASH('$2::bigint') + ', 0, 1, 1)', [userId, n]);
  }

  /** `accounts` small accounts of `n` chained records each, records and chain rows, written by SQL (removed after the tests). */
  async function smallAccountsBySql (accounts, n) {
    await db.query("INSERT INTO audit_events (user_id, eventid, stream_ids, time, end_time, type, content, trashed, created, created_by, modified, modified_by) SELECT $1 || u, 'pgaks-' || g, 'access-pgak action-events.get', 1765000000 + g, 1765000000 + g, 'audit-log/pryv-api', '{\"action\":\"events.get\"}'::jsonb, false, 1, 'system', 1, 'system' FROM generate_series(1, $2::int) u, generate_series(1, $3::int) g", [SMALL_PREFIX, accounts, n]);
    await db.query("INSERT INTO audit_chain (user_id, seq, eventid, origin, prev_hash, row_hash, chain_version) SELECT $1 || u, g, 'pgaks-' || g, 'live', " + HASH('g - 1') + ', ' + HASH('g') + ', 1 FROM generate_series(1, $2::int) u, generate_series(1, $3::int) g', [SMALL_PREFIX, accounts, n]);
  }

  /** `n` raw rows, as an export gives them, with fresh ids. */
  async function exportedRows (n) {
    const source = await storage.forUser(trail('pgaksrc'));
    for (let i = 0; i < n; i++) {
      const time = 1765000000 + i;
      await source.createEvent({ id: 'pgaki-' + i + '-' + cuid(), createdBy: 'system', modifiedBy: 'system', streamIds: ['access-pgak', 'action-events.get'], time, endTime: time, created: time, modified: time, type: 'audit-log/pryv-api', content: { action: 'events.get' } });
    }
    return await source.exportAllEvents();
  }

  /** Runs `f`, returning its result and the statements it sent (through the pool and inside transactions). */
  async function capturing (f) {
    const seen = [];
    const own = { query: Object.prototype.hasOwnProperty.call(db, 'query'), withTransaction: Object.prototype.hasOwnProperty.call(db, 'withTransaction') };
    const original = { query: db.query, withTransaction: db.withTransaction };
    db.query = (sql, values) => { seen.push({ sql, values }); return original.query.call(db, sql, values); };
    db.withTransaction = (fn) => original.withTransaction.call(db, (client) => fn(new Proxy(client, {
      get (target, prop) {
        if (prop === 'query') return (sql, values) => { seen.push({ sql, values }); return target.query(sql, values); };
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    })));
    try {
      return { result: await f(), seen };
    } finally {
      for (const k of ['query', 'withTransaction']) { if (own[k]) db[k] = original[k]; else delete db[k]; }
    }
  }

  /** Every read of `audit_chain` / `audit_events` in the plan of `stmt`, run (EXPLAIN ANALYZE, rolled back). */
  async function reads (stmt) {
    let plan;
    await db.withTransaction(async (client) => {
      plan = (await client.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + stmt.sql, stmt.values)).rows[0]['QUERY PLAN'][0].Plan;
      throw Object.assign(new Error('rollback'), { rollback: true });
    }).catch((err) => { if (!err.rollback) throw err; });
    const found = [];
    (function walk (node) {
      if (['audit_chain', 'audit_events'].includes(node['Relation Name'])) {
        // A bitmap read names its index on the child node.
        const probe = node['Node Type'] === 'Bitmap Heap Scan' ? (node.Plans ?? []).find((p) => p['Node Type'] === 'Bitmap Index Scan') ?? {} : node;
        found.push({ rel: node['Relation Name'], type: node['Node Type'], index: probe['Index Name'] ?? null, cond: probe['Index Cond'] ?? '', rows: node['Actual Rows'], loops: node['Actual Loops'] });
      }
      for (const child of node.Plans ?? []) walk(child);
    })(plan);
    return found;
  }

  /** Asserts that every read of `rel` in `found` is by `index`, with `column` in its index condition beside the account. */
  function byKey (label, found, rel, index, column) {
    const of = found.filter((r) => r.rel === rel);
    assert.ok(of.length > 0, `${label}: the plan reads ${rel}: ${JSON.stringify(found)}`);
    for (const r of of) {
      assert.strictEqual(r.index, index, `${label}: ${JSON.stringify(found)}`);
      assert.match(r.cond, /user_id = /, `${label}: ${JSON.stringify(found)}`);
      if (column != null) assert.match(r.cond, new RegExp(column + ' '), `${label}: by both columns: ${JSON.stringify(found)}`);
    }
  }

  const BARE = /user_id = \$1(?!\d)/;

  it('[PGAK1] an account unknown to the statistics, then after ANALYZE: every read goes by its keys, an import links every row', async () => {
    // Every account in the most common values of `user_id`: an account written after the ANALYZE is estimated at one row.
    for (const t of ['audit_events', 'audit_chain']) await db.query(`ALTER TABLE ${t} ALTER COLUMN user_id SET STATISTICS 10000`);
    for (let i = 0; i < 3; i++) await chainBySql(trail('pgakother'), 'pgako', 3000);
    // And many small accounts, as on a core in use: the average account is then counted at a few rows.
    await smallAccountsBySql(SMALL_ACCOUNTS, 2);
    await db.query('ANALYZE audit_events');
    await db.query('ANALYZE audit_chain');
    const userId = trail('pgak');
    await chainBySql(userId, 'pgak', 20000);
    // Records outside the chain whose ids sort first, and a chain row whose record is gone.
    await db.query("INSERT INTO audit_events (user_id, eventid, stream_ids, time, end_time, type, content, trashed, created, created_by, modified, modified_by) SELECT $1, 'pgaa-' || g, 'access-pgak action-events.get', 1, 1, 'audit-log/pryv-api', '{}'::jsonb, false, 1, 'system', 1, 'system' FROM generate_series(1, 3) g", [userId]);
    await db.query("DELETE FROM audit_events WHERE user_id = $1 AND eventid IN ('pgak-17', 'pgak-18')", [userId]);
    const userDb = await storage.forUser(userId);
    const rows = await exportedRows(5);
    let head = 20000;
    for (const [state, goneId] of [['stale', 'pgak-17'], ['after ANALYZE', 'pgak-18']]) {
      if (state === 'after ANALYZE') { await db.query('ANALYZE audit_events'); await db.query('ANALYZE audit_chain'); }
      // An import batch: the record whose chain row is there goes back without a second link.
      const batch = rows.map((r) => ({ ...r, eventid: 'pgaki-' + cuid() }));
      batch.splice(2, 0, { ...rows[0], eventid: goneId });
      const imported = await capturing(() => userDb.importAllEvents(batch));
      assert.deepStrictEqual(imported.result, { imported: 6, linked: 5, chained: true, firstSeq: head + 1, lastSeq: head + 5 }, state);
      head += 5;
      const dup = imported.seen.filter((s) => /FROM audit_chain/.test(s.sql) && /^\s*SELECT/i.test(s.sql) && Array.isArray(s.values?.[1]) && s.values[1].includes(goneId));
      assert.strictEqual(dup.length, 1, `${state}: one duplicate check per batch: ${JSON.stringify(imported.seen.map((s) => s.sql))}`);
      // Driven by the ids of the batch: one probe of the unique key per id (with no statistics at
      // all, `eventid = ANY(...)` read the account's chain by `user_id` even with the account bound).
      assert.match(dup[0].sql, /FROM unnest\(\$2::text\[\]\)/, state + ': the duplicate check is driven by the ids');
      const dupReads = await reads(dup[0]);
      byKey(state + ', duplicate check', dupReads, 'audit_chain', 'audit_chain_user_id_eventid_key', 'eventid');
      for (const r of dupReads.filter((x) => x.rel === 'audit_chain')) {
        assert.strictEqual(r.loops, batch.length, `${state}, duplicate check: one probe per id: ${JSON.stringify(dupReads)}`);
      }
      const end = imported.seen.filter((s) => /audit_chain_head h/.test(s.sql));
      assert.strictEqual(end.length, 1, state + ': one read of the chain\'s end per batch');
      const endReads = await reads(end[0]);
      byKey(state + ', end of the chain', endReads, 'audit_chain', 'audit_chain_pkey', null);
      assert.ok(endReads.filter((r) => r.rel === 'audit_chain').every((r) => r.rows <= 1), `${state}, end of the chain: one row read: ${JSON.stringify(endReads)}`);
      // The released reads of the chain.
      const page = await capturing(() => userDb.auditChainRows(100, 50));
      assert.deepStrictEqual(page.result.map((r) => r.seq), Array.from({ length: 50 }, (_, k) => 101 + k));
      const pageReads = await reads(page.seen[0]);
      byKey(state + ', auditChainRows', pageReads, 'audit_chain', 'audit_chain_pkey', 'seq');
      byKey(state + ', auditChainRows (records)', pageReads, 'audit_events', 'audit_events_pkey', 'eventid');
      const of = await capturing(() => userDb.auditChainRowsOf(['pgak-5', 'pgak-19000', 'pgak-17']));
      assert.deepStrictEqual(of.result.map((r) => r.seq), [5, 17, 19000]);
      const ofReads = await reads(of.seen[0]);
      byKey(state + ', auditChainRowsOf', ofReads, 'audit_chain', 'audit_chain_user_id_eventid_key', 'eventid');
      byKey(state + ', auditChainRowsOf (records)', ofReads, 'audit_events', 'audit_events_pkey', 'eventid');
      const unchained = await capturing(() => userDb.auditUnchainedRows(null, 3));
      assert.deepStrictEqual(unchained.result.map((e) => e.id), ['pgaa-1', 'pgaa-2', 'pgaa-3']);
      // Its plan reads the account's records and finds those outside the chain by elimination: the
      // shape depends on the size of the tables, so it is measured on a large trail, not asserted here.
      // None of them gives the planner the account's id as a constant.
      for (const s of [dup[0], end[0], page.seen[0], of.seen[0], unchained.seen[0]]) assert.doesNotMatch(s.sql, BARE, s.sql);
    }
  });
});
