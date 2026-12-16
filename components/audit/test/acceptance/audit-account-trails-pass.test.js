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
 * [AATP] The pass over the account trails of a core
 * (`audit.accountTrails.retentionDays`): the due trails listed by the time of
 * their oldest record (the cadence), each cut by the shared removal, visited
 * again while a visit ends capped; the platform trail never; a budget with a
 * cursor; the windows of a day and of a run; the troubles of a trail counted
 * and logged once per pass; the record of the pass in the platform trail.
 * Every test lists the trails of its own prefix only (the store holds those
 * of the other tests).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pruneAccountTrails } = require('audit/src/accountTrailsRetention.ts');
const { ACCOUNT_PRUNED_METHOD_ID } = require('audit/src/trailRetention.ts');
const { AuditCheckpointer, AuditAnchor } = require('audit/src/auditCheckpoints.ts');
const { verifyAuditTrail } = require('storages/interfaces/auditStorage/auditChainVerify.ts');
const { auditChainKeyId, parseAnchorLine } = require('storages/interfaces/auditStorage/auditChain.ts');

describe('[AATP] the retention pass over the account trails of a core', function () {
  this.timeout(120_000);
  const DAY = 86400;
  const NOW_MS = Date.now();
  const NOW = Math.floor(NOW_MS / 1000);
  let storage, tmpDir;

  before(async function () {
    await initTests();
    storage = audit.storage;
    if (storage == null || typeof storage.useAuditChain !== 'function' || typeof storage.auditTrailsDueBefore !== 'function') return this.skip();
    storage.useAuditChain(true);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aatp-'));
  });
  after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const isSqlite = (trail) => typeof trail.db.prepare === 'function';
  const prefix = () => 'aatp' + cuid().slice(-8) + 'x';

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
  /** A trail of chained records written at these ages (days before now), in this order. */
  async function trailOf (userId, agesInDays) {
    const trail = await storage.forUser(userId);
    for (const d of agesInDays) assert.ok((await trail.createEvent(row(NOW - d * DAY)))?.seq != null, 'chained');
    return userId;
  }
  const count = async (userId) => (await (await storage.forUser(userId)).getEvents({ query: [] })).length;
  const prunedRecords = async (userId) => (await (await storage.forUser(userId)).getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + ACCOUNT_PRUNED_METHOD_ID] }]] }] })).length;

  /** The platform's expiring state, in memory. */
  function memState () {
    const m = new Map();
    return {
      m,
      async setAccessStateIfAbsent (k, value, expiresAt) { if (m.has(k)) return false; m.set(k, { value, expiresAt }); return true; },
      async deleteAccessState (k) { m.delete(k); },
      async getAccessState (k) { return m.get(k) ?? null; },
      async setAccessState (k, value, expiresAt) { m.set(k, { value, expiresAt }); }
    };
  }
  /** The audit storage, its listing narrowed to the trails of `p` (plus `extra` ids), every `forUser` noted. */
  function scoped (p, extra = [], forUser) {
    const opened = [];
    return {
      opened,
      async auditTrailsDueBefore (before, after, limit) {
        const all = await storage.auditTrailsDueBefore(before, null, 1_000_000);
        const due = [...all.due.filter((id) => id.startsWith(p)), ...extra].filter((id) => after == null || id > after).sort();
        return { due: due.slice(0, limit), notOpened: all.notOpened.filter((t) => t.userId.startsWith(p)), failed: all.failed.filter((id) => id.startsWith(p)), next: due.length > limit ? due[limit - 1] : null };
      },
      ...(typeof storage.existingPathForUser === 'function' ? { existingPathForUser: (id) => storage.existingPathForUser(id) } : {}),
      async forUser (id) {
        opened.push(id);
        return forUser != null ? await forUser(id) : await storage.forUser(id);
      }
    };
  }
  function logs () {
    const lines = [];
    return { lines, info: (m) => lines.push('INFO ' + m), warn: (m) => lines.push('WARN ' + m), error: (m, e) => lines.push('ERROR ' + m + (e ? ' ' + (e.message ?? e) : '')) };
  }
  /** Writes the record of a cut in the account's trail, as the server does (dated `at()`). */
  const writer = (at = () => NOW) => async (userId, record) => {
    await (await storage.forUser(userId)).createEvent(row(at(), ACCOUNT_PRUNED_METHOD_ID, record, ['action-' + ACCOUNT_PRUNED_METHOD_ID]));
    return true;
  };
  const deps = (p, extra = {}) => ({ retentionDays: 30, storage: scoped(p), state: memState(), coreId: 'aatp', record: writer(), logger: logs(), now: () => NOW_MS, ...extra });

  it('[AATP1] never the platform trail, even when the listing gives it', async () => {
    const p = prefix();
    const a = await trailOf(p + 'a', [60, 59]);
    const s = scoped(p, ['platform-trail']);
    const out = await pruneAccountTrails(deps(p, { storage: s }));
    assert.deepStrictEqual(s.opened, [a]);
    assert.deepStrictEqual([out.status, out.trails, out.cut, out.removed, out.failed], ['done', 1, 1, 2, 0]);
  });

  it('[AATP2] a pass stopped by its budget stores its cursor and releases the day window; the next goes on after the cursor, clears it and keeps the day window', async () => {
    const p = prefix();
    // Each visit removes one record of three: every trail is still due after it (a walk from the start would visit it again).
    const ids = [await trailOf(p + 'a', [60, 59, 58]), await trailOf(p + 'b', [60, 59, 58]), await trailOf(p + 'c', [60, 59, 58])];
    const small = { batchSize: 1, maxBatches: 1, visits: 1 };
    const state = memState();
    let t = 0;
    let s = scoped(p);
    const first = await pruneAccountTrails(deps(p, { ...small, storage: s, state, clock: () => t, budgetMs: 150, onTrail: () => { t += 100; } }));
    assert.deepStrictEqual([first.status, first.trails, first.removed], ['stopped', 2, 2]);
    assert.deepStrictEqual(s.opened, ids.slice(0, 2));
    assert.deepStrictEqual(state.m.get('account-trails-prune-cursor/aatp')?.value, { after: ids[1], cutoffTime: NOW_MS / 1000 - 30 * DAY });
    assert.ok(!state.m.has('account-trails-prune/aatp'), 'the day window is released');
    assert.ok(!state.m.has('account-trails-prune-run/aatp'), 'the run window is released');
    s = scoped(p);
    const second = await pruneAccountTrails(deps(p, { ...small, storage: s, state }));
    assert.deepStrictEqual([second.status, second.trails, second.removed], ['done', 1, 1]);
    assert.deepStrictEqual(s.opened, [ids[2]], 'from the cursor on');
    assert.ok(!state.m.has('account-trails-prune-cursor/aatp'), 'the cursor is cleared');
    assert.ok(state.m.has('account-trails-prune/aatp'), 'the day window is kept');
    assert.strictEqual((await pruneAccountTrails(deps(p, { state }))).status, 'busy', 'one pass a day');
  });

  it('[AATP3] a trail whose visit ends capped is visited again at once, at most `visits` times; then the next trail', async () => {
    const p = prefix();
    const a = await trailOf(p + 'a', [70, 69, 68, 67, 66, 65, 64]);
    const b = await trailOf(p + 'b', [60, 59]);
    const reports = [];
    const out = await pruneAccountTrails(deps(p, { batchSize: 1, maxBatches: 2, visits: 3, onTrail: (r) => reports.push(r) }));
    assert.deepStrictEqual(reports.map((r) => [r.userId, r.status, r.visits, r.removed, r.capped]), [[a, 'pruned', 3, 6, true], [b, 'pruned', 1, 2, false]]);
    assert.deepStrictEqual([out.removed, out.cut], [8, 2]);
    // Each visit is a cut of its own: three records in the first trail.
    assert.strictEqual(await prunedRecords(a), 3);
  });

  it('[AATP4] a trail that waits (an old record chained after a young one) is visited, writes nothing, is counted in one line, and the pass goes on', async () => {
    const p = prefix();
    const w = await trailOf(p + 'a', [1, 60, 59]);
    const b = await trailOf(p + 'b', [60]);
    const d = deps(p);
    const out = await pruneAccountTrails(d);
    assert.deepStrictEqual([out.waiting, out.cut, out.removed], [1, 1, 1]);
    assert.deepStrictEqual([await count(w), await prunedRecords(w)], [3, 0]);
    assert.strictEqual(await count(b), 1, 'the record of the cut is what is left');
    const waitLines = d.logger.lines.filter((l) => l.includes(' wait:'));
    assert.strictEqual(waitLines.length, 1, d.logger.lines.join('\n'));
    assert.match(waitLines[0], /1 trail\(s\) wait/);
  });

  it('[AATP5] cadence: a trail whose oldest record is the retention plus 3 days old is not visited; at plus 8 it is cut down to the retention', async () => {
    const p = prefix();
    const x = await trailOf(p + 'a', [33, 31]);
    const y = await trailOf(p + 'b', [38, 31, 20]);
    const d = deps(p);
    const out = await pruneAccountTrails(d);
    assert.deepStrictEqual(d.storage.opened, [y]);
    assert.deepStrictEqual([out.removed, await count(x), await count(y)], [2, 2, 2]);
    // A run by hand has no cadence.
    const byHand = await pruneAccountTrails(deps(p, { trigger: 'cli', retentionDays: 30, cadence: false }));
    assert.deepStrictEqual([byHand.removed, await count(x)], [2, 1]);
  });

  it('[AATP6] the run window: held by another run, nothing is visited; a run that outlived its window does not release the other\'s', async () => {
    const p = prefix();
    await trailOf(p + 'a', [60]);
    let state = memState();
    state.m.set('account-trails-prune-run/aatp', { value: { token: 'other' }, expiresAt: NOW_MS + 1000 });
    let d = deps(p, { state });
    assert.strictEqual((await pruneAccountTrails(d)).status, 'busy');
    assert.deepStrictEqual(d.storage.opened, []);
    assert.ok(!state.m.has('account-trails-prune/aatp'), 'the day window is not kept by a busy pass');
    state = memState();
    d = deps(p, { state, onTrail: () => state.m.set('account-trails-prune-run/aatp', { value: { token: 'taken over' }, expiresAt: NOW_MS + 1000 }) });
    assert.strictEqual((await pruneAccountTrails(d)).removed, 1);
    assert.deepStrictEqual(state.m.get('account-trails-prune-run/aatp')?.value, { token: 'taken over' });
  });

  it('[AATP7] a trail that throws is counted failed; the next trail is cut and the pass resolves', async () => {
    const p = prefix();
    const f = await trailOf(p + 'a', [60]);
    const g = await trailOf(p + 'b', [60]);
    const d = deps(p, { storage: scoped(p, [], async (id) => { if (id === f) throw new Error('boom'); return await storage.forUser(id); }) });
    const out = await pruneAccountTrails(d);
    assert.deepStrictEqual([out.failed, out.cut, out.removed], [1, 1, 1]);
    assert.strictEqual(await count(g), 1);
    assert.ok(d.logger.lines.some((l) => l.startsWith('ERROR') && l.includes(f) && l.includes('boom')), d.logger.lines.join('\n'));
  });

  it('[AATP8] no record, no removal: a writer that reports success without storing, or that fails', async () => {
    const p = prefix();
    const a = await trailOf(p + 'a', [60, 59]);
    for (const record of [async () => true, async () => false]) {
      const out = await pruneAccountTrails(deps(p, { record }));
      assert.deepStrictEqual([out.unrecorded, out.removed], [1, 0]);
      assert.strictEqual(await count(a), 2);
    }
  });

  it('[AATP9] trails with chained records removed by other means are refused, counted in one ERROR per pass; the pass goes on', async () => {
    const p = prefix();
    const g1 = await trailOf(p + 'a', [60, 59, 58]);
    const g2 = await trailOf(p + 'b', [60, 59, 58]);
    const h = await trailOf(p + 'c', [60]);
    for (const id of [g1, g2]) {
      const t = await storage.forUser(id);
      const first = (await t.auditChainRows(null, 1))[0].eventId;
      if (isSqlite(t)) {
        t.db.prepare('DELETE FROM audit_chain WHERE eventid = ?').run(first);
        t.db.prepare('DELETE FROM events WHERE eventid = ?').run(first);
      } else {
        await t.db.query('DELETE FROM audit_chain WHERE user_id = $1 AND eventid = $2', [id, first]);
        await t.db.query('DELETE FROM audit_events WHERE user_id = $1 AND eventid = $2', [id, first]);
      }
    }
    const d = deps(p);
    const out = await pruneAccountTrails(d);
    assert.deepStrictEqual([out.refused, out.cut, out.removed], [{ 'seq-gap': 2 }, 1, 1]);
    assert.deepStrictEqual([await count(g1), await count(g2), await count(h)], [2, 2, 1]);
    const errors = d.logger.lines.filter((l) => l.startsWith('ERROR'));
    assert.strictEqual(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /2 trail\(s\) NOT cut: chained records are missing/);
    assert.ok(errors[0].includes(g1) && errors[0].includes(g2));
    // It points to the command that names the gap (a dry run counts by time only and does not).
    assert.match(errors[0], /\(bin\/audit-chain\.js verify --user <id> names the gap\)/);
    assert.doesNotMatch(errors[0], /--dry-run/);
  });

  it('[AATP10] the record of the pass in the platform trail: counts only, written when something was removed, not otherwise', async () => {
    const p = prefix();
    await trailOf(p + 'a', [60, 59]);
    const passes = [];
    const recordPass = async (r) => { passes.push(r); return true; };
    await pruneAccountTrails(deps(p, { recordPass }));
    assert.deepStrictEqual(passes, [{ diff: { retentionDays: 30 }, result: { cutoffTime: NOW_MS / 1000 - 30 * DAY, trigger: 'pass', trails: 1, removed: 2, refused: 0, failed: 0, waiting: 0, stopped: false } }]);
    await pruneAccountTrails(deps(p, { recordPass }));
    assert.strictEqual(passes.length, 1, 'nothing removed: no record');
  });

  it('[AATP11] weeks of passes with a key and an anchors file: every trail verifies with the key and the anchors after each; a tampered record is refused, named in its own ERROR', async () => {
    const p = prefix();
    const ids = [];
    for (const k of ['a', 'b', 'c']) ids.push(await trailOf(p + k, Array.from({ length: 40 }, (_, i) => 80 - 2 * i)));
    const pair = crypto.generateKeyPairSync('ed25519');
    const keys = new Map([[auditChainKeyId(pair.publicKey), pair.publicKey]]);
    const file = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const sink = new AuditAnchor({ file });
    const checkpointer = new AuditCheckpointer({ privateKey: pair.privateKey, anchor: sink });
    let removed = 0;
    for (let week = 0; week < 5; week++) {
      const nowMs = NOW_MS + week * 7 * DAY * 1000;
      const out = await pruneAccountTrails(deps(p, { checkpointer, flushAnchor: () => sink.flush(), now: () => nowMs, record: writer(() => Math.floor(nowMs / 1000)) }));
      removed += out.removed;
      const anchors = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter((l) => l !== '').map(parseAnchorLine) : [];
      for (const id of ids) {
        const t = await storage.forUser(id);
        const r = await verifyAuditTrail({
          sidecarTables: 'present',
          head: () => t.auditChainHead(),
          chainRows: (afterSeq, limit) => t.auditChainRows(afterSeq, limit),
          unchainedRows: (afterId, limit) => t.auditUnchainedRows(afterId, limit),
          rowStats: async () => ({ count: await t.countEvents(), minTime: null, maxTime: null }),
          checkpoints: () => t.auditCheckpoints()
        }, id, { publicKeys: keys, anchors: anchors.filter((a) => a.userId === id) });
        assert.deepStrictEqual(r.findings.filter((f) => f.level !== 'INFO').map((f) => f.class), [], `week ${week} ${id}`);
      }
    }
    assert.ok(removed >= 3 * 25, 'records left as they aged: ' + removed);
    // A record inside the due range rewritten in the store: that trail is refused, the others go on.
    const q = prefix();
    const tampered = await trailOf(q + 'a', [60, 59, 58]);
    const other = await trailOf(q + 'b', [60]);
    const t = await storage.forUser(tampered);
    const victim = (await t.auditChainRows(null, 1000))[1].eventId;
    if (isSqlite(t)) t.db.prepare('UPDATE events SET time = time - 1 WHERE eventid = ?').run(victim);
    else await t.db.query('UPDATE audit_events SET time = time - 1 WHERE user_id = $1 AND eventid = $2', [tampered, victim]);
    const d = deps(q, { checkpointer });
    const out = await pruneAccountTrails(d);
    assert.deepStrictEqual([out.refused, out.removed], [{ 'row-mismatch': 1 }, 1]);
    assert.deepStrictEqual([await count(tampered), await count(other)], [3, 1]);
    assert.ok(d.logger.lines.some((l) => l.startsWith('ERROR') && l.includes(tampered) && l.includes('row-mismatch')), d.logger.lines.join('\n'));
  });

  it('[AATP12] a core with no checkpoint key: every cut reads unsigned-cut at verify, nothing else', async () => {
    const p = prefix();
    const a = await trailOf(p + 'a', [60, 59, 20]);
    assert.strictEqual((await pruneAccountTrails(deps(p))).removed, 2);
    const t = await storage.forUser(a);
    const r = await verifyAuditTrail({
      sidecarTables: 'present',
      head: () => t.auditChainHead(),
      chainRows: (afterSeq, limit) => t.auditChainRows(afterSeq, limit),
      unchainedRows: (afterId, limit) => t.auditUnchainedRows(afterId, limit),
      rowStats: async () => ({ count: await t.countEvents(), minTime: null, maxTime: null }),
      checkpoints: () => t.auditCheckpoints()
    }, a, {});
    assert.deepStrictEqual(r.findings.filter((f) => f.level !== 'INFO').map((f) => f.level + ':' + f.class), ['WARN:unsigned-cut']);
  });

  it('[AATP13] SQLite: a trail file of another OS user is not opened, counted, named in one ERROR', async function () {
    const p = prefix();
    const a = await trailOf(p + 'a', [60]);
    if (!isSqlite(await storage.forUser(a))) return this.skip();
    const { _setProbeOwnerUidTestOnly } = require('storages/engines/sqlite/src/userSQLite/Storage.ts');
    const self = process.getuid();
    _setProbeOwnerUidTestOnly(self + 1);
    let d, out;
    try {
      d = deps(p);
      out = await pruneAccountTrails(d);
    } finally {
      _setProbeOwnerUidTestOnly(null);
    }
    assert.deepStrictEqual([out.notOpened, out.trails, out.removed], [1, 0, 0]);
    assert.deepStrictEqual(d.storage.opened, []);
    const errors = d.logger.lines.filter((l) => l.startsWith('ERROR'));
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /1 trail\(s\) NOT opened: their audit file belongs to another OS user/);
    // The pass's own check, for a trail named by hand: the same, never opened.
    const byHand = deps(p, { trigger: 'cli', users: [a], uid: self + 1 });
    const out2 = await pruneAccountTrails(byHand);
    assert.deepStrictEqual([out2.notOpened, out2.trails], [1, 0]);
    assert.deepStrictEqual(byHand.storage.opened, []);
  });

  it('[AATP14] a slow anchor command: the pass waits for the anchor lines of each trail it cut, so none is dropped by a short queue', async () => {
    const p = prefix();
    const ids = [];
    for (let i = 0; i < 8; i++) ids.push(await trailOf(p + String.fromCharCode(97 + i), [60, 59]));
    const pair = crypto.generateKeyPairSync('ed25519');
    const file = path.join(tmpDir, 'slow-anchor-' + cuid() + '.jsonl');
    // One line per run of the command, each run slower than a cut; a queue of two lines.
    const sink = new AuditAnchor({ command: ['sh', '-c', 'sleep 0.1; cat >> "$0"', file], queueMax: 2 });
    const checkpointer = new AuditCheckpointer({ privateKey: pair.privateKey, anchor: sink });
    const { auditAnchorTrouble } = require('audit/src/auditCheckpoints.ts');
    const before = { ...auditAnchorTrouble };
    const out = await pruneAccountTrails(deps(p, { checkpointer, flushAnchor: () => sink.flush() }));
    await sink.flush();
    assert.deepStrictEqual([out.cut, out.removed], [8, 16]);
    assert.deepStrictEqual([auditAnchorTrouble.dropped - before.dropped, auditAnchorTrouble.command - before.command], [0, 0], 'no anchor line dropped nor failed');
    let signed = 0;
    for (const id of ids) signed += (await (await storage.forUser(id)).auditCheckpoints()).filter((c) => c.signature != null).length;
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter((l) => l !== '').map(parseAnchorLine);
    assert.ok(signed >= 16, 'a signed prune anchor and a signed head per cut: ' + signed);
    assert.strictEqual(lines.length, signed, 'one anchor line per signed checkpoint');
    assert.deepStrictEqual([...new Set(lines.map((l) => l.userId))].sort(), ids);
  });
});
