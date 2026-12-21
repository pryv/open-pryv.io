/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global initTests, initCore, getNewFixture, assert, cuid */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const { ACCOUNT_PRUNED_METHOD_ID, ACCOUNT_TRAILS_PRUNED_METHOD_ID } = require('audit/src/trailRetention.ts');
const { verifyAuditTrail } = require('storages/interfaces/auditStorage/auditChainVerify.ts');

const CLI = path.resolve(__dirname, '../../../bin/admin.js');

function runCli (args, env = {}) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv(), ...env },
    encoding: 'utf8',
    timeout: 120000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/**
 * [AAPU] `bin/admin.js audit prune-users`: the retention of the accounts'
 * audit trails run by hand, under the rules of the daily pass: never past the
 * retention (none set: 30 days ago), each cut recorded in the account's trail
 * first (`trigger: 'cli'`), one record of the run in the platform trail,
 * never while another run of the core holds its window, a file of another OS
 * user never opened, exit codes 0 / 1 / 2.
 *
 * The records are written here, dated April 2003 (nothing else in the store is
 * that old), in the trails of accounts made by each test, removed after.
 */
describe('[AAPU] bin/admin.js audit prune-users', function () {
  this.timeout(300000);
  const DAY = 86400;
  const T = 1050000000; // 2003-04-10T18:40:00Z
  const at = (t) => new Date(t * 1000).toISOString();
  const { uniqueName } = require('test-helpers/src/uniqueName.ts');
  let config, storage, platformDB, runKey, made, fixtures;

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || typeof storage?.auditTrailsDueBefore !== 'function') return this.skip();
    platformDB = require('storages').platformDB;
    runKey = 'account-trails-prune-run/' + String(config.get('core:id') ?? 'single');
    made = [];
    fixtures = getNewFixture();
  });

  after(async () => {
    for (const id of made ?? []) {
      try { await storage.deleteUser(id); } catch (_e) { /* best-effort */ }
    }
    if (platformDB != null) await platformDB.deleteAccessState(runKey);
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  const isSqlite = () => typeof storage.existingPathForUser === 'function';
  const chainOn = () => config.get('audit:chain:active') === true;
  function row (time) {
    return {
      id: cuid(),
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: ['access-aapu', 'action-events.get'],
      time,
      endTime: time,
      created: time,
      modified: time,
      trashed: false,
      type: 'audit-log/pryv-api',
      content: { action: 'events.get', source: { name: 'system' } }
    };
  }
  /** The trail of a new account, written at these times, in this order (chained in their time order). */
  async function trailOf (times) {
    const user = await fixtures.user(uniqueName('aapu', 20));
    const userId = user.attrs.id;
    const t = await storage.forUser(userId);
    for (const time of times) await t.createEvent(row(time));
    made.push(userId);
    return userId;
  }
  const count = async (userId) => (await (await storage.forUser(userId)).getEvents({ query: [] })).length;
  const older = async (userId, time) => (await (await storage.forUser(userId)).getEvents({ query: [] })).filter((e) => e.time < time).length;
  const cutRecords = async (userId) => (await (await storage.forUser(userId)).getEvents({
    query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + ACCOUNT_PRUNED_METHOD_ID] }]] }]
  }));
  const platformRecords = async () => {
    if (storage.acceptsPlatformTrail?.() !== true) return null;
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    return await (await storage.forUser(PLATFORM_TRAIL_USER_ID)).getEvents({
      query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + ACCOUNT_TRAILS_PRUNED_METHOD_ID] }]] }]
    });
  };
  async function findings (userId) {
    const t = await storage.forUser(userId);
    if (typeof t.auditChainRows !== 'function') return [];
    const r = await verifyAuditTrail({
      sidecarTables: 'present',
      head: () => t.auditChainHead(),
      chainRows: (afterSeq, limit) => t.auditChainRows(afterSeq, limit),
      unchainedRows: (afterId, limit) => t.auditUnchainedRows(afterId, limit),
      rowStats: async () => ({ count: await t.countEvents(), minTime: null, maxTime: null }),
      checkpoints: () => t.auditCheckpoints()
    }, userId, {});
    // No checkpoint key in the tests: every cut is unsigned.
    return r.findings.filter((f) => f.level !== 'INFO' && f.class !== 'unsigned-cut').map((f) => f.level + ':' + f.class);
  }
  /** The bytes of a SQLite trail (its WAL written back first), or its counts and head (PostgreSQL). */
  async function snapshot (userId) {
    const t = await storage.forUser(userId);
    if (isSqlite()) {
      t.db.pragma('wal_checkpoint(TRUNCATE)');
      const file = storage.existingPathForUser(userId);
      return [file, file + '-wal'].map((f) => fs.existsSync(f) ? fs.readFileSync(f).toString('base64') : null);
    }
    return [await t.countEvents(), JSON.stringify(await t.auditChainHead()), (await t.auditCheckpoints()).length];
  }

  it('[AAPU1] the cut and one of --dry-run or --yes are required; bad values, the options of other commands, the platform trail and an unknown account are refused (exit 2)', async () => {
    const a = await trailOf([T]);
    const cases = [
      [['audit', 'prune-users', '--yes'], /needs the cut: --before <when> or --days <n>/],
      [['audit', 'prune-users', '--before', at(T), '--days', '40', '--yes'], /needs the cut/],
      [['audit', 'prune-users', '--before', at(T)], /give --dry-run .* or --yes/],
      [['audit', 'prune-users', '--before', at(T), '--yes', '--dry-run'], /give --dry-run .* or --yes/],
      [['audit', 'prune-users', '--days', '0', '--yes'], /--days is a whole number/],
      [['audit', 'prune-users', '--days', '1.5', '--yes'], /--days is a whole number/],
      [['audit', 'prune-users', '--before', at(T), '--max-minutes', '0', '--yes'], /--max-minutes is a number/],
      [['audit', 'prune-users', '--before', at(T), '--max-minutes', '51', '--yes'], /--max-minutes is a number/],
      [['audit', 'prune-users', '--before', at(T), '--yes', '--since', '1h'], /audit prune-users \(--before/],
      [['audit', 'prune-users', '--before', '2003-04-12junk', '--dry-run'], /--before must be a duration/],
      [['audit', 'prune', '--before', at(T), '--yes', '--user', a], /options of audit prune-users/],
      [['audit', 'tail', '--json'], /options of audit prune-users/],
      [['roles', 'list', '--days', '40'], /options of audit prune-users/],
      [['audit', 'prune-users', '--before', at(T + DAY), '--user', 'platform-trail', '--dry-run'], /the platform trail is not an account's trail/],
      [['audit', 'prune-users', '--before', at(T + DAY), '--user', 'aapunobody' + cuid().slice(-8), '--dry-run'], /holds no trail of that account/]
    ];
    for (const [args, message] of cases) {
      const res = runCli(args);
      assert.strictEqual(res.status, 2, args.join(' ') + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, message, args.join(' '));
    }
    assert.strictEqual(await count(a), 1, 'nothing removed');
  });

  it('[AAPU2] never past the retention: none set, 30 days ago at the latest; with one, as old as it; a retention the boot refuses: refused (exit 2)', async () => {
    const a = await trailOf([T, T + DAY]);
    const recent = runCli(['audit', 'prune-users', '--days', '29', '--yes']);
    assert.strictEqual(recent.status, 2, recent.stdout + recent.stderr);
    assert.match(recent.stderr, /--before must be .* or earlier: this core has no retention/);
    const kept = runCli(['audit', 'prune-users', '--days', '100', '--yes'], { audit__accountTrails__retentionDays: '400' });
    assert.strictEqual(kept.status, 2, kept.stdout + kept.stderr);
    assert.match(kept.stderr, /--before must be .* or earlier: audit\.accountTrails\.retentionDays is 400/);
    const bad = runCli(['audit', 'prune-users', '--before', at(T + 2 * DAY), '--yes'], { audit__accountTrails__retentionDays: '10' });
    assert.strictEqual(bad.status, 2, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /must be null \(the account trails are kept\) or a whole number of days from 30/);
    assert.strictEqual(await count(a), 2, 'nothing removed');
  });

  it('[AAPU3] --dry-run: at most N records in K trails, the largest named; nothing written, no window taken, run while a window is held', async () => {
    const a = await trailOf([T, T + 0.5 * DAY, T + DAY, T + 10 * DAY]);
    const b = await trailOf([T, T + 10 * DAY]);
    const before = [await snapshot(a), await snapshot(b)];
    const res = runCli(['audit', 'prune-users', '--before', at(T + 1.5 * DAY), '--dry-run', '--user', a, '--user', b]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Dry run: nothing removed, nothing recorded\./);
    assert.match(res.stdout, /records +at most 4 in 2 trail\(s\)/);
    assert.match(res.stdout, new RegExp('largest +' + a + ' 3\\n +largest +' + b + ' 1'));
    assert.deepStrictEqual([await snapshot(a), await snapshot(b)], before, 'the store is unchanged');
    assert.strictEqual(await platformDB.getAccessState(runKey), null, 'no window taken');
    // Every due trail of the store (here: those dated 2003), and while a run holds the window.
    assert.ok(await platformDB.setAccessStateIfAbsent(runKey, { at: Date.now(), token: 'held' }, Date.now() + 120000));
    try {
      const all = runCli(['audit', 'prune-users', '--before', at(T + 1.5 * DAY), '--dry-run', '--json']);
      assert.strictEqual(all.status, 0, all.stdout + all.stderr);
      const report = JSON.parse(all.stdout.trim().split('\n').pop());
      assert.strictEqual(report.dryRun, true);
      assert.deepStrictEqual(report.largest.filter((l) => [a, b].includes(l.userId)), [{ userId: a, count: 3 }, { userId: b, count: 1 }]);
      assert.strictEqual((await platformDB.getAccessState(runKey))?.value?.token, 'held');
    } finally {
      await platformDB.deleteAccessState(runKey);
    }
    assert.deepStrictEqual([await snapshot(a), await snapshot(b)], before, 'the store is unchanged');
  });

  it('[AAPU4] --yes --user: that trail cut after its record (trigger cli), one record of the run in the platform trail (subject cli), the others untouched; it verifies', async () => {
    const a = await trailOf([T, T + DAY, T + 10 * DAY]);
    const b = await trailOf([T, T + DAY]);
    const seen = new Set(((await platformRecords()) ?? []).map((e) => e.id));
    const res = runCli(['audit', 'prune-users', '--before', at(T + 1.5 * DAY), '--yes', '--user', a]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp('cut +' + a + ': 2 record\\(s\\) in 1 cut\\(s\\)'));
    assert.match(res.stdout, /Removed 2 record\(s\) older than 2003-04-12T06:40:00\.000Z from 1 trail\(s\) \(1 visited\)/);
    if (isSqlite()) assert.match(res.stdout, /the audit files keep their size: see the documentation to reclaim the disk/);
    else assert.doesNotMatch(res.stdout, /keep their size/);
    assert.deepStrictEqual([await older(a, T + 1.5 * DAY), await count(b)], [0, 2]);
    const records = await cutRecords(a);
    assert.strictEqual(records.length, 1);
    assert.deepStrictEqual(records[0].content.record.diff, { retentionDays: null, before: T + 1.5 * DAY });
    assert.deepStrictEqual([records[0].content.record.result.trigger, records[0].content.record.result.removed], ['cli', 2]);
    const platform = await platformRecords();
    if (platform != null) {
      const mine = platform.filter((e) => !seen.has(e.id));
      assert.strictEqual(mine.length, 1, JSON.stringify(mine));
      assert.strictEqual(mine[0].content.record.subject.via, 'cli');
      assert.ok(mine[0].streamIds.includes('access-admin-cli'));
      assert.deepStrictEqual(mine[0].content.record.diff, { retentionDays: null, before: T + 1.5 * DAY });
      assert.deepStrictEqual(mine[0].content.record.result, { cutoffTime: T + 1.5 * DAY, trigger: 'cli', trails: 1, removed: 2, refused: 0, failed: 0, waiting: 0, stopped: false });
    }
    assert.deepStrictEqual(await findings(a), []);
    assert.strictEqual(await platformDB.getAccessState(runKey), null, 'the window released');
    // Nothing more is due: nothing removed, nothing recorded.
    const again = runCli(['audit', 'prune-users', '--before', at(T + 1.5 * DAY), '--yes', '--user', a]);
    assert.strictEqual(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /Removed 0 record\(s\)/);
    assert.strictEqual((await cutRecords(a)).length, 1);
  });

  it('[AAPU5] --yes on every due trail, --json: one object; the trails with nothing due are not named', async () => {
    const a = await trailOf([T, T + DAY]);
    const b = await trailOf([T + 0.5 * DAY]);
    const c = await trailOf([T + 10 * DAY]);
    const res = runCli(['audit', 'prune-users', '--before', at(T + 1.5 * DAY), '--yes', '--json']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const lines = res.stdout.trim().split('\n');
    assert.strictEqual(lines.length, 1, res.stdout);
    const report = JSON.parse(lines[0]);
    const mine = report.trails.filter((t) => [a, b, c].includes(t.userId));
    // Visited in the database's order of text, which may differ from the
    // code-point order: compared without depending on it.
    const byId = (x, y) => (x[0] < y[0] ? -1 : 1);
    assert.deepStrictEqual(mine.map((t) => [t.userId, t.status, t.removed]).sort(byId), [[a, 'pruned', 2], [b, 'pruned', 1]].sort(byId));
    assert.strictEqual(report.stopped, false);
    assert.deepStrictEqual([await older(a, T + 1.5 * DAY), await older(b, T + 1.5 * DAY), await count(c)], [0, 0, 1]);
  });

  it('[AAPU6] a trail with chained records missing: its line, exit 1; the others are cut', async function () {
    if (!chainOn()) return this.skip();
    const g = await trailOf([T, T + 0.5 * DAY, T + DAY]);
    const h = await trailOf([T, T + DAY]);
    const t = await storage.forUser(g);
    const first = (await t.auditChainRows(null, 1))[0].eventId;
    if (isSqlite()) {
      t.db.prepare('DELETE FROM audit_chain WHERE eventid = ?').run(first);
      t.db.prepare('DELETE FROM events WHERE eventid = ?').run(first);
    } else {
      await t.db.query('DELETE FROM audit_chain WHERE user_id = $1 AND eventid = $2', [g, first]);
      await t.db.query('DELETE FROM audit_events WHERE user_id = $1 AND eventid = $2', [g, first]);
    }
    const res = runCli(['audit', 'prune-users', '--before', at(T + 1.5 * DAY), '--yes', '--user', g, '--user', h]);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp('refused +' + g + ': chained records are missing from its audit chain \\(first missing seq 1\\)'));
    assert.match(res.stdout, new RegExp('cut +' + h + ': 2 record\\(s\\)'));
    assert.match(res.stdout, /1 refused/);
    assert.deepStrictEqual([await count(g), await older(h, T + 1.5 * DAY)], [2, 0]);
    assert.deepStrictEqual(await cutRecords(g), []);
  });

  it('[AAPU7] never while another run of the core holds the window: exit 2, nothing removed, the window left to its holder', async () => {
    const a = await trailOf([T]);
    assert.ok(await platformDB.setAccessStateIfAbsent(runKey, { at: Date.now(), trigger: 'pass', token: 'other' }, Date.now() + 120000));
    try {
      const res = runCli(['audit', 'prune-users', '--before', at(T + DAY), '--yes', '--user', a]);
      assert.strictEqual(res.status, 2, res.stdout + res.stderr);
      assert.match(res.stderr, /a removal of this core's account trails is running/);
      assert.strictEqual(await count(a), 1);
      assert.strictEqual((await platformDB.getAccessState(runKey))?.value?.token, 'other');
    } finally {
      await platformDB.deleteAccessState(runKey);
    }
    const res = runCli(['audit', 'prune-users', '--before', at(T + DAY), '--yes', '--user', a]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.strictEqual(await platformDB.getAccessState(runKey), null, 'released at the end of the run');
  });

  /** The command in this process: its lines, its exit code. */
  async function command (args, overrides = {}) {
    const { pruneUsersCommand } = require('api-server/src/methods/helpers/accountTrailsPruneCommand.ts');
    const out = [];
    const err = [];
    const code = await pruneUsersCommand(config, { users: [], maxMinutes: 50, json: false, dryRun: false, now: Date.now(), ...args }, { out: (l) => out.push(l), err: (l) => err.push(l) }, overrides);
    return { code, out: out.join('\n'), err: err.join('\n') };
  }
  /** The files next to a SQLite trail, its handle in this process closed first. */
  function filesOf (userId) {
    storage.userDBsCache.delete(userId);
    const file = storage.existingPathForUser(userId);
    return fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith(path.basename(file))).sort();
  }

  it('[AAPU8] SQLite: an audit file of another OS user is never opened, for --dry-run and --yes, with and without --user: reported, exit 2 when nothing else is due, 1 otherwise', async function () {
    if (!isSqlite()) return this.skip();
    const a = await trailOf([T, T + DAY]);
    const b = await trailOf([T]);
    const self = process.getuid();
    const { _setProbeOwnerUidTestOnly } = require('storages/engines/sqlite/src/userSQLite/Storage.ts');
    const filesBefore = filesOf(a);
    assert.deepStrictEqual(filesBefore, [path.basename(storage.existingPathForUser(a))], 'no -wal nor -shm to begin with');
    const before = T + 1.5 * DAY;
    _setProbeOwnerUidTestOnly(self + 1);
    try {
      for (const dryRun of [true, false]) {
        const named = await command({ before, users: [a], dryRun }, { uid: self + 1 });
        assert.strictEqual(named.code, 2, named.out + named.err);
        assert.match(named.out, new RegExp('not opened ' + a + ': the audit file .* belongs to the OS user with uid ' + self + ': run this command as that user'));
        assert.deepStrictEqual(filesOf(a), filesBefore, 'nothing created next to it (' + (dryRun ? 'dry run' : 'yes') + ', --user)');
        const listed = await command({ before, dryRun }, { uid: self + 1 });
        assert.strictEqual(listed.code, 2, listed.out + listed.err);
        assert.match(listed.err, /the audit files listed first belong to another OS user/);
        assert.match(listed.out, new RegExp('not opened ' + a + ': '));
        assert.deepStrictEqual(filesOf(a), filesBefore, 'nothing created next to it (' + (dryRun ? 'dry run' : 'yes') + ', listing)');
      }
    } finally {
      _setProbeOwnerUidTestOnly(null);
    }
    assert.strictEqual(await older(a, before), 2);
    // Among trails that can be cut: the others are cut, the line, exit 1 (the listing as a store would give it).
    const listing = {
      auditTrailsDueBefore: async () => ({ due: [b], notOpened: [{ userId: a, uid: self + 1 }], failed: [], next: null }),
      existingPathForUser: (id) => storage.existingPathForUser(id),
      forUser: (id) => storage.forUser(id)
    };
    const filesA = filesOf(a);
    const mixed = await command({ before }, { storage: listing });
    assert.strictEqual(mixed.code, 1, mixed.out + mixed.err);
    assert.match(mixed.out, new RegExp('not opened ' + a + ': '));
    assert.match(mixed.out, new RegExp('cut +' + b + ': 1 record'));
    assert.match(mixed.out, /1 not opened \(another OS user\)/);
    assert.deepStrictEqual(filesOf(a), filesA, 'never opened');
    assert.deepStrictEqual([await older(a, before), await older(b, before)], [2, 0]);
  });

  // Mutations caught: the line of a trail that waits dropped; the lines of the trails the listing could not open or examine dropped.
  it('[AAPU10] one line per trail cut, refused, failed, not opened or waiting; none for a trail with nothing due; exit 1', async function () {
    if (!chainOn()) return this.skip();
    const before = T + 1.5 * DAY;
    const c = await trailOf([T, T + DAY]);
    // An old record chained after a young one: it waits.
    const w = await trailOf([T + 10 * DAY, T]);
    const f = await trailOf([T]);
    const quiet = await trailOf([T + 10 * DAY]);
    const n = 'aapunotopened' + cuid().slice(-8);
    const u = 'aapuunreadable' + cuid().slice(-8);
    const listing = {
      auditTrailsDueBefore: async () => ({ due: [c, f, quiet, w].sort(), notOpened: [{ userId: n, uid: 4242 }], failed: [u], next: null }),
      ...(isSqlite() ? { existingPathForUser: (id) => storage.existingPathForUser(id) } : {}),
      forUser: async (id) => {
        if (id === f) throw new Error('the trail of this test cannot be opened');
        return await storage.forUser(id);
      }
    };
    const res = await command({ before }, { storage: listing });
    assert.strictEqual(res.code, 1, res.out + res.err);
    const lines = res.out.split('\n');
    const linesOf = (id) => lines.filter((l) => l.includes(id));
    assert.match(linesOf(c).join('\n'), new RegExp('^cut +' + c + ': 2 record\\(s\\) in 1 cut\\(s\\)$'));
    assert.match(linesOf(w).join('\n'), new RegExp('^waits +' + w + ': 1 record\\(s\\) older than the cut wait: chained after a record not old enough yet \\(seq 1\\)$'));
    assert.match(linesOf(f).join('\n'), new RegExp('^failed +' + f + ': the removal failed \\(see the log\\); 0 record\\(s\\) removed$'));
    assert.match(linesOf(n).join('\n'), new RegExp('^not opened ' + n + ': the audit file .* belongs to the OS user with uid 4242'));
    assert.match(linesOf(u).join('\n'), new RegExp('^failed +' + u + ': its audit file could not be read \\(see the log\\)$'));
    assert.deepStrictEqual(linesOf(quiet), [], 'nothing due: no line');
    assert.match(res.out, /Removed 2 record\(s\) .* from 1 trail\(s\) \(4 visited\); 2 failed; 1 waiting; 1 not opened \(another OS user\)/);
    assert.deepStrictEqual([await older(c, before), await older(w, before), await older(f, before), await count(quiet)], [0, 1, 1, 1]);
  });

  it('[AAPU9] the shape of a first backlog: a trail of many due records cut over several runs stopped by --max-minutes, cuts repeated within a run; it verifies after each', async () => {
    const times = Array.from({ length: 30 }, (_, i) => T + i * 60);
    const a = await trailOf(times);
    const before = T + DAY;
    // Each read of the clock is a minute: a run of 3 minutes makes two cuts of 6 records (batches of 2, 3 a cut).
    let minute = 0;
    const overrides = { batchSize: 2, maxBatches: 3, clock: () => (minute++) * 60000 };
    const removed = [];
    for (let run = 0; run < 5; run++) {
      const res = await command({ before, users: [a], maxMinutes: 3 }, overrides);
      assert.strictEqual(res.code, 0, res.out + res.err);
      const n = Number(/Removed (\d+) record/.exec(res.out)?.[1]);
      removed.push([n, /stopped after --max-minutes 3: run it again to go on/.test(res.out)]);
      assert.deepStrictEqual(await findings(a), [], 'run ' + run);
      if (n === 0) break;
    }
    assert.deepStrictEqual(removed, [[12, true], [12, true], [6, false], [0, false]]);
    assert.strictEqual(await older(a, before), 0);
    assert.deepStrictEqual((await cutRecords(a)).map((r) => [r.content.record.result.trigger, r.content.record.result.removed]), [['cli', 6], ['cli', 6], ['cli', 6], ['cli', 6], ['cli', 6]]);
  });
});
