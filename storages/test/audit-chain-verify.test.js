/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The offline verifier of the audit chain on trails held in memory (no
 * engine): the reference vectors of `chain_v1` verify, each check reports its
 * class at its position, the report and its exit code.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { rowHash, canonicalAuditRecord, genesisHash, restartHash, signCheckpoint, auditChainKeyId, anchorLineOf, parseAnchorLine } from '../interfaces/auditStorage/auditChain.ts';
import { verifyAuditTrail, verifyAuditStore, verifyExitCode, formatAuditChainReport, AuditStoreUnreadableError, RESTORE_RANGES_MAX } from '../interfaces/auditStorage/auditChainVerify.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'audit-chain-golden-vectors.json'), 'utf8'));

function decode (v) {
  if (Array.isArray(v)) return v.map(decode);
  if (v !== null && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '$js') return v.$js === '-0' ? -0 : undefined;
    return Object.fromEntries(keys.map((k) => [k, decode(v[k])]));
  }
  return v;
}

/** What an engine reads back: absent for null / undefined, `trashed` only when true. */
function readBack (event) {
  const out = {};
  for (const [k, v] of Object.entries(event)) {
    if (v === undefined || v === null) continue;
    if (k === 'trashed' && v !== true) continue;
    out[k] = v;
  }
  return out;
}

/** A trail in memory, as a reader of a store opened read-only gives it. */
function memoryReader ({ head, chain = [], outside = [], sidecarTables = 'present', checkpoints = [] }) {
  const all = [...chain.filter((r) => r.event != null).map((r) => r.event), ...outside];
  const times = all.map((e) => e.time).filter((t) => typeof t === 'number');
  return {
    sidecarTables,
    head: async () => head ?? null,
    checkpoints: async () => [...checkpoints].sort((a, b) => a.seq - b.seq || (a.reason < b.reason ? -1 : 1)),
    chainRows: async (afterSeq, limit) => chain.filter((r) => afterSeq == null || r.seq > afterSeq).sort((a, b) => a.seq - b.seq).slice(0, limit),
    unchainedRows: async (afterId, limit) => [...outside].sort((a, b) => a.id < b.id ? -1 : 1).filter((e) => afterId == null || e.id > afterId).slice(0, limit),
    rowStats: async () => ({ count: all.length, minTime: times.length ? Math.min(...times) : null, maxTime: times.length ? Math.max(...times) : null })
  };
}

const USER = 'ckverifyuser000000000000001';
const STARTED_MS = 1765000000500;

/** A well-formed chain of `n` records (times from 1765000001), its head, `pre` records before it. */
function buildTrail (n, { pre = 0 } = {}) {
  const chain = [];
  let prev = genesisHash(USER, pre, STARTED_MS);
  for (let seq = 1; seq <= n; seq++) {
    const time = 1765000000 + seq;
    const event = readBack({ id: 'cev' + String(seq).padStart(4, '0'), streamIds: ['access-x', 'action-events.get'], time, endTime: time, type: 'audit-log/pryv-api', content: { action: 'events.get', n: seq }, created: time, createdBy: 'system', modified: time, modifiedBy: 'system' });
    const hash = rowHash(seq, 'live', prev, canonicalAuditRecord(event));
    chain.push({ seq, eventId: event.id, origin: 'live', prevHash: prev, rowHash: hash, chainVersion: 1, event });
    prev = hash;
  }
  const outside = Array.from({ length: pre }, (_, i) => ({ id: 'aaold' + i, time: 1764000000 + i, type: 'audit-log/pryv-api' }));
  const head = { seq: n, rowHash: prev, preChainCount: pre, startedMs: STARTED_MS, lastCheckpointSeq: null, lastCheckpointMs: null, updatedMs: STARTED_MS };
  return { head, chain, outside };
}

/** Recompute the hash of `seq` and of the rows after it (what someone who can recompute the chain would do), the head too. */
function rechain (trail, fromSeq) {
  let prev = fromSeq === 1 ? trail.chain[0].prevHash : trail.chain.find((r) => r.seq === fromSeq - 1).rowHash;
  for (const r of trail.chain.filter((x) => x.seq >= fromSeq)) {
    r.prevHash = r.origin === 'restart' ? r.prevHash : prev;
    r.rowHash = rowHash(r.seq, r.origin, r.prevHash, canonicalAuditRecord(r.event));
    prev = r.rowHash;
  }
  trail.head.rowHash = prev;
}

const classes = (report, level = 'FAIL') => report.findings.filter((f) => f.level === level).map((f) => f.class + (f.seq != null ? '@' + f.seq : ''));

describe('[ACVU] audit chain verifier (trails in memory)', () => {
  it('[ACVU1] the reference chain C (2 rows before it, genesis G02, a restart marker at seq 4) verifies: only the restart is reported', async () => {
    const c = V.chain;
    const g = V.genesis.find((x) => x.hash === c.genesis);
    const chain = c.rows.map((r) => ({ seq: r.seq, eventId: decode(r.input).id, origin: r.origin, prevHash: r.prevHash, rowHash: r.rowHash, chainVersion: 1, event: readBack(decode(r.input)) }));
    const last = chain[chain.length - 1];
    const head = { seq: last.seq, rowHash: last.rowHash, preChainCount: g.preChainCount, startedMs: g.startedMs, lastCheckpointSeq: null, lastCheckpointMs: null, updatedMs: g.startedMs };
    const outside = [{ id: 'ckgoldenold0000000000001', time: 1764999990 }, { id: 'ckgoldenold0000000000002', time: 1764999995 }];
    const report = await verifyAuditTrail(memoryReader({ head, chain, outside }), c.userId);
    assert.deepStrictEqual(classes(report), ['restart@4']);
    assert.deepStrictEqual(classes(report, 'WARN'), []);
    assert.strictEqual(report.rowsBeforeChain, 2);
    assert.deepStrictEqual(report.chainStart, { known: true, preChainCount: 2, startedMs: g.startedMs });
    assert.strictEqual(last.prevHash, restartHash(c.userId, 4));
  });

  it('[ACVU2] every reference row vector at seq 1 on genesis G01 verifies as a one-row trail', async () => {
    const g = V.genesis.find((x) => x.id.startsWith('G01'));
    let n = 0;
    for (const v of V.rows) {
      if (v.seq !== 1 || v.origin !== 'live' || v.prevHash !== g.hash) continue;
      const event = readBack(decode(v.input));
      const chain = [{ seq: 1, eventId: event.id, origin: 'live', prevHash: v.prevHash, rowHash: v.rowHash, chainVersion: 1, event }];
      const head = { seq: 1, rowHash: v.rowHash, preChainCount: g.preChainCount, startedMs: g.startedMs, lastCheckpointSeq: null, lastCheckpointMs: null, updatedMs: g.startedMs };
      const report = await verifyAuditTrail(memoryReader({ head, chain }), g.userId);
      assert.strictEqual(report.status, 'pass', v.id + ': ' + JSON.stringify(report.findings));
      n++;
    }
    assert.ok(n >= 10, 'vectors verified: ' + n);
  });

  it('[ACVU3] an untouched trail passes; the reading is paged', async () => {
    const t = buildTrail(7, { pre: 3 });
    for (const pageSize of [1, 2, 1000]) {
      const report = await verifyAuditTrail(memoryReader(t), USER, { pageSize });
      assert.strictEqual(report.status, 'pass', JSON.stringify(report.findings));
      assert.strictEqual(report.chainRows, 7);
      assert.strictEqual(report.rowsBeforeChain, 3);
    }
  });

  it('[ACVU4] each check at its position: row, link, gap, missing record, genesis, head', async () => {
    let t = buildTrail(5);
    t.chain[2].event.content = { action: 'tampered' };
    assert.deepStrictEqual(classes(await verifyAuditTrail(memoryReader(t), USER)), ['row-mismatch@3']);

    t = buildTrail(5);
    t.chain[2].event.content = { action: 'tampered' };
    rechain(t, 3);
    t.chain[3].prevHash = buildTrail(5).chain[3].prevHash; // seq 4 still links to the old hash of seq 3
    t.chain[3].rowHash = rowHash(4, 'live', t.chain[3].prevHash, canonicalAuditRecord(t.chain[3].event));
    t.chain[4].prevHash = t.chain[3].rowHash;
    t.chain[4].rowHash = rowHash(5, 'live', t.chain[4].prevHash, canonicalAuditRecord(t.chain[4].event));
    t.head.rowHash = t.chain[4].rowHash;
    assert.deepStrictEqual(classes(await verifyAuditTrail(memoryReader(t), USER)), ['link-broken@4']);

    t = buildTrail(5);
    t.chain.splice(2, 1);
    assert.deepStrictEqual(classes(await verifyAuditTrail(memoryReader(t), USER)), ['seq-gap@3']);

    t = buildTrail(5);
    t.chain[2].event = null;
    assert.deepStrictEqual(classes(await verifyAuditTrail(memoryReader(t), USER)), ['row-missing@3']);

    t = buildTrail(5);
    assert.deepStrictEqual(classes(await verifyAuditTrail(memoryReader(t), 'another-user-id')), ['genesis-mismatch@1']);

    t = buildTrail(5);
    t.head.seq = 6;
    assert.deepStrictEqual(classes(await verifyAuditTrail(memoryReader(t), USER)), ['head-mismatch@6']);
    t = buildTrail(5);
    t.chain.pop(); // the last record and its chain row gone
    assert.deepStrictEqual(classes(await verifyAuditTrail(memoryReader(t), USER)), ['head-mismatch@5']);
  });

  it('[ACVU5] records outside the chain: after its start, or more before it than counted, or after --chain-since', async () => {
    const t = buildTrail(3, { pre: 2 });
    t.outside.push({ id: 'zzafter', time: STARTED_MS / 1000 + 10 });
    let report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual(classes(report), ['unchained-row']);
    assert.deepStrictEqual(report.findings[0].ids, ['zzafter']);
    assert.strictEqual(report.findings[0].why, 'after-chain-start');

    const u = buildTrail(3, { pre: 2 });
    u.outside.push({ id: 'zzbackdated', time: 1700000000 });
    report = await verifyAuditTrail(memoryReader(u), USER);
    assert.deepStrictEqual(classes(report), ['unchained-row']);
    assert.strictEqual(report.findings[0].why, 'more-than-counted-before-chain');
    assert.strictEqual(report.findings[0].count, 3);

    const w = buildTrail(3, { pre: 2 });
    report = await verifyAuditTrail(memoryReader(w), USER, { chainSinceMs: 1764000000500 });
    assert.deepStrictEqual(classes(report), ['unchained-row']);
    assert.strictEqual(report.findings[0].why, 'after-chain-since');
    assert.deepStrictEqual(report.findings[0].ids, ['aaold1']);
  });

  it('[ACVU6] the chain\'s start unknown: genesis-unverifiable (never genesis-mismatch), every record outside the chain fails, the count before it unknown', async () => {
    const t = buildTrail(3, { pre: 2 });
    t.head.preChainCount = null;
    t.head.startedMs = null;
    // A restart marker after the lost head.
    const event = readBack({ id: 'cev9999', time: 1765000009, type: 'audit-log/pryv-api' });
    const prev = restartHash(USER, 4);
    t.chain.push({ seq: 4, eventId: event.id, origin: 'restart', prevHash: prev, rowHash: rowHash(4, 'restart', prev, canonicalAuditRecord(event)), chainVersion: 1, event });
    t.head.seq = 4;
    t.head.rowHash = t.chain[3].rowHash;
    t.outside.push({ id: 'aabackdated', time: 1600000000 });
    const report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual(classes(report).sort(), ['genesis-unverifiable@1', 'restart@4', 'unchained-row'].sort());
    assert.ok(!classes(report).includes('genesis-mismatch@1'));
    const unchained = report.findings.find((f) => f.class === 'unchained-row');
    assert.strictEqual(unchained.why, 'chain-start-unknown');
    assert.deepStrictEqual(unchained.ids, ['aabackdated', 'aaold0', 'aaold1']);
    assert.match(unchained.hint, /^3 of them are older than the oldest chained row$/);
    assert.strictEqual(report.rowsBeforeChain, 'unknown');
    assert.deepStrictEqual(report.chainStart, { known: false, preChainCount: null, startedMs: null });
    const text = formatAuditChainReport(await verifyAuditStore(memoryStore({ [USER]: t })));
    assert.match(text, /FAIL restart at seq 4: the head of this trail was lost and rebuilt/);
    assert.match(text, /FAIL genesis-unverifiable: the chain's start values \(rows before the chain, start time\) were lost with the head/);
    assert.match(text, /FAIL unchained-row x 3: 3 rows outside the chain, none can be shown to predate it/);
    assert.match(text, /hint \(not a verification\): 3 of them are older than the oldest chained row/);
  });

  it('[ACVU7] a hidden record warns besides its mismatch; record times along the chain are not checked', async () => {
    const t = buildTrail(4);
    t.chain[1].event.trashed = true;
    // Times out of seq order are not a finding.
    t.chain[2].event.time = 1600000000;
    rechain(t, 3);
    const report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual(classes(report), ['row-mismatch@2']);
    assert.deepStrictEqual(classes(report, 'WARN'), ['row-hidden@2']);
  });

  it('[ACVU8] a trail without the chain: one no-chain WARN, NOT CHAINED, strict under --chain-since', async () => {
    const outside = [{ id: 'a1', time: 1765000001 }, { id: 'a2', time: 1765000002 }];
    let report = await verifyAuditTrail(memoryReader({ sidecarTables: 'absent', outside }), USER);
    assert.strictEqual(report.status, 'not-chained');
    assert.deepStrictEqual(report.findings.map((f) => [f.level, f.class, f.sidecarTables, f.count]), [['WARN', 'no-chain', 'absent', 2]]);
    report = await verifyAuditTrail(memoryReader({ outside }), USER);
    assert.strictEqual(report.findings[0].sidecarTables, 'empty');
    report = await verifyAuditTrail(memoryReader({ outside }), USER, { chainSinceMs: 1765000001500 });
    assert.strictEqual(report.status, 'fail');
    assert.deepStrictEqual(report.findings.find((f) => f.class === 'unchained-row').ids, ['a2']);
    report = await verifyAuditTrail(memoryReader({ outside }), USER, { chainSinceMs: 1765000003000 });
    assert.strictEqual(report.status, 'not-chained');
  });

  it('[ACVU9] the store report: read-only statement, split summary, exit codes (1 a failure, 2 a trail unreadable)', async () => {
    const good = buildTrail(2);
    const bad = buildTrail(2);
    bad.chain[0].event.type = 'x/y';
    let report = await verifyAuditStore(memoryStore({ [USER]: good, other: { sidecarTables: 'absent', outside: [{ id: 'q', time: 1 }] } }));
    assert.strictEqual(report.readOnly, true);
    assert.deepStrictEqual(report.summary, { trails: 2, chained: 1, passed: 1, failed: 0, notChained: 1, notChainedFailed: 0, unreadable: 0, failFindings: 0, warnFindings: 1 });
    assert.strictEqual(report.result, 'pass');
    assert.strictEqual(verifyExitCode(report), 0);
    const text = formatAuditChainReport(report);
    assert.match(text, /^audit chain verify: store opened read-only: nothing created or changed$/m);
    assert.match(text, /trail other: NOT CHAINED: 1 rows, none protected/);
    assert.doesNotMatch(text, /trail other: PASS/);
    assert.match(text, /1 chained \(1 passed, 0 failed\), 1 NOT chained/);
    assert.match(text, /^result: PASS \(1 trail not chained, not verified\)$/m);

    report = await verifyAuditStore(memoryStore({ [USER]: bad, lost: 'unreadable' }));
    assert.strictEqual(report.result, 'fail');
    assert.strictEqual(verifyExitCode(report), 1);
    report = await verifyAuditStore(memoryStore({ [USER]: good, lost: 'unreadable' }));
    assert.strictEqual(report.result, 'incomplete');
    assert.strictEqual(verifyExitCode(report), 2);
    assert.match(formatAuditChainReport(report), /remedy: copy it/);
  });

  /** A chain row (and its record) forged at `seq`, consistent in itself, linked to `prevHash`. */
  function forgedRow (seq, prevHash, id) {
    const event = readBack({ id, time: 1765000100, type: 'audit-log/pryv-api', content: { forged: true } });
    return { seq, eventId: id, origin: 'live', prevHash, rowHash: rowHash(Number.isSafeInteger(seq) && seq >= 0 ? seq : 0, 'live', prevHash, canonicalAuditRecord(event)), chainVersion: 1, event };
  }

  it('[ACVU10] a chain row at seq 0, below 0, repeated or not an integer: link-broken at its seq, never skipped', async () => {
    let t = buildTrail(3);
    t.chain.push(forgedRow(0, t.chain[0].prevHash, 'forged0'), forgedRow(-1, t.chain[0].prevHash, 'forgedm1'));
    let report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual(classes(report).sort(), ['link-broken@-1', 'link-broken@0']);

    // Two rows at seq 2, the forged one read first: both directions of the chain fail.
    t = buildTrail(4);
    const forged = forgedRow(2, t.chain[0].rowHash, 'forged2');
    t.chain.splice(1, 0, forged);
    report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual(classes(report), ['link-broken@2', 'link-broken@3']);

    t = buildTrail(3);
    t.chain.push(forgedRow(2.5, t.chain[1].rowHash, 'forged25'));
    report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual(classes(report), ['link-broken@2.5']);
  });

  it('[ACVU11] every record accounted for: one the reads do not reach (or reach twice) fails as not-reached', async () => {
    const t = buildTrail(3);
    t.chain.push(forgedRow(0, t.chain[0].prevHash, 'hidden0'));
    // An engine that would read from seq 1 only: the record behind seq 0 is met by neither read.
    const reader = memoryReader(t);
    const chainRows = reader.chainRows;
    reader.chainRows = async (afterSeq, limit) => chainRows(afterSeq ?? 0, limit);
    let report = await verifyAuditTrail(reader, USER);
    assert.deepStrictEqual(classes(report), ['unchained-row']);
    assert.deepStrictEqual([report.findings[0].why, report.findings[0].count], ['not-reached', 1]);
    const u = buildTrail(2);
    const twice = memoryReader(u);
    twice.rowStats = async () => ({ count: 1, minTime: null, maxTime: null });
    report = await verifyAuditTrail(twice, USER);
    assert.match(report.findings.find((f) => f.why === 'not-reached').message, /1 met more than once/);
  });

  it('[ACVU12] a head row without the chain table: head-mismatch, chained, never no-chain', async () => {
    const t = buildTrail(3, { pre: 1 });
    const report = await verifyAuditTrail(memoryReader({ head: t.head, chain: [], outside: [...t.outside, ...t.chain.map((r) => r.event)], sidecarTables: 'absent' }), USER);
    assert.strictEqual(report.chained, true);
    assert.strictEqual(report.status, 'fail');
    assert.ok(classes(report).includes('head-mismatch@3'), JSON.stringify(classes(report)));
    assert.ok(!report.findings.some((f) => f.class === 'no-chain'));
  });

  it('[ACVU13] output bounded: 1000 findings of a class then one carrying the rest, 1000 ids with the exact count', async () => {
    const t = buildTrail(1500);
    for (const r of t.chain) r.event.description = 'edited';
    const report = await verifyAuditStore(memoryStore({ [USER]: t }));
    const tr = report.trails[0];
    const mismatches = tr.findings.filter((f) => f.class === 'row-mismatch');
    assert.strictEqual(mismatches.length, 1001);
    assert.strictEqual(mismatches[1000].suppressed, 500);
    assert.strictEqual(report.summary.failFindings, 1500);
    assert.match(formatAuditChainReport(report), /FAIL row-mismatch: \.\.\. and 500 more of this class/);
    const outside = Array.from({ length: 2500 }, (_, i) => ({ id: 'o' + String(i).padStart(5, '0'), time: 1765000000 + i }));
    const nc = await verifyAuditTrail(memoryReader({ outside }), USER, { chainSinceMs: 1 });
    const f = nc.findings.find((x) => x.class === 'unchained-row');
    assert.deepStrictEqual([f.count, f.ids.length, f.idsTruncated, f.firstTime, f.lastTime], [2500, 1000, true, 1765000000, 1765002499]);
  });

  it('[ACVU14] nothing chained: result nothing-verified (exit 0), never PASS', async () => {
    let report = await verifyAuditStore(memoryStore({}));
    assert.strictEqual(report.result, 'nothing-verified');
    assert.strictEqual(verifyExitCode(report), 0);
    assert.match(formatAuditChainReport(report), /^result: NOTHING VERIFIED \(no trail is chained\)$/m);
    report = await verifyAuditStore(memoryStore({ a: { sidecarTables: 'absent', outside: [{ id: 'x', time: 1 }] } }));
    assert.strictEqual(report.result, 'nothing-verified');
    assert.doesNotMatch(formatAuditChainReport(report), /result: PASS/);
  });

  it('[ACVU15] --chain-since: a record outside the chain without a time fails (it cannot be shown to predate it)', async () => {
    let report = await verifyAuditTrail(memoryReader({ outside: [{ id: 'notime' }, { id: 'old', time: 1 }] }), USER, { chainSinceMs: 1000000 });
    assert.deepStrictEqual(report.findings.find((f) => f.class === 'unchained-row').ids, ['notime']);
    const t = buildTrail(2, { pre: 1 });
    t.outside[0].time = undefined;
    report = await verifyAuditTrail(memoryReader(t), USER);
    assert.strictEqual(report.status, 'pass', 'without --chain-since: counted before the chain');
    report = await verifyAuditTrail(memoryReader(t), USER, { chainSinceMs: 1 });
    assert.deepStrictEqual(report.findings.map((f) => [f.class, f.why, f.ids]), [['unchained-row', 'after-chain-since', ['aaold0']]]);
  });

  it('[ACVU16] a trail that fails to read to its end is reported unreadable, the others kept; a repeated id is verified once', async () => {
    const store = memoryStore({ [USER]: buildTrail(2), broken: buildTrail(1) });
    const readTrail = store.readTrail;
    store.readTrail = async (userId, fn) => {
      if (userId === 'broken') throw new Error('Connection terminated unexpectedly');
      return await readTrail(userId, fn);
    };
    const report = await verifyAuditStore(store, { userIds: [USER, 'broken', USER] });
    assert.deepStrictEqual(report.trails.map((t) => [t.userId, t.status]), [[USER, 'pass'], ['broken', 'unreadable']]);
    assert.match(report.trails[1].findings[0].message, /Connection terminated unexpectedly/);
    assert.strictEqual(report.result, 'incomplete');
  });

  it('[ACVU17] a gap at the start of the platform trail carries the prune hint', async () => {
    const t = buildTrail(3);
    t.chain.shift();
    const report = await verifyAuditTrail(memoryReader(t), 'platform-trail');
    const gap = report.findings.find((f) => f.class === 'seq-gap');
    assert.strictEqual(gap.seq, 1);
    assert.match(gap.hint, /retention prune/);
  });

  // ---- Signed checkpoints and anchors ----

  const KEY_A = crypto.generateKeyPairSync('ed25519');
  const KEY_B = crypto.generateKeyPairSync('ed25519');
  const keysOf = (...pairs) => new Map(pairs.map((p) => [auditChainKeyId(p.publicKey), p.publicKey]));

  /** A checkpoint of `trail` at `seq` (its row as it is now), signed by `pair` (unsigned without one). */
  function checkpointOf (trail, seq, { pair = KEY_A, reason = 'periodic', timeMs = 1765000500000, userId = USER } = {}) {
    const cp = { seq, rowHash: trail.chain.find((r) => r.seq === seq).rowHash, timeMs, reason, keyId: null, signature: null };
    if (pair != null) {
      cp.keyId = auditChainKeyId(pair.publicKey);
      cp.signature = signCheckpoint(userId, cp, pair.privateKey);
    }
    return cp;
  }
  const anchorOf = (cp, userId = USER) => parseAnchorLine(anchorLineOf(userId, cp));

  it('[ACVU18] signed checkpoints: verified with the key given; not checked without it (unknown-key); with keys given, none signed by them (no-checkpoint) or a tail after the last (tail-unsigned)', async () => {
    const t = buildTrail(6);
    t.checkpoints = [checkpointOf(t, 3), checkpointOf(t, 5)];
    let report = await verifyAuditTrail(memoryReader(t), USER, { publicKeys: keysOf(KEY_A) });
    assert.deepStrictEqual(classes(report), []);
    assert.deepStrictEqual(classes(report, 'WARN'), ['tail-unsigned@6']);
    assert.deepStrictEqual(report.checkpoints, { stored: 2, signatureVerified: 2, belowCut: 0 });
    report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual(classes(report, 'WARN'), ['unknown-key'], 'no key given: not checked, no other warning');
    assert.match(report.findings[0].message, /no public key given/);
    report = await verifyAuditTrail(memoryReader(t), USER, { publicKeys: keysOf(KEY_B) });
    assert.deepStrictEqual(classes(report, 'WARN').sort(), ['no-checkpoint', 'unknown-key']);
    assert.strictEqual(report.status, 'pass', 'warnings only');
    // Unsigned: a prune anchor written without a key, any other checkpoint. The trail is walked from the prune
    // anchor (the rows left at or below it: below-cut); no record of that cut vouches for it: a gap.
    t.checkpoints = [checkpointOf(t, 2, { pair: null, reason: 'prune' }), checkpointOf(t, 6, { pair: null, reason: 'restore' })];
    report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual(classes(report, 'WARN'), ['below-cut@2', 'unsigned-cut@2', 'unsigned-checkpoint@6']);
    assert.deepStrictEqual(classes(report), ['seq-gap@1']);
  });

  it('[ACVU19] a chain recomputed without the key, or cut and appended to again, after a checkpoint: checkpoint-mismatch at its seq', async () => {
    const t = buildTrail(6);
    t.checkpoints = [checkpointOf(t, 4)];
    t.chain[1].event.description = 'edited';
    rechain(t, 2);
    let report = await verifyAuditTrail(memoryReader(t), USER, { publicKeys: keysOf(KEY_A) });
    assert.deepStrictEqual(classes(report), ['checkpoint-mismatch@4'], 'the chain itself is consistent: only the checkpoint finds it');

    // Truncate after seq 2, append three other records: seq 3 to 5 again, the checkpoint at 4 no longer matches.
    const u = buildTrail(5);
    u.checkpoints = [checkpointOf(u, 4)];
    for (const r of u.chain.filter((x) => x.seq >= 3)) r.event = { ...r.event, content: { action: 'events.get', n: 'appended' } };
    rechain(u, 3);
    report = await verifyAuditTrail(memoryReader(u), USER, { publicKeys: keysOf(KEY_A) });
    assert.deepStrictEqual(classes(report), ['checkpoint-mismatch@4']);
    // A cut tail: the checkpoint is above the head.
    const v = buildTrail(5);
    v.checkpoints = [checkpointOf(v, 5)];
    v.chain.pop();
    v.head.seq = 4;
    v.head.rowHash = v.chain[3].rowHash;
    report = await verifyAuditTrail(memoryReader(v), USER, { publicKeys: keysOf(KEY_A) });
    assert.deepStrictEqual(classes(report), ['checkpoint-mismatch@5']);
    assert.match(report.findings[0].message, /no row there/);
  });

  it('[ACVU20] a forged signature: checkpoint-bad-signature at its seq; a signature without a key id too', async () => {
    const t = buildTrail(4);
    const forged = checkpointOf(t, 3, { pair: KEY_B });
    forged.keyId = auditChainKeyId(KEY_A.publicKey); // claims the operator's key
    const noKeyId = { ...checkpointOf(t, 4), keyId: null };
    t.checkpoints = [forged, noKeyId];
    const report = await verifyAuditTrail(memoryReader(t), USER, { publicKeys: keysOf(KEY_A) });
    assert.deepStrictEqual(classes(report), ['checkpoint-bad-signature@3', 'checkpoint-bad-signature@4']);
    // Bound to the trail: another trail's valid checkpoint copied here does not verify.
    const u = buildTrail(4);
    u.checkpoints = [checkpointOf(u, 3, { userId: 'another-trail' })];
    assert.deepStrictEqual(classes(await verifyAuditTrail(memoryReader(u), USER, { publicKeys: keysOf(KEY_A) })), ['checkpoint-bad-signature@3']);
  });

  it('[ACVU21] key rotation: checkpoints of both keys verify with both given; with the new one only, the old ones are not checked', async () => {
    const t = buildTrail(6);
    t.checkpoints = [checkpointOf(t, 2, { pair: KEY_A }), checkpointOf(t, 6, { pair: KEY_B })];
    let report = await verifyAuditTrail(memoryReader(t), USER, { publicKeys: keysOf(KEY_A, KEY_B) });
    assert.deepStrictEqual([classes(report), classes(report, 'WARN'), report.checkpoints.signatureVerified], [[], [], 2]);
    report = await verifyAuditTrail(memoryReader(t), USER, { publicKeys: keysOf(KEY_B) });
    assert.deepStrictEqual(classes(report, 'WARN'), ['unknown-key']);
    assert.strictEqual(report.findings[0].count, 1);
  });

  it('[ACVU22] anchors: each must match the chain and a stored checkpoint; checkpoints removed from the store with the chain recomputed are found; an anchored trail absent from the store warns', async () => {
    const t = buildTrail(6);
    const cps = [checkpointOf(t, 2), checkpointOf(t, 5)];
    t.checkpoints = cps.map((c) => ({ ...c }));
    const anchors = cps.map((c) => anchorOf(c));
    let report = await verifyAuditTrail(memoryReader(t), USER, { publicKeys: keysOf(KEY_A), anchors });
    assert.deepStrictEqual(classes(report), []);
    assert.deepStrictEqual(report.anchors, { checked: 2, belowCut: 0 });
    // Someone who can write the store, without the key: the chain recomputed from seq 3, the checkpoints removed.
    t.chain[2].event.description = 'edited';
    rechain(t, 3);
    t.checkpoints = [];
    report = await verifyAuditTrail(memoryReader(t), USER, { publicKeys: keysOf(KEY_A) });
    assert.deepStrictEqual(classes(report), [], 'without the anchor copy, this is not found (the documented limit)');
    assert.deepStrictEqual(classes(report, 'WARN'), ['no-checkpoint']);
    report = await verifyAuditTrail(memoryReader(t), USER, { publicKeys: keysOf(KEY_A), anchors });
    assert.deepStrictEqual(classes(report), ['anchor-mismatch@2', 'anchor-mismatch@5']);
    assert.match(report.findings.find((f) => f.seq === 2).message, /not stored in the trail/);
    assert.match(report.findings.find((f) => f.seq === 5).message, /row differs.*not stored/);
    // An anchor line edited: its signature does not verify.
    const u = buildTrail(3);
    const cp = checkpointOf(u, 3);
    u.checkpoints = [cp];
    const edited = { ...anchorOf(cp), timeMs: cp.timeMs + 1 };
    report = await verifyAuditTrail(memoryReader(u), USER, { publicKeys: keysOf(KEY_A), anchors: [edited] });
    assert.deepStrictEqual(classes(report), ['anchor-mismatch@3']);
    assert.match(report.findings[0].message, /stored checkpoint differs; its signature does not verify/);
    // The store report: the anchors of a trail the store does not hold.
    const store = await verifyAuditStore(memoryStore({ [USER]: buildTrail(1) }), { anchors: [...anchors, { ...anchors[0], userId: 'gone-account' }] });
    assert.deepStrictEqual(store.anchoredTrailsAbsent, [{ userId: 'gone-account', anchoredCheckpoints: 1, lastSeq: 2 }]);
    assert.strictEqual(store.summary.warnFindings, 1);
    assert.match(formatAuditChainReport(store), /WARN anchored-trail-absent: trail gone-account is not in the store, but 1 checkpoints of it are anchored \(the last at seq 2\)/);
    // Anchors of a trail without a chain: it had one.
    const nc = await verifyAuditTrail(memoryReader({ outside: [{ id: 'x', time: 1 }] }), USER, { anchors });
    assert.deepStrictEqual(classes(nc), ['anchor-mismatch']);
  });

  it('[ACVU23] where the restore rows are: runs of consecutive restore seqs with their end records, a restart ends a run, capped, no verdict changed', async () => {
    // import, live write, import
    let t = buildOrigins(['restore', 'restore', 'restore', 'live', 'restore', 'restore']);
    let report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual([report.status, classes(report), classes(report, 'WARN')], ['pass', [], []]);
    assert.strictEqual(report.restoreRows, 5);
    assert.deepStrictEqual(report.restoreRanges, [
      { fromSeq: 1, toSeq: 3, count: 3, first: { id: 'cev0001', time: 1765000001 }, last: { id: 'cev0003', time: 1765000003 } },
      { fromSeq: 5, toSeq: 6, count: 2, first: { id: 'cev0005', time: 1765000005 }, last: { id: 'cev0006', time: 1765000006 } }
    ]);
    assert.strictEqual(report.restoreRangesTruncated, false);
    let store = await verifyAuditStore(memoryStore({ [USER]: t }));
    assert.deepStrictEqual([store.result, verifyExitCode(store)], ['pass', 0]);
    assert.match(formatAuditChainReport(store), /INFO restore rows: 5 in 2 range\(s\) \(seqs 1-3, 5-6\)\n/);
    // A restart row ends a run (and is the only finding).
    t = buildOrigins(['restore', 'restore', 'restart', 'restore']);
    report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual(classes(report), ['restart@3']);
    assert.deepStrictEqual(report.restoreRanges.map((r) => [r.fromSeq, r.toSeq, r.count]), [[1, 2, 2], [4, 4, 1]]);
    // A missing seq ends a run too.
    t = buildOrigins(['restore', 'restore', 'restore', 'restore']);
    t.chain.splice(2, 1); // the row at seq 3 and its record deleted
    report = await verifyAuditTrail(memoryReader(t), USER);
    assert.ok(classes(report).includes('seq-gap@3'));
    assert.deepStrictEqual(report.restoreRanges.map((r) => [r.fromSeq, r.toSeq]), [[1, 2], [4, 4]]);
    // Capped at RESTORE_RANGES_MAX ranges, the count of restore rows exact, the verdict unchanged.
    const origins = [];
    for (let i = 0; i <= RESTORE_RANGES_MAX; i++) origins.push('restore', 'live');
    t = buildOrigins(origins);
    report = await verifyAuditTrail(memoryReader(t), USER);
    assert.deepStrictEqual([report.status, classes(report)], ['pass', []]);
    assert.strictEqual(report.restoreRows, RESTORE_RANGES_MAX + 1);
    assert.strictEqual(report.restoreRanges.length, RESTORE_RANGES_MAX);
    assert.strictEqual(report.restoreRangesTruncated, true);
    store = await verifyAuditStore(memoryStore({ [USER]: t }));
    assert.deepStrictEqual([store.result, verifyExitCode(store)], ['pass', 0]);
    assert.match(formatAuditChainReport(store), new RegExp(`INFO restore rows: ${RESTORE_RANGES_MAX + 1} in ${RESTORE_RANGES_MAX} or more range\\(s\\) \\(seqs 1, 3, 5, .*, \\.\\.\\.; --json lists`));
    // No restore row: no line, no range.
    report = await verifyAuditTrail(memoryReader(buildTrail(3)), USER);
    assert.deepStrictEqual([report.restoreRows, report.restoreRanges, report.restoreRangesTruncated], [0, [], false]);
  });
});

/** A well-formed chain whose row `i` has origin `origins[i]` (a restart row on its restart hash). */
function buildOrigins (origins) {
  const t = buildTrail(origins.length);
  let prev = t.chain[0].prevHash;
  t.chain.forEach((r, i) => {
    r.origin = origins[i];
    r.prevHash = r.origin === 'restart' ? restartHash(USER, r.seq) : prev;
    r.rowHash = rowHash(r.seq, r.origin, r.prevHash, canonicalAuditRecord(r.event));
    prev = r.rowHash;
  });
  t.head.rowHash = prev;
  return t;
}

function memoryStore (trails) {
  return {
    engine: 'memory',
    trails: async () => Object.keys(trails).sort(),
    readTrail: async (userId, fn) => {
      if (trails[userId] === 'unreadable') throw new AuditStoreUnreadableError('cannot open ' + userId, 'copy it');
      return await fn(memoryReader(trails[userId]));
    },
    close: async () => {}
  };
}
