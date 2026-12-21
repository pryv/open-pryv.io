/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCC] the platform store's rows of one core (`core-config/<coreId>/<key>`)
 * and the three store scopes of the configuration: what "local" means once a
 * value may come from this core's rows, the platform rows or a cached copy.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config, PLATFORM_STORE_SCOPE, CORE_STORE_SCOPE, STORE_CACHE_SCOPE } = require('@pryv/boiler/src/config.ts');
const pc = require('business/src/platformConfig/index.ts');
const coreRows = require('business/src/platformConfig/coreRows.ts');

const noop = () => {};
const logging = { getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }), initLoggerWithConfig: noop };
const BY = Object.freeze({ kind: 'cli', coreId: 'pcc-core' });

/**
 * A platform KV in memory whose prefix listing reads `_` (one character) and
 * `%` (any) as wildcards, as the SQL engines' `LIKE` does.
 */
function memoryKv () {
  const rows = new Map();
  const likeRe = (prefix) => new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '.').replace(/%/g, '.*'));
  return {
    rows,
    async getPlatformKv (k) { return rows.has(k) ? rows.get(k) : null; },
    async setPlatformKv (k, v) { rows.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { if (rows.has(k)) return false; rows.set(k, v); return true; },
    async replacePlatformKvIfValue (k, old, v) {
      if (rows.get(k) !== old) return false;
      if (v == null) rows.delete(k); else rows.set(k, v);
      return true;
    },
    async listPlatformKvEntries (prefix) { const re = likeRe(prefix); return [...rows].filter(([k]) => re.test(k)).map(([key, value]) => ({ key, value })); }
  };
}

const row = (value) => JSON.stringify({ value, updatedAt: 1, updatedBy: BY });

/** Test schemas: platform keys (one accepts a row of a core), per-core keys. */
const PLATFORM = Object.freeze({
  'svc.name': { schema: { type: 'string', minLength: 1, maxLength: 50 }, appliesAt: 'live', sensitive: false, capability: 'config', perCore: true },
  'svc.home': { schema: { type: 'string', maxLength: 50 }, appliesAt: 'live', sensitive: false, capability: 'config' },
  'svc.need': { schema: { type: 'string', maxLength: 50 }, appliesAt: 'restart', sensitive: false, capability: 'config', perCore: true }
});
const CORE = Object.freeze({
  'node.size': { schema: { type: 'integer', minimum: 1, maximum: 100 }, appliesAt: 'restart', sensitive: false, capability: 'coreConfig' },
  'node.workers': { schema: { type: 'integer', minimum: 1, maximum: 100 }, appliesAt: 'host-restart', sensitive: false, capability: 'coreConfig' },
  'node.strict': { schema: { type: 'integer', minimum: 0, maximum: 100 }, appliesAt: 'live', sensitive: false, capability: 'coreConfig', floor: { stricter: 'higher' } },
  'node.mode': {
    schema: { enum: ['plain', 'feature', 'needs-home'] },
    appliesAt: 'live',
    sensitive: false,
    capability: 'coreConfig',
    localCheck: (config, value) => value === 'feature' && config.getLocal('feature:enabled') !== true ? 'no feature on this core' : null,
    // Checked on the files with the platform rows applied.
    crossCheck: async (config) => config.get('node:mode') === 'needs-home' && config.get('svc:home') !== 'set' ? ['node.mode needs svc.home'] : []
  },
  'node.tree': { schema: { type: 'object', additionalProperties: { type: 'integer' } }, appliesAt: 'live', sensitive: false, capability: 'coreConfig', replaces: true }
});

describe('[PCC] per-core rows and the store scopes', function () {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-'));
    fs.writeFileSync(path.join(dir, 'default-config.yml'), 'http:\n  port: 3000\nauth:\n  passwordComplexityMinLength: 0\n');
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    pc.setSchemaForTests(null);
    pc.setCoreSchemaForTests(null);
  });

  /** A boiler configuration whose operator's layer (`override-file`) holds `local`. */
  function boilerConfig (local) {
    fs.writeFileSync(path.join(dir, 'override-config.yml'), JSON.stringify(local ?? {}));
    return new Config().initSync({ baseConfigDir: dir }, logging);
  }

  it('[PCC1] "local" leaves out the three store scopes: the operator\'s floor, the seed candidate and the event types source', () => {
    for (const scope of [CORE_STORE_SCOPE, PLATFORM_STORE_SCOPE, STORE_CACHE_SCOPE]) {
      const c = boilerConfig({});
      c.replaceScopeConfig(scope, { auth: { passwordComplexityMinLength: 12 }, service: { name: 'Stored', eventTypes: 'https://store.example.com/t.json' } });
      // A value of a store scope is no floor of this core, and nothing to take over.
      assert.equal(pc.operatorLocal(c, 'auth:passwordComplexityMinLength'), undefined, scope);
      assert.deepEqual(pc.seedCandidate(c, 'service.name'), { skip: 'no local value' }, scope);
      // A value of any store scope is guarded.
      assert.deepEqual(pc.eventTypesSources(c), [{ url: 'https://store.example.com/t.json', guarded: true }], scope);
    }
    const files = boilerConfig({ auth: { passwordComplexityMinLength: 10 }, service: { name: 'Files' } });
    files.replaceScopeConfig(STORE_CACHE_SCOPE, { auth: { passwordComplexityMinLength: 4 }, service: { name: 'Cached' } });
    assert.equal(pc.operatorLocal(files, 'auth:passwordComplexityMinLength'), 10, 'the files, not the cache');
    assert.deepEqual(pc.seedCandidate(files, 'service.name'), { value: 'Files' });
  });

  describe('rows of a core', function () {
    before(() => {
      pc.setSchemaForTests(PLATFORM);
      pc.setCoreSchemaForTests(CORE);
    });
    after(() => {
      pc.setSchemaForTests(null);
      pc.setCoreSchemaForTests(null);
    });

    async function load (local, { platform = {}, core = {}, coreId = 'pcc-a' } = {}) {
      const db = memoryKv();
      for (const [key, value] of Object.entries(platform)) await db.setPlatformKv(pc.ROW_PREFIX + key, row(value));
      for (const [id, rows] of Object.entries(core)) {
        for (const [key, value] of Object.entries(rows)) await db.setPlatformKv(pc.CORE_ROW_PREFIX + id + '/' + key, row(value));
      }
      const config = boilerConfig(local);
      const state = await pc.loadScope(config, db, coreId);
      return { config, db, state };
    }

    it('[PCC2] precedence: a row of this core over the platform row over the files; pinned or ignored: the files', async () => {
      const local = { svc: { name: 'files', home: 'files' }, node: { size: 5 } };
      const rows = { platform: { 'svc.name': 'platform', 'svc.home': 'platform' }, core: { 'pcc-a': { 'svc.name': 'core', 'node.size': 7 } } };
      const { config, state } = await load(local, rows);
      assert.equal(config.get('svc:name'), 'core');
      assert.equal(config.getScopeAndValue('svc:name').scope, CORE_STORE_SCOPE);
      assert.equal(config.get('svc:home'), 'platform');
      assert.equal(config.get('node:size'), 7);
      assert.equal(config.getLocal('svc:name'), 'files', 'local: the files');
      assert.deepEqual(state.keys, ['svc.home', 'svc.name']);
      assert.deepEqual(state.coreKeys, ['node.size', 'svc.name']);
      // Another core's rows are not this core's.
      const other = await load(local, { ...rows, coreId: 'pcc-b' });
      assert.equal(other.config.get('svc:name'), 'platform');
      assert.equal(other.config.get('node:size'), 5);
      // Pinned: the files for both families.
      const pinned = await load({ ...local, platform: { configStore: { localOnly: ['svc.name', 'node.size'] } } }, rows);
      assert.equal(pinned.config.get('svc:name'), 'files');
      assert.equal(pinned.config.get('node:size'), 5);
      assert.equal((await pc.notAppliedCoreRows(pinned.config, pinned.db, 'pcc-a')).get('node.size').reason, 'pinned');
      // Ignored: the files.
      const ignored = await load({ ...local, platform: { configStore: { ignore: true } } }, rows);
      assert.equal(ignored.config.get('svc:name'), 'files');
      assert.equal(ignored.config.get('node:size'), 5);
      assert.deepEqual(ignored.state.coreKeys, []);
      // Without the row of this core: the platform row again.
      const { config: back } = await load(local, { platform: rows.platform, core: { 'pcc-a': { 'node.size': 7 } } });
      assert.equal(back.get('svc:name'), 'platform');
    });

    it('[PCC3] a row of this core this core does not apply leaves the platform row in force; rows of the wrong family or unknown are skipped', async () => {
      const local = { svc: { name: 'files', home: 'files' } };
      // Schema-invalid (empty name), refused by the local check, refused by the cross-check (on the files with the platform rows).
      const { config, db } = await load(local, {
        platform: { 'svc.name': 'platform', 'node.size': 9 },
        core: { 'pcc-a': { 'svc.name': '', 'node.mode': 'feature', 'svc.home': 'core-of-platform-only-key', 'unknown.key': 1 } }
      });
      assert.equal(config.get('svc:name'), 'platform', 'the invalid row of this core is skipped');
      assert.equal(config.get('node:mode'), undefined, 'the local check refuses it');
      assert.equal(config.get('svc:home'), 'files', 'a platform key without perCore: no row of a core');
      assert.equal(config.get('node:size'), undefined, 'a per-core key: no platform row');
      const notApplied = await pc.notAppliedCoreRows(config, db, 'pcc-a');
      assert.deepEqual([...notApplied.keys()], ['node.mode']);
      assert.equal(notApplied.get('node.mode').reason, 'not-applicable');
      // The cross-check reads the platform rows: applied with the platform row it needs, not without.
      const needs = await load({}, { platform: {}, core: { 'pcc-a': { 'node.mode': 'needs-home' } } });
      assert.equal(needs.config.get('node:mode'), undefined);
      assert.match((await pc.notAppliedCoreRows(needs.config, needs.db, 'pcc-a')).get('node.mode').detail, /needs svc.home/);
      const withHome = await load({}, { platform: { 'svc.home': 'set' }, core: { 'pcc-a': { 'node.mode': 'needs-home' } } });
      assert.equal(withHome.config.get('node:mode'), 'needs-home');
      // The platform write and the core write refuse the other family's keys.
      await assert.rejects(pc.setEntry(db, 'node.size', 3, BY), pc.UnknownKeyError);
      await assert.rejects(coreRows.setCoreEntry(db, 'pcc-a', 'svc.home', 'x', BY), pc.UnknownKeyError);
      await assert.rejects(coreRows.setCoreEntry(db, 'pcc-a', 'node.size', 0, BY), pc.InvalidValueError);
    });

    it('[PCC4] the listing of a core\'s rows takes that exact prefix: core ids `a_b` and `aXb`', async () => {
      const rows = { pcc_b: { 'node.size': 1 }, pccXb: { 'node.size': 2 } };
      const { config, db } = await load({}, { core: rows, coreId: 'pcc_b' });
      assert.equal(config.get('node:size'), 1);
      assert.deepEqual((await pc.listCoreEntries(db, 'pcc_b')).map((e) => e.value), [1]);
      assert.equal((await db.listPlatformKvEntries(pc.CORE_ROW_PREFIX + 'pcc_b/')).length, 2, 'the store\'s own listing reads `_` as a wildcard');
      await coreRows.setCoreEntry(db, 'pccXb', 'node.size', 3, BY);
      assert.equal((await coreRows.listCoreHistory(db, 'pcc_b')).length, 0, 'the history of another core is not listed');
      assert.equal((await coreRows.listCoreHistory(db, 'pccXb')).length, 1);
      assert.deepEqual(await coreRows.coresWithRows(db), ['pccXb', 'pcc_b']);
    });

    it('[PCC5] a floor order and `replaces` hold for a row of a core as for a platform row', async () => {
      const files = await load({ node: { strict: 50 } }, { core: { 'pcc-a': { 'node.strict': 10 } } });
      assert.equal(files.config.get('node:strict'), 50, 'laxer than the file line: not applied');
      assert.equal((await pc.notAppliedCoreRows(files.config, files.db, 'pcc-a')).get('node.strict').reason, 'floor');
      const stricter = await load({ node: { strict: 50 } }, { core: { 'pcc-a': { 'node.strict': 60 } } });
      assert.equal(stricter.config.get('node:strict'), 60);
      // An object row marked `replaces`: the files' value is cut whole.
      const tree = await load({ node: { tree: { a: 1, b: 2 } } }, { core: { 'pcc-a': { 'node.tree': { c: 3 } } } });
      assert.deepEqual(tree.config.get('node:tree'), { c: 3 });
      assert.deepEqual(tree.config.getLocal('node:tree'), { a: 1, b: 2 });
    });

    it('[PCC6] writes: the shared revision, the restart revisions and the history of that core only; a reader of an earlier release sees nothing of them', async () => {
      const db = memoryKv();
      const r0 = await pc.currentRev(db);
      const set = await coreRows.setCoreEntry(db, 'pcc-a', 'node.size', 4, BY);
      assert.equal(set.rev, r0 + 1, 'the shared revision is bumped');
      assert.equal(set.revBumped, true);
      assert.equal((await coreRows.setCoreEntry(db, 'pcc-a', 'node.size', 4, BY)).revBumped, false, 'the same value: nothing written');
      await coreRows.setCoreEntry(db, 'pcc-b', 'node.workers', 2, BY);
      assert.deepEqual(await coreRows.coreRestartRevs(db, 'pcc-a'), { rev: set.rev, hostRev: 0 });
      assert.deepEqual(await coreRows.coreRestartRevs(db, 'pcc-b'), { rev: 0, hostRev: set.rev + 1 });
      // The platform's own rows, as an earlier release reads them, are untouched.
      assert.deepEqual(await pc.restartRevs(db), { rev: 0, hostRev: 0 });
      assert.deepEqual(await pc.listHistory(db), []);
      assert.deepEqual(await pc.listEntries(db), []);
      // Restart pending per core.
      const pending = await pc.restartPending(db, ['pcc-a', 'pcc-b', 'pcc-c']);
      assert.deepEqual(pending, { workers: ['pcc-a'], host: ['pcc-b'] });
      await pc.recordBootRevs(db, 'pcc-a', { bootRev: set.rev });
      assert.deepEqual((await pc.restartPending(db, ['pcc-a'])).workers, []);
      // History of the core, and its revert.
      const history = await coreRows.listCoreHistory(db, 'pcc-a');
      assert.equal(history.length, 1);
      assert.equal(history[0].coreId, 'pcc-a');
      assert.deepEqual(history[0].changes, [{ key: 'node.size', before: null, after: { value: 4 } }]);
      const current = await pc.getCoreEntry(db, 'pcc-a', 'node.size');
      assert.equal(coreRows.coreRevertProblem(history[0].changes[0], current), null);
      assert.match(coreRows.coreRevertProblem(history[0].changes[0], { value: 5 }), /changed since/);
      // ifRev, and the removal.
      await assert.rejects(coreRows.setCoreEntry(db, 'pcc-a', 'node.size', 6, BY, { ifRev: r0 }), pc.RevisionMovedError);
      const removed = await coreRows.unsetCoreEntry(db, 'pcc-a', 'node.size', BY);
      assert.equal(removed.before.value, 4);
      assert.equal(await pc.getCoreEntry(db, 'pcc-a', 'node.size'), null);
      assert.equal((await coreRows.listCoreHistory(db, 'pcc-a')).length, 2);
    });

    it('[PCC7] the seed of a core copies its local values where no row is; the prune removes a core\'s rows, restart revision and history', async () => {
      const db = memoryKv();
      const config = boilerConfig({ node: { size: 8, mode: 'bogus' }, svc: { name: 'files' } });
      const done = await coreRows.seedCore(config, db, 'pcc-a', BY, ['node.size', 'node.mode', 'node.workers', 'svc.name']);
      assert.deepEqual(done.written, ['node.size', 'svc.name']);
      assert.deepEqual(done.skipped.map((s) => s.key + ': ' + s.reason), [
        'node.mode: the local value does not match the schema', 'node.workers: no local value'
      ]);
      await assert.rejects(coreRows.seedCore(config, db, 'pcc-a', BY, ['svc.home']), pc.UnknownKeyError);
      assert.deepEqual((await coreRows.seedCore(config, db, 'pcc-a', BY, ['node.size'])).skipped, [{ key: 'node.size', reason: 'already in the store' }]);
      await coreRows.setCoreEntry(db, 'pcc-ab', 'node.size', 3, BY);
      const removed = await coreRows.pruneCore(db, 'pcc-a');
      assert.equal(removed, 4, 'two rows, the restart revision and the history entry');
      assert.deepEqual(await coreRows.coresWithRows(db), ['pcc-ab']);
    });

    it('[COID1] a core.id off the store\'s core id pattern: one boot warning naming core.id and the pattern (no other value); the platform rows apply, no row of a core is read', async () => {
      const { runPlatformConfigBoot } = require('business/src/platformConfig/boot.ts');
      const db = memoryKv();
      await db.setPlatformKv(pc.ROW_PREFIX + 'svc.home', row('platform'));
      await db.setPlatformKv(pc.CORE_ROW_PREFIX + 'pcc-a/node.size', row(7));
      const boot = async (local) => {
        const warnings = [];
        const config = boilerConfig(local);
        const loaded = await runPlatformConfigBoot({ config, db, poll: false, logger: { info: noop, warn: (m) => warnings.push(m) } });
        return { config, loaded, warnings: warnings.filter((m) => m.includes('[platform-config-core-id]')) };
      };
      for (const id of ['bad id', 'a/b', 'x'.repeat(129), 'pcc-a%']) {
        const { config, loaded, warnings } = await boot({ core: { id }, svc: { name: 'operator-only-value' }, node: { size: 5 } });
        assert.equal(warnings.length, 1, id);
        assert.match(warnings[0], /core\.id /);
        assert.ok(warnings[0].includes(pc.STORE_CORE_ID_PATTERN), 'the pattern');
        assert.match(warnings[0], /not applied on this core/);
        assert.ok(!warnings[0].includes('operator-only-value'), 'no other configuration value');
        assert.ok(warnings[0].length < 400, 'a long id is cut');
        assert.deepEqual(loaded.keys, ['svc.home'], 'the platform rows still apply');
        assert.equal(config.get('node:size'), 5, 'no row of a core');
        assert.match(pc.coreIdRowsProblem(id), /does not match/);
      }
      assert.match(pc.coreIdRowsProblem(42), /\(not a string\)/);
      // A valid id: no warning, its row applies.
      const ok = await boot({ core: { id: 'pcc-a' }, node: { size: 5 } });
      assert.equal(ok.warnings.length, 0);
      assert.equal(ok.config.get('node:size'), 7);
      assert.equal(pc.coreIdRowsProblem('pcc-a'), null);
    });
  });
});

describe('[PCK] the keys a row of a core may hold in this release', function () {
  const yaml = require('js-yaml');
  const { findRule, RULES } = require('business/src/effectiveConfig/classification.ts');
  const defaults = yaml.load(fs.readFileSync(new URL('../../../../config/default-config.yml', import.meta.url), 'utf8'));
  const at = (tree, key) => key.split('.').reduce((n, s) => (n == null ? undefined : n[s]), tree);

  it('[PCK1] per-core keys: of the per-core family only, classified `core`, in default-config.yml, the shipped default valid; `perCore` on the mail sender only, never with a floor', () => {
    const keys = Object.keys(pc.CORE_SCHEMA);
    assert.ok(keys.length > 30, 'the keys of this release');
    for (const key of keys) {
      assert.ok(pc.isValidKeyName(key), key);
      assert.equal(pc.SCHEMA[key], undefined, key + ' is not a platform key');
      const def = pc.CORE_SCHEMA[key];
      assert.equal(def.capability, 'coreConfig', key);
      assert.equal(def.perCore, undefined, key);
      assert.equal(def.floor, undefined, key + ': no floor in this release');
      // (A credential held by leaves, the SMTP user and password: each of them.)
      const leaves = RULES.filter((r) => r.pattern.length > key.split('.').length && r.pattern.join('.').startsWith(key + '.'));
      const scopes = findRule(key.split('.')) != null ? [findRule(key.split('.')).scope] : leaves.map((r) => r.scope);
      assert.ok(scopes.length > 0 && scopes.every((s) => s === 'core'), key + ' is classified per core');
      const shipped = at(defaults, key);
      if (key === 'core.hosting') { assert.equal(shipped, null); continue; }
      assert.notEqual(shipped, undefined, key + ' is in default-config.yml');
      // A key whose row holds the strict value only: the shipped default may be the other one.
      if (Array.isArray(def.schema.enum) && def.schema.enum.length === 1) continue;
      // The mail transport's host and credentials ship empty ("not configured"): a row holds a configured value.
      if (['services.email.smtp.host', 'services.email.smtp.auth', 'services.email.key'].includes(key)) {
        assert.ok(shipped === '' || (shipped.user === '' && shipped.pass === ''), key + ' ships empty');
        continue;
      }
      assert.equal(pc.valueErrors(key, shipped, 'core'), null, key + ': the shipped default ' + JSON.stringify(shipped) + ' is valid');
    }
    const perCore = Object.entries(pc.SCHEMA).filter(([, def]) => def.perCore === true).map(([key]) => key).sort();
    // The SMS endpoints: a region with its own provider sets a row of its cores.
    assert.deepEqual(perCore, ['services.email.from.address', 'services.email.from.name', 'services.mfa.methods.sms.endpoints'], 'the list is frozen: a new one is a decision');
    for (const key of perCore) {
      assert.equal(pc.SCHEMA[key].floor, undefined, key + ': a per-core value of a policy is a pin');
      assert.equal(findRule(key.split('.'))?.scope, 'platform', key);
      assert.deepEqual(pc.coreKeyDef(key), pc.SCHEMA[key]);
    }
    for (const key of ['eventFiles.previewsCacheMaxAge', 'webhooks.runsSize', 'storages.engines.postgresql.max', 'logs.console.active', 'logs.file.path']) {
      assert.equal(pc.coreKeyDef(key), null, key + ' stays in the files in this release');
    }
    // The log levels: read when the logger is set up, through the boot cache.
    for (const key of ['logs.console.level', 'logs.file.level']) {
      assert.deepEqual([pc.CORE_SCHEMA[key].early, pc.CORE_SCHEMA[key].stepUp, pc.CORE_SCHEMA[key].appliesAt], [true, true, 'restart'], key);
    }
    // The owner-only, second-factor and placement keys.
    assert.equal(pc.CORE_SCHEMA['core.hosting'].platformScope, true);
    for (const key of ['http.trustedProxies', 'oauth.audienceBoundSessions', 'accesses.deletionRecords.retentionDays']) assert.equal(pc.CORE_SCHEMA[key].ownerOnly, true, key);
    const ownerOnly = Object.entries(pc.CORE_SCHEMA).filter(([, def]) => def.ownerOnly === true).map(([key]) => key).sort();
    // The mail transport: the credentials (secrets) and where they are sent ([PSEC8]); third-party sign-in.
    assert.deepEqual(ownerOnly, ['accesses.deletionRecords.retentionDays', 'http.trustedProxies', 'oauth.audienceBoundSessions',
      'services.email.key', 'services.email.smtp.auth', 'services.email.smtp.host', 'services.email.smtp.port', 'services.email.smtp.secure',
      'services.email.url', 'sso.callbackBaseURL', 'sso.enabled', 'sso.landingPageURL', 'sso.providers'], 'the list is frozen: a change is a decision');
    // Every owner-only or placement key asks a second factor too.
    for (const [key, def] of Object.entries(pc.CORE_SCHEMA)) {
      if (def.ownerOnly === true || def.platformScope === true) assert.equal(def.stepUp, true, key);
    }
  });

  it('[PCK10] the access deletion records\' retention: a row keeps them at least as long as this core\'s own value (0: forever, the longest)', () => {
    const def = pc.CORE_SCHEMA['accesses.deletionRecords.retentionDays'];
    assert.equal(def.lengthenOnlyLocal, true);
    const core = (local) => ({ get: () => undefined, getLocal: (p) => p === 'accesses:deletionRecords:retentionDays' ? local : undefined });
    // The shipped 0 (or nothing): a row may only keep them forever.
    for (const local of [0, undefined, null, 'x', -3]) {
      assert.equal(def.localCheck(core(local), 0), null, String(local));
      assert.match(def.localCheck(core(local), 30), /forever/, String(local));
    }
    // A core keeping them 30 days: 30 and more, or forever.
    assert.equal(def.localCheck(core(30), 30), null);
    assert.equal(def.localCheck(core(30), 400), null);
    assert.equal(def.localCheck(core(30), 0), null);
    assert.match(def.localCheck(core(30), 10), /30 days/);
    // At load: a shorter row is not applied on this core.
    const shorter = pc.rowNotApplied({ get: () => undefined, getLocal: (p) => p === 'accesses:deletionRecords:retentionDays' ? 30 : undefined },
      { key: 'accesses.deletionRecords.retentionDays', value: 10 }, { ignore: false, localOnly: [] }, 'core');
    assert.equal(shorter?.reason, 'not-applicable');
  });

  it('[PCK2] the values a row may hold: bounds, the trusted proxies as the boot checks them, strict values only', () => {
    const errs = (key, value) => pc.valueErrors(key, value, 'core');
    assert.equal(errs('http.trustedProxies', ['loopback', '10.0.0.0/8']), null);
    assert.notEqual(errs('http.trustedProxies', ['::/1']), null, 'trusts every client');
    assert.notEqual(errs('http.trustedProxies', ['not-an-address']), null);
    assert.notEqual(errs('http.trustedProxies', ['::ffff:10.0.0.0/8']), null, 'matches no client');
    assert.notEqual(errs('storages.platform.integrityCheckIntervalMs', 0), null, 'turning the check off stays a file line');
    assert.equal(errs('storages.platform.integrityCheckIntervalMs', 60000), null);
    assert.notEqual(errs('storages.platform.integrityCheckIntervalMs', 30000), null, 'a minute at least');
    assert.notEqual(errs('oauth.audienceBoundSessions', false), null, 'turning it off stays a file line');
    assert.equal(errs('oauth.audienceBoundSessions', true), null);
    assert.notEqual(errs('caching.accessMaxAgeSeconds', 301), null, 'the reader caps it at 300');
    assert.notEqual(errs('limits.batch.maxTotalItems', 0), null, 'a row does not turn a limit off');
    assert.notEqual(errs('access.requesterDisplay', 'full'), null);
    // The access-request switches: the strict value only (loosening them stays a file line).
    assert.equal(errs('access.requesterDisplay', 'off'), null);
    assert.notEqual(errs('access.requesterDisplay', 'declared'), null);
    assert.equal(errs('access.openedOnlyByAuthPage', true), null);
    assert.notEqual(errs('access.openedOnlyByAuthPage', false), null);
    // A row cannot turn a protective limit off; 0 stays a file line.
    for (const key of ['dns.responseRateLimit.perSecond', 'dns.responseRateLimit.missesPerSecond', 'auth.passwordCheckConcurrency']) {
      assert.notEqual(errs(key, 0), null, key);
      assert.equal(errs(key, 1), null, key);
    }
    assert.equal(errs('dns.responseRateLimit.slip', 0), null, 'slip 0 drops every refused answer: the strict end');
    assert.equal(errs('auth.passwordCheckQueue', 0), null, 'no queue: refused as soon as every slot is busy');
    assert.equal(errs('core.hosting', 'ch-gva'), null);
    assert.notEqual(errs('core.hosting', '-bad'), null);
    assert.notEqual(errs('cluster.apiWorkers', 65), null);
    // The log levels: a row never hides warnings (`error` stays a file line, refused with its reason).
    for (const key of ['logs.console.level', 'logs.file.level']) {
      for (const level of ['warn', 'info', 'debug']) assert.equal(errs(key, level), null, key + ' ' + level);
      const refused = errs(key, 'error');
      assert.equal(refused?.[0]?.code, 'VALUE_REFUSED', key);
      assert.match(refused[0].message, /a row may not hide warnings .*set "error" in the configuration files/);
      assert.notEqual(errs(key, 'silly'), null, key + ': not a level of the logger');
    }
  });

  it('[PCK9] files report: a per-core key line is movable to a row of this core, removable when equal to the row this core applies, kept when the row is not applied; the mail sender looks at this core\'s row first', () => {
    const { filesReport } = require('business/src/platformConfig/filesReport.ts');
    const by = { kind: 'cli', coreId: 'core-a' };
    const entry = (key, value) => [key, { key, value, updatedAt: 1, updatedBy: by }];
    const override = {
      cluster: { apiWorkers: 4, hfsWorkers: 2, previewsWorker: false },
      http: { trustedProxies: ['loopback', '10.0.0.0/8'] },
      services: { email: { from: { address: 'core@example.com' } } }
    };
    const scopes = [
      { name: 'memory', tree: {} },
      { name: 'core-store', tree: {} },
      { name: 'platform-store', tree: {} },
      { name: 'store-cache', tree: {} },
      { name: 'override-file', tree: override },
      { name: 'default-file', tree: { cluster: { apiWorkers: 2, hfsWorkers: 1, previewsWorker: true }, http: { trustedProxies: ['loopback'] }, services: { email: { from: {} } } } }
    ];
    const at = (tree, p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree);
    const config = { get: (p) => at(override, p), getLocal: (p) => at(override, p) };
    const coreRows = new Map([entry('cluster.apiWorkers', 4), entry('cluster.hfsWorkers', 3), entry('services.email.from.address', 'core@example.com')]);
    const coreNotApplied = new Map([['cluster.hfsWorkers', { reason: 'not-applicable', detail: 'a test reason' }]]);
    const lines = Object.fromEntries(filesReport({ scopes, rows: new Map([entry('services.email.from.address', 'platform@example.com')]), config, coreRows, coreNotApplied })
      .map((l) => [l.key, l]));
    assert.deepEqual({ status: lines['cluster.apiWorkers'].status, reason: lines['cluster.apiWorkers'].reason }, { status: 'removable', reason: 'equal to the row of this core in the platform store, which this core applies' });
    assert.equal(lines['cluster.hfsWorkers'].status, 'floor');
    assert.match(lines['cluster.hfsWorkers'].reason, /a test reason/);
    assert.equal(lines['cluster.previewsWorker'].status, 'movable');
    assert.match(lines['cluster.previewsWorker'].reason, /core set/);
    assert.equal(lines['http.trustedProxies'].status, 'movable');
    assert.equal(lines['services.email.from.address'].status, 'removable', 'equal to this core\'s row, which wins over the platform row');
  });

  it('[PCK25] files report: a log level line no row may hold (`error`) stays in the files; `warn` is movable', () => {
    const { filesReport } = require('business/src/platformConfig/filesReport.ts');
    const override = { logs: { console: { level: 'error' }, file: { level: 'warn' } } };
    const scopes = [
      { name: 'memory', tree: {} },
      { name: 'override-file', tree: override },
      { name: 'default-file', tree: { logs: { console: { level: 'info' }, file: { level: 'info' } } } }
    ];
    const at = (tree, p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree);
    const config = { get: (p) => at(override, p), getLocal: (p) => at(override, p) };
    const lines = Object.fromEntries(filesReport({ scopes, rows: new Map(), config, coreRows: new Map(), coreNotApplied: new Map() }).map((l) => [l.key, l]));
    assert.equal(lines['logs.console.level'].status, 'floor');
    assert.match(lines['logs.console.level'].reason, /a row of this core may not hold this value: a row may not hide warnings/);
    assert.equal(lines['logs.file.level'].status, 'movable');
  });
});
