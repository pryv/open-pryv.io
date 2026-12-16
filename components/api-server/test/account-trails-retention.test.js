/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/* global assert, initTests */

/**
 * [ATRC] Retention of the accounts' audit trails
 * (`audit.accountTrails.retentionDays`), the setting: the values the boot
 * refuses, its advisories, its scope (per core, never in the platform
 * configuration store), the line the boot logs.
 */

const retention = require('audit/src/accountTrailsRetention.ts');
const { ACCOUNT_PRUNED_METHOD_ID } = require('audit/src/trailRetention.ts');
const { checkAccountTrailsRetention } = require('../../../config/plugins/config-validation.js');

describe('[ATRC] account trails retention: the setting', function () {
  /** A configuration reader: the retention, then `others` (colon paths); anything else absent (the shipped defaults apply). */
  const reader = (value, others = {}) => ({
    get: (key) => {
      if (key === 'audit:accountTrails:retentionDays') return value;
      return Object.hasOwn(others, key) ? others[key] : undefined;
    }
  });
  const warnings = (r) => retention.describeAccountTrailsRetention(r).warnings;

  it('[ATRC1] the boot refuses 0, a value under 30 or over 36500, a fraction, a text; accepts null and 30 to 36500', () => {
    for (const bad of [0, 29, -30, 1.5, '90', 36501, true, {}, []]) {
      const problems = [];
      checkAccountTrailsRetention(reader(bad), problems);
      assert.strictEqual(problems.length, 1, JSON.stringify(bad));
      assert.deepStrictEqual(problems[0].path, ['audit', 'accountTrails', 'retentionDays']);
      assert.match(problems[0].message, /must be null \(the account trails are kept\) or a whole number of days from 30 to 36500/);
      assert.deepStrictEqual(problems[0].payload, { value: bad });
      assert.strictEqual(retention.accountTrailsRetentionDays(reader(bad)), null, 'a refused value never reads as a retention: ' + JSON.stringify(bad));
    }
    for (const good of [null, undefined, 30, 365, 2190, 36500]) {
      const problems = [];
      checkAccountTrailsRetention(reader(good), problems);
      assert.deepStrictEqual(problems, [], JSON.stringify(good));
    }
    assert.strictEqual(retention.accountTrailsRetentionDays(reader(undefined)), null);
    assert.strictEqual(retention.accountTrailsRetentionDays(reader(90)), 90);
    assert.strictEqual(retention.accountTrailsRetentionDays({ get: () => { throw new Error('unreadable'); } }), null);
  });

  it('[ATRC2] advisories: under a year (the obligations named); none at null or from a year with the defaults', () => {
    const short = warnings(reader(90)).join('\n');
    assert.match(short, /audit\.accountTrails\.retentionDays is 90: shorter than a year\. The records of who accessed an account's data are removed after that\./);
    assert.match(short, /HIPAA keeps the documentation of the Security Rule six years, 164\.316\(b\)\(2\)/);
    assert.match(short, /GDPR Art\.5\(1\)\(e\)/);
    assert.match(short, /keep your backups accordingly/);
    assert.deepStrictEqual(warnings(reader(29)), [], 'a refused value is a problem, not a warning');
    assert.deepStrictEqual(warnings(reader(365)), []);
    assert.deepStrictEqual(warnings(reader(2190)), []);
    assert.deepStrictEqual(warnings(reader(null)), []);
    assert.deepStrictEqual(warnings(reader(null, { 'audit:active': false, 'audit:onUserDelete': 'keep' })), [], 'no retention: nothing to report');
  });

  it('[ATRC3] a retention whose record of a cut would not be kept is reported (nothing will be removed): audit off, or a storage filter that drops it', () => {
    const unkept = /audit\.accountTrails\.retentionDays is 2190 but nothing will be removed/;
    assert.match(warnings(reader(2190, { 'audit:active': false })).join('\n'), unkept);
    const excluded = { methods: { include: ['all'], exclude: [ACCOUNT_PRUNED_METHOD_ID] } };
    assert.match(warnings(reader(2190, { 'audit:storage:filter': excluded })).join('\n'), unkept);
    const other = { methods: { include: ['events.get'], exclude: [] } };
    assert.match(warnings(reader(2190, { 'audit:storage:filter': other })).join('\n'), unkept);
    assert.strictEqual(retention.accountTrailKeeps(reader(2190), ACCOUNT_PRUNED_METHOD_ID), true, 'the defaults keep it');
    assert.strictEqual(retention.accountTrailKeeps(reader(2190, { 'audit:active': true, 'audit:storage:filter': { methods: { include: ['account.all'], exclude: [] } } }), ACCOUNT_PRUNED_METHOD_ID), true);
  });

  it('[ATRC4] the kept trails of erased accounts (audit.onUserDelete: keep) are cut too: a warning', () => {
    assert.match(warnings(reader(2190, { 'audit:onUserDelete': 'keep' })).join('\n'),
      /audit\.accountTrails\.retentionDays is 2190 and audit\.onUserDelete is keep: the kept trails of erased accounts are cut too/);
    assert.deepStrictEqual(warnings(reader(2190, { 'audit:onUserDelete': 'erase' })), []);
  });

  // Mutation caught: the chain-off warning dropped (or read from an absent key).
  it('[ATRC10] a retention set while audit.chain.active is false is reported (nothing removed from a chained trail); none when the key is absent or true', () => {
    const off = /audit\.accountTrails\.retentionDays is 2190 and audit\.chain\.active is false: nothing is removed from a trail that has a chain/;
    const w = warnings(reader(2190, { 'audit:chain:active': false }));
    assert.strictEqual(w.filter((x) => off.test(x)).length, 1, JSON.stringify(w));
    assert.match(w.join('\n'), /Set the retention to null while the chain is off/);
    assert.deepStrictEqual(warnings(reader(2190, { 'audit:chain:active': true })), []);
    assert.deepStrictEqual(warnings(reader(2190)), [], 'absent: the shipped default (on)');
    assert.deepStrictEqual(warnings(reader(null, { 'audit:chain:active': false })), [], 'no retention: nothing to report');
    assert.ok(!warnings(reader(2190, { 'audit:chain:active': false, 'audit:active': false })).some((x) => off.test(x)), 'audit off: the "nothing will be removed" line says it');
  });

  it('[ATRC6] per core, in the files only: classified core, unknown to the platform configuration store', () => {
    const { findRule } = require('business/src/effectiveConfig/classification.ts');
    const rule = findRule(['audit', 'accountTrails', 'retentionDays']);
    assert.deepStrictEqual([rule?.scope, rule?.class], ['core', 'public']);
    const { SCHEMA, CORE_SCHEMA } = require('business/src/platformConfig/schema.ts');
    const { keyDef, coreKeyDef } = require('business/src/platformConfig/index.ts');
    assert.strictEqual(SCHEMA['audit.accountTrails.retentionDays'], undefined);
    assert.strictEqual(CORE_SCHEMA['audit.accountTrails.retentionDays'], undefined);
    assert.strictEqual(keyDef('audit.accountTrails.retentionDays'), null, 'a write through /system/admin/platform-config is refused');
    assert.strictEqual(coreKeyDef('audit.accountTrails.retentionDays'), null, 'nor through the core configuration');
  });

  it('[ATRC7] the boot logs one line when a retention is set, none otherwise', () => {
    assert.strictEqual(retention.accountTrailsRetentionLine(reader(90)), 'Audit retention: account trails cut at 90 days');
    assert.strictEqual(retention.accountTrailsRetentionLine(reader(null)), null);
    assert.strictEqual(retention.accountTrailsRetentionLine(reader(0)), null);
  });

  it('[ATRC8] the shipped default keeps every account trail', async () => {
    await initTests();
    const config = await require('@pryv/boiler').getConfig();
    assert.strictEqual(config.get('audit:accountTrails:retentionDays'), null);
    assert.strictEqual(retention.accountTrailsRetentionDays(config), null);
  });

  it('[ATRC9] the boot runs the check: a refused value is a problem of the configuration, a short one a warning', async () => {
    await initTests();
    const config = await require('@pryv/boiler').getConfig();
    const { validate, collectWarnings } = require('../../../config/plugins/config-validation.js');
    const withRetention = (value) => ({ get: (key) => (key === 'audit:accountTrails:retentionDays' ? value : config.get(key)) });
    const ours = (problems) => problems.filter((p) => p.path?.join('.') === 'audit.accountTrails.retentionDays');
    assert.strictEqual(ours(await validate(withRetention(0))).length, 1);
    assert.deepStrictEqual(ours(await validate(withRetention(2190))), []);
    assert.ok(collectWarnings(withRetention(90)).some((w) => /audit\.accountTrails\.retentionDays is 90: shorter than a year/.test(w)));
    assert.ok(!collectWarnings(withRetention(2190)).some((w) => /audit\.accountTrails/.test(w)));
    const chainOff = { get: (key) => (key === 'audit:accountTrails:retentionDays' ? 2190 : key === 'audit:chain:active' ? false : config.get(key)) };
    assert.ok(collectWarnings(chainOff).some((w) => /audit\.accountTrails\.retentionDays is 2190 and audit\.chain\.active is false/.test(w)));
  });
});

describe('[ATRP] account trails retention: the pass of the core', function () {
  it('[ATRP1] the retention null: no pass, no trail listed nor opened; set: the pass lists the due trails', async () => {
    await initTests();
    const config = await require('@pryv/boiler').getConfig();
    const { pruneAccountTrailsPass } = require('api-server/src/methods/helpers/accountTrailsPrune.ts');
    const seen = [];
    const storage = {
      auditTrailsDueBefore: async () => { seen.push('listed'); return { due: [], notOpened: [], failed: [], next: null }; },
      forUser: async (id) => { seen.push(id); return {}; }
    };
    const withKeys = (o) => ({ get: (key) => (Object.hasOwn(o, key) ? o[key] : config.get(key)) });
    const options = { storage, state: null, record: async () => false, recordPass: async () => true };
    assert.strictEqual(await pruneAccountTrailsPass(withKeys({ 'audit:accountTrails:retentionDays': null, 'audit:active': true }), options), null);
    assert.deepStrictEqual(seen, []);
    const on = await pruneAccountTrailsPass(withKeys({ 'audit:accountTrails:retentionDays': 30, 'audit:active': true }), options);
    assert.deepStrictEqual([on?.status, seen], ['done', ['listed']]);
    // Audit off: no pass either.
    assert.strictEqual(await pruneAccountTrailsPass(withKeys({ 'audit:accountTrails:retentionDays': 30, 'audit:active': false }), options), null);
  });

  it('[ATRP2] the pass is a link of the chain that follows each account auto-deletion sweep pass', () => {
    const source = require('node:fs').readFileSync(require.resolve('api-server/src/methods/helpers/autoDeletionSweep.ts'), 'utf8');
    assert.match(source, /prunePlatformTrailPass\(config\)\)\)[\s\S]{0,400}runMaintenance\(\(\) => pruneAccountTrailsPass\(config\)\)/);
  });
});

/* global initCore, getNewFixture, cuid */

describe('[ATRE] account trails retention: the trails of erased accounts', function () {
  this.timeout(120_000);
  const DAY = 86400;
  const { uniqueName } = require('test-helpers/src/uniqueName.ts');
  let config, fixtures, audit, auditStorage, storageLayer, usersRepository, userLocalDirectory, platform, key, ledger, pass, Deletion;
  const cleanups = [];

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    if (config.get('audit:active') !== true) return this.skip();
    auditStorage = require('storages').auditStorage;
    if (typeof auditStorage?.auditTrailsDueBefore !== 'function') return this.skip();
    audit = require('audit').default;
    fixtures = getNewFixture();
    storageLayer = await require('storage').getStorageLayer();
    userLocalDirectory = require('storage').userLocalDirectory;
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    platform = await require('platform').getPlatform();
    ledger = require('business/src/erasureLedger/index.ts');
    key = ledger.ledgerKey(config);
    pass = require('api-server/src/methods/helpers/accountTrailsPrune.ts').pruneAccountTrailsPass;
    Deletion = require('business/src/auth/deletion.ts').Deletion;
  });

  after(async function () {
    const { getErasuresLocal } = require('business/src/auth/erasures.ts');
    for (const u of cleanups) {
      try {
        const store = await getErasuresLocal();
        await store.delete(u.id);
        if ((await usersRepository.getUserIdForUsername(u.username)) === u.id) {
          await new Deletion(null, storageLayer, config).eraseAccount({ id: u.id, username: u.username }, { teardown: false });
        }
        await store.delete(u.id);
        await platform.deletePlatformKv(ledger.LEDGER_PREFIX + ledger.userIdHash(key, u.id));
        await auditStorage.deleteUser(u.id);
        await userLocalDirectory.deleteUserDirectory(u.id);
      } catch (_e) { /* best-effort */ }
    }
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  const NOW = Math.floor(Date.now() / 1000);
  function row (time) {
    return {
      id: cuid(),
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: ['access-system', 'action-events.get'],
      time,
      endTime: time,
      created: time,
      modified: time,
      trashed: false,
      type: 'audit-log/pryv-api',
      content: { action: 'events.get', source: { name: 'system' } }
    };
  }
  /** An account whose trail holds two records written 60 and 59 days ago. */
  async function account () {
    const username = uniqueName('atre', 20);
    const user = await fixtures.user(username);
    const u = { id: user.attrs.id, username };
    cleanups.push(u);
    const trail = await auditStorage.forUser(u.id);
    for (const d of [60, 59]) await trail.createEvent(row(NOW - d * DAY));
    return u;
  }
  async function records (userId) {
    try {
      return (await (await auditStorage.forUser(userId)).getEvents({ query: [] })) ?? [];
    } catch (err) {
      if (/erased/.test(String(err?.message))) return [];
      throw err;
    }
  }
  const withKeys = (o) => ({ get: (k) => (Object.hasOwn(o, k) ? o[k] : config.get(k)) });
  /** The audit storage, its listing narrowed to `userId` (asserted listed by the real listing first). */
  function only (userId) {
    return {
      async auditTrailsDueBefore (before) {
        const all = await auditStorage.auditTrailsDueBefore(before, null, 1_000_000);
        return { due: all.due.filter((id) => id === userId), notOpened: [], failed: [], next: null };
      },
      ...(typeof auditStorage.existingPathForUser === 'function' ? { existingPathForUser: (id) => auditStorage.existingPathForUser(id) } : {}),
      forUser: (id) => auditStorage.forUser(id)
    };
  }

  // Mutation caught (PostgreSQL, where the audit decides; a kept SQLite file is an ordinary file): the audit refusing the
  // records of erased accounts under `keep` (the record of the cut refused: nothing cut).
  it('[ATRE1] under audit.onUserDelete keep, the kept trail of an erased account is listed, cut by the retention and verifies; the boot warns', async () => {
    const u = await account();
    const restore = require('test-helpers').injectTestConfigSnapshot({ audit: { onUserDelete: 'keep' } });
    try {
      await audit.reloadConfig();
      assert.ok(retention.describeAccountTrailsRetention(withKeys({ 'audit:accountTrails:retentionDays': 30, 'audit:onUserDelete': 'keep' })).warnings
        .some((w) => /the kept trails of erased accounts are cut too/.test(w)));
      await new Deletion(null, storageLayer, config).eraseAccount({ id: u.id, username: u.username }, { trigger: 'admin' });
      assert.ok(await usersRepository.getUserIdForUsername(u.username) == null, 'erased');
      const kept = await records(u.id);
      assert.ok(kept.some((e) => e.content?.action === 'account.deleted'), 'the kept trail: ' + JSON.stringify(kept.map((e) => e.content?.action)));
      const passes = [];
      const out = await pass(withKeys({ 'audit:accountTrails:retentionDays': 30 }), { storage: only(u.id), state: null, recordPass: async (r) => { passes.push(r); return true; } });
      assert.deepStrictEqual([out?.status, out?.cut, out?.removed, out?.unrecorded, out?.failed], ['done', 1, 2, 0, 0]);
      const left = await records(u.id);
      assert.deepStrictEqual(left.filter((e) => e.time < NOW - 30 * DAY), [], 'nothing older than the retention');
      const cut = left.filter((e) => e.content?.action === ACCOUNT_PRUNED_METHOD_ID);
      assert.strictEqual(cut.length, 1, JSON.stringify(left.map((e) => e.content?.action)));
      assert.deepStrictEqual([cut[0].type, cut[0].createdBy, cut[0].streamIds], ['audit-log/account', 'system', ['action-' + ACCOUNT_PRUNED_METHOD_ID]]);
      assert.strictEqual(cut[0].content.record.result.removed, 2);
      assert.strictEqual(passes.length, 1);
      const t = await auditStorage.forUser(u.id);
      if (typeof t.auditChainRows === 'function' && config.get('audit:chain:active') === true) {
        const { verifyAuditTrail } = require('storages/interfaces/auditStorage/auditChainVerify.ts');
        const r = await verifyAuditTrail({
          sidecarTables: 'present',
          head: () => t.auditChainHead(),
          chainRows: (afterSeq, limit) => t.auditChainRows(afterSeq, limit),
          unchainedRows: (afterId, limit) => t.auditUnchainedRows(afterId, limit),
          rowStats: async () => ({ count: await t.countEvents(), minTime: null, maxTime: null }),
          checkpoints: () => t.auditCheckpoints()
        }, u.id, {});
        assert.deepStrictEqual(r.findings.filter((f) => f.level !== 'INFO' && f.class !== 'unsigned-cut').map((f) => f.level + ':' + f.class), []);
      }
    } finally {
      restore();
      await audit.reloadConfig();
    }
  });

  // Mutations caught: the audit accepting the records of erased accounts (PostgreSQL), the directory of an erased account
  // made again (SQLite): the record of the cut would recreate the trail.
  it('[ATRE2] under audit.onUserDelete erase, an account erased between the plan and the record: nothing written nor removed, counted, the pass resolves', async () => {
    const u = await account();
    const { recordAccountAuditPruned } = require('audit/src/accountTrailRecords.ts');
    const cfg = withKeys({ 'audit:accountTrails:retentionDays': 30 });
    const record = async (userId, r) => {
      await new Deletion(null, storageLayer, config).eraseAccount({ id: u.id, username: u.username }, { trigger: 'admin' });
      return await recordAccountAuditPruned(userId, r, cfg);
    };
    const passes = [];
    const out = await pass(cfg, { storage: only(u.id), state: null, record, recordPass: async (r) => { passes.push(r); return true; } });
    assert.strictEqual(out?.status, 'done');
    assert.deepStrictEqual([out.trails, out.cut, out.removed, out.unrecorded + out.failed], [1, 0, 0, 1], JSON.stringify(out));
    assert.ok(await usersRepository.getUserIdForUsername(u.username) == null, 'erased');
    assert.deepStrictEqual(await records(u.id), [], 'nothing of the trail, no record of a cut');
    if (typeof auditStorage.existingPathForUser === 'function') {
      assert.ok(!require('node:fs').existsSync(auditStorage.existingPathForUser(u.id)), 'no audit file made again');
    }
    assert.deepStrictEqual(passes, [], 'nothing removed: no record of the pass');
  });
});
