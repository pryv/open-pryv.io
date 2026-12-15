/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/* global initTests, initCore, getNewFixture, assert */

/**
 * Retention of the platform trail (`audit.platformTrail.retentionDays`).
 * [PTRC] the setting: the values the boot refuses, its advisories, its scope
 * (per core, never in the platform configuration store).
 * [PTRT] the pass: what it removes (an oldest prefix past the cut-off, the
 * trail of this core only), the record of the removal written first (no
 * record, no removal), its cap per pass, its window of a day per core.
 *
 * The pass runs on the real audit storage of the test core with the real
 * clock: the records it removes are written here, dated more than a day ago,
 * in a platform trail emptied before each test.
 */

const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
const retention = require('audit/src/platformTrailRetention.ts');
const { prunePlatformTrailPass } = require('api-server/src/methods/helpers/platformTrailPrune.ts');
const { checkPlatformTrailRetention } = require('../../../config/plugins/config-validation.js');
const { emptyPlatformTrail } = require('test-helpers/src/emptyPlatformTrail.ts');

const DAY = 86400;

/** A configuration reader: `overrides` (colon paths) over the core's. */
function withKeys (config, overrides) {
  return { get: (key) => (Object.hasOwn(overrides, key) ? overrides[key] : config.get(key)) };
}

describe('[PTRC] platform trail retention: the setting', function () {
  const reader = (value, filter) => ({
    get: (key) => {
      if (key === 'audit:platformTrail:retentionDays') return value;
      if (key === 'audit:platformTrail:filter') return filter ?? { methods: { include: ['admin-acts'], exclude: [] } };
      return undefined;
    }
  });

  it('[PTRC1] the boot refuses 0, a value under 30 or over 36500, a fraction, a text; accepts null and 30 to 36500', () => {
    for (const bad of [0, 29, -30, 1.5, '90', 36501, true, {}]) {
      const problems = [];
      checkPlatformTrailRetention(reader(bad), problems);
      assert.strictEqual(problems.length, 1, JSON.stringify(bad));
      assert.deepStrictEqual(problems[0].path, ['audit', 'platformTrail', 'retentionDays']);
      assert.match(problems[0].message, /null \(the trail is kept\) or a whole number of days from 30 to 36500/);
    }
    for (const good of [null, undefined, 30, 365, 2190, 36500]) {
      const problems = [];
      checkPlatformTrailRetention(reader(good), problems);
      assert.deepStrictEqual(problems, [], JSON.stringify(good));
    }
    assert.strictEqual(retention.platformTrailRetentionDays(reader(0)), null, 'a refused value never reads as a retention');
    assert.strictEqual(retention.platformTrailRetentionDays(reader('90')), null);
    assert.strictEqual(retention.platformTrailRetentionDays(reader(90)), 90);
  });

  it('[PTRC2] advisories: under a year; public calls kept with no retention; none by default', () => {
    assert.match(retention.describePlatformTrailRetention(reader(100)).warnings.join('\n'), /is 100: shorter than a year/);
    assert.deepStrictEqual(retention.describePlatformTrailRetention(reader(365)).warnings, []);
    assert.deepStrictEqual(retention.describePlatformTrailRetention(reader(null)).warnings, []);
    const publicKept = reader(null, { methods: { include: ['admin-acts', 'auth.register'], exclude: [] } });
    assert.match(retention.describePlatformTrailRetention(publicKept).warnings.join('\n'), /kept with no limit/);
    const publicLimited = reader(2190, { methods: { include: ['all'], exclude: [] } });
    assert.deepStrictEqual(retention.describePlatformTrailRetention(publicLimited).warnings, []);
    // An exclude-only filter selects every call without an account but the excluded ones.
    const excludeOnly = reader(null, { methods: { include: [], exclude: ['auth.register'] } });
    assert.match(retention.describePlatformTrailRetention(excludeOnly).warnings.join('\n'), /kept with no limit/);
  });

  it('[PTRC6] a retention that can never apply is reported: audit off, or filters that drop the record of a removal', () => {
    const dropped = reader(2190, { methods: { include: ['admin-acts'], exclude: [retention.PRUNED_METHOD_ID] } });
    assert.match(retention.describePlatformTrailRetention(dropped).warnings.join('\n'), /is 2190 but nothing will be removed/);
    const off = { get: (key) => (key === 'audit:active' ? false : reader(2190).get(key)) };
    assert.match(retention.describePlatformTrailRetention(off).warnings.join('\n'), /nothing will be removed/);
    assert.deepStrictEqual(retention.describePlatformTrailRetention(reader(2190)).warnings, [], 'the defaults keep it');
    assert.deepStrictEqual(retention.describePlatformTrailRetention(reader(null, { methods: { include: ['admin-acts'], exclude: [retention.PRUNED_METHOD_ID] } })).warnings, [], 'no retention: nothing to report');
  });

  it('[PTRC3] per core, in the files only: classified core, unknown to the platform configuration store', () => {
    const { findRule } = require('business/src/effectiveConfig/classification.ts');
    const rule = findRule(['audit', 'platformTrail', 'retentionDays']);
    assert.strictEqual(rule?.scope, 'core');
    assert.strictEqual(rule?.class, 'public');
    const { SCHEMA } = require('business/src/platformConfig/schema.ts');
    const { keyDef } = require('business/src/platformConfig/index.ts');
    assert.strictEqual(SCHEMA['audit.platformTrail.retentionDays'], undefined);
    assert.strictEqual(keyDef('audit.platformTrail.retentionDays'), null, 'a write through /system/admin/platform-config is refused');
  });

  it('[PTRC7] pruneOnlyExported: a boolean, per core in the files only; on with no retention, or exports not recorded, is warned', () => {
    const withWatermark = (value, retentionDays = 2190, filter) => ({
      get: (key) => (key === 'audit:platformTrail:pruneOnlyExported' ? value : reader(retentionDays, filter).get(key))
    });
    for (const bad of ['yes', 'true', 1, 0, {}]) {
      const problems = [];
      checkPlatformTrailRetention(withWatermark(bad), problems);
      assert.strictEqual(problems.length, 1, JSON.stringify(bad));
      assert.deepStrictEqual(problems[0].path, ['audit', 'platformTrail', 'pruneOnlyExported']);
      assert.match(problems[0].message, /must be true or false/);
      assert.strictEqual(retention.platformTrailPruneOnlyExported(withWatermark(bad)), true, 'a refused value reads as on: never a removal on a doubt');
    }
    for (const good of [true, false, null, undefined]) {
      const problems = [];
      checkPlatformTrailRetention(withWatermark(good), problems);
      assert.deepStrictEqual(problems, [], JSON.stringify(good));
    }
    assert.strictEqual(retention.platformTrailPruneOnlyExported(withWatermark(undefined)), false);
    assert.strictEqual(retention.platformTrailPruneOnlyExported(withWatermark(false)), false);
    assert.deepStrictEqual(retention.describePlatformTrailRetention(withWatermark(true)).warnings, []);
    assert.match(retention.describePlatformTrailRetention(withWatermark(true, null)).warnings.join('\n'), /pruneOnlyExported is true and audit\.platformTrail\.retentionDays is null/);
    const unrecorded = withWatermark(true, 2190, { methods: { include: ['admin-acts'], exclude: [retention.EXPORTED_METHOD_ID] } });
    assert.match(retention.describePlatformTrailRetention(unrecorded).warnings.join('\n'), /pruneOnlyExported is true but nothing will be removed/);
    const { findRule } = require('business/src/effectiveConfig/classification.ts');
    assert.deepStrictEqual([findRule(['audit', 'platformTrail', 'pruneOnlyExported'])?.scope, findRule(['audit', 'platformTrail', 'pruneOnlyExported'])?.class], ['core', 'public']);
    assert.strictEqual(require('business/src/platformConfig/index.ts').keyDef('audit.platformTrail.pruneOnlyExported'), null);
  });

  it('[PTRC8] the latest cut allowed: the retention\'s, else (a removal by hand) 30 days ago', () => {
    const now = 1800000000000;
    assert.strictEqual(retention.latestCutAllowed(400, now), now / 1000 - 400 * DAY);
    assert.strictEqual(retention.latestCutAllowed(null, now), now / 1000 - 30 * DAY);
  });
});

describe('[PTRT] platform trail retention: the pass', function () {
  this.timeout(60000);

  let config, storage, trail, platformDB, stateKey, runKey;
  let n = 0;

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    platformDB = require('storages').platformDB;
    stateKey = retention.PRUNE_STATE_PREFIX + String(config.get('core:id') ?? 'single');
    runKey = retention.PRUNE_RUN_STATE_PREFIX + String(config.get('core:id') ?? 'single');
  });

  // The platform trail emptied (records, audit chain, checkpoints), and the windows released, before each test: the
  // records written here are then in the audit chain in their time order, as a trail written live is (a record
  // backdated above a later one in the chain waits: the cut of a prune never leaves a chained record below it).
  async function reset () {
    if (trail == null) return;
    await emptyPlatformTrail(trail);
    await platformDB.deleteAccessState(stateKey);
    await platformDB.deleteAccessState(runKey);
  }
  beforeEach(reset);
  after(reset);

  /** Writes a record `daysAgo` old in the trail; its id. */
  async function writeOld (daysAgo, into = trail) {
    const time = Date.now() / 1000 - daysAgo * DAY - (++n) / 1000;
    const id = 'ptrt-' + Date.now().toString(36) + '-' + n;
    await into.createEvent({
      id,
      streamIds: ['access-ptrt', 'action-ptrt.record'],
      type: 'audit-log/pryv-api',
      time,
      endTime: time,
      created: time,
      createdBy: 'system',
      modified: time,
      modifiedBy: 'system',
      content: { action: 'ptrt.record', record: { subject: { via: 'admin-key' } } }
    });
    return id;
  }

  const exists = async (id, into = trail) => (await into.getOneEvent(id)) != null;
  const allPruned = async () => await trail.getEvents({
    query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + retention.PRUNED_METHOD_ID] }]] }],
    options: { sort: { time: 1 } }
  });
  /** The ids of the removal records written so far (`seen` of prunedRecords). */
  const seenPruned = async () => new Set((await allPruned()).map((e) => e.id));
  /** The removal records written since `seen`, oldest first. */
  const prunedRecords = async (seen) => (await allPruned()).filter((e) => !seen.has(e.id));
  const at30 = () => withKeys(config, { 'audit:platformTrail:retentionDays': 30 });

  it('[PTRT1] off at null (the default): no pass, nothing removed', async () => {
    const id = await writeOld(400);
    assert.strictEqual(config.get('audit:platformTrail:retentionDays'), null, 'the default keeps the trail');
    assert.strictEqual(config.get('audit:platformTrail:pruneOnlyExported'), false, 'the export watermark is off by default');
    assert.strictEqual(await prunePlatformTrailPass(config), null);
    assert.ok(await exists(id));
  });

  it('[PTRT2] removes the records older than the retention, oldest first, nothing newer', async () => {
    const old = [await writeOld(50), await writeOld(40), await writeOld(31)];
    const kept = await writeOld(29);
    const outcome = await prunePlatformTrailPass(at30());
    assert.deepStrictEqual(outcome, { status: 'pruned', removed: 3, capped: false });
    for (const id of old) assert.ok(!(await exists(id)), id);
    assert.ok(await exists(kept));
  });

  it('[PTRT3] the record of the removal: subject system, the range removed, reserved fields; it survives its own pass', async () => {
    const since = await seenPruned();
    const old = [await writeOld(60), await writeOld(45)];
    const first = await trail.getOneEvent(old[0]);
    const last = await trail.getOneEvent(old[1]);
    await prunePlatformTrailPass(at30());
    const records = await prunedRecords(since);
    assert.strictEqual(records.length, 1, JSON.stringify(records));
    const r = records[0];
    assert.ok(r.streamIds.includes('access-system'), JSON.stringify(r.streamIds));
    assert.deepStrictEqual(r.content.record.subject, { via: 'system' });
    assert.deepStrictEqual(r.content.record.target, { trail: 'platform-trail' });
    assert.deepStrictEqual(r.content.record.diff, { retentionDays: 30 });
    const result = r.content.record.result;
    assert.strictEqual(result.removed, 2);
    assert.deepStrictEqual(result.first, { time: first.time, id: first.id });
    assert.deepStrictEqual(result.last, { time: last.time, id: last.id });
    assert.strictEqual(result.capped, false);
    assert.strictEqual(result.exportRef, null);
    if (config.get('audit:chain:active') === true) {
      // The records removed are chained: the anchor at the cut, unsigned without a checkpoint key, stored in the trail.
      assert.deepStrictEqual([result.anchor?.reason, result.anchor?.keyId, result.anchor?.signature], ['prune', null, null]);
      assert.ok((await trail.auditCheckpoints()).some((c) => c.reason === 'prune' && c.seq === result.anchor.seq && c.rowHash === result.anchor.rowHash));
    } else {
      assert.strictEqual(result.anchor, null);
    }
    assert.strictEqual(result.trigger, 'pass');
    assert.ok(!('exportedUntil' in result), 'no watermark field when pruneOnlyExported is off');
    assert.ok(Math.abs(result.cutoffTime - (Date.now() / 1000 - 30 * DAY)) < 60, String(result.cutoffTime));
    assert.ok(r.time > result.cutoffTime, 'never inside the range it describes');
    assert.ok(await exists(r.id), 'kept after the pass');
  });

  it('[PTRT4] no record, no removal: a record not written, or one the audit filters would not keep, leaves every record; the window is released', async () => {
    const id = await writeOld(40);
    const unrecorded = await prunePlatformTrailPass(at30(), { record: async () => false });
    assert.deepStrictEqual(unrecorded, { status: 'unrecorded', removed: 0, capped: false });
    assert.ok(await exists(id), 'not removed');
    const failing = await prunePlatformTrailPass(at30(), { record: async () => { throw new Error('storage down'); } });
    assert.strictEqual(failing.status, 'unrecorded');
    assert.ok(await exists(id), 'not removed');
    // The operator's filters exclude the record of a removal: it would be written nowhere.
    const excluded = withKeys(config, {
      'audit:platformTrail:retentionDays': 30,
      'audit:platformTrail:filter': { methods: { include: ['admin-acts'], exclude: [retention.PRUNED_METHOD_ID] } }
    });
    assert.strictEqual((await prunePlatformTrailPass(excluded)).status, 'unrecorded');
    assert.ok(await exists(id), 'not removed');
    assert.strictEqual((await prunePlatformTrailPass(at30())).status, 'pruned', 'the window was released each time');
    assert.ok(!(await exists(id)));
  });

  it('[PTRT5] the record is written before the removal: a removal that fails leaves the record and the records', async () => {
    const since = await seenPruned();
    const id = await writeOld(40);
    const broken = {
      pruneRange: (...a) => trail.pruneRange(...a),
      getEvents: (...a) => trail.getEvents(...a),
      pruneThrough: async () => { throw new Error('removal failed'); }
    };
    const outcome = await prunePlatformTrailPass(at30(), { trail: broken });
    assert.strictEqual(outcome.status, 'failed');
    assert.ok(await exists(id), 'not removed');
    assert.strictEqual((await prunedRecords(since)).length, 1, 'recorded before');
    // The next pass (the window released) removes them and records it again.
    assert.strictEqual((await prunePlatformTrailPass(at30())).status, 'pruned');
    assert.strictEqual((await prunedRecords(since)).length, 2);
  });

  it('[PTRT6] at most a cap per pass: the record says capped, the window is released, the next pass goes on; then a day\'s window', async () => {
    const since = await seenPruned();
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await writeOld(40 + 6 - i));
    const small = { batchSize: 2, maxBatches: 2 };
    assert.deepStrictEqual(await prunePlatformTrailPass(at30(), small), { status: 'pruned', removed: 4, capped: true });
    for (const id of ids.slice(0, 4)) assert.ok(!(await exists(id)), 'the oldest first: ' + id);
    for (const id of ids.slice(4)) assert.ok(await exists(id), id);
    assert.deepStrictEqual(await prunePlatformTrailPass(at30(), small), { status: 'pruned', removed: 2, capped: false });
    const records = await prunedRecords(since);
    assert.deepStrictEqual(records.map((r) => [r.content.record.result.removed, r.content.record.result.capped]), [[4, true], [2, false]]);
    const later = await writeOld(35);
    assert.deepStrictEqual(await prunePlatformTrailPass(at30(), small), { status: 'busy', removed: 0, capped: false }, 'once a day per core');
    assert.ok(await exists(later));
  });

  it('[PTRT7] nothing to remove: no record written, the window held for the day', async () => {
    const since = await seenPruned();
    assert.deepStrictEqual(await prunePlatformTrailPass(at30()), { status: 'nothing', removed: 0, capped: false });
    assert.deepStrictEqual(await prunedRecords(since), []);
    assert.strictEqual((await prunePlatformTrailPass(at30())).status, 'busy');
  });

  it('[PTRT8] audit off: no pass', async () => {
    const id = await writeOld(40);
    assert.strictEqual(await prunePlatformTrailPass(withKeys(config, { 'audit:platformTrail:retentionDays': 30, 'audit:active': false })), null);
    assert.ok(await exists(id));
  });

  it('[PTRT9] an account\'s own audit trail is never touched', async () => {
    const fixtures = getNewFixture();
    try {
      const user = await fixtures.user('ptrt' + Date.now().toString(36));
      const own = await storage.forUser(user.attrs.id);
      const ownOld = await writeOld(400, own);
      await writeOld(400);
      assert.strictEqual((await prunePlatformTrailPass(at30())).status, 'pruned');
      assert.ok(await exists(ownOld, own), 'the account\'s record stays');
    } finally {
      await fixtures.clean();
    }
  });

  it('[PTRT10] the record is read back before any removal: a writer that reports success and stores nothing removes nothing', async () => {
    const id = await writeOld(40);
    assert.deepStrictEqual(await prunePlatformTrailPass(at30(), { record: async () => true }), { status: 'unrecorded', removed: 0, capped: false });
    assert.ok(await exists(id), 'not removed');
    assert.strictEqual((await prunePlatformTrailPass(at30())).status, 'pruned', 'the window was released');
  });

  /** An export record in the trail, dated two days ago (removed by `reset`, never by a 30-day pass). */
  async function writeExportRecord (result, n, type = 'audit-log/pryv-api') {
    const time = Date.now() / 1000 - 2 * DAY + n;
    await trail.createEvent({
      id: 'ptrt-export-' + Date.now().toString(36) + '-' + n,
      streamIds: ['access-admin-cli', 'action-' + retention.EXPORTED_METHOD_ID],
      type,
      time,
      endTime: time,
      created: time,
      createdBy: 'system',
      modified: time,
      modifiedBy: 'system',
      content: { action: retention.EXPORTED_METHOD_ID, source: { name: 'admin-cli' }, record: { subject: { via: 'cli', osUser: 'test' }, result } }
    });
  }

  it('[PTRT11] exportRef: the newest recorded export whose range covers the removed records; none covering: null', async () => {
    const since = await seenPruned();
    await writeOld(45);
    await writeOld(40);
    const now = Date.now() / 1000;
    await writeExportRecord({ fromTime: null, toTime: now - 35 * DAY, count: 7, first: null, last: null, sha256: 'a'.repeat(64) }, 0);
    // Newer, but starts after the first record removed: does not cover.
    await writeExportRecord({ fromTime: now - 41 * DAY, toTime: now - 35 * DAY, count: 1, first: null, last: null, sha256: 'b'.repeat(64) }, 1);
    assert.strictEqual((await prunePlatformTrailPass(at30())).status, 'pruned');
    const [r] = await prunedRecords(since);
    const ref = r.content.record.result.exportRef;
    assert.strictEqual(ref.sha256, 'a'.repeat(64));
    assert.strictEqual(ref.fromTime, null);
    assert.ok(Math.abs(ref.toTime - (now - 35 * DAY)) < 1);
    assert.strictEqual(ref.count, 7);
    assert.ok(typeof ref.recordId === 'string');
    await reset();
    const since2 = await seenPruned();
    await writeOld(45);
    await writeExportRecord({ fromTime: null, toTime: Date.now() / 1000 - 50 * DAY, count: 1, first: null, last: null, sha256: 'c'.repeat(64) }, 2);
    await prunePlatformTrailPass(at30());
    assert.strictEqual((await prunedRecords(since2))[0].content.record.result.exportRef, null, 'ends before the last record removed');
  });

  it('[PTRT12] never more removed than recorded: older records written after the range read wait for the next pass', async () => {
    const since = await seenPruned();
    for (const d of [45, 40, 35]) await writeOld(d);
    let injected = false;
    const racing = {
      pruneRange: async (...a) => {
        const range = await trail.pruneRange(...a);
        if (!injected) {
          injected = true;
          await writeOld(60);
          await writeOld(59);
        }
        return range;
      },
      pruneThrough: (...a) => trail.pruneThrough(...a),
      getEvents: (...a) => trail.getEvents(...a)
    };
    const outcome = await prunePlatformTrailPass(at30(), { trail: racing });
    const recorded = (await prunedRecords(since))[0].content.record.result.removed;
    assert.strictEqual(recorded, 3);
    assert.deepStrictEqual(outcome, { status: 'pruned', removed: 3, capped: false });
    assert.strictEqual((await trail.pruneRange(Date.now() / 1000 - 30 * DAY, 100)).count, 2, 'two records due at the next pass');
  });

  it('[PTRT13] two passes at once: one runs, the other finds the window held; one record', async () => {
    const since = await seenPruned();
    await writeOld(40);
    const outcomes = await Promise.all([prunePlatformTrailPass(at30()), prunePlatformTrailPass(at30())]);
    assert.deepStrictEqual(outcomes.map((o) => o.status).sort(), ['busy', 'pruned']);
    assert.strictEqual((await prunedRecords(since)).length, 1);
  });

  it('[PTRT14] a storage that does not keep the trail, or cannot remove from it: no pass', async () => {
    const id = await writeOld(40);
    assert.strictEqual(await prunePlatformTrailPass(at30(), { storage: { acceptsPlatformTrail: () => false, forUser: async () => trail } }), null);
    const readOnly = { getEvents: (...a) => trail.getEvents(...a) };
    assert.strictEqual(await prunePlatformTrailPass(at30(), { storage: { acceptsPlatformTrail: () => true, forUser: async () => readOnly } }), null);
    assert.ok(await exists(id));
  });

  const quiet = { info () {}, warn () {}, error () {} };
  /** The removal by hand (bin/admin.js audit prune) as the tool runs it, on the trail of the test core. */
  const byHand = (deps) => retention.prunePlatformTrail({
    trigger: 'cli',
    trail,
    state: platformDB,
    coreId: String(config.get('core:id') ?? 'single'),
    logger: quiet,
    ...deps
  });

  it('[PTRT15] a removal by hand: refused past the retention (none set: 30 days ago), its record read back too, never while the other runs', async () => {
    const id = await writeOld(40);
    const never = async () => { throw new Error('no record expected'); };
    const now = Date.now() / 1000;
    assert.strictEqual((await byHand({ retentionDays: null, before: now - 29 * DAY, record: never })).status, 'refused');
    assert.strictEqual((await byHand({ retentionDays: 400, before: now - 100 * DAY, record: never })).status, 'refused');
    assert.strictEqual((await byHand({ retentionDays: null, record: never })).status, 'refused', 'no retention and no cut asked');
    assert.strictEqual((await byHand({ retentionDays: null, before: NaN, record: never })).status, 'refused', 'NaN');
    assert.strictEqual((await byHand({ retentionDays: null, before: Infinity, record: never })).status, 'refused', 'Infinity');
    assert.strictEqual((await byHand({ retentionDays: 400, before: -Infinity, record: never })).status, 'refused', '-Infinity');
    assert.ok(await exists(id), 'not removed');
    assert.deepStrictEqual(await byHand({ retentionDays: null, before: now - 31 * DAY, record: async () => true }), { status: 'unrecorded', removed: 0, capped: false });
    assert.ok(await exists(id), 'a record reported written but not in the trail: not removed');
    assert.strictEqual(await platformDB.getAccessState(runKey), null, 'the run window is released after an unrecorded run');
    // While a removal by hand runs, the daily pass waits, and leaves its day free.
    assert.ok(await platformDB.setAccessStateIfAbsent(runKey, { at: Date.now() }, Date.now() + 60000));
    assert.strictEqual((await prunePlatformTrailPass(at30())).status, 'busy');
    assert.strictEqual((await byHand({ retentionDays: null, before: now - 31 * DAY, record: never })).status, 'busy');
    await platformDB.deleteAccessState(runKey);
    assert.strictEqual((await prunePlatformTrailPass(at30())).status, 'pruned', 'the day was not taken by the busy pass');
    assert.ok(!(await exists(id)));
  });

  it('[PTRT16] a run does not release a run window another run has taken over', async () => {
    const deleted = [];
    const state = {
      setAccessStateIfAbsent: (...a) => platformDB.setAccessStateIfAbsent(...a),
      // The window now holds another run's token (this run outlived its hour).
      getAccessState: async () => ({ value: { token: 'another-run' } }),
      deleteAccessState: async (key) => { deleted.push(key); }
    };
    const outcome = await byHand({ retentionDays: null, before: Date.now() / 1000 - 31 * DAY, state, record: async () => { throw new Error('nothing to record'); } });
    assert.strictEqual(outcome.status, 'nothing');
    assert.deepStrictEqual(deleted, [], 'not released');
    assert.ok(await platformDB.getAccessState(runKey) != null);
    await platformDB.deleteAccessState(runKey);
    // Its own window: released.
    assert.strictEqual((await byHand({ retentionDays: null, before: Date.now() / 1000 - 31 * DAY, record: async () => false })).status, 'nothing');
    assert.strictEqual(await platformDB.getAccessState(runKey), null);
  });

  const watermarked = (retentionDays = 30) => withKeys(config, { 'audit:platformTrail:retentionDays': retentionDays, 'audit:platformTrail:pruneOnlyExported': true });

  it('[PTRW1] pruneOnlyExported, no recorded export covers the records: nothing removed nor recorded, the count left said', async () => {
    const since = await seenPruned();
    const ids = [await writeOld(45), await writeOld(40)];
    // An export that ends before the oldest record covers nothing.
    await writeExportRecord({ fromTime: null, toTime: Date.now() / 1000 - 50 * DAY, count: 1, first: null, last: null, sha256: 'e'.repeat(64) }, 0);
    assert.deepStrictEqual(await prunePlatformTrailPass(watermarked()), { status: 'unexported', removed: 0, capped: false, heldBack: 2 });
    for (const id of ids) assert.ok(await exists(id), id);
    assert.deepStrictEqual(await prunedRecords(since), []);
  });

  it('[PTRW2] pruneOnlyExported: the cut stops where the recorded export stops; the record says so', async () => {
    const since = await seenPruned();
    const now = Date.now() / 1000;
    const gone = [await writeOld(50), await writeOld(45)];
    const kept = await writeOld(40);
    await writeExportRecord({ fromTime: null, toTime: now - 42 * DAY, count: 2, first: null, last: null, sha256: 'd'.repeat(64) }, 0);
    assert.deepStrictEqual(await prunePlatformTrailPass(watermarked()), { status: 'pruned', removed: 2, capped: false, heldBack: 1 });
    for (const id of gone) assert.ok(!(await exists(id)), id);
    assert.ok(await exists(kept), 'not in an export: kept');
    const [r] = await prunedRecords(since);
    assert.deepStrictEqual(r.content.record.diff, { retentionDays: 30, pruneOnlyExported: true });
    const result = r.content.record.result;
    assert.ok(Math.abs(result.exportedUntil - (now - 42 * DAY)) < 1, String(result.exportedUntil));
    assert.strictEqual(result.cutoffTime, result.exportedUntil, 'the cut is where the export stops');
    assert.strictEqual(result.exportRef.sha256, 'd'.repeat(64));
    assert.strictEqual(result.trigger, 'pass');
  });

  it('[PTRW3] pruneOnlyExported never goes past the retention, whatever the exports cover', async () => {
    const since = await seenPruned();
    const gone = await writeOld(40);
    const young = await writeOld(29);
    await writeExportRecord({ fromTime: null, toTime: Date.now() / 1000 - 3 * DAY, count: 2, first: null, last: null, sha256: 'f'.repeat(64) }, 0);
    assert.deepStrictEqual(await prunePlatformTrailPass(watermarked()), { status: 'pruned', removed: 1, capped: false, heldBack: 0 });
    assert.ok(!(await exists(gone)));
    assert.ok(await exists(young), 'younger than the retention: kept');
    const result = (await prunedRecords(since))[0].content.record.result;
    assert.ok(Math.abs(result.cutoffTime - (Date.now() / 1000 - 30 * DAY)) < 60);
    assert.ok(result.exportedUntil > result.cutoffTime);
  });

  it('[PTRW4] pruneOnlyExported: consecutive exports join; a missing range stops the cut until an export fills it', async () => {
    const now = Date.now() / 1000;
    // The third record is in the range no export holds; the fourth in a later export.
    const ids = [await writeOld(60), await writeOld(50), await writeOld(44.5), await writeOld(40)];
    await writeExportRecord({ fromTime: null, toTime: now - 55 * DAY, count: 1, first: null, last: null, sha256: '1'.repeat(64) }, 0);
    await writeExportRecord({ fromTime: now - 55 * DAY, toTime: now - 45 * DAY, count: 1, first: null, last: null, sha256: '2'.repeat(64) }, 1);
    await writeExportRecord({ fromTime: now - 44 * DAY, toTime: now - 35 * DAY, count: 1, first: null, last: null, sha256: '3'.repeat(64) }, 2);
    assert.deepStrictEqual(await prunePlatformTrailPass(watermarked()), { status: 'pruned', removed: 2, capped: false, heldBack: 2 });
    assert.ok(!(await exists(ids[0])) && !(await exists(ids[1])));
    assert.ok(await exists(ids[2]) && await exists(ids[3]), 'from the missing range on: kept');
    await platformDB.deleteAccessState(stateKey);
    assert.deepStrictEqual(await prunePlatformTrailPass(watermarked()), { status: 'unexported', removed: 0, capped: false, heldBack: 2 }, 'still missing');
    await writeExportRecord({ fromTime: now - 45 * DAY, toTime: now - 44 * DAY, count: 1, first: null, last: null, sha256: '4'.repeat(64) }, 3);
    await platformDB.deleteAccessState(stateKey);
    assert.deepStrictEqual(await prunePlatformTrailPass(watermarked()), { status: 'pruned', removed: 2, capped: false, heldBack: 0 });
    assert.ok(!(await exists(ids[2])) && !(await exists(ids[3])));
  });

  it('[PTRW5] pruneOnlyExported: the recorded exports cannot be read: nothing removed', async () => {
    const id = await writeOld(40);
    await writeExportRecord({ fromTime: null, toTime: Date.now() / 1000 - 3 * DAY, count: 1, first: null, last: null, sha256: '5'.repeat(64) }, 0);
    const blind = {
      pruneRange: (...a) => trail.pruneRange(...a),
      pruneThrough: (...a) => trail.pruneThrough(...a),
      getEvents: async (params) => {
        if (JSON.stringify(params).includes(retention.EXPORTED_METHOD_ID)) throw new Error('read failed');
        return await trail.getEvents(params);
      }
    };
    assert.strictEqual((await prunePlatformTrailPass(watermarked(), { trail: blind })).status, 'failed');
    assert.ok(await exists(id), 'not removed');
  });

  it('[PTRW6] pruneOnlyExported: exports recorded in any order, overlapping, join', async () => {
    const now = Date.now() / 1000;
    const ids = [await writeOld(60), await writeOld(50), await writeOld(40)];
    await writeExportRecord({ fromTime: now - 52 * DAY, toTime: now - 38 * DAY, count: 2, first: null, last: null, sha256: '6'.repeat(64) }, 0);
    await writeExportRecord({ fromTime: null, toTime: now - 55 * DAY, count: 1, first: null, last: null, sha256: '7'.repeat(64) }, 1);
    await writeExportRecord({ fromTime: now - 58 * DAY, toTime: now - 50 * DAY, count: 1, first: null, last: null, sha256: '8'.repeat(64) }, 2);
    assert.deepStrictEqual(await prunePlatformTrailPass(watermarked()), { status: 'pruned', removed: 3, capped: false, heldBack: 0 });
    for (const id of ids) assert.ok(!(await exists(id)), id);
  });

  it('[PTRW7] pruneOnlyExported: a refused or malformed export record, or one starting after the oldest record, covers nothing', async () => {
    const now = Date.now() / 1000;
    const ids = [await writeOld(45), await writeOld(40)];
    const whole = { fromTime: null, toTime: now - 3 * DAY, count: 2, first: null, last: null, sha256: '9'.repeat(64) };
    await writeExportRecord(whole, 0, 'audit-log/pryv-api-error');
    await writeExportRecord({ ...whole, fromTime: 'start' }, 1);
    await writeExportRecord({ ...whole, toTime: String(now - 3 * DAY) }, 2);
    await writeExportRecord({ ...whole, sha256: null }, 3);
    await writeExportRecord({ ...whole, fromTime: now - 44 * DAY }, 4);
    assert.deepStrictEqual(await prunePlatformTrailPass(watermarked()), { status: 'unexported', removed: 0, capped: false, heldBack: 2 });
    for (const id of ids) assert.ok(await exists(id), id);
  });
});
