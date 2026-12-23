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
 * [AAPR] The removal of the oldest records of an account's trail: the code
 * the platform trail's retention uses, with the account's id in every
 * signature and range check and the record `account.auditPruned` in the
 * trail itself; a range with chained records missing (removed without a
 * prune anchor) is refused, with a key or without. The verifier reads an
 * account's trail from its prune anchor, the record of the cut matched on
 * the account's action only; `noAccountCuts` refuses any cut.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getConfig } = require('@pryv/boiler');
const { pruneTrail, accountTrailKind, ACCOUNT_PRUNED_METHOD_ID, _setAnchorLookupLimitTestOnly } = require('audit/src/trailRetention.ts');
const { prunePlatformTrail, PRUNED_METHOD_ID: PLATFORM_PRUNED_METHOD_ID } = require('audit/src/platformTrailRetention.ts');
const { recordAccountAuditPruned } = require('audit/src/accountTrailRecords.ts');
const { AuditCheckpointer, AuditAnchor } = require('audit/src/auditCheckpoints.ts');
const { verifyAuditTrail } = require('storages/interfaces/auditStorage/auditChainVerify.ts');
const { auditChainKeyId, checkpointSignatureValid, parseAnchorLine, auditChainPruneRefused, claimedHeadState } = require('storages/interfaces/auditStorage/auditChain.ts');

describe('[AAPR] audit chain: the removal of the oldest records of an account\'s trail', function () {
  this.timeout(60_000);
  const PT = 'platform-trail';
  const DAY = 86400;
  let storage, tmpDir;
  const T0 = Math.floor(Date.now() / 1000) - 100 * DAY;
  const SILENT = { info () {}, warn () {}, error () {} };

  before(async function () {
    await initTests();
    storage = audit.storage;
    if (storage == null || typeof storage.useAuditChain !== 'function') return this.skip();
    storage.useAuditChain(true);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aapr-'));
  });

  after(async () => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (storage != null) await resetPlatformTrail();
  });

  const isSqlite = (trail) => typeof trail.db.prepare === 'function';

  /** A new account trail. */
  async function newTrail () {
    const userId = 'aapr' + cuid();
    return { userId, trail: await storage.forUser(userId) };
  }

  /** Empties the platform trail (records, chain, head, checkpoints). */
  async function resetPlatformTrail () {
    const trail = await storage.forUser(PT);
    if (isSqlite(trail)) {
      for (const table of ['events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) trail.db.prepare(`DELETE FROM ${table}`).run();
    } else {
      for (const table of ['audit_events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) await trail.db.query(`DELETE FROM ${table} WHERE user_id = $1`, [PT]);
    }
    return trail;
  }

  /** Deletes one record and its chain row, as whoever can write the store would. */
  async function deleteRecord (trail, userId, id) {
    if (isSqlite(trail)) {
      trail.db.prepare('DELETE FROM audit_chain WHERE eventid = ?').run(id);
      trail.db.prepare('DELETE FROM events WHERE eventid = ?').run(id);
    } else {
      await trail.db.query('DELETE FROM audit_chain WHERE user_id = $1 AND eventid = $2', [userId, id]);
      await trail.db.query('DELETE FROM audit_events WHERE user_id = $1 AND eventid = $2', [userId, id]);
    }
  }

  function row (time, action = 'events.get', record, streamIds) {
    return {
      id: cuid(),
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: streamIds ?? ['access-system', 'action-' + action],
      time,
      endTime: time,
      created: time,
      modified: time,
      trashed: false,
      type: 'audit-log/account',
      content: { action, source: { name: 'system' }, ...(record != null ? { record } : {}) }
    };
  }

  /** Writes chained records at these times (offsets from T0), in this order; returns their ids. */
  async function write (trail, offsets) {
    const ids = [];
    for (const o of offsets) {
      const e = row(T0 + o);
      assert.ok((await trail.createEvent(e))?.seq != null, 'chained');
      ids.push(e.id);
    }
    return ids;
  }

  /** Records outside the chain (history before it). */
  async function writeUnchained (trail, offsets) {
    storage.useAuditChain(false);
    try {
      for (const o of offsets) await trail.createEvent(row(T0 + o));
    } finally {
      storage.useAuditChain(true);
    }
  }

  /** Records of another trail at these times, as raw rows to import (a restore). */
  async function exportedRows (offsets) {
    const { trail } = await newTrail();
    await write(trail, offsets);
    return await trail.exportAllEvents();
  }

  /** The newest of raw rows in the order of a prune (`time`, then id): an export's order is not guaranteed. */
  const newestOf = (rows) => rows.map((e) => ({ time: e.time, id: e.eventid ?? e.id }))
    .reduce((a, b) => (b.time > a.time || (b.time === a.time && b.id > a.id) ? b : a));

  /** A removal by hand from an account's trail of the records older than T0 + `beforeOffset`, its record written at T0 + `recordOffset`. */
  async function prune (trail, userId, beforeOffset, recordOffset, extra = {}) {
    return await pruneTrail(accountTrailKind(userId), {
      retentionDays: null,
      before: T0 + beforeOffset,
      trigger: 'cli',
      trail,
      state: null,
      coreId: 'aapr',
      logger: SILENT,
      record: async (record) => {
        await trail.createEvent(row(T0 + recordOffset, ACCOUNT_PRUNED_METHOD_ID, record, ['action-' + ACCOUNT_PRUNED_METHOD_ID]));
        return true;
      },
      ...extra
    });
  }

  /** The records of removals of an account's trail, newest first. */
  async function records (trail) {
    return await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + ACCOUNT_PRUNED_METHOD_ID] }]] }], options: { sort: { time: -1 }, limit: 100 } });
  }
  const lastRecord = async (trail) => (await records(trail))[0].content.record.result;

  /** The chain row of a record. */
  async function chainRowOf (trail, id) {
    return (await trail.auditChainRows(null, 1000)).find((x) => x.eventId === id);
  }

  /** The verifier on the trail as it is now (read through the engine's own surface). */
  async function verify (trail, userId, options = {}) {
    const reader = {
      sidecarTables: 'present',
      head: () => trail.auditChainHead(),
      chainRows: (afterSeq, limit) => trail.auditChainRows(afterSeq, limit),
      unchainedRows: (afterId, limit) => trail.auditUnchainedRows(afterId, limit),
      rowStats: async () => ({ count: await trail.countEvents(), minTime: null, maxTime: null }),
      checkpoints: () => trail.auditCheckpoints()
    };
    return await verifyAuditTrail(reader, userId, options);
  }
  const fails = (t) => t.findings.filter((f) => f.level === 'FAIL').map((f) => f.class + (f.seq != null ? '@' + f.seq : ''));
  const warns = (t) => t.findings.filter((f) => f.level === 'WARN').map((f) => f.class + (f.seq != null ? '@' + f.seq : ''));
  const chainSeqs = async (trail) => (await trail.auditChainRows(null, 1000)).map((r) => r.seq);

  function keyPair () {
    const pair = crypto.generateKeyPairSync('ed25519');
    return { ...pair, keys: new Map([[auditChainKeyId(pair.publicKey), pair.publicKey]]) };
  }

  it('[AAPR1] a cut leaves its anchor, bound to the account\'s id, and its record (counts, no export) in the account\'s trail; the trail verifies from it', async () => {
    let { userId, trail } = await newTrail();
    await writeUnchained(trail, [-2, -1]);
    await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    let out = await prune(trail, userId, 5.5, 20);
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 8]);
    const record = (await records(trail))[0].content.record;
    assert.deepStrictEqual(Object.keys(record).sort(), ['diff', 'result']);
    assert.deepStrictEqual(record.diff, { retentionDays: null, before: T0 + 5.5 });
    assert.deepStrictEqual(Object.keys(record.result).sort(), ['anchor', 'capped', 'cutoffTime', 'first', 'last', 'removed', 'trigger', 'unchained']);
    assert.deepStrictEqual([record.result.removed, record.result.unchained, record.result.trigger, record.result.capped], [8, 2, 'cli', false]);
    const anchor = record.result.anchor;
    assert.deepStrictEqual([anchor.seq, anchor.reason, anchor.from, anchor.keyId, anchor.signature], [6, 'prune', 'genesis', null, null]);
    let t = await verify(trail, userId);
    assert.deepStrictEqual([fails(t), warns(t)], [[], ['unsigned-cut@6']]);
    assert.deepStrictEqual(t.walkFrom, { from: 'prune-anchor', seq: 6 });

    // Signed, anchored to a file: the signature binds the account's id; the trail verifies with the key and the anchors.
    ({ userId, trail } = await newTrail());
    await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const { privateKey, publicKey, keys } = keyPair();
    const file = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const sink = new AuditAnchor({ file });
    out = await prune(trail, userId, 5.5, 20, { checkpointer: new AuditCheckpointer({ privateKey, anchor: sink }) });
    assert.strictEqual(out.status, 'pruned');
    const signed = (await lastRecord(trail)).anchor;
    assert.ok(checkpointSignatureValid(userId, signed, publicKey), 'signed for this account');
    assert.ok(!checkpointSignatureValid(PT, signed, publicKey), 'not for another trail');
    await sink.flush();
    const anchors = fs.readFileSync(file, 'utf8').trim().split('\n').map(parseAnchorLine);
    assert.deepStrictEqual(anchors.map((a) => [a.userId, a.seq, a.reason]), [[userId, 6, 'prune'], [userId, 11, 'periodic']]);
    t = await verify(trail, userId, { publicKeys: keys, anchors });
    assert.deepStrictEqual([fails(t), warns(t)], [[], []]);
  });

  it('[AAPR2] a range that fails its check is never signed nor removed: records whose time was set old by hand (refused), or edited inside the range (refused, row-mismatch)', async () => {
    const { privateKey } = keyPair();
    let { userId, trail } = await newTrail();
    let ids = await write(trail, [20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    for (let i = 0; i < 5; i++) {
      const r = await chainRowOf(trail, ids[i]);
      await trail.updateEvent(ids[i], { ...r.event, time: T0 + i });
    }
    const refused = auditChainPruneRefused.total;
    let out = await prune(trail, userId, 5.5, 40, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'row-mismatch', seq: 1 }]);
    assert.strictEqual(await trail.countEvents(), 10, 'every record kept, no record of a removal written');
    assert.deepStrictEqual(await trail.auditCheckpoints(), [], 'nothing signed');
    assert.strictEqual(auditChainPruneRefused.total - refused, 1);
    ({ userId, trail } = await newTrail());
    ids = await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const r = await chainRowOf(trail, ids[2]);
    await trail.updateEvent(ids[2], { ...r.event, description: 'edited' });
    out = await prune(trail, userId, 5.5, 40, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'row-mismatch', seq: 3 }]);
    assert.strictEqual(await trail.countEvents(), 10);
    assert.deepStrictEqual([await trail.auditCheckpoints(), await records(trail)], [[], []]);
  });

  it('[AAPR3] a backdated record appended waits above the cut; a deletion among the others is found with the key', async () => {
    const { userId, trail } = await newTrail();
    const ids = await write(trail, [20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    const back = row(T0 - 500 * DAY);
    await trail.createEvent(back);
    const { privateKey, keys } = keyPair();
    const out = await prune(trail, userId, 5.5, 40, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed], ['nothing', 0]);
    assert.ok((await chainRowOf(trail, back.id)) != null, 'the backdated record is kept, chained');
    assert.deepStrictEqual((await trail.auditCheckpoints()).filter((c) => c.reason === 'prune'), [], 'no cut signed');
    await deleteRecord(trail, userId, ids[4]);
    const t = await verify(trail, userId, { publicKeys: keys });
    assert.ok(fails(t).includes('seq-gap@5'), JSON.stringify(fails(t)));
  });

  it('[AAPR4] a record planted before the pass with the seq and row hash of the next cut does not stand for its record: FAIL with the key, after this cut and the next', async () => {
    const { userId, trail } = await newTrail();
    const ids = await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 20, 21, 22, 23, 24]);
    const h4 = (await chainRowOf(trail, ids[3])).rowHash;
    const h10 = (await chainRowOf(trail, ids[9])).rowHash;
    const forged = { seq: 4, rowHash: h4, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null };
    await trail.writeCheckpoint(forged);
    assert.strictEqual((await trail.pruneThrough({ time: T0 + 3, id: ids[3] }, 4)).removed, 4);
    await trail.createEvent(row(T0 + 25, ACCOUNT_PRUNED_METHOD_ID, { result: { anchor: { ...forged, from: 'genesis' } } }));
    await trail.createEvent(row(T0 + 26, ACCOUNT_PRUNED_METHOD_ID, { result: { anchor: { seq: 10, rowHash: h10, from: 'genesis' } } }));
    const { privateKey, keys } = keyPair();
    const checkpointer = new AuditCheckpointer({ privateKey });
    assert.strictEqual((await prune(trail, userId, 9.5, 30, { checkpointer })).status, 'pruned');
    const anchor = (await lastRecord(trail)).anchor;
    assert.deepStrictEqual([anchor.seq, anchor.unverified], [10, [{ seq: 4, keyId: null }]]);
    let t = await verify(trail, userId, { publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@4'], 'the planted record is not the record of the cut');
    assert.strictEqual((await prune(trail, userId, 22.5, 40, { checkpointer })).status, 'pruned');
    assert.deepStrictEqual((await lastRecord(trail)).anchor.unverified, [{ seq: 4, keyId: null }], 'inherited from the true record');
    t = await verify(trail, userId, { publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@4']);
  });

  it('[AAPR5] a flood of later-dated records of removals pushes the record of the previous anchor out of the lookup window: from: gap, never a pass', async () => {
    const { userId, trail } = await newTrail();
    await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await prune(trail, userId, 5.5, 10.5); // hash-only: cut at 6
    await write(trail, [11, 12, 13]);
    const { privateKey, keys } = keyPair();
    const checkpointer = new AuditCheckpointer({ privateKey });
    await prune(trail, userId, 12.5, 20, { checkpointer }); // cut at 13, its record lists the unsigned anchor at 6
    const trueAnchor = (await lastRecord(trail)).anchor;
    assert.deepStrictEqual(trueAnchor.unverified, [{ seq: 6, keyId: null }]);
    const { unverified: _unverified, ...copy } = trueAnchor;
    await trail.createEvent(row(T0 + 50, ACCOUNT_PRUNED_METHOD_ID, { result: { anchor: copy } }));
    for (const o of [40, 45]) await trail.createEvent(row(T0 + o, ACCOUNT_PRUNED_METHOD_ID, { result: { anchor: null } }));
    const previous = _setAnchorLookupLimitTestOnly(3);
    try {
      assert.strictEqual((await prune(trail, userId, 13.5, 60, { checkpointer })).status, 'pruned');
    } finally {
      _setAnchorLookupLimitTestOnly(previous);
    }
    const anchor = (await lastRecord(trail)).anchor;
    assert.deepStrictEqual([anchor.seq, anchor.from], [14, 'gap']);
    const t = await verify(trail, userId, { publicKeys: keys });
    assert.ok(fails(t).includes('seq-gap@1'), JSON.stringify(fails(t)));
  });

  it('[AAPR6] a record edited at or below the previous prune anchor refuses the cut: nothing removed', async () => {
    const { userId, trail } = await newTrail();
    const ids = await write(trail, [20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    for (let i = 0; i < 6; i++) {
      const r = await chainRowOf(trail, ids[i]);
      await trail.updateEvent(ids[i], { ...r.event, time: T0 + i });
    }
    const forged = { seq: 8, rowHash: (await chainRowOf(trail, ids[7])).rowHash, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null };
    await trail.writeCheckpoint(forged);
    await trail.createEvent(row(T0 + 30, ACCOUNT_PRUNED_METHOD_ID, { result: { anchor: { ...forged, from: 'genesis' } } }));
    const { privateKey } = keyPair();
    const out = await prune(trail, userId, 6.5, 40, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'row-mismatch', seq: 1 }]);
    assert.strictEqual(await trail.countEvents(), 11);
    assert.deepStrictEqual((await trail.auditCheckpoints()).map((c) => [c.seq, c.reason]), [[8, 'prune']], 'nothing signed');
  });

  // A trail cut by hand (records and their chain rows removed, no anchor): the state of a host script removing chained records.
  for (const signed of [false, true]) {
    it(`[AAPR7] chained records missing from the start of the range: the cut is refused ${signed ? 'with a key' : 'hash-only'}, nothing written, signed nor removed, the findings unchanged`, async () => {
      const { userId, trail } = await newTrail();
      const ids = await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const { privateKey, keys } = keyPair();
      const checkpointer = signed ? new AuditCheckpointer({ privateKey }) : undefined;
      // With a key: the head signed (seq 10), above the range of the cut.
      if (signed) await checkpointer.checkpointHead(trail, userId, 'manual');
      const third = (await chainRowOf(trail, ids[2])).event;
      assert.strictEqual((await trail.pruneThrough({ time: third.time, id: third.id }, 3)).removed, 3, 'seq 1 to 3 removed with no ceiling');
      const options = signed ? { publicKeys: keys } : {};
      const before = await verify(trail, userId, options);
      assert.ok(fails(before).includes('seq-gap@1'), JSON.stringify(fails(before)));
      const cps = await trail.auditCheckpoints();
      const refused = auditChainPruneRefused.byReason['seq-gap'] ?? 0;
      const out = await prune(trail, userId, 5.5, 20, signed ? { checkpointer } : {});
      assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'seq-gap', seq: 1 }]);
      assert.strictEqual(auditChainPruneRefused.byReason['seq-gap'] - refused, 1);
      assert.strictEqual(await trail.countEvents(), 7, 'nothing removed');
      assert.deepStrictEqual(await records(trail), [], 'no record written');
      assert.deepStrictEqual(await trail.auditCheckpoints(), cps, 'no anchor, no checkpoint');
      assert.deepStrictEqual((await verify(trail, userId, options)).findings, before.findings, 'the same findings');
    });

    it(`[AAPR17] chained records missing from the start while no chained record is due: refused ${signed ? 'with a key' : 'hash-only'}, the old records outside the chain kept, nothing written nor signed`, async () => {
      const { privateKey, keys } = keyPair();
      const checkpointer = signed ? new AuditCheckpointer({ privateKey }) : undefined;
      const options = signed ? { publicKeys: keys } : {};
      // (a) Seq 1 to 3 removed by hand, seq 4 and 5 not old enough: the old records due are all outside the chain.
      // (b) The same, with old imported records above seq 4 (a restore): the cut cannot pass seq 4.
      // (c) Every chained record removed by hand, the head left: no chain row above the start.
      for (const variant of ['a', 'b', 'c']) {
        const { userId, trail } = await newTrail();
        await writeUnchained(trail, [-5, -4, -3]);
        const ids = await write(trail, [0, 1, 2, 80 * DAY, 80 * DAY + 1]);
        if (variant === 'b') await trail.importAllEvents(await exportedRows([-300 * DAY, -300 * DAY + 1]));
        if (signed) await checkpointer.checkpointHead(trail, userId, 'manual');
        for (const id of ids.slice(0, variant === 'c' ? 5 : 3)) await deleteRecord(trail, userId, id);
        const before = await verify(trail, userId, options);
        assert.ok(variant === 'c' ? fails(before).length > 0 : fails(before).includes('seq-gap@1'), JSON.stringify(fails(before)));
        const count = await trail.countEvents();
        const cps = await trail.auditCheckpoints();
        const refused = auditChainPruneRefused.byReason['seq-gap'] ?? 0;
        const out = await prune(trail, userId, 10, 90 * DAY, signed ? { checkpointer } : {});
        assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'seq-gap', seq: 1 }], variant);
        assert.strictEqual(auditChainPruneRefused.byReason['seq-gap'] - refused, 1);
        assert.strictEqual(await trail.countEvents(), count, 'nothing removed, the records outside the chain included');
        assert.deepStrictEqual(await records(trail), [], 'no record written');
        assert.deepStrictEqual(await trail.auditCheckpoints(), cps, 'no anchor, no checkpoint');
        assert.deepStrictEqual((await verify(trail, userId, options)).findings, before.findings, 'the same findings');
      }
    });
  }

  it('[AAPR18] a trail whose chain starts at seq 1 and has no chained record due: its old records outside the chain go, counted; a hole higher up does not stop them', async () => {
    const { userId, trail } = await newTrail();
    await writeUnchained(trail, [-5, -4, -3]);
    const ids = await write(trail, [80 * DAY, 80 * DAY + 1, 80 * DAY + 2]);
    await deleteRecord(trail, userId, ids[1]); // seq 2: a hole above the bottom of the range
    const out = await prune(trail, userId, 10, 90 * DAY);
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 3]);
    const result = await lastRecord(trail);
    assert.deepStrictEqual([result.removed, result.unchained, result.anchor], [3, 3, null]);
  });

  it('[AAPR19] the account kind refuses the platform trail\'s id', () => {
    assert.throws(() => accountTrailKind(PT), /platform trail/);
    assert.strictEqual(accountTrailKind('aapr' + cuid()).refuseGaps, true);
  });

  it('[AAPR20] the count of the records outside the chain is the read of the window with the ceiling 0: an audit storage that does not count `unchained` records it all the same', async () => {
    const { userId, trail } = await newTrail();
    await writeUnchained(trail, [-2, -1]);
    await write(trail, [0, 1, 2, 3]);
    const ceilings = [];
    const proxy = new Proxy(trail, {
      get (target, prop) {
        if (prop === 'pruneRange') {
          return async (...a) => {
            const { unchained: _unchained, ...r } = await target.pruneRange(...a);
            if (a[2] != null) ceilings.push(a[2]);
            return r;
          };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      }
    });
    const out = await prune(proxy, userId, 2.5, 20);
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 5]);
    assert.deepStrictEqual(ceilings, [0, 3], 'the records outside the chain read with the ceiling 0, what goes with the cut');
    assert.strictEqual((await lastRecord(trail)).unchained, 2);
  });

  it('[AAPR21] a visit gives the event loop back before it writes the record of the cut: a task queued at its start has run, and a write to the trail issued during the range check is done and chained above the cut', async () => {
    const { userId, trail } = await newTrail();
    await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    let queuedRan = false;
    let written = null;
    let writing = null;
    let seenAtRecord = null;
    const proxy = new Proxy(trail, {
      get (target, prop) {
        if (prop === 'auditChainRows') {
          return async (...a) => {
            // The first page of the range check: a write to this trail, issued from another task.
            if (writing == null) setImmediate(() => { writing = target.createEvent(row(T0 + 50)).then((r) => { written = r; }); });
            if (writing == null) writing = 'issued';
            return await target.auditChainRows(...a);
          };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      }
    });
    setImmediate(() => { queuedRan = true; });
    // On an engine that answers synchronously (SQLite) the write is done as soon as its task has run; on PostgreSQL its
    // round trips (lock, insert, commit) may still be under way when the record is due: the record waits for the write's
    // own promise, which settles only if the removal does not hold the trail.
    const sync = isSqlite(trail);
    const out = await prune(proxy, userId, 5.5, 20, {
      record: async (record) => {
        seenAtRecord = { queuedRan, issued: writing instanceof Promise, ...(sync ? { written: written != null } : {}) };
        await writing;
        seenAtRecord.writtenBeforeRecord = written != null;
        await trail.createEvent(row(T0 + 20, ACCOUNT_PRUNED_METHOD_ID, record, ['action-' + ACCOUNT_PRUNED_METHOD_ID]));
        return true;
      }
    });
    if (writing instanceof Promise) await writing;
    assert.deepStrictEqual(seenAtRecord, { queuedRan: true, issued: true, ...(sync ? { written: true } : {}), writtenBeforeRecord: true },
      'the loop was given back before the record was written');
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 6]);
    const cut = (await lastRecord(trail)).anchor.seq;
    assert.ok(written.seq > cut, `the write is chained above the cut (seq ${written.seq}, cut ${cut})`);
    assert.deepStrictEqual(fails(await verify(trail, userId)), []);
  });

  /** A proxy on `trail` that keeps the query of each read of the records of `methodId`, as passed (the engine adds its own conditions to it). */
  function lookups (trail, methodId) {
    const seen = [];
    const proxy = new Proxy(trail, {
      get (target, prop) {
        if (prop === 'getEvents') {
          return async (params) => {
            const query = JSON.stringify(params.query);
            if (query.includes('"action-' + methodId + '"')) seen.push(JSON.parse(query));
            return await target.getEvents(params);
          };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      }
    });
    return { proxy, seen };
  }

  it('[AAPR22] the record of the previous cut is looked up among the records of its type on an account\'s trail, by its action alone on the platform trail', async () => {
    const config = await getConfig();
    const { userId, trail } = await newTrail();
    await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.strictEqual((await prune(trail, userId, 2.5, 0, { record: (record) => recordAccountAuditPruned(userId, record, config) })).status, 'pruned');
    const account = lookups(trail, ACCOUNT_PRUNED_METHOD_ID);
    assert.strictEqual((await prune(account.proxy, userId, 5.5, 20)).status, 'pruned');
    assert.ok(account.seen.length > 0, 'the record of the previous cut was looked up');
    for (const query of account.seen) {
      assert.deepStrictEqual(query, [
        { type: 'streamsQuery', content: [[{ any: ['action-' + ACCOUNT_PRUNED_METHOD_ID] }]] },
        { type: 'typesList', content: ['audit-log/account'] }
      ]);
    }
    // The server dated its record now, after the second one: the second cut is the record of the highest anchor.
    const anchor = (await records(trail)).map((e) => e.content.record.result.anchor).reduce((a, b) => (b.seq > a.seq ? b : a));
    assert.deepStrictEqual([anchor.seq, anchor.from], [6, 'prune-anchor'], 'the server\'s record of the previous cut is found by its type');

    const pt = await resetPlatformTrail();
    await write(pt, [0, 1, 2, 3, 4, 5]);
    const platform = lookups(pt, PLATFORM_PRUNED_METHOD_ID);
    for (const [before, at] of [[1.5, 10], [3.5, 11]]) {
      const out = await prunePlatformTrail({
        retentionDays: null,
        before: T0 + before,
        trigger: 'cli',
        trail: platform.proxy,
        state: null,
        coreId: 'aapr',
        logger: SILENT,
        record: async (record) => { await pt.createEvent(row(T0 + at, PLATFORM_PRUNED_METHOD_ID, { subject: { via: 'system' }, ...record })); return true; }
      });
      assert.strictEqual(out.status, 'pruned');
    }
    assert.ok(platform.seen.length > 0, 'the record of the previous cut was looked up');
    for (const query of platform.seen) {
      assert.deepStrictEqual(query, [{ type: 'streamsQuery', content: [[{ any: ['action-' + PLATFORM_PRUNED_METHOD_ID] }]] }]);
    }
  });

  it('[AAPR8] chained records missing inside the range (a restore removed by hand): refused at the first missing seq', async () => {
    const { userId, trail } = await newTrail();
    await write(trail, [0, 1]); // seq 1, 2
    const imported = await exportedRows([-300 * DAY, -300 * DAY + 1, -300 * DAY + 2]);
    const done = await trail.importAllEvents(imported); // seq 3 to 5, origin restore
    assert.deepStrictEqual([done.firstSeq, done.lastSeq], [3, 5]);
    await write(trail, [2]); // seq 6
    const last = newestOf(imported);
    assert.strictEqual((await trail.pruneThrough(last, 3)).removed, 3, 'the imported records removed with no ceiling');
    const out = await prune(trail, userId, 2.5, 20);
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'seq-gap', seq: 3 }]);
    assert.strictEqual(await trail.countEvents(), 3);
  });

  it('[AAPR9] chained records missing above the cut: the cuts below them are made, the cut reaching them is refused', async () => {
    const { userId, trail } = await newTrail();
    await write(trail, [0, 1, 30]); // seq 1 to 3
    const imported = await exportedRows([-300 * DAY, -300 * DAY + 1, -300 * DAY + 2]);
    await trail.importAllEvents(imported); // seq 4 to 6
    await write(trail, [40]); // seq 7
    const last = newestOf(imported);
    assert.strictEqual((await trail.pruneThrough(last, 3)).removed, 3);
    let out = await prune(trail, userId, 10, 45); // seq 1, 2; seq 3 is not old enough: cut at 2, its record seq 8
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 2]);
    assert.deepStrictEqual([(await lastRecord(trail)).anchor.seq, (await lastRecord(trail)).anchor.from], [2, 'genesis']);
    out = await prune(trail, userId, 50, 46); // seq 3, 7, 8: the cut would cross seq 4 to 6
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'seq-gap', seq: 4 }]);
    assert.deepStrictEqual(await chainSeqs(trail), [3, 7, 8]);
  });

  it('[AAPR10] imported records (a restore) wait behind a record not old enough, then leave together; the trail verifies before and after', async () => {
    const { userId, trail } = await newTrail();
    await write(trail, [0, 20]); // seq 1, 2
    await trail.importAllEvents(await exportedRows([-300 * DAY, -300 * DAY + 1, -300 * DAY + 2])); // seq 3 to 5
    await write(trail, [30]); // seq 6
    let t = await verify(trail, userId);
    assert.deepStrictEqual([fails(t), t.restoreRows], [[], 3]);
    let out = await prune(trail, userId, 10, 35); // record seq 7
    assert.deepStrictEqual([out.status, out.removed, out.waiting], ['pruned', 1, { count: 3, stopSeq: 2, gone: false }]);
    t = await verify(trail, userId);
    assert.deepStrictEqual([fails(t), warns(t)], [[], ['unsigned-cut@1']]);
    out = await prune(trail, userId, 25, 36); // record seq 8
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 4]);
    assert.deepStrictEqual(await chainSeqs(trail), [6, 7, 8]);
    t = await verify(trail, userId);
    assert.deepStrictEqual([fails(t), warns(t)], [[], ['unsigned-cut@1', 'unsigned-cut@5']]);
  });

  /** A cut written by hand at seq 4 (an unsigned prune anchor, the records up to it removed), vouched for by a record of `action`. */
  async function handCut (trail, action) {
    const ids = await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const cp = { seq: 4, rowHash: (await chainRowOf(trail, ids[3])).rowHash, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null };
    await trail.writeCheckpoint(cp);
    assert.strictEqual((await trail.pruneThrough({ time: T0 + 3, id: ids[3] }, 4, 4)).removed, 4);
    await trail.createEvent(row(T0 + 20, action, { result: { anchor: { ...cp, from: 'genesis' } } }));
  }

  it('[AAPR11] the record of a cut vouches only on the trail of its kind: an account\'s record on the platform trail, or the platform\'s on an account\'s trail, does not', async () => {
    let { userId, trail } = await newTrail();
    await handCut(trail, ACCOUNT_PRUNED_METHOD_ID);
    assert.deepStrictEqual(fails(await verify(trail, userId)), [], 'an account\'s record on its trail');
    ({ userId, trail } = await newTrail());
    await handCut(trail, PLATFORM_PRUNED_METHOD_ID);
    assert.deepStrictEqual(fails(await verify(trail, userId)), ['seq-gap@1'], 'the platform\'s record on an account\'s trail');
    trail = await resetPlatformTrail();
    await handCut(trail, PLATFORM_PRUNED_METHOD_ID);
    assert.deepStrictEqual(fails(await verify(trail, PT)), [], 'the platform\'s record on its trail');
    trail = await resetPlatformTrail();
    await handCut(trail, ACCOUNT_PRUNED_METHOD_ID);
    assert.deepStrictEqual(fails(await verify(trail, PT)), ['seq-gap@1'], 'an account\'s record on the platform trail');
  });

  it('[AAPR12] a prune anchor signed for one account and stored on another\'s trail fails its signature', async () => {
    const a = await newTrail();
    const b = await newTrail();
    await write(b.trail, [0, 1, 2]);
    const { privateKey, keys } = keyPair();
    const checkpointer = new AuditCheckpointer({ privateKey });
    const row2 = (await b.trail.auditChainRows(1, 1))[0];
    await b.trail.writeCheckpoint(checkpointer.build(a.userId, row2.seq, row2.rowHash, 'prune', Date.now()));
    const t = await verify(b.trail, b.userId, { publicKeys: keys });
    assert.ok(fails(t).includes('checkpoint-bad-signature@2'), JSON.stringify(fails(t)));
  });

  it('[AAPR13] a cut by hand (records and chain rows removed, no anchor) is a seq-gap with and without keys, before and after a cut the retention refuses', async () => {
    const { userId, trail } = await newTrail();
    const ids = await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const { keys } = keyPair();
    const third = (await chainRowOf(trail, ids[2])).event;
    await trail.pruneThrough({ time: third.time, id: third.id }, 3);
    assert.deepStrictEqual(fails(await verify(trail, userId)), ['seq-gap@1']);
    assert.deepStrictEqual(fails(await verify(trail, userId, { publicKeys: keys })), ['seq-gap@1']);
    assert.strictEqual((await prune(trail, userId, 5.5, 20)).status, 'chain-failed');
    assert.deepStrictEqual(fails(await verify(trail, userId)), ['seq-gap@1']);
    assert.deepStrictEqual(fails(await verify(trail, userId, { publicKeys: keys })), ['seq-gap@1']);
  });

  it('[AAPR14] noAccountCuts: a cut account trail fails (unexpected-cut) and is walked from seq 1; without it, it passes; the platform trail is not concerned', async () => {
    const { userId, trail } = await newTrail();
    await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.strictEqual((await prune(trail, userId, 5.5, 20)).status, 'pruned');
    assert.deepStrictEqual(fails(await verify(trail, userId)), []);
    const t = await verify(trail, userId, { noAccountCuts: true });
    assert.deepStrictEqual(fails(t), ['unexpected-cut@6', 'seq-gap@1', 'checkpoint-mismatch@6']);
    assert.strictEqual(t.walkFrom, null);
    const pt = await resetPlatformTrail();
    await write(pt, [0, 1, 2, 3]);
    const out = await prunePlatformTrail({
      retentionDays: null,
      before: T0 + 1.5,
      trigger: 'cli',
      trail: pt,
      state: null,
      coreId: 'aapr',
      logger: SILENT,
      record: async (record) => { await pt.createEvent(row(T0 + 10, PLATFORM_PRUNED_METHOD_ID, { subject: { via: 'system' }, ...record })); return true; }
    });
    assert.strictEqual(out.status, 'pruned');
    assert.deepStrictEqual(fails(await verify(pt, PT, { noAccountCuts: true })), []);
  });

  it('[AAPR15] the server\'s record of a cut: written by the audit in the account\'s trail, chained, read back by the removal; the trail verifies', async () => {
    const config = await getConfig();
    const { userId, trail } = await newTrail();
    await write(trail, [0, 1, 2, 3, 4, 5]);
    const out = await prune(trail, userId, 2.5, 0, { record: (record) => recordAccountAuditPruned(userId, record, config) });
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 3]);
    const [written] = await records(trail);
    assert.deepStrictEqual([written.type, written.createdBy, written.streamIds, written.content.action, written.content.source],
      ['audit-log/account', 'system', ['action-' + ACCOUNT_PRUNED_METHOD_ID], ACCOUNT_PRUNED_METHOD_ID, { name: 'system' }]);
    assert.ok((await chainRowOf(trail, written.id)) != null, 'chained');
    const t = await verify(trail, userId);
    assert.deepStrictEqual(fails(t), []);
    assert.ok(warns(t).includes('unsigned-cut@3'), JSON.stringify(warns(t)));
  });

  it('[AAPR16] on the platform trail, a removal lists the ids of the records left only', async () => {
    const pt = await resetPlatformTrail();
    const gone = 'access-aapr17-gone-' + cuid();
    const kept = 'access-aapr17-kept-' + cuid();
    for (const [o, access] of [[0, gone], [1, kept], [5, kept]]) await pt.createEvent(row(T0 + o, 'events.get', undefined, [access, 'action-events.get']));
    const out = await prunePlatformTrail({
      retentionDays: null,
      before: T0 + 2,
      trigger: 'cli',
      trail: pt,
      state: null,
      coreId: 'aapr',
      logger: SILENT,
      record: async (record) => { await pt.createEvent(row(T0 + 10, PLATFORM_PRUNED_METHOD_ID, { subject: { via: 'system' }, ...record })); return true; }
    });
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 2]);
    const accesses = (await pt.getAllAccesses()).map((r) => r.term);
    assert.ok(accesses.includes(kept) && !accesses.includes(gone), JSON.stringify(accesses));
  });

  // Mutation caught: the check that the record of an anchored cut is in the chain dropped (trailRetention.ts).
  it('[AAPR23] the record of a cut written outside the audit chain: unrecorded, nothing removed, nothing signed nor stored', async () => {
    const { userId, trail } = await newTrail();
    await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const { privateKey } = keyPair();
    const out = await prune(trail, userId, 5.5, 20, {
      checkpointer: new AuditCheckpointer({ privateKey }),
      record: async (record) => {
        storage.useAuditChain(false);
        try {
          await trail.createEvent(row(T0 + 20, ACCOUNT_PRUNED_METHOD_ID, record, ['action-' + ACCOUNT_PRUNED_METHOD_ID]));
        } finally {
          storage.useAuditChain(true);
        }
        return true;
      }
    });
    assert.deepStrictEqual([out.status, out.removed], ['unrecorded', 0]);
    assert.strictEqual(await trail.countEvents(), 11, 'the ten records and the record outside the chain');
    const [written] = await records(trail);
    assert.ok(written != null && (await chainRowOf(trail, written.id)) == null, 'the record is outside the chain');
    assert.deepStrictEqual(await trail.auditCheckpoints(), [], 'no anchor stored, nothing signed');
    assert.deepStrictEqual(await chainSeqs(trail), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  // A restore compares a backup's claimed chain head with the trail kept on the core. Mutation caught: a row
  // missing at the claimed seq (cut by the retention) read as `differs`.
  it('[AAPR25] a backup\'s claimed head on a cut trail: at or below the cut, unknown; at a kept row, found with its hash, differs with another; above the head, differs', async () => {
    const { userId, trail } = await newTrail();
    await write(trail, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const before = await trail.auditChainRows(null, 1000);
    const hashAt = (seq) => before.find((r) => r.seq === seq).rowHash;
    const other = crypto.createHash('sha256').update('another head').digest('hex');
    const out = await prune(trail, userId, 5.5, 20);
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 6]);
    assert.strictEqual((await chainSeqs(trail))[0], 7, 'cut at seq 6');
    const state = (headSeq, headHash) => claimedHeadState(trail, { headSeq, headHash });
    assert.strictEqual(await state(3, hashAt(3)), 'unknown', 'below the cut');
    assert.strictEqual(await state(6, hashAt(6)), 'unknown', 'at the cut');
    assert.strictEqual(await state(6, other), 'unknown', 'at the cut, another hash: nothing to compare with');
    assert.strictEqual(await state(8, hashAt(8)), 'found', 'a kept row');
    assert.strictEqual(await state(8, other), 'differs', 'a kept row, another hash');
    const head = await trail.auditChainHead();
    assert.strictEqual(await state(head.seq + 1, other), 'differs', 'above the head');
    // No chain, or an engine that cannot tell.
    const { trail: empty } = await newTrail();
    assert.strictEqual(await claimedHeadState(empty, { headSeq: 1, headHash: other }), 'unknown', 'no chain');
    assert.strictEqual(await claimedHeadState({}, { headSeq: 1, headHash: other }), 'unknown', 'no chain reads');
  });

  // An overwrite restore of the account's audit during a visit, before the anchor of the cut is stored: right
  // before the record is written, or between the record and the anchor. Nothing of the new trail goes: on
  // PostgreSQL the anchor does not match the new chain (refused by writeCheckpoint), on SQLite the visit's handle
  // was closed by the restore. Mutation caught (PostgreSQL): the chain match dropped from writeCheckpoint.
  for (const pauseAt of ['record', 'anchor']) {
    it(`[AAPR24] the account's audit overwritten by a restore right before ${pauseAt === 'record' ? 'the record of the cut is written' : 'its anchor is stored'}: nothing of the new trail removed, it verifies`, async () => {
      const { userId } = await newTrail();
      const old = await storage.forUser(userId);
      await write(old, [0, 1, 2, 3, 4, 5]);
      await write(old, [99 * DAY]);
      // The backup: nine chained records, all older than the cut.
      const backup = await exportedRows([-100, -99, -98, -97, -96, -95, -94, -93, -92].map((d) => d * DAY));
      const backupIds = backup.map((e) => String(e.eventid ?? e.id));
      const { privateKey, keys } = keyPair();
      const file = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
      let restored = false;
      const restore = async () => {
        restored = true;
        await storage.deleteUser(userId);
        await (await storage.forUser(userId)).importAllEvents(backup);
      };
      const paused = new Proxy(old, {
        get (target, prop) {
          const f = target[prop];
          if (typeof f !== 'function') return f;
          return async (...a) => {
            if (pauseAt === 'anchor' && prop === 'writeCheckpoint' && !restored) await restore();
            return await f.apply(target, a);
          };
        }
      });
      const out = await prune(paused, userId, 10 * DAY, 99.5 * DAY, {
        batchSize: 2,
        maxBatches: 8,
        checkpointer: new AuditCheckpointer({ privateKey, anchor: new AuditAnchor({ file }) }),
        // As the server's writer: through the storage, whatever trail the id names now.
        record: async (record) => {
          if (pauseAt === 'record' && !restored) await restore();
          await (await storage.forUser(userId)).createEvent(row(T0 + 99.5 * DAY, ACCOUNT_PRUNED_METHOD_ID, record, ['action-' + ACCOUNT_PRUNED_METHOD_ID]));
          return true;
        }
      });
      assert.ok(restored, 'the visit reached the pause');
      assert.strictEqual(out.removed, 0);
      const expected = pauseAt === 'record' && isSqlite(old) ? 'unrecorded' : 'unanchored';
      assert.strictEqual(out.status, expected);
      const trail = await storage.forUser(userId);
      const left = (await trail.getEvents({ query: [] })).map((e) => e.id);
      assert.deepStrictEqual(backupIds.filter((id) => !left.includes(id)), [], 'every record of the restored trail kept');
      assert.deepStrictEqual(await trail.auditCheckpoints(), [], 'no anchor stored on the new trail');
      assert.deepStrictEqual(fails(await verify(trail, userId, { publicKeys: keys })), []);
      const keyless = await verify(trail, userId);
      assert.deepStrictEqual([fails(keyless), warns(keyless)], [[], []]);
    });
  }
});
