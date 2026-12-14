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
 * over the cut, in the record of the removal, stored before anything goes
 * (no stored anchor, no removal); the verifier walks the trail's chain from
 * the latest one, checks the records kept below it against their own hash,
 * and keeps a cut made before the first anchor as a gap for good.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prunePlatformTrail, PRUNED_METHOD_ID } = require('audit/src/platformTrailRetention.ts');
const { AuditCheckpointer, AuditAnchor } = require('audit/src/auditCheckpoints.ts');
const { verifyAuditTrail } = require('storages/interfaces/auditStorage/auditChainVerify.ts');
const { auditChainKeyId, checkpointSignatureValid, parseAnchorLine } = require('storages/interfaces/auditStorage/auditChain.ts');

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

  /** Empties the platform trail (records, chain, head, checkpoints). */
  async function reset () {
    const db = trail.db;
    if (typeof db.prepare === 'function') {
      for (const table of ['events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) db.prepare(`DELETE FROM ${table}`).run();
    } else {
      for (const table of ['audit_events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) await db.query(`DELETE FROM ${table} WHERE user_id = $1`, [PT]);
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

  it('[ACPA1] a prune leaves its anchor at the cut, in its record and stored; the trail then verifies from it (hash-only: with the warning; signed: with the key)', async () => {
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    let out = await prune(5.5, 20);
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 6]);
    let anchor = (await lastRecord()).anchor;
    assert.deepStrictEqual([anchor.seq, anchor.reason, anchor.from, anchor.keyId, anchor.signature], [6, 'prune', 'genesis', null, null]);
    assert.deepStrictEqual((await trail.auditCheckpoints()).map((c) => [c.seq, c.reason, c.rowHash]), [[6, 'prune', anchor.rowHash]]);
    let t = await verify();
    assert.deepStrictEqual([fails(t), warns(t)], [[], ['unsigned-cut@6']]);
    assert.deepStrictEqual(t.walkFrom, { from: 'prune-anchor', seq: 6 });

    // Signed, anchored to a file.
    await reset();
    await write([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const pair = crypto.generateKeyPairSync('ed25519');
    const keys = new Map([[auditChainKeyId(pair.publicKey), pair.publicKey]]);
    const file = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const anchorSink = new AuditAnchor({ file });
    out = await prune(5.5, 20, { checkpointer: new AuditCheckpointer({ privateKey: pair.privateKey, anchor: anchorSink }) });
    assert.strictEqual(out.status, 'pruned');
    anchor = (await lastRecord()).anchor;
    assert.ok(checkpointSignatureValid(PT, anchor, pair.publicKey));
    await anchorSink.flush();
    const anchors = fs.readFileSync(file, 'utf8').trim().split('\n').map(parseAnchorLine);
    assert.deepStrictEqual(anchors.map((a) => [a.userId, a.seq, a.reason]), [[PT, 6, 'prune']]);
    t = await verify({ publicKeys: keys, anchors });
    assert.deepStrictEqual([fails(t), warns(t)], [[], ['tail-unsigned@7']]);

    // A later prune anchor forged without the key, the records under it deleted: with the key given, not a start.
    const rows = await trail.auditChainRows(8, 1);
    await trail.writeCheckpoint({ seq: 9, rowHash: rows[0].rowHash, timeMs: Date.now(), reason: 'prune', keyId: null, signature: null });
    const nine = rows[0].event;
    await trail.pruneThrough({ time: nine.time, id: nine.id }, 3);
    t = await verify({ publicKeys: keys });
    assert.deepStrictEqual(fails(t), ['seq-gap@7', 'checkpoint-mismatch@9'], 'the walk stays at the signed anchor');
    t = await verify();
    assert.deepStrictEqual(fails(t), ['seq-gap@1'], 'without the key: from the forged anchor, whose prune has no record in the chain');
  });

  it('[ACPA2] records kept below the cut are checked against their own hash; a tamper below and above the cut is found; a prune of such records only reuses the anchor', async () => {
    await reset();
    // seq 2 is newer than seq 3 to 6: kept below the cut (seq 6).
    const ids = await write([0, 30, 1, 2, 3, 4, 40, 41]);
    assert.strictEqual((await prune(4.5, 50)).removed, 5);
    let t = await verify();
    assert.deepStrictEqual([fails(t), t.straddlers], [[], 1]);
    const edit = async (id, i) => {
      const r = (await trail.auditChainRows(null, 100)).find((x) => x.eventId === id);
      await trail.updateEvent(id, { ...r.event, description: 'edited ' + i });
    };
    await edit(ids[1], 1);
    t = await verify();
    assert.deepStrictEqual(fails(t), ['row-mismatch@2'], 'below the cut');
    await edit(ids[7], 2);
    t = await verify();
    assert.deepStrictEqual(fails(t), ['row-mismatch@2', 'row-mismatch@8'], 'and above it');

    // Only a record kept below the cut is older than the next cut: the anchor in place stands for it.
    await reset();
    await write([0, 30, 1, 2, 3, 4, 40, 41]);
    await prune(4.5, 50);
    const before = await trail.auditCheckpoints();
    const out = await prune(35, 60);
    assert.deepStrictEqual([out.status, out.removed], ['pruned', 1]);
    assert.deepStrictEqual(await trail.auditCheckpoints(), before, 'no new anchor');
    assert.deepStrictEqual([(await lastRecord()).anchor.seq, (await lastRecord()).anchor.from], [6, 'genesis']);
    t = await verify();
    assert.deepStrictEqual([fails(t), t.straddlers], [[], 0]);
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
});
