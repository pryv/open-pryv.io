/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCB] the boot cache of the platform configuration (a copy on the core's
 * disk of the store values it applied, read by every process at its start)
 * and [PCD] the boot requirements deferred to the store's load.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config, STORE_CACHE_SCOPE } = require('@pryv/boiler/src/config.ts');
const pc = require('business/src/platformConfig/index.ts');
const bootCache = require('business/src/platformConfig/bootCache.ts');
const { startMasterPlatformConfig, earlyKeys } = require('business/src/platformConfig/master.ts');
const { stopPlatformConfigPolling } = require('business/src/platformConfig/boot.ts');
const deferred = require('business/src/platformConfig/deferred.ts');

const noop = () => {};
const logging = { getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }), initLoggerWithConfig: noop };
const quietLogger = { info: noop, warn: noop };
const BY = Object.freeze({ kind: 'cli', coreId: 'pcb-a' });
const ADMIN_KEY = 'pcb-admin-key-of-at-least-thirty-two-characters';

function memoryKv () {
  const rows = new Map();
  let down = false;
  const guard = () => { if (down) throw new Error('store down'); };
  return {
    rows,
    setDown (v) { down = v; },
    async getPlatformKv (k) { guard(); return rows.has(k) ? rows.get(k) : null; },
    async setPlatformKv (k, v) { guard(); rows.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { guard(); if (rows.has(k)) return false; rows.set(k, v); return true; },
    async replacePlatformKvIfValue (k, old, v) {
      guard();
      if (rows.get(k) !== old) return false;
      if (v == null) rows.delete(k); else rows.set(k, v);
      return true;
    },
    async listPlatformKvEntries (prefix) { guard(); return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
}

const row = (value) => JSON.stringify({ value, updatedAt: 1, updatedBy: BY });

const PLATFORM = Object.freeze({
  'svc.name': { schema: { type: 'string', minLength: 1, maxLength: 50 }, appliesAt: 'live', sensitive: false, capability: 'config', perCore: true },
  'svc.home': { schema: { type: 'string', maxLength: 50 }, appliesAt: 'live', sensitive: false, capability: 'config' },
  'svc.secret': { schema: { type: 'string', maxLength: 50 }, appliesAt: 'live', sensitive: true, capability: 'config' },
  'svc.early': { schema: { type: 'string', maxLength: 50 }, appliesAt: 'restart', sensitive: false, capability: 'config', early: true }
});
const CORE = Object.freeze({
  'node.size': { schema: { type: 'integer', minimum: 1, maximum: 100 }, appliesAt: 'restart', sensitive: false, capability: 'coreConfig' },
  'node.strict': { schema: { type: 'integer', minimum: 0, maximum: 100 }, appliesAt: 'live', sensitive: false, capability: 'coreConfig', floor: { stricter: 'higher' } },
  'node.mode': {
    schema: { enum: ['plain', 'feature'] },
    appliesAt: 'live',
    sensitive: false,
    capability: 'coreConfig',
    localCheck: (config, value) => value === 'feature' && config.getLocal('feature:enabled') !== true ? 'no feature on this core' : null
  }
});

/** The `mac` as the format defines it: HMAC-SHA-256 over the canonical JSON, keyed by HKDF(admin key, "pryv-platform-config-cache:" + core id). */
function signed (content, adminKey = ADMIN_KEY, coreId = content.coreId) {
  const key = Buffer.from(crypto.hkdfSync('sha256', adminKey, Buffer.alloc(0), 'pryv-platform-config-cache:' + coreId, 32));
  const { mac, ...rest } = content;
  return { ...rest, mac: crypto.createHmac('sha256', key).update(bootCache.canonical(rest)).digest('hex') };
}

describe('[PCB] the boot cache of the platform configuration', function () {
  let dir;
  let cacheFile;

  before(() => {
    pc.setSchemaForTests(PLATFORM);
    pc.setCoreSchemaForTests(CORE);
  });
  after(() => {
    pc.setSchemaForTests(null);
    pc.setCoreSchemaForTests(null);
    bootCache.resetBootCacheStateForTests();
    stopPlatformConfigPolling();
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-'));
    cacheFile = path.join(dir, 'cache', 'platform-config-cache.json');
    fs.mkdirSync(path.dirname(cacheFile));
    fs.writeFileSync(path.join(dir, 'default-config.yml'), 'svc:\n  name: Files\n  home: files-home\n  early: files-early\nnode:\n  size: 2\n');
    bootCache.resetBootCacheStateForTests();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    stopPlatformConfigPolling();
  });

  /** A boiler configuration whose operator's layer holds `local` (with the admin key, the core id and the cache file). */
  function boilerConfig (local = {}, { coreId = 'pcb-a', file = cacheFile } = {}) {
    const merged = { auth: { adminAccessKey: ADMIN_KEY }, core: { id: coreId }, ...local };
    merged.platform = { configPollSeconds: 1, ...(local.platform ?? {}), configStore: { cacheFile: file, ...(local.platform?.configStore ?? {}) } };
    fs.writeFileSync(path.join(dir, 'override-config.yml'), JSON.stringify(merged));
    return new Config().initSync({ baseConfigDir: dir }, logging);
  }

  async function storeWith ({ platform = {}, core = {}, coreId = 'pcb-a', rev = 3 } = {}) {
    const db = memoryKv();
    for (const [key, value] of Object.entries(platform)) await db.setPlatformKv(pc.ROW_PREFIX + key, row(value));
    for (const [key, value] of Object.entries(core)) await db.setPlatformKv(pc.coreRowPrefix(coreId) + key, row(value));
    if (rev > 0) await db.setPlatformKv(pc.REV_KEY, String(rev));
    return db;
  }

  /** Writes a cache of this core (a load of `rows`, then the master's write). */
  async function writeCache (rows, local = {}) {
    const config = boilerConfig(local);
    await pc.loadScope(config, await storeWith(rows), 'pcb-a');
    assert.equal(bootCache.writeBootCache(config), 'written');
  }

  it('[PCB1] the master writes the rows this core applied: mode 600, atomically, never a sensitive key, signed; unchanged content is not rewritten', async () => {
    const config = boilerConfig();
    const db = await storeWith({ platform: { 'svc.name': 'Stored', 'svc.secret': 's3cret', 'svc.home': 'h' }, core: { 'node.size': 5 } });
    await pc.loadScope(config, db, 'pcb-a');
    assert.equal(bootCache.writeBootCache(config), 'written');
    const stat = fs.statSync(cacheFile);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(cacheFile)), ['platform-config-cache.json'], 'no temporary file left');
    const content = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(content.v, 1);
    assert.equal(content.coreId, 'pcb-a');
    assert.equal(content.rev, 3);
    assert.deepEqual(content.platform, { 'svc.home': 'h', 'svc.name': 'Stored' }, 'the sensitive key is left out');
    assert.deepEqual(content.core, { 'node.size': 5 });
    assert.equal(content.mac, signed(content).mac, 'signed as the format says');
    assert.ok(!fs.readFileSync(cacheFile, 'utf8').includes('s3cret'));
    // Same content: not rewritten.
    assert.equal(bootCache.writeBootCache(config), 'unchanged');
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).writtenAt, content.writtenAt);
  });

  it('[PCB2] nothing is written while the store never held a row, under ignore, or with the cache off', async () => {
    const config = boilerConfig();
    await pc.loadScope(config, await storeWith({ rev: 0 }), 'pcb-a');
    assert.equal(bootCache.writeBootCache(config), 'nothing-to-cache');
    assert.equal(fs.existsSync(cacheFile), false);
    const ignoring = boilerConfig({ platform: { configStore: { ignore: true } } });
    await pc.loadScope(ignoring, await storeWith({ platform: { 'svc.name': 'S' } }), 'pcb-a');
    assert.equal(bootCache.writeBootCache(ignoring), 'ignored');
    const off = boilerConfig({}, { file: false });
    await pc.loadScope(off, await storeWith({ platform: { 'svc.name': 'S' } }), 'pcb-a');
    assert.equal(bootCache.writeBootCache(off), 'disabled');
    assert.equal(bootCache.cacheFilePath(off), null);
    assert.equal(fs.existsSync(cacheFile), false);
    // The default place: beside the user data root.
    const reader = { get: (p) => p === 'storages:engines:sqlite:path' ? '/data/pryv/users' : undefined };
    assert.equal(bootCache.cacheFilePath(reader), '/data/pryv/platform-config-cache.json');
  });

  it('[PCB3] a process reads it into the store-cache scope (this core\'s values over the platform\'s), emptied once the store answered: a deleted row does not survive', async () => {
    await writeCache({ platform: { 'svc.name': 'Stored', 'svc.home': 'h' }, core: { 'svc.name': 'Mine', 'node.size': 5 } });
    const config = boilerConfig();
    const state = bootCache.loadBootCache(config);
    assert.equal(state.usedAtBoot, true);
    assert.equal(state.rev, 3);
    assert.equal(config.get('svc:name'), 'Mine', 'the row of this core over the platform row');
    assert.equal(config.get('svc:home'), 'h');
    assert.equal(config.get('node:size'), 5);
    assert.equal(config.getLocal('svc:name'), 'Files', 'not local');
    assert.equal(config.getScopeAndValue('svc:home').scope, STORE_CACHE_SCOPE);
    // The store answers without the rows (removed while the core was down).
    await pc.loadScope(config, await storeWith({ rev: 4 }), 'pcb-a');
    assert.equal(config.get('svc:name'), 'Files');
    assert.equal(config.get('node:size'), 2);
    assert.equal(bootCache.cacheInScope(), false);
  });

  it('[PCB4] a file that fails a check is ignored: edited, another core, another version, writable by others, not a regular file, not JSON', async () => {
    await writeCache({ platform: { 'svc.name': 'Stored' } });
    const original = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const tries = {
      edited: () => fs.writeFileSync(cacheFile, JSON.stringify({ ...original, platform: { 'svc.name': 'Forged' } }), { mode: 0o600 }),
      version: () => fs.writeFileSync(cacheFile, JSON.stringify(signed({ ...original, v: 2 })), { mode: 0o600 }),
      otherKey: () => fs.writeFileSync(cacheFile, JSON.stringify(signed(original, 'another-platform-admin-key-of-32-chars-at-least')), { mode: 0o600 }),
      groupWritable: () => { fs.writeFileSync(cacheFile, JSON.stringify(original), { mode: 0o600 }); fs.chmodSync(cacheFile, 0o620); },
      symlink: () => { const real = cacheFile + '.real'; fs.writeFileSync(real, JSON.stringify(original), { mode: 0o600 }); fs.rmSync(cacheFile, { force: true }); fs.symlinkSync(real, cacheFile); },
      truncated: () => fs.writeFileSync(cacheFile, JSON.stringify(original).slice(0, 40), { mode: 0o600 })
    };
    for (const [name, damage] of Object.entries(tries)) {
      fs.rmSync(cacheFile, { force: true });
      damage();
      const config = boilerConfig();
      const state = bootCache.loadBootCache(config);
      assert.equal(state.usedAtBoot, false, name);
      assert.equal(state.present, true, name);
      assert.ok(typeof state.problem === 'string' && state.problem.length > 0, name);
      assert.equal(config.get('svc:name'), 'Files', name + ': the files');
    }
    // Copied from another core.
    fs.rmSync(cacheFile, { force: true });
    fs.writeFileSync(cacheFile, JSON.stringify(original), { mode: 0o600 });
    const other = boilerConfig({}, { coreId: 'pcb-b' });
    assert.equal(bootCache.loadBootCache(other).problem, 'written for another core');
    assert.equal(other.get('svc:name'), 'Files');
    // The original reads fine again.
    assert.equal(bootCache.loadBootCache(boilerConfig()).usedAtBoot, true);
  });

  it('[PCB5] each entry is judged again as a row at load: a file line tightened since, a pin added since, a key this release no longer knows, a value its schema refuses', async () => {
    await writeCache({ platform: { 'svc.name': 'Stored', 'svc.home': 'h' }, core: { 'node.strict': 5, 'node.size': 50, 'node.mode': 'feature' } }, { feature: { enabled: true } });
    // The files now hold a stricter minimum, pin svc.name, have no feature; node.size allows 10 at most.
    pc.setCoreSchemaForTests({ ...CORE, 'node.size': { ...CORE['node.size'], schema: { type: 'integer', minimum: 1, maximum: 10 } } });
    pc.setSchemaForTests({ 'svc.name': PLATFORM['svc.name'], 'svc.secret': PLATFORM['svc.secret'], 'svc.early': PLATFORM['svc.early'] });
    try {
      const config = boilerConfig({ node: { strict: 10 }, platform: { configStore: { localOnly: ['svc.name'] } } });
      const state = bootCache.loadBootCache(config);
      assert.equal(state.usedAtBoot, true);
      assert.deepEqual(state.dropped.sort(), ['core:node.mode', 'core:node.size', 'core:node.strict', 'platform:svc.home', 'platform:svc.name']);
      assert.equal(config.get('node:strict'), 10);
      assert.equal(config.get('svc:name'), 'Files');
      assert.equal(config.get('node:size'), 2);
      assert.equal(bootCache.cacheInScope(), false, 'nothing left in the scope');
    } finally {
      pc.setSchemaForTests(PLATFORM);
      pc.setCoreSchemaForTests(CORE);
    }
  });

  it('[PCB6] ignore: nothing read; the master removes the file at its start', async () => {
    await writeCache({ platform: { 'svc.name': 'Stored' } });
    const config = boilerConfig({ platform: { configStore: { ignore: true } } });
    const state = bootCache.loadBootCache(config);
    assert.equal(state.usedAtBoot, false);
    assert.equal(config.get('svc:name'), 'Files');
    const db = await storeWith({ platform: { 'svc.name': 'Stored' } });
    const master = await startMasterPlatformConfig({ config, db, logger: quietLogger });
    try {
      assert.equal(fs.existsSync(cacheFile), false, 'removed');
      assert.equal(config.get('svc:name'), 'Files', 'the core ignores the store');
    } finally {
      master.stop();
    }
  });

  it('[PCB7] the master writes the cache before it returns (before any worker is forked), and before a restart of the workers', async () => {
    const config = boilerConfig();
    const db = await storeWith({ platform: { 'svc.name': 'Stored' } });
    const master = await startMasterPlatformConfig({ config, db, logger: quietLogger });
    try {
      assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).rev, 3);
      // A change, then a restart of the workers: the new workers read revision 4.
      await db.setPlatformKv(pc.ROW_PREFIX + 'svc.home', row('later'));
      await db.setPlatformKv(pc.REV_KEY, '4');
      await master.beforeWorkersRestart();
      const content = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      assert.equal(content.rev, 4);
      assert.equal(content.platform['svc.home'], 'later');
      const recorded = JSON.parse(db.rows.get(pc.CORE_REV_PREFIX + 'pcb-a'));
      assert.equal(recorded.bootRev, 3);
      assert.equal(recorded.hostBootRev, 3);
    } finally {
      master.stop();
    }
  });

  it('[PCB8] the store down at boot: the processes run on the cache, and its revision is recorded once the store answers', async function () {
    this.timeout(10000);
    await writeCache({ platform: { 'svc.name': 'Stored' } });
    const config = boilerConfig();
    bootCache.loadBootCache(config);
    const db = await storeWith({ platform: { 'svc.name': 'Stored' } });
    db.setDown(true);
    const master = await startMasterPlatformConfig({ config, db, logger: quietLogger });
    try {
      assert.equal(config.get('svc:name'), 'Stored', 'from the cache');
      db.setDown(false);
      for (let i = 0; i < 40 && !db.rows.has(pc.CORE_REV_PREFIX + 'pcb-a'); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      for (let i = 0; i < 40 && JSON.parse(db.rows.get(pc.CORE_REV_PREFIX + 'pcb-a') ?? '{}').hostBootRev == null; i++) await new Promise((resolve) => setTimeout(resolve, 100));
      const recorded = JSON.parse(db.rows.get(pc.CORE_REV_PREFIX + 'pcb-a'));
      assert.equal(recorded.hostBootRev, 3, 'the cache\'s revision, not 0');
      assert.equal(recorded.bootRev, 3);
    } finally {
      master.stop();
    }
  });

  it('[PCB9] a key read before the store answers changed while the core was down: the master asks a restart of the service', async () => {
    assert.deepEqual(earlyKeys(), ['svc.early']);
    await writeCache({ platform: { 'svc.early': 'old' } });
    const config = boilerConfig();
    bootCache.loadBootCache(config);
    assert.equal(config.get('svc:early'), 'old');
    const db = await storeWith({ platform: { 'svc.early': 'new' }, rev: 7 });
    const master = await startMasterPlatformConfig({ config, db, logger: quietLogger });
    try {
      const recorded = JSON.parse(db.rows.get(pc.CORE_REV_PREFIX + 'pcb-a'));
      assert.equal(recorded.bootRev, 7, 'the workers read the new cache');
      assert.equal(recorded.hostBootRev, 3, 'the master runs the cached revision');
      assert.deepEqual(await pc.restartPending(db, ['pcb-a']), { workers: [], host: ['pcb-a'] });
      assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).platform['svc.early'], 'new');
    } finally {
      master.stop();
    }
    // The next start of the service reads the new value: nothing pending.
    bootCache.resetBootCacheStateForTests();
    const next = boilerConfig();
    bootCache.loadBootCache(next);
    const again = await startMasterPlatformConfig({ config: next, db, logger: quietLogger });
    try {
      assert.deepEqual(await pc.restartPending(db, ['pcb-a']), { workers: [], host: [] });
    } finally {
      again.stop();
    }
  });

  it('[PCB10] dropping cached keys (a boot check refuses them), then the whole cache; a command-line unset re-signs the file; the file as shown', async () => {
    await writeCache({ platform: { 'svc.name': 'Stored', 'svc.home': 'h' }, core: { 'node.size': 5 } });
    const config = boilerConfig();
    bootCache.loadBootCache(config);
    assert.deepEqual(bootCache.dropCachedKeys(config, (key) => key === 'svc.home', 'test'), ['platform:svc.home']);
    assert.equal(config.get('svc:home'), 'files-home');
    assert.equal(config.get('svc:name'), 'Stored');
    assert.deepEqual(bootCache.clearCacheScope(config, 'test').sort(), ['core:node.size', 'platform:svc.name']);
    assert.equal(config.get('svc:name'), 'Files');
    assert.deepEqual(bootCache.bootCacheState().dropped.sort(), ['core:node.size', 'platform:svc.home', 'platform:svc.name']);

    assert.equal(bootCache.removeCachedKey(config, 'platform', 'svc.name'), true);
    assert.equal(bootCache.removeCachedKey(config, 'platform', 'svc.name'), false, 'gone');
    const shown = bootCache.describeCacheFile(config);
    assert.equal(shown.problem, null, 'still signed');
    assert.deepEqual(shown.entries.map((e) => e.family + ':' + e.key), ['platform:svc.home', 'core:node.size']);
    // A key this release does not know: listed, value not shown.
    pc.setSchemaForTests({ 'svc.name': PLATFORM['svc.name'] });
    try {
      const home = bootCache.describeCacheFile(config).entries.find((e) => e.key === 'svc.home');
      assert.deepEqual(home, { family: 'platform', key: 'svc.home', known: false });
    } finally {
      pc.setSchemaForTests(PLATFORM);
    }
    assert.equal(bootCache.removeBootCache(config), true);
    assert.equal(bootCache.removeBootCache(config), false);
  });

  it('[PCB11] boiler: the late steps run after the files and the defaults, before the logger, never with skipOverrideConfig; one that throws does not stop the init', () => {
    const order = [];
    const recording = { getLogger: () => ({ debug: noop, info: noop, error: noop, warn: (m) => order.push('warn:' + m) }), initLoggerWithConfig: () => order.push('logger') };
    fs.writeFileSync(path.join(dir, 'override-config.yml'), 'svc:\n  home: over\n');
    new Config().initSync({ baseConfigDir: dir, lateSync: [(c) => order.push('step:' + c.get('svc:home') + ':' + c.get('svc:name')), () => { throw new Error('boom'); }] }, recording);
    assert.deepEqual(order, ['step:over:Files', 'logger', 'warn:a late configuration step failed (skipped): boom']);
    order.length = 0;
    new Config().initSync({ baseConfigDir: dir, skipOverrideConfig: true, lateSync: [() => order.push('step')] }, recording);
    assert.deepEqual(order, ['logger'], 'not under skipOverrideConfig (tests)');
  });
});

describe('[PCDR] boot requirements deferred to the store\'s load', function () {
  const { BOOT_REQUIRED_KEYS } = require('business/src/platformConfig/schema.ts');
  const validation = require('../../../../config/plugins/config-validation.js');
  const reader = (tree) => ({
    get: (p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree),
    getLocal: (p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree)
  });
  afterEach(() => deferred.resetDeferred());

  it('[PCDR1] a required value missing everywhere waits for the store (trusted apps, pages, service fields); settled by the store, fatal without it', () => {
    assert.ok(BOOT_REQUIRED_KEYS.includes('auth.trustedApps'));
    const config = reader({ auth: {} });
    const defer = deferred.deferrer(config);
    const problems = [];
    validation.checkTrustedApps(config, problems, defer);
    assert.deepEqual(problems, []);
    assert.deepEqual(deferred.deferredRequirements().map((d) => d.key), ['auth.trustedApps']);
    // The store gave it.
    assert.deepEqual(deferred.settleDeferred(reader({ auth: { trustedApps: '*@https://a.example.com' } }), true), []);
    // It did not.
    validation.checkTrustedApps(config, [], defer);
    const unmet = deferred.settleDeferred(config, true);
    assert.equal(unmet.length, 1);
    assert.match(unmet[0], /auth:trustedApps.*the platform store holds no value for it/);
    validation.checkTrustedApps(config, [], defer);
    assert.match(deferred.settleDeferred(config, false)[0], /did not answer/);
  });

  it('[PCDR2] nothing is deferred under ignore, for a pinned key, for a key not required at boot, nor for a value present but wrong', () => {
    assert.equal(deferred.deferrer(reader({ platform: { configStore: { ignore: true } } })), null);
    const pinned = deferred.deferrer(reader({ platform: { configStore: { localOnly: ['auth.trustedApps'] } } }));
    assert.equal(pinned('auth.trustedApps', 'm', () => 'm'), false);
    const defer = deferred.deferrer(reader({}));
    assert.equal(defer('auth.adminAccessKey', 'm', () => 'm'), false, 'not a key of the store');
    const problems = [];
    validation.checkTrustedApps(reader({ auth: { trustedApps: 'not an entry' } }), problems, defer);
    assert.ok(problems.length > 0, 'a malformed value is still a problem');
    assert.deepEqual(deferred.deferredRequirements(), []);
    const placeholder = [];
    validation.checkRequiredWhen(reader({ auth: { passwordResetPageURL: 'REPLACE ME' }, services: { email: { enabled: true, sendResetPassword: true, smtp: { host: 'h' } } } }), placeholder, defer);
    assert.ok(placeholder.some((p) => p.path.join(':') === 'auth:passwordResetPageURL'), 'a placeholder stays a problem');
    assert.ok(!deferred.deferredRequirements().some((d) => d.key === 'auth.passwordResetPageURL'));
  });
});
