/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global assert, audit, cuid, initTests */

/**
 * [APSQ] The cut of a removal is chosen by seq order, for every kind of
 * trail: a chained record leaves once every record chained before it, back
 * to the previous cut, is older than the cutoff, whatever the order of their
 * times (a restore chains old records at new seqs, in no time order). Each
 * visit states at most its cap (lowered to 4 here), shared between the
 * records left at or below the previous anchor, the records of the window
 * outside the chain and the chained records taken by seq; the trail verifies
 * with the key and the anchors after every visit.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pruneTrail, accountTrailKind, ACCOUNT_PRUNED_METHOD_ID } = require('audit/src/trailRetention.ts');
const { prunePlatformTrail, PRUNED_METHOD_ID: PLATFORM_PRUNED_METHOD_ID } = require('audit/src/platformTrailRetention.ts');
const { AuditCheckpointer, AuditAnchor } = require('audit/src/auditCheckpoints.ts');
const { verifyAuditTrail } = require('storages/interfaces/auditStorage/auditChainVerify.ts');
const { auditChainKeyId, parseAnchorLine } = require('storages/interfaces/auditStorage/auditChain.ts');

describe('[APSQ] audit chain: the cut of a removal is chosen by seq order', function () {
  this.timeout(120_000);
  const PT = 'platform-trail';
  const DAY = 86400;
  const T0 = Math.floor(Date.now() / 1000) - 100 * DAY;
  const SILENT = { info () {}, warn () {}, error () {} };
  // A visit of at most 4 records.
  const CAP = { batchSize: 2, maxBatches: 2 };
  let storage, tmpDir;

  before(async function () {
    await initTests();
    storage = audit.storage;
    if (storage == null || typeof storage.useAuditChain !== 'function') return this.skip();
    storage.useAuditChain(true);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apsq-'));
  });

  after(async () => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (storage != null) await resetPlatformTrail();
  });

  const isSqlite = (trail) => typeof trail.db.prepare === 'function';

  async function resetPlatformTrail () {
    const trail = await storage.forUser(PT);
    if (isSqlite(trail)) {
      for (const table of ['events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) trail.db.prepare(`DELETE FROM ${table}`).run();
    } else {
      for (const table of ['audit_events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) await trail.db.query(`DELETE FROM ${table} WHERE user_id = $1`, [PT]);
    }
    return trail;
  }

  /** A new trail of the kind: an account's (its own id), or the platform trail (emptied). */
  async function newTrail (kind) {
    if (kind === 'platform') return { kind, trailId: PT, trail: await resetPlatformTrail() };
    const trailId = 'apsq' + cuid();
    return { kind, trailId, trail: await storage.forUser(trailId) };
  }

  function row (time, action = 'events.get', record) {
    return {
      id: cuid(),
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: ['access-system', 'action-' + action],
      time,
      endTime: time,
      created: time,
      modified: time,
      trashed: false,
      type: 'audit-log/account',
      content: { action, source: { name: 'system' }, ...(record != null ? { record } : {}) }
    };
  }

  /** Chained records written at these times (offsets from T0), in this order (a backdated write chains at the head); their ids. */
  async function write (trail, offsets) {
    const ids = [];
    for (const o of offsets) {
      const e = row(T0 + o);
      assert.ok((await trail.createEvent(e))?.seq != null, 'chained');
      ids.push(e.id);
    }
    return ids;
  }

  async function writeUnchained (trail, offsets) {
    storage.useAuditChain(false);
    try {
      for (const o of offsets) await trail.createEvent(row(T0 + o));
    } finally {
      storage.useAuditChain(true);
    }
  }

  /**
   * Old records added after the trail's own ones, in this order: an account's trail takes them as a restore
   * (chained with origin `restore`), the platform trail (which takes no import) as backdated writes.
   */
  async function addOld (t, offsets) {
    if (t.kind === 'platform') return await write(t.trail, offsets);
    const src = await storage.forUser('apsqsrc' + cuid());
    const ids = await write(src, offsets);
    const rows = await src.exportAllEvents();
    const byId = new Map(rows.map((r) => [r.eventid ?? r.id, r]));
    await t.trail.importAllEvents(ids.map((id) => byId.get(id)));
    return ids;
  }

  /** Sets fields of a record as whoever writes the store would (its chain row unchanged). */
  async function setRaw (t, id, sql) {
    if (isSqlite(t.trail)) t.trail.db.prepare(`UPDATE events SET ${sql} WHERE eventid = ?`).run(id);
    else await t.trail.db.query(`UPDATE audit_events SET ${sql} WHERE user_id = $1 AND eventid = $2`, [t.trailId, id]);
  }

  async function deleteRecordOnly (t, id) {
    if (isSqlite(t.trail)) t.trail.db.prepare('DELETE FROM events WHERE eventid = ?').run(id);
    else await t.trail.db.query('DELETE FROM audit_events WHERE user_id = $1 AND eventid = $2', [t.trailId, id]);
  }

  async function deleteRecordAndRow (t, id) {
    if (isSqlite(t.trail)) {
      t.trail.db.prepare('DELETE FROM audit_chain WHERE eventid = ?').run(id);
      t.trail.db.prepare('DELETE FROM events WHERE eventid = ?').run(id);
    } else {
      await t.trail.db.query('DELETE FROM audit_chain WHERE user_id = $1 AND eventid = $2', [t.trailId, id]);
      await t.trail.db.query('DELETE FROM audit_events WHERE user_id = $1 AND eventid = $2', [t.trailId, id]);
    }
  }

  /** A signer with its key and an anchors file, for a trail. */
  function signer () {
    const pair = crypto.generateKeyPairSync('ed25519');
    const file = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const sink = new AuditAnchor({ file });
    return {
      checkpointer: new AuditCheckpointer({ privateKey: pair.privateKey, anchor: sink }),
      keys: new Map([[auditChainKeyId(pair.publicKey), pair.publicKey]]),
      anchors: async () => {
        await sink.flush();
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter((l) => l !== '').map(parseAnchorLine) : [];
      }
    };
  }

  /**
   * One visit of the kind's removal, cap 4, of the records older than T0 + `beforeOffset`; its record written at
   * T0 + `recordOffset` (never due in these tests).
   */
  async function visit (t, beforeOffset, recordOffset, extra = {}) {
    const deps = {
      retentionDays: null,
      before: T0 + beforeOffset,
      trigger: 'cli',
      trail: t.trail,
      state: null,
      coreId: 'apsq',
      logger: SILENT,
      ...CAP,
      ...extra
    };
    if (t.kind === 'platform') {
      return await prunePlatformTrail({
        ...deps,
        record: async (record) => { await t.trail.createEvent(row(T0 + recordOffset, PLATFORM_PRUNED_METHOD_ID, { subject: { via: 'system' }, ...record })); return true; }
      });
    }
    return await pruneTrail(accountTrailKind(t.trailId), {
      ...deps,
      record: async (record) => { await t.trail.createEvent(row(T0 + recordOffset, ACCOUNT_PRUNED_METHOD_ID, record)); return true; }
    });
  }

  async function verify (t, options = {}) {
    const trail = t.trail;
    return await verifyAuditTrail({
      sidecarTables: 'present',
      head: () => trail.auditChainHead(),
      chainRows: (afterSeq, limit) => trail.auditChainRows(afterSeq, limit),
      unchainedRows: (afterId, limit) => trail.auditUnchainedRows(afterId, limit),
      rowStats: async () => ({ count: await trail.countEvents(), minTime: null, maxTime: null }),
      checkpoints: () => trail.auditCheckpoints()
    }, t.trailId, options);
  }
  const findings = (r) => r.findings.filter((f) => f.level === 'FAIL' || f.level === 'WARN').map((f) => f.level + ':' + f.class + (f.seq != null ? '@' + f.seq : ''));
  const recordsOf = async (t) => await t.trail.getEvents({
    query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + (t.kind === 'platform' ? PLATFORM_PRUNED_METHOD_ID : ACCOUNT_PRUNED_METHOD_ID)] }]] }],
    options: { sort: { time: -1 }, limit: 100 }
  });
  const idsLeft = async (t) => new Set((await t.trail.getEvents({ query: [] })).map((e) => e.id));

  /**
   * Visits until one removes nothing; every visit at most 4 records, the trail verified with the key and the anchors
   * after each. Returns the records removed per visit (the last, 0, not listed) and the last outcome.
   */
  async function visitsUntilDone (t, beforeOffset, s, max = 12) {
    const removed = [];
    for (let v = 0; v < max; v++) {
      const out = await visit(t, beforeOffset, 80 * DAY + v * 0.001 + Math.random() * 0.0001, { checkpointer: s.checkpointer });
      const report = await verify(t, { publicKeys: s.keys, anchors: await s.anchors() });
      assert.deepStrictEqual(findings(report), [], `verified with the key and the anchors after visit ${v + 1}`);
      if (out.status !== 'pruned') return { removed, last: out };
      assert.ok(out.removed <= 4, `visit ${v + 1}: at most the cap (${out.removed})`);
      removed.push(out.removed);
    }
    throw new Error('more visits than expected');
  }

  for (const kind of ['account', 'platform']) {
    describe(`${kind} kind`, function () {
      it(`[APSQ1] ${kind}: k records, then older records (a restore) behind them, all due: every record leaves, at most 4 a visit`, async () => {
        const t = await newTrail(kind);
        const own = await write(t.trail, [0, 1, 2]); // seq 1 to 3
        const old = await addOld(t, [-100 * DAY, -99 * DAY, -98 * DAY, -97 * DAY, -96 * DAY]); // seq 4 to 8
        const s = signer();
        const { removed, last } = await visitsUntilDone(t, 10 * DAY, s);
        assert.deepStrictEqual([removed, last.status, last.waiting], [[4, 4], 'nothing', undefined]);
        const left = await idsLeft(t);
        assert.ok([...own, ...old].every((id) => !left.has(id)), 'every record due went');
        assert.strictEqual(left.size, 2, 'the records of the two cuts are left');
        // The first visit took seq 1 to 3 (outside the window by time) and seq 4 (inside it): its record spans the four.
        const firstVisit = (await recordsOf(t)).at(-1).content.record.result;
        assert.deepStrictEqual([firstVisit.first, firstVisit.last], [{ time: T0 - 100 * DAY, id: old[0] }, { time: T0 + 2, id: own[2] }]);
      });

      for (const order of ['reverse', 'time']) {
        it(`[APSQ2] ${kind}: a trail cut once, then older records in ${order} order: cut as soon as the record of the first cut is old enough, not before`, async () => {
          const t = await newTrail(kind);
          const s = signer();
          await write(t.trail, [0, 1, 2]); // seq 1 to 3
          assert.strictEqual((await visit(t, 10 * DAY, 50 * DAY, { checkpointer: s.checkpointer })).status, 'pruned', 'the first cut, its record (seq 4) dated T0 + 50 days');
          const offsets = [-100 * DAY, -99 * DAY, -98 * DAY, -97 * DAY, -96 * DAY];
          const old = await addOld(t, order === 'reverse' ? offsets.reverse() : offsets); // seq 5 to 9
          // The record of the first cut is not old enough: everything older waits behind it, nothing written.
          const count = (await idsLeft(t)).size;
          const out = await visit(t, 40 * DAY, 80 * DAY, { checkpointer: s.checkpointer });
          assert.deepStrictEqual([out.status, out.removed, out.waiting], ['nothing', 0, { count: 4, stopSeq: 4, gone: false }]);
          assert.strictEqual((await idsLeft(t)).size, count, 'nothing written, nothing removed');
          // Old enough: everything leaves.
          const { removed, last } = await visitsUntilDone(t, 60 * DAY, s);
          assert.deepStrictEqual([removed, last.status], [[4, 2], 'nothing']);
          const left = await idsLeft(t);
          assert.ok(old.every((id) => !left.has(id)), 'every older record went');
        });
      }

      it(`[APSQ3] ${kind}: a trail made of old records only, chained in reverse, shuffled and time order: the same visits for the three`, async () => {
        const seen = [];
        for (const order of [[11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0], [5, 0, 9, 2, 11, 7, 1, 4, 10, 3, 8, 6], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]) {
          const t = await newTrail(kind);
          await addOld(t, order.map((i) => -100 * DAY + i));
          const { removed } = await visitsUntilDone(t, 60 * DAY, signer());
          seen.push(removed);
        }
        assert.deepStrictEqual(seen, [[4, 4, 4], [4, 4, 4], [4, 4, 4]]);
      });

      it(`[APSQ4] ${kind}: the records chained first are not old enough (the shape of a restore): every older record waits, nothing written; old enough, they leave`, async () => {
        const t = await newTrail(kind);
        const young = await write(t.trail, [50 * DAY, 50 * DAY + 1, 50 * DAY + 2]); // seq 1 to 3
        const old = await addOld(t, [-100 * DAY, -99 * DAY, -98 * DAY, -97 * DAY, -96 * DAY]); // seq 4 to 8
        const s = signer();
        for (let v = 0; v < 2; v++) {
          const out = await visit(t, 10 * DAY, 80 * DAY, { checkpointer: s.checkpointer });
          assert.deepStrictEqual([out.status, out.removed, out.waiting], ['nothing', 0, { count: 4, stopSeq: 1, gone: false }]);
        }
        const left = await idsLeft(t);
        assert.ok([...young, ...old].every((id) => left.has(id)), 'the young records and every older one kept');
        assert.deepStrictEqual([await recordsOf(t), await t.trail.auditCheckpoints()], [[], []], 'nothing written, nothing signed');
        const { removed } = await visitsUntilDone(t, 60 * DAY, s);
        assert.deepStrictEqual(removed, [4, 4]);
      });

      for (const variant of ['gone', 'future', 'no time']) {
        it(`[APSQ5] ${kind}: a chain row whose record is ${variant === 'gone' ? 'gone' : variant === 'future' ? 'dated in the future' : 'without a time'} stops the walk at its seq, at every visit`, async () => {
          const t = await newTrail(kind);
          const ids = await write(t.trail, [0, 1, variant === 'future' ? 200 * DAY : 2, 3, 4, 5]); // seq 1 to 6
          if (variant === 'gone') await deleteRecordOnly(t, ids[2]);
          if (variant === 'no time') await setRaw(t, ids[2], 'time = NULL');
          let out = await visit(t, 10 * DAY, 80 * DAY);
          assert.deepStrictEqual([out.status, out.removed, out.waiting], ['pruned', 2, { count: 2, stopSeq: 3, gone: variant === 'gone' }]);
          for (let v = 0; v < 2; v++) {
            out = await visit(t, 10 * DAY, 80 * DAY + v + 1);
            assert.deepStrictEqual([out.status, out.removed, out.waiting], ['nothing', 0, { count: 3, stopSeq: 3, gone: variant === 'gone' }]);
          }
          const left = await idsLeft(t);
          assert.ok(ids.slice(3).every((id) => left.has(id)), 'the records chained after it are kept');
        });
      }

      it(`[APSQ6] ${kind}: the cap is shared: records outside the chain first, then chained ones by seq; a window full of records outside the chain takes no chained record`, async () => {
        let t = await newTrail(kind);
        await writeUnchained(t.trail, [-10, -9, -8]);
        await write(t.trail, [0, 1, 2, 3, 4]); // seq 1 to 5
        let out = await visit(t, 10 * DAY, 80 * DAY);
        assert.deepStrictEqual([out.status, out.removed], ['pruned', 4]);
        let result = (await recordsOf(t))[0].content.record.result;
        assert.deepStrictEqual([result.removed, result.anchor.seq], [4, 1], 'three outside the chain and seq 1');
        if (kind === 'account') assert.strictEqual(result.unchained, 3);
        out = await visit(t, 10 * DAY, 80 * DAY + 1);
        assert.deepStrictEqual([out.status, out.removed, (await recordsOf(t))[0].content.record.result.anchor.seq], ['pruned', 4, 5]);

        t = await newTrail(kind);
        await writeUnchained(t.trail, [-10, -9, -8, -7]);
        await write(t.trail, [0, 1]); // seq 1, 2
        out = await visit(t, 10 * DAY, 80 * DAY);
        result = (await recordsOf(t))[0].content.record.result;
        assert.deepStrictEqual([out.status, out.removed, result.anchor], ['pruned', 4, null], 'only the records outside the chain');
        assert.deepStrictEqual((await t.trail.auditChainRows(null, 100)).map((r) => r.seq).slice(0, 2), [1, 2]);
        out = await visit(t, 10 * DAY, 80 * DAY + 1);
        result = (await recordsOf(t))[0].content.record.result;
        assert.deepStrictEqual([out.status, out.removed, result.anchor.seq], ['pruned', 2, 2], 'the chained ones at the next visit');
      });

      it(`[APSQ7] ${kind}: records outside the chain wait while the window is full of chained records that wait, and go once those leave`, async () => {
        const t = await newTrail(kind);
        await writeUnchained(t.trail, [-50 * DAY, -49 * DAY]); // before the chain: counted in its genesis
        await write(t.trail, [50 * DAY]); // seq 1: not old enough at first
        await addOld(t, [-100 * DAY, -99 * DAY, -98 * DAY, -97 * DAY]); // seq 2 to 5: the window
        const out = await visit(t, 10 * DAY, 80 * DAY);
        assert.deepStrictEqual([out.status, out.waiting], ['nothing', { count: 4, stopSeq: 1, gone: false }]);
        assert.strictEqual((await t.trail.auditUnchainedRows(null, 100)).length, 2, 'the records outside the chain wait');
        const { removed } = await visitsUntilDone(t, 60 * DAY, signer());
        assert.deepStrictEqual(removed, [4, 3]);
        assert.strictEqual((await t.trail.auditUnchainedRows(null, 100)).length, 0, 'they went');
      });

      it(`[APSQ10] ${kind}: chained records that wait, older than the records outside the chain of the window: only the records outside the chain go`, async () => {
        const t = await newTrail(kind);
        await write(t.trail, [50 * DAY]); // seq 1: not old enough
        const waiting = await addOld(t, [-100 * DAY, -99 * DAY, -98 * DAY]); // seq 2 to 4: old
        await writeUnchained(t.trail, [-50 * DAY, -49 * DAY]); // dated after them, before the cutoff
        const s = signer();
        // A visit of 8: the window holds all five.
        const out = await visit(t, 10 * DAY, 80 * DAY, { checkpointer: s.checkpointer, batchSize: 2, maxBatches: 4 });
        const result = (await recordsOf(t))[0].content.record.result;
        assert.deepStrictEqual([out.status, out.removed, out.waiting, result.anchor], ['pruned', 2, { count: 3, stopSeq: 1, gone: false }, null]);
        const left = await idsLeft(t);
        assert.ok(waiting.every((id) => left.has(id)), 'the chained records that wait are still there');
        assert.strictEqual((await t.trail.auditUnchainedRows(null, 100)).length, 0, 'the records outside the chain went');
        // No anchor, so nothing signed by the visit: the head signed here, then the trail verified with the key.
        const head = await t.trail.auditChainHead();
        await s.checkpointer.store(t.trail, t.trailId, s.checkpointer.build(t.trailId, head.seq, head.rowHash, 'manual', Date.now()));
        assert.deepStrictEqual(findings(await verify(t, { publicKeys: s.keys, anchors: await s.anchors() })), []);
      });
    });
  }

  it('[APSQ8] account: a hole inside the due range refuses the visit where the walk meets it; a hole whose next record is not old enough lets the cut below it through', async () => {
    let t = await newTrail('account');
    let ids = await write(t.trail, [0, 1, 2, 3, 4, 5]);
    await deleteRecordAndRow(t, ids[2]); // seq 3
    const errors = [];
    const out = await visit(t, 10 * DAY, 80 * DAY, { logger: { ...SILENT, error: (m) => errors.push(m) } });
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'seq-gap', seq: 3 }]);
    assert.ok(errors.some((m) => m.includes('from seq 3 up to seq 3, inside the range of the cut')), 'refused by the walk: ' + JSON.stringify(errors));
    assert.strictEqual((await idsLeft(t)).size, 5, 'nothing removed');
    t = await newTrail('account');
    ids = await write(t.trail, [0, 1, 2, 50 * DAY, 50 * DAY + 1]);
    await deleteRecordAndRow(t, ids[3]); // seq 4, followed by a record not old enough
    const cut = await visit(t, 10 * DAY, 80 * DAY);
    assert.deepStrictEqual([cut.status, cut.removed], ['pruned', 3]);
  });

  it('[APSQ9] account: records left at or below the previous anchor (a removal that stopped before its end) go first, within the cap', async () => {
    const t = await newTrail('account');
    const ids = await write(t.trail, [0, 1, 2, 3, 4, 5, 6, 7]); // seq 1 to 8
    const third = (await t.trail.auditChainRows(2, 1))[0];
    const cp = { seq: 3, rowHash: third.rowHash, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null };
    await t.trail.writeCheckpoint(cp);
    await t.trail.createEvent(row(T0 + 50 * DAY, ACCOUNT_PRUNED_METHOD_ID, { result: { anchor: { ...cp, from: 'genesis' } } })); // seq 9
    let out = await visit(t, 10 * DAY, 80 * DAY);
    let result = (await recordsOf(t))[0].content.record.result;
    assert.deepStrictEqual([out.status, out.removed, result.anchor.seq, result.anchor.from], ['pruned', 4, 4, 'prune-anchor'], 'the three left below the anchor and seq 4');
    assert.deepStrictEqual([result.first, result.last], [{ time: T0, id: ids[0] }, { time: T0 + 3, id: ids[3] }], 'the span includes the records left below the anchor');
    const left = await idsLeft(t);
    assert.ok(ids.slice(0, 4).every((id) => !left.has(id)) && ids.slice(4).every((id) => left.has(id)));
    out = await visit(t, 10 * DAY, 80 * DAY + 1);
    result = (await recordsOf(t))[0].content.record.result;
    assert.deepStrictEqual([out.status, out.removed, result.anchor.seq], ['pruned', 4, 8]);

    // The records left below the anchor outside the window by time (a restore of older records fills it): the
    // record's span is theirs.
    const u = await newTrail('account');
    const own = await write(u.trail, [0, 1, 2]); // seq 1 to 3
    const top = (await u.trail.auditChainRows(2, 1))[0];
    const cpu = { seq: 3, rowHash: top.rowHash, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null };
    await u.trail.writeCheckpoint(cpu);
    await u.trail.createEvent(row(T0 + 50 * DAY, ACCOUNT_PRUNED_METHOD_ID, { result: { anchor: { ...cpu, from: 'genesis' } } })); // seq 4
    await addOld(u, [-100 * DAY, -99 * DAY, -98 * DAY, -97 * DAY]); // seq 5 to 8: the window
    out = await visit(u, 10 * DAY, 80 * DAY);
    result = (await recordsOf(u))[0].content.record.result;
    assert.deepStrictEqual([out.status, out.removed, out.waiting], ['pruned', 3, { count: 4, stopSeq: 4, gone: false }]);
    assert.deepStrictEqual([result.first, result.last], [{ time: T0, id: own[0] }, { time: T0 + 2, id: own[2] }]);
  });
});
