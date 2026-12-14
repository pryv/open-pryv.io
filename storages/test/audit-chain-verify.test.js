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
import { rowHash, canonicalAuditRecord, genesisHash, restartHash } from '../interfaces/auditStorage/auditChain.ts';
import { verifyAuditTrail, verifyAuditStore, verifyExitCode, formatAuditChainReport, AuditStoreUnreadableError } from '../interfaces/auditStorage/auditChainVerify.ts';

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
function memoryReader ({ head, chain = [], outside = [], sidecarTables = 'present' }) {
  const all = [...chain.filter((r) => r.event != null).map((r) => r.event), ...outside];
  const times = all.map((e) => e.time).filter((t) => typeof t === 'number');
  return {
    sidecarTables,
    head: async () => head ?? null,
    chainRows: async (afterSeq, limit) => chain.filter((r) => r.seq > afterSeq).sort((a, b) => a.seq - b.seq).slice(0, limit),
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
    assert.deepStrictEqual(report.summary, { trails: 2, chained: 1, notChained: 1, passed: 1, failed: 0, unreadable: 0, fail: 0, warn: 1 });
    assert.strictEqual(verifyExitCode(report), 0);
    const text = formatAuditChainReport(report);
    assert.match(text, /^audit chain verify: store opened read-only: nothing created or changed$/m);
    assert.match(text, /trail other: NOT CHAINED: 1 rows, none protected/);
    assert.doesNotMatch(text, /trail other: PASS/);
    assert.match(text, /1 chained \(1 passed, 0 failed\), 1 NOT chained/);

    report = await verifyAuditStore(memoryStore({ [USER]: bad, lost: 'unreadable' }));
    assert.strictEqual(report.result, 'fail');
    assert.strictEqual(verifyExitCode(report), 1);
    report = await verifyAuditStore(memoryStore({ [USER]: good, lost: 'unreadable' }));
    assert.strictEqual(report.result, 'incomplete');
    assert.strictEqual(verifyExitCode(report), 2);
    assert.match(formatAuditChainReport(report), /remedy: copy it/);
  });
});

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
