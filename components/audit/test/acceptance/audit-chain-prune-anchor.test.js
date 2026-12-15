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
 * [ACPA] The anchor of a platform trail prune: a checkpoint (reason `prune`)
 * over the cut, a seq ceiling below which no chained record is kept, signed
 * only after the range below it was verified, in the record of the removal,
 * stored before anything goes (no stored anchor, no removal), the head signed
 * right after the record when a key is configured; the verifier walks the
 * trail's chain from the latest one, keeps a cut made before the first anchor
 * as a gap for good, and with keys requires every earlier anchor the pruning
 * process could not verify to be signed by a key given.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prunePlatformTrail, PRUNED_METHOD_ID, _setAnchorLookupLimitTestOnly } = require('audit/src/platformTrailRetention.ts');
const { AuditCheckpointer, AuditAnchor } = require('audit/src/auditCheckpoints.ts');
const { verifyAuditTrail } = require('storages/interfaces/auditStorage/auditChainVerify.ts');
const { auditChainKeyId, checkpointSignatureValid, parseAnchorLine, rowHash, canonicalAuditRecord, auditChainPruneRefused } = require('storages/interfaces/auditStorage/auditChain.ts');

describe('[ACPA] audit chain: the anchor of a platform trail prune', function () {
  this.timeout(60_000);
  const PT = 'platform-trail';
  const DAY = 86400;
  let storage, trail, tmpDir;
  const T0 = Math.floor(Date.now() / 1000) - 100 * DAY;
  const SILENT = { info () {}, warn () {}, error () {} };

  before(async function () {
    await initTests();
    storage = audit.storage;
    if (storage == null || typeof storage.useAuditChain !== 'function') return this.skip();
    storage.useAuditChain(true);
    trail = await storage.forUser(PT);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acpa-'));
  });

  after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const isSqlite = () => typeof trail.db.prepare === 'function';

  /** Empties the platform trail (records, chain, head, checkpoints). */
  async function reset () {
    const db = trail.db;
    if (isSqlite()) {
      for (const table of ['events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) db.prepare(`DELETE FROM ${table}`).run();
    } else {
      for (const table of ['audit_events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) await db.query(`DELETE FROM ${table} WHERE user_id = $1`, [PT]);
    }
  }

  /** Deletes one record and its chain row, as whoever can write the store would. */
  async function deleteRecord (id) {
    if (isSqlite()) {
      trail.db.prepare('DELETE FROM audit_chain WHERE eventid = ?').run(id);
      trail.db.prepare('DELETE FROM events WHERE eventid = ?').run(id);
    } else {
      await trail.db.query('DELETE FROM audit_chain WHERE user_id = $1 AND eventid = $2', [PT, id]);
      await trail.db.query('DELETE FROM audit_events WHERE user_id = $1 AND eventid = $2', [PT, id]);
    }
  }

  /** Deletes a stored checkpoint. */
  async function deleteCheckpoint (seq, reason) {
    if (isSqlite()) trail.db.prepare('DELETE FROM audit_checkpoints WHERE seq = ? AND reason = ?').run(seq, reason);
    else await trail.db.query('DELETE FROM audit_checkpoints WHERE user_id = $1 AND seq = $2 AND reason = $3', [PT, seq, reason]);
  }

  /** Sets the hash of a chain row (and of the head when it names that seq). */
  async function setChainHash (seq, hash) {
    if (isSqlite()) {
      trail.db.prepare('UPDATE audit_chain SET row_hash = ? WHERE seq = ?').run(hash, seq);
      trail.db.prepare('UPDATE audit_chain_head SET row_hash = ? WHERE seq = ?').run(hash, seq);
    } else {
      await trail.db.query('UPDATE audit_chain SET row_hash = $2 WHERE user_id = $1 AND seq = $3', [PT, hash, seq]);
      await trail.db.query('UPDATE audit_chain_head SET row_hash = $2 WHERE user_id = $1 AND seq = $3', [PT, hash, seq]);
    }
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
      type: 'audit-log/pryv-api',
      content: { action, ...(record != null ? { record } : {}) }
    };
  }

  /** Writes chained records at these times (offsets from T0), in this order; returns their ids. */
  async function write (offsets) {
    const ids = [];
    for (const o of offsets) {
      const e = row(T0 + o);
      assert.ok((await trail.createEvent(e))?.seq != null, 'chained');
      ids.push(e.id);
    }
    return ids;
  }

  /** A removal by hand of the records older than T0 + `beforeOffset`, its record written at T0 + `recordOffset`. */
  async function prune (beforeOffset, recordOffset, extra = {}) {
    return await prunePlatformTrail({
      retentionDays: null,
      before: T0 + beforeOffset,
      trigger: 'cli',
      trail,
      state: null,
      coreId: 'acpa',
      logger: SILENT,
      record: async (record) => {
        await trail.createEvent(row(T0 + recordOffset, PRUNED_METHOD_ID, { subject: { via: 'system' }, ...record }));
        return true;
      },
      ...extra
    });
  }

  /** The record of the latest removal. */
  async function lastRecord () {
    const events = await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + PRUNED_METHOD_ID] }]] }], options: { sort: { time: -1 }, limit: 1 } });
    return events[0].content.record.result;
  }

  /** The chain row of a record. */
  async function chainRowOf (id) {
    return (await trail.auditChainRows(null, 1000)).find((x) => x.eventId === id);
  }

  /** The verifier on the trail as it is now (read through the engine's own surface). */
  async function verify (options = {}) {
    const reader = {
      sidecarTables: 'present',
      head: () => trail.auditChainHead(),
      chainRows: (afterSeq, limit) => trail.auditChainRows(afterSeq, limit),
      unchainedRows: (afterId, limit) => trail.auditUnchainedRows(afterId, limit),
      rowStats: async () => ({ count: await trail.countEvents(), minTime: null, maxTime: null }),
      checkpoints: () => trail.auditCheckpoints()
    };
    return await verifyAuditTrail(reader, PT, options);
  }
  const fails = (t) => t.findings.filter((f) => f.level === 'FAIL').map((f) => f.class + (f.seq != null ? '@' + f.seq : ''));
  const warns = (t) => t.findings.filter((f) => f.level === 'WARN').map((f) => f.class + (f.seq != null ? '@' + f.seq : ''));
  const chainSeqs = async () => (await trail.auditChainRows(null, 1000)).map((r) => r.seq);

  function keyPair () {
    const pair = crypto.generateKeyPairSync('ed25519');
    return { ...pair, keys: new Map([[auditChainKeyId(pair.publicKey), pair.publicKey]]) };
  }

  it('[ACPA1] a prune leaves its anchor at the cut, in its record and stored; the trail then verifies from it (hash-only: with the warning; signed: with the key, the head signed after the record)', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    let out = await prune(5.5, 20);
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 6]);
    let anchor = (await lastRecord()).anchor;
    assert.deepStrictEqual([anchor.seq, anchor.reason, anchor.from, anchor.keyId, anchor.signature, anchor.unverified], [6, 'prune', 'genesis', null, null, undefined]);
    assert.deepStrictEqual((await trail.auditCheckpoints()).map((c) => [c.seq, c.reason, c.rowHash]), [[6, 'prune', anchor.rowHash]], 'hash-only: no head checkpoint');
    let t = await verify();
    assert.deepStrictEqual([fails(t), warns(t)], [[], ['unsigned-cut@6']]);
    assert.deepStrictEqual(t.walkFrom, { from: 'prune-anchor', seq: 6 });

    // Signed, anchored to a file; the head (the record, seq 11) signed at once.
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const { privateKey, publicKey, keys } = keyPair();
    const file = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const anchorSink = new AuditAnchor({ file });
    out = await prune(5.5, 20, { checkpointer: new AuditCheckpointer({ privateKey, anchor: anchorSink }) });
    assert.strictEqual(out.status, 'pruned');
    anchor = (await lastRecord()).anchor;
    assert.ok(checkpointSignatureValid(PT, anchor, publicKey));
    assert.deepStrictEqual((await trail.auditCheckpoints()).map((c) => [c.seq, c.reason, c.keyId]), [[6, 'prune', anchor.keyId], [11, 'periodic', anchor.keyId]]);
    await anchorSink.flush();
    const anchors = fs.readFileSync(file, 'utf8').trim().split('\n').map(parseAnchorLine);
    assert.deepStrictEqual(anchors.map((a) => [a.userId, a.seq, a.reason]), [[PT, 6, 'prune'], [PT, 11, 'periodic']]);
    t = await verify({ publicKeys: keys, anchors });
    assert.deepStrictEqual([fails(t), warns(t)], [[], []], 'no unsigned tail: the head was signed after the record');

    // A later prune anchor forged without the key, the records under it deleted: with the key given, not a start, and the gap says why.
    const rows = await trail.auditChainRows(8, 1);
    await trail.writeCheckpoint({ seq: 9, rowHash: rows[0].rowHash, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null });
    const nine = rows[0].event;
    await trail.pruneThrough({ time: nine.time, id: nine.id }, 3);
    t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@7', 'checkpoint-mismatch@9'], 'the walk stays at the signed anchor');
    assert.match(t.findings.find((f) => f.class === 'seq-gap').hint, /prune anchor at seq 9 is not signed by a key given/);
    t = await verify();
    assert.deepStrictEqual(fails(t), ['seq-gap@1'], 'without the key: from the forged anchor, whose prune has no record in the chain');
  });

  it('[ACPA2] interleaved times: the cut stops below the first record that is not old enough, no chain row is kept at or below it, and a later prune goes on from there', async () => {
    await reset();
    // seq 2 is newer than seq 3 to 6.
    const ids = await write([0, 30, 1, 2, 3, 4, 40, 41]);
    let out = await prune(4.5, 50); // old enough: seq 1, 3, 4, 5, 6; the cut stops at seq 1
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 1]);
    let rec = await lastRecord();
    assert.deepStrictEqual([rec.anchor.seq, rec.anchor.from, rec.removed, rec.first.id, rec.last.id], [1, 'genesis', 1, ids[0], ids[0]]);
    assert.deepStrictEqual(await chainSeqs(), [2, 3, 4, 5, 6, 7, 8, 9], 'nothing chained at or below the cut');
    let t = await verify();
    assert.deepStrictEqual([fails(t), warns(t), t.straddlers], [[], ['unsigned-cut@1'], 0]);
    // Once seq 2 is old enough, the next cut goes up to seq 6 (seq 7 is not old enough).
    out = await prune(35, 60);
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 5]);
    rec = await lastRecord();
    assert.deepStrictEqual([rec.anchor.seq, rec.anchor.from, rec.first.id, rec.last.id], [6, 'prune-anchor', ids[2], ids[1]]);
    assert.deepStrictEqual(await chainSeqs(), [7, 8, 9, 10]);
    t = await verify();
    assert.deepStrictEqual([fails(t), warns(t), t.straddlers], [[], ['unsigned-cut@1', 'unsigned-cut@6'], 0]);
    // A tamper above the cut is found.
    const r = await chainRowOf(ids[6]);
    await trail.updateEvent(ids[6], { ...r.event, description: 'edited' });
    t = await verify();
    assert.deepStrictEqual(fails(t), ['row-mismatch@7']);
  });

  it('[ACPA3] two successive prunes, the second removing the record of the first: verified from the latest anchor, the earlier one below the cut', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await prune(5.5, 10.5); // cut at seq 6, its record seq 11
    await write([11, 12, 13, 14]); // seq 12 to 15
    const out = await prune(12.5, 16); // seq 7 to 10, the record of the first prune, 12, 13: cut at 13
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 7]);
    const anchor = (await lastRecord()).anchor;
    assert.deepStrictEqual([anchor.seq, anchor.from], [13, 'prune-anchor']);
    const t = await verify();
    assert.deepStrictEqual([fails(t), warns(t)], [[], ['unsigned-cut@6', 'unsigned-cut@13']]);
    assert.deepStrictEqual([t.walkFrom.seq, t.checkpoints.belowCut], [13, 1]);
  });

  it('[ACPA4] no stored anchor, no removal: the anchor not stored leaves every record (its record written)', async () => {
    await reset();
    await write([0, 1, 2, 3]);
    const failing = Object.create(trail);
    failing.writeCheckpoint = async () => { throw new Error('checkpoints table unavailable'); };
    const out = await prune(2.5, 10, { trail: failing });
    assert.deepStrictEqual([out.status, out.removed], ['unanchored', 0]);
    assert.strictEqual(await trail.countEvents(), 5, 'the four records and the record of the attempt');
    assert.deepStrictEqual(await trail.auditCheckpoints(), []);
  });

  it('[ACPA5] a cut made before the first anchor (a prune of a release without it) stays a seq-gap for good, whatever anchors come after', async () => {
    await reset();
    const ids = await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const third = (await trail.auditChainRows(2, 1))[0].event;
    assert.strictEqual(third.id, ids[2]);
    assert.strictEqual((await trail.pruneThrough({ time: third.time, id: third.id }, 3)).removed, 3);
    let t = await verify();
    assert.deepStrictEqual(fails(t), ['seq-gap@1']);
    await prune(5.5, 10.5); // cut at seq 6
    assert.strictEqual((await lastRecord()).anchor.from, 'gap');
    t = await verify();
    assert.deepStrictEqual(fails(t), ['seq-gap@1']);
    assert.match(t.findings.find((f) => f.class === 'seq-gap').message, /before the first prune anchor/);
    await write([11, 12]);
    await prune(11.5, 20); // removes the record of the previous prune too
    assert.strictEqual((await lastRecord()).anchor.from, 'gap');
    t = await verify();
    assert.deepStrictEqual(fails(t), ['seq-gap@1'], 'still');
  });

  it('[ACPA6] a range that fails its check is never signed nor removed: records whose time was set old by hand, or edited', async () => {
    const { privateKey } = keyPair();
    // (a) Whoever writes the store sets old times on the records up to seq 5.
    await reset();
    let ids = await write([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    for (let i = 0; i < 5; i++) {
      const r = await chainRowOf(ids[i]);
      await trail.updateEvent(ids[i], { ...r.event, time: T0 + i });
    }
    let refused = { total: auditChainPruneRefused.total, mismatch: auditChainPruneRefused.byReason['row-mismatch'] ?? 0 };
    let out = await prune(5.5, 40, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'row-mismatch', seq: 1 }]);
    assert.strictEqual(await trail.countEvents(), 10, 'every record kept, no record of a removal written');
    assert.deepStrictEqual(await trail.auditCheckpoints(), [], 'nothing signed');
    assert.deepStrictEqual([auditChainPruneRefused.total - refused.total, auditChainPruneRefused.byReason['row-mismatch'] - refused.mismatch], [1, 1],
      'the refused prune is counted once, with the class of its first failure');
    // (b) A record inside the range edited.
    await reset();
    ids = await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const r = await chainRowOf(ids[2]);
    await trail.updateEvent(ids[2], { ...r.event, description: 'edited' });
    refused = { total: auditChainPruneRefused.total };
    out = await prune(5.5, 40, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'row-mismatch', seq: 3 }]);
    assert.strictEqual(await trail.countEvents(), 10);
    assert.deepStrictEqual(await trail.auditCheckpoints(), []);
    assert.strictEqual(auditChainPruneRefused.total - refused.total, 1);
  });

  it('[ACPA7] one backdated record appended at the head waits above the cut; every other record stays linked, and a deletion among them is found with the key', async () => {
    await reset();
    const ids = await write([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    // Appended at the head, with a time older than the retention: no key is needed for that.
    const back = row(T0 - 500 * DAY);
    await trail.createEvent(back);
    const { privateKey, keys } = keyPair();
    const out = await prune(5.5, 40, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed], ['nothing', 0]);
    assert.ok((await chainRowOf(back.id)) != null, 'the backdated record is kept, chained');
    assert.deepStrictEqual((await trail.auditCheckpoints()).filter((c) => c.reason === 'prune'), [], 'no cut signed');
    await deleteRecord(ids[4]);
    const t = await verify({ publicKeys: keys });
    assert.ok(fails(t).includes('seq-gap@5'), JSON.stringify(fails(t)));
  });

  it('[ACPA8] a forged unsigned prune anchor and a record vouching for it are not laundered by the next signed prune: the trail stays FAIL with the key', async () => {
    await reset();
    const ids = await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 20, 21, 22, 23, 24]);
    const h4 = (await chainRowOf(ids[3])).rowHash;
    // Whoever writes the store: an unsigned prune row at seq 4, the records up to it deleted, a record claiming that prune.
    const forged = { seq: 4, rowHash: h4, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null };
    await trail.writeCheckpoint(forged);
    assert.strictEqual((await trail.pruneThrough({ time: T0 + 3, id: ids[3] }, 4)).removed, 4);
    await trail.createEvent(row(T0 + 25, PRUNED_METHOD_ID, { subject: { via: 'system' }, result: { anchor: { ...forged, from: 'genesis' } } }));
    const { privateKey, keys } = keyPair();
    let t = await verify({ publicKeys: keys });
    assert.ok(fails(t).includes('seq-gap@1'), 'before the next prune: ' + JSON.stringify(fails(t)));
    const out = await prune(9.5, 30, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 6]);
    const anchor = (await lastRecord()).anchor;
    assert.deepStrictEqual([anchor.seq, anchor.from, anchor.unverified], [10, 'prune-anchor', [{ seq: 4, keyId: null }]]);
    t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@4'], 'rests on an anchor no key given vouches for');
    // The forged row removed afterwards: still a failure.
    await deleteCheckpoint(4, 'prune');
    t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@4']);
    // Without keys: a warning only.
    t = await verify();
    assert.deepStrictEqual(fails(t), []);
    assert.ok(warns(t).includes('unsigned-cut@4'), JSON.stringify(warns(t)));
  });

  it('[ACPA9] a key rotation: the earlier anchor signed by the old key is listed; both public keys given pass, the new one alone fails', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const k1 = keyPair();
    const k2 = keyPair();
    await prune(5.5, 10.5, { checkpointer: new AuditCheckpointer({ privateKey: k1.privateKey }) }); // cut at 6, record seq 11
    await write([11, 12, 13]); // seq 12 to 14
    const out = await prune(12.5, 20, { checkpointer: new AuditCheckpointer({ privateKey: k2.privateKey }) }); // cut at 13
    assert.strictEqual(out.status, 'pruned');
    const anchor = (await lastRecord()).anchor;
    assert.deepStrictEqual([anchor.seq, anchor.from, anchor.unverified], [13, 'prune-anchor', [{ seq: 6, keyId: auditChainKeyId(k1.publicKey) }]]);
    let t = await verify({ publicKeys: new Map([...k1.keys, ...k2.keys]) });
    assert.deepStrictEqual([fails(t), warns(t)], [[], []]);
    t = await verify({ publicKeys: k2.keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@6']);
  });

  it('[ACPA10] signing turned on after hash-only prunes: the unsigned anchor is listed; with the key the trail fails, without it warns', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await prune(5.5, 10.5); // hash-only: cut at 6
    await write([11, 12, 13]);
    const { privateKey, keys } = keyPair();
    await prune(12.5, 20, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual((await lastRecord()).anchor.unverified, [{ seq: 6, keyId: null }]);
    let t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@6']);
    t = await verify();
    assert.deepStrictEqual(fails(t), []);
    assert.ok(warns(t).includes('unsigned-cut@6'), JSON.stringify(warns(t)));
  });

  it('[ACPA11] the record of a prune rewritten with the chain recomputed is found against the head signed after it, by the verifier and by the next prune', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const { privateKey, keys } = keyPair();
    const checkpointer = new AuditCheckpointer({ privateKey });
    await prune(5.5, 10.5, { checkpointer }); // cut at 6, the record at seq 11, the head signed at 11
    // Its anchor's `from` rewritten, the record's hash recomputed (the tail has no other row).
    const rec = (await trail.auditChainRows(10, 1))[0];
    assert.strictEqual(rec.seq, 11);
    const edited = JSON.parse(JSON.stringify(rec.event));
    edited.content.record.result.anchor.unverified = [];
    edited.content.record.result.anchor.from = 'genesis';
    edited.description = 'rewritten';
    await trail.updateEvent(rec.eventId, edited);
    const readBack = (await trail.auditChainRows(10, 1))[0];
    await setChainHash(11, rowHash(11, readBack.origin, readBack.prevHash, canonicalAuditRecord(readBack.event)));
    let t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['checkpoint-mismatch@11']);
    await write([11, 12]);
    const out = await prune(11.5, 20, { checkpointer });
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure?.reason], ['chain-failed', 0, 'checkpoint-mismatch']);
    t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['checkpoint-mismatch@11'], 'nothing changed by the refused prune');
  });

  it('[ACPA12] signing: the head checkpoint after the record is a condition of the removal; the next pass reuses the anchor', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const { privateKey, keys } = keyPair();
    const checkpointer = new AuditCheckpointer({ privateKey });
    const failing = Object.create(trail);
    failing.writeCheckpoint = async (cp) => {
      if (cp.reason === 'periodic') throw new Error('head not signed');
      return await trail.writeCheckpoint(cp);
    };
    let out = await prune(5.5, 10.5, { trail: failing, checkpointer });
    assert.deepStrictEqual([out.status, out.removed], ['unanchored', 0]);
    assert.strictEqual(await trail.countEvents(), 11);
    out = await prune(5.5, 11, { checkpointer });
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 6]);
    assert.strictEqual((await lastRecord()).anchor.seq, 6, 'the stored anchor reused');
    const t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), []);
  });

  it('[ACPA13] the platform trail refuses an import', async () => {
    await assert.rejects(() => trail.importAllEvents([]), /never imported/);
  });

  it('[ACPA14] an anchor line below the cut whose stored checkpoint was deleted is an anchor mismatch', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const { privateKey, keys } = keyPair();
    const file = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const sink = new AuditAnchor({ file });
    const checkpointer = new AuditCheckpointer({ privateKey, anchor: sink });
    await prune(5.5, 10.5, { checkpointer }); // cut at 6
    await write([11, 12, 13]);
    await prune(12.5, 20, { checkpointer }); // cut at 13
    await sink.flush();
    const anchors = fs.readFileSync(file, 'utf8').trim().split('\n').map(parseAnchorLine);
    let t = await verify({ publicKeys: keys, anchors });
    assert.deepStrictEqual(fails(t), []);
    await deleteCheckpoint(6, 'prune');
    t = await verify({ publicKeys: keys, anchors });
    assert.deepStrictEqual(fails(t), ['anchor-mismatch@6']);
  });

  it('[ACPA16] a record planted before the pass with the seq and row hash of the next cut does not stand for its record: the trail stays FAIL with the key, after this prune and the next', async () => {
    await reset();
    const ids = await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 20, 21, 22, 23, 24]);
    const h4 = (await chainRowOf(ids[3])).rowHash;
    const h10 = (await chainRowOf(ids[9])).rowHash;
    const forged = { seq: 4, rowHash: h4, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null };
    await trail.writeCheckpoint(forged);
    assert.strictEqual((await trail.pruneThrough({ time: T0 + 3, id: ids[3] }, 4)).removed, 4);
    await trail.createEvent(row(T0 + 25, PRUNED_METHOD_ID, { subject: { via: 'system' }, result: { anchor: { ...forged, from: 'genesis' } } }));
    // The next cut (seq 10) can be computed from the times, its row hash read: a record for it planted ahead.
    await trail.createEvent(row(T0 + 26, PRUNED_METHOD_ID, { subject: { via: 'system' }, result: { anchor: { seq: 10, rowHash: h10, from: 'genesis' } } }));
    const { privateKey, keys } = keyPair();
    const checkpointer = new AuditCheckpointer({ privateKey });
    assert.strictEqual((await prune(9.5, 30, { checkpointer })).status, 'pruned');
    const anchor = (await lastRecord()).anchor;
    assert.deepStrictEqual([anchor.seq, anchor.unverified], [10, [{ seq: 4, keyId: null }]]);
    let t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@4'], 'the planted record is not the record of the cut');
    assert.strictEqual((await prune(22.5, 40, { checkpointer })).status, 'pruned');
    assert.deepStrictEqual((await lastRecord()).anchor.unverified, [{ seq: 4, keyId: null }], 'inherited from the true record');
    t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@4'], 'after the next prune too');
  });

  it('[ACPA17] the record of the previous anchor pushed out of a full lookup window: nothing vouches (from: gap), never a copy read instead', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await prune(5.5, 10.5); // hash-only: cut at 6
    await write([11, 12, 13]); // seq 12 to 14
    const { privateKey, keys } = keyPair();
    const checkpointer = new AuditCheckpointer({ privateKey });
    await prune(12.5, 20, { checkpointer }); // cut at 13, its record lists the unsigned anchor at 6
    const trueAnchor = (await lastRecord()).anchor;
    assert.deepStrictEqual(trueAnchor.unverified, [{ seq: 6, keyId: null }]);
    // A copy of it without the list (its signature copied), and later-dated forged records of removals.
    const { unverified, ...copy } = trueAnchor;
    await trail.createEvent(row(T0 + 50, PRUNED_METHOD_ID, { subject: { via: 'system' }, result: { anchor: copy } }));
    for (const o of [40, 45]) await trail.createEvent(row(T0 + o, PRUNED_METHOD_ID, { subject: { via: 'system' }, result: { anchor: null } }));
    const previous = _setAnchorLookupLimitTestOnly(3);
    try {
      assert.strictEqual((await prune(13.5, 60, { checkpointer })).status, 'pruned');
    } finally {
      _setAnchorLookupLimitTestOnly(previous);
    }
    const anchor = (await lastRecord()).anchor;
    assert.deepStrictEqual([anchor.seq, anchor.from], [14, 'gap']);
    const t = await verify({ publicKeys: keys });
    assert.ok(fails(t).includes('seq-gap@1'), JSON.stringify(fails(t)));
  });

  it('[ACPA18] signing, no head to sign after the record: nothing removed', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const { privateKey } = keyPair();
    const headless = Object.create(trail);
    headless.auditChainHead = async () => null;
    const out = await prune(5.5, 10.5, { trail: headless, checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed], ['unanchored', 0]);
    assert.strictEqual(await trail.countEvents(), 11);
  });

  it('[ACPA19] the record of an anchored removal written outside the audit chain: nothing removed, no anchor stored', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const out = await prune(5.5, 10.5, {
      record: async (record) => {
        storage.useAuditChain(false);
        try {
          await trail.createEvent(row(T0 + 10.5, PRUNED_METHOD_ID, { subject: { via: 'system' }, ...record }));
        } finally {
          storage.useAuditChain(true);
        }
        return true;
      }
    });
    assert.deepStrictEqual([out.status, out.removed], ['unrecorded', 0]);
    assert.strictEqual(await trail.countEvents(), 11);
    assert.deepStrictEqual(await trail.auditCheckpoints(), []);
  });

  it('[ACPA20] records left at or below the previous prune anchor are checked before they go: an edited one refuses the prune, nothing removed', async () => {
    await reset();
    const ids = await write([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    // Whoever writes the store: the times of seqs 1 to 6 set old, an unsigned prune row planted at seq 8 (its real hash) and a record claiming it.
    for (let i = 0; i < 6; i++) {
      const r = await chainRowOf(ids[i]);
      await trail.updateEvent(ids[i], { ...r.event, time: T0 + i });
    }
    const forged = { seq: 8, rowHash: (await chainRowOf(ids[7])).rowHash, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null };
    await trail.writeCheckpoint(forged);
    await trail.createEvent(row(T0 + 30, PRUNED_METHOD_ID, { subject: { via: 'system' }, result: { anchor: { ...forged, from: 'genesis' } } }));
    const { privateKey } = keyPair();
    const refused = auditChainPruneRefused.total;
    const out = await prune(6.5, 40, { checkpointer: new AuditCheckpointer({ privateKey }) });
    assert.deepStrictEqual([out.status, out.removed, out.chainFailure], ['chain-failed', 0, { reason: 'row-mismatch', seq: 1 }]);
    assert.strictEqual(await trail.countEvents(), 11, 'every record kept, no record of a removal written');
    assert.deepStrictEqual((await trail.auditCheckpoints()).map((c) => [c.seq, c.reason]), [[8, 'prune']], 'nothing signed');
    assert.strictEqual(auditChainPruneRefused.total - refused, 1);
    // Rows left at or below the anchor that hold (the rest of a removal stopped before its end) still go.
    await reset();
    const kept = await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await trail.writeCheckpoint({ seq: 4, rowHash: (await chainRowOf(kept[3])).rowHash, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null });
    const again = await prune(5.5, 40);
    assert.deepStrictEqual([again.status, again.removed], ['pruned', 6]);
  });

  it('[ACPA21] records of removals dated in the future do not hide the record a pass writes: it is found in the chain; a full lookup window ends from: gap', async () => {
    await reset();
    await write([0, 1, 2, 3, 40]);
    const future = Math.floor(Date.now() / 1000) + DAY;
    for (let i = 0; i < 20; i++) await trail.createEvent(row(future + i, PRUNED_METHOD_ID, { subject: { via: 'system' }, result: { anchor: null } }));
    let out = await prune(3.5, 50);
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 4]);
    const ours = async () => (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + PRUNED_METHOD_ID] }]] }], options: { limit: 1000 } }))
      .filter((e) => e.content.record.result?.trigger === 'cli');
    let records = await ours();
    assert.strictEqual(records.length, 1, 'one record, of the removal done');
    assert.deepStrictEqual([records[0].content.record.result.removed, records[0].content.record.result.anchor.from], [4, 'genesis']);
    // The lookup of the previous anchor's record full of them: the next removal goes on, vouching for nothing below (from: gap).
    await write([41]);
    const previous = _setAnchorLookupLimitTestOnly(3);
    try {
      out = await prune(41.5, 60);
    } finally {
      _setAnchorLookupLimitTestOnly(previous);
    }
    // seq 5 goes; seq 27 (offset 41) waits above the cut, chained after the future-dated records (seq 6 to 25).
    assert.deepStrictEqual([out.status, out.removed, out.waiting], ['pruned', 1, { count: 1, stopSeq: 6, gone: false }]);
    records = await ours();
    assert.strictEqual(records.length, 2);
    assert.deepStrictEqual(records.map((e) => e.content.record.result.anchor.from).sort(), ['gap', 'genesis']);
  });

  it('[ACPA15] two processes due on one trail each sign their own seq: both stored, no error', async () => {
    await reset();
    const { privateKey } = keyPair();
    const a = new AuditCheckpointer({ privateKey, everyRows: 1 });
    const b = new AuditCheckpointer({ privateKey, everyRows: 1 });
    const p1 = await trail.createEvent(row(T0 + 1));
    const p2 = await trail.createEvent(row(T0 + 2));
    const [c1, c2] = await Promise.all([a.afterWrite(trail, PT, p1), b.afterWrite(trail, PT, p2)]);
    assert.ok(c1 != null && c2 != null);
    assert.deepStrictEqual((await trail.auditCheckpoints()).map((c) => [c.seq, c.reason]), [[1, 'periodic'], [2, 'periodic']]);
  });
});
