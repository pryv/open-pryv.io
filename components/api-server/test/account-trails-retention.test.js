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
