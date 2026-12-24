/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);

/**
 * [PCBC] the boot cache of the platform configuration (a copy on the core's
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

/**
 * The `mac` as the format defines it: HMAC-SHA-256 over the canonical JSON, keyed by
 * HKDF(key root, "platform-config-cache-v1:" + core id); the key root is auth.keyRoot, else the admin key.
 */
function signed (content, root = ADMIN_KEY, coreId = content.coreId) {
  const key = Buffer.from(crypto.hkdfSync('sha256', root, Buffer.alloc(0), 'platform-config-cache-v1:' + coreId, 32));
  const { mac, ...rest } = content;
  return { ...rest, mac: crypto.createHmac('sha256', key).update(bootCache.canonical(rest)).digest('hex') };
}

/** The `mac` an earlier release wrote: keyed by HKDF(admin key, "pryv-platform-config-cache:" + core id). */
function legacySigned (content, adminKey = ADMIN_KEY, coreId = content.coreId) {
  const key = Buffer.from(crypto.hkdfSync('sha256', adminKey, Buffer.alloc(0), 'pryv-platform-config-cache:' + coreId, 32));
  const { mac, ...rest } = content;
  return { ...rest, mac: crypto.createHmac('sha256', key).update(bootCache.canonical(rest)).digest('hex') };
}

describe('[PCBC] the boot cache of the platform configuration', function () {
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

  it('[PCBC1] the master writes the rows this core applied: mode 600, atomically, never a sensitive key, signed; unchanged content is not rewritten', async () => {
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

  it('[PCBC2] a store that never held a row gives a file with no value at revision 0; nothing is written under ignore or with the cache off', async () => {
    const config = boilerConfig();
    await pc.loadScope(config, await storeWith({ rev: 0 }), 'pcb-a');
    assert.equal(bootCache.writeBootCache(config), 'written');
    assert.deepEqual(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).platform, {});
    fs.rmSync(cacheFile);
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

  it('[PCBC3] a process reads it into the store-cache scope (this core\'s values over the platform\'s), emptied once the store answered: a deleted row does not survive', async () => {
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

  it('[PCBC4] a file that fails a check is ignored: edited, another core, another version, writable by others, not a regular file, not JSON', async () => {
    await writeCache({ platform: { 'svc.name': 'Stored' } });
    const original = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    // Each damage, and the refusal it must meet (one branch cannot mask another).
    const tries = {
      edited: [() => fs.writeFileSync(cacheFile, JSON.stringify({ ...original, platform: { 'svc.name': 'Forged' } }), { mode: 0o600 }), /mac does not match/],
      version: [() => fs.writeFileSync(cacheFile, JSON.stringify(signed({ ...original, v: 2 })), { mode: 0o600 }), /^version 2, this release reads version 1$/],
      otherKey: [() => fs.writeFileSync(cacheFile, JSON.stringify(signed(original, 'another-platform-admin-key-of-32-chars-at-least')), { mode: 0o600 }), /mac does not match.*key root changed/],
      groupWritable: [() => { fs.writeFileSync(cacheFile, JSON.stringify(original), { mode: 0o600 }); fs.chmodSync(cacheFile, 0o620); }, /^writable by other users/],
      symlink: [() => { const real = cacheFile + '.real'; fs.writeFileSync(real, JSON.stringify(original), { mode: 0o600 }); fs.rmSync(cacheFile, { force: true }); fs.symlinkSync(real, cacheFile); }, /^not a regular file \(a symbolic link\)$/],
      directory: [() => fs.mkdirSync(cacheFile), /^not a regular file$/],
      truncated: [() => fs.writeFileSync(cacheFile, JSON.stringify(original).slice(0, 40), { mode: 0o600 }), /^not valid JSON/],
      notAnObject: [() => fs.writeFileSync(cacheFile, '[1]', { mode: 0o600 }), /^not a cache file$/],
      negativeRev: [() => fs.writeFileSync(cacheFile, JSON.stringify(signed({ ...original, rev: -1 })), { mode: 0o600 }), /^not a cache file of the expected shape$/],
      noPlatform: [() => { const { platform, ...rest } = original; fs.writeFileSync(cacheFile, JSON.stringify(signed(rest)), { mode: 0o600 }); }, /^not a cache file of the expected shape$/],
      shortMac: [() => fs.writeFileSync(cacheFile, JSON.stringify({ ...original, mac: original.mac.slice(0, 32) }), { mode: 0o600 }), /mac does not match/],
      tooLarge: [() => fs.writeFileSync(cacheFile, JSON.stringify({ ...original, pad: 'x'.repeat(4 * 1024 * 1024) }), { mode: 0o600 }), /^too large$/]
    };
    for (const [name, [damage, expected]] of Object.entries(tries)) {
      fs.rmSync(cacheFile, { force: true, recursive: true });
      damage();
      const config = boilerConfig();
      const state = bootCache.loadBootCache(config);
      assert.equal(state.usedAtBoot, false, name);
      assert.equal(state.present, true, name);
      assert.match(state.problem ?? '', expected, name);
      assert.equal(config.get('svc:name'), 'Files', name + ': the files');
    }
    fs.rmSync(cacheFile, { force: true, recursive: true });
    // No key root (no auth.keyRoot, no admin key) to check it with.
    fs.writeFileSync(cacheFile, JSON.stringify(original), { mode: 0o600 });
    const keyless = boilerConfig({ auth: { adminAccessKey: '' } });
    assert.equal(bootCache.loadBootCache(keyless).problem, 'no key root (auth.keyRoot, else auth.adminAccessKey) to check it with');
    // Copied from another core.
    fs.rmSync(cacheFile, { force: true });
    fs.writeFileSync(cacheFile, JSON.stringify(original), { mode: 0o600 });
    const other = boilerConfig({}, { coreId: 'pcb-b' });
    assert.equal(bootCache.loadBootCache(other).problem, 'written for another core');
    assert.equal(other.get('svc:name'), 'Files');
    // The original reads fine again.
    assert.equal(bootCache.loadBootCache(boilerConfig()).usedAtBoot, true);
  });

  it('[PCBC5] each entry is judged again as a row at load: a file line tightened since, a pin added since, a key this release no longer knows, a value its schema refuses', async () => {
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

  it('[PCBC6] ignore: nothing read; the master removes the file at its start', async () => {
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

  it('[PCBC7] the master writes the cache before it returns (before any worker is forked), and before a restart of the workers', async () => {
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

  it('[PCBC8] the store down at boot: the processes run on the cache, and its revision is recorded once the store answers', async function () {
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

  it('[PCBC9] a key read before the store answers changed while the core was down: the master asks a restart of the service', async () => {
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

    assert.deepEqual(bootCache.removeCachedKey(config, 'platform', 'svc.name'), { removed: true, problem: null });
    assert.deepEqual(bootCache.removeCachedKey(config, 'platform', 'svc.name'), { removed: false, problem: null }, 'gone');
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

  it('[PCB12] read side: a sensitive key, a key of another release, a mac keyed without this core\'s id, a file of another user', async () => {
    await writeCache({ platform: { 'svc.name': 'Stored' } });
    const original = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    // A signed file holding a sensitive key (only a hand-made or a later release's file can): the key is refused, the others apply.
    fs.writeFileSync(cacheFile, JSON.stringify(signed({ ...original, platform: { 'svc.name': 'Stored', 'svc.secret': 'from-the-file', 'svc.gone': 1 } })), { mode: 0o600 });
    let config = boilerConfig();
    let state = bootCache.loadBootCache(config);
    assert.equal(state.usedAtBoot, true);
    assert.deepEqual(state.dropped.sort(), ['platform:svc.gone', 'platform:svc.secret']);
    assert.equal(config.get('svc:secret'), undefined, 'never read from the cache');
    assert.equal(config.get('svc:name'), 'Stored');
    const judged = bootCache.judgeCache(config, { platform: { 'svc.secret': 'x', 'svc.gone': 1 }, core: {} });
    assert.deepEqual(judged.refused.map((r) => r.why).sort(), ['a sensitive key is never cached', 'not a key of this release']);
    // The core id is bound in the key of the mac, not only in the signed `coreId` field.
    const unbound = Buffer.from(crypto.hkdfSync('sha256', ADMIN_KEY, Buffer.alloc(0), 'platform-config-cache-v1:', 32));
    const { mac, ...rest } = original;
    fs.writeFileSync(cacheFile, JSON.stringify({ ...rest, mac: crypto.createHmac('sha256', unbound).update(bootCache.canonical(rest)).digest('hex') }), { mode: 0o600 });
    assert.match(bootCache.loadBootCache(boilerConfig()).problem ?? '', /mac does not match/);
    // A file of another user (the uid of this process stubbed): not read, and the command line is told whose it is.
    fs.writeFileSync(cacheFile, JSON.stringify(original), { mode: 0o600 });
    const realGetuid = process.getuid;
    process.getuid = () => realGetuid.call(process) + 1;
    try {
      config = boilerConfig();
      state = bootCache.loadBootCache(config);
      assert.match(state.problem ?? '', /^not owned by the user this process runs as \(the file's owner is uid \d+, this process runs as uid \d+\)$/);
      const shown = bootCache.describeCacheFile(config);
      assert.equal(shown.owner, realGetuid.call(process));
      assert.deepEqual(bootCache.removeCachedKey(config, 'platform', 'svc.name'), { removed: false, problem: state.problem }, 'the command line says why');
    } finally {
      process.getuid = realGetuid;
    }
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).platform['svc.name'], 'Stored', 'left as it was');
  });

  it('[PCB13] a temporary file a killed write left behind blocks no write, and the master removes it at its start', async () => {
    await writeCache({ platform: { 'svc.name': 'Stored' } });
    const leftover = cacheFile + '.' + process.pid + '.0.tmp';
    fs.writeFileSync(leftover, 'half written');
    const config = boilerConfig();
    const db = await storeWith({ platform: { 'svc.name': 'Next' }, rev: 4 });
    await pc.loadScope(config, db, 'pcb-a');
    assert.equal(bootCache.writeBootCache(config), 'written', 'a random temporary name');
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).rev, 4);
    assert.ok(fs.existsSync(leftover));
    fs.writeFileSync(cacheFile + '.123.ab12.tmp', '');
    fs.writeFileSync(path.join(path.dirname(cacheFile), 'other.tmp'), '');
    const master = await startMasterPlatformConfig({ config, db, logger: quietLogger });
    try {
      assert.deepEqual(fs.readdirSync(path.dirname(cacheFile)).sort(), ['other.tmp', 'platform-config-cache.json'], 'only the cache\'s own temporary files');
    } finally {
      master.stop();
    }
  });

  it('[PCB14] a store restored or reset to no row nor revision: the file is written with no value at revision 0 (its values have no row behind them), signed', async () => {
    await writeCache({ platform: { 'svc.early': 'cached' } });
    const config = boilerConfig();
    await pc.loadScope(config, await storeWith({ rev: 0 }), 'pcb-a');
    assert.equal(bootCache.writeBootCache(config), 'written');
    const content = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.deepEqual([content.rev, content.platform, content.core], [0, {}, {}]);
    assert.ok(!('problem' in bootCache.readCacheFile(config, cacheFile)), 'signed');
    assert.equal(bootCache.writeBootCache(config), 'unchanged');
  });

  it('[BCRC1] the mark of a checked start: written by noteCheckedStart with the key posture and the release, covered by the mac, kept by later writes, never written before it', async () => {
    const { keyPostureOf } = require('business/src/keys/keyPosture.ts');
    const config = boilerConfig();
    await pc.loadScope(config, await storeWith({ platform: { 'svc.name': 'Stored' } }), 'pcb-a');
    assert.equal(bootCache.writeBootCache(config), 'written');
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).checked, undefined, 'no mark before the check');
    assert.equal(bootCache.noteCheckedStart(config, 1234), 'written');
    const content = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(content.checked.posture, keyPostureOf({ get: (p) => config.getLocal(p) }));
    assert.equal(content.checked.at, 1234);
    assert.equal(typeof content.checked.release, 'string');
    assert.equal(bootCache.writeBootCache(config), 'unchanged', 'a later write keeps it');
    // edited: the file no longer verifies
    fs.writeFileSync(cacheFile, JSON.stringify({ ...content, checked: { ...content.checked, at: 99 } }), { mode: 0o600 });
    assert.match(bootCache.readCacheFile(config, cacheFile).problem, /mac does not match/);
  });

  it('[BCRC3] the gate of a start while the store does not answer: open only on a usable file with the mark of this release and of the key settings in effect', async () => {
    const config = boilerConfig();
    await pc.loadScope(config, await storeWith({ platform: { 'svc.name': 'Stored' } }), 'pcb-a');
    bootCache.noteCheckedStart(config);
    const marked = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const gate = (local = {}) => {
      const c = boilerConfig(local);
      bootCache.loadBootCache(c);
      return bootCache.storeDownStartRefusal(c);
    };
    assert.equal(gate(), null, 'open');
    assert.match(gate({ platform: { configStore: { startWithoutStore: false } } }), /startWithoutStore is false/);
    assert.match(gate({ platform: { configStore: { startWithoutStore: 'maybe' } } }), /startWithoutStore is false/, 'a value that is not a boolean keeps the start that needs the store');
    assert.deepEqual(require('business/src/platformConfig/localSwitch.ts').describeConfigStore({ get: () => undefined, getLocal: (p) => p === 'platform:configStore:startWithoutStore' ? 'maybe' : undefined }).problems.map((p) => p.message),
      ['platform.configStore.startWithoutStore must be true or false']);
    assert.match(gate({ platform: { configStore: { ignore: true } } }), /ignores the platform store/);
    assert.match(gate({ storages: { platform: { engine: 'postgresql' } } }), /platform engine is 'postgresql'/);
    assert.match(gate({ auth: { adminAccessKey: ADMIN_KEY, keyRootPrevious: 'bcrc3-a-former-root-' + 'x'.repeat(20) } }), /key settings changed/);
    fs.writeFileSync(cacheFile, JSON.stringify(signed({ ...marked, checked: { ...marked.checked, release: '0.0.1' } })), { mode: 0o600 });
    assert.match(gate(), /made by release 0\.0\.1/);
    const { checked, ...unmarked } = marked;
    fs.writeFileSync(cacheFile, JSON.stringify(signed(unmarked)), { mode: 0o600 });
    assert.match(gate(), /no start of this core was checked/);
    fs.writeFileSync(cacheFile, JSON.stringify({ ...marked, rev: marked.rev + 1 }), { mode: 0o600 });
    assert.match(gate(), /not usable \(its mac does not match/);
    fs.rmSync(cacheFile);
    assert.match(gate(), /there is no boot cache/);
    // signed under auth.keyRootPrevious: a first start under a new root needs the store
    const newRoot = 'bcrc3-the-new-root-' + 'n'.repeat(24);
    require('business/src/keys/keyRoot.ts').forgetRecordedKeyRootsForTests();
    fs.writeFileSync(cacheFile, JSON.stringify(signed(marked)), { mode: 0o600 });
    assert.match(gate({ auth: { adminAccessKey: ADMIN_KEY, keyRoot: newRoot, keyRootPrevious: ADMIN_KEY } }), /signed under auth\.keyRootPrevious/);
  });

  it('[BCRC4] revokeCheckedStart: the mark leaves the file, the values stay, later writes carry none', async () => {
    const config = boilerConfig();
    await pc.loadScope(config, await storeWith({ platform: { 'svc.name': 'Stored' } }), 'pcb-a');
    bootCache.noteCheckedStart(config);
    assert.equal(bootCache.revokeCheckedStart(config), 'revoked');
    const content = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(content.checked, undefined);
    assert.equal(content.platform['svc.name'], 'Stored');
    assert.ok(!('problem' in bootCache.readCacheFile(config, cacheFile)), 'signed again');
    assert.equal(bootCache.writeBootCache(config), 'unchanged', 'no mark written again');
    assert.equal(bootCache.revokeCheckedStart(config), 'none');
  });

  it('[BCRC5] a master under a root the store does not record: its first write drops the mark (before the key-root check), so the gate stays closed after its refusal', async () => {
    const config = boilerConfig();
    await pc.loadScope(config, await storeWith({ platform: { 'svc.name': 'Stored' } }), 'pcb-a');
    bootCache.noteCheckedStart(config);
    // the next process: another root, a load, its write before the check
    bootCache.resetBootCacheStateForTests();
    const wrong = boilerConfig({ auth: { adminAccessKey: ADMIN_KEY, keyRoot: 'bcrc5-a-root-the-platform-never-had-' + 'w'.repeat(10) } });
    bootCache.loadBootCache(wrong);
    await pc.loadScope(wrong, await storeWith({ platform: { 'svc.name': 'Stored' } }), 'pcb-a');
    assert.equal(bootCache.writeBootCache(wrong), 'written');
    bootCache.revokeCheckedStart(wrong);
    bootCache.resetBootCacheStateForTests();
    bootCache.loadBootCache(wrong);
    assert.match(bootCache.storeDownStartRefusal(wrong), /no start of this core was checked/);
  });

  it('[BCRC2] a master started without the store keeps the mark it read in its writes (carryCheckedMark)', async () => {
    const config = boilerConfig();
    await pc.loadScope(config, await storeWith({ platform: { 'svc.name': 'Stored' } }), 'pcb-a');
    bootCache.noteCheckedStart(config, 555);
    bootCache.resetBootCacheStateForTests();
    bootCache.loadBootCache(config);
    bootCache.carryCheckedMark();
    await pc.loadScope(config, await storeWith({ platform: { 'svc.name': 'Changed' }, rev: 4 }), 'pcb-a');
    assert.equal(bootCache.writeBootCache(config), 'written');
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).checked.at, 555);
  });

  it('[PCB15] an entry whose check needs the storages waits (not dropped, the revision kept) and is judged once they started while the store does not answer', async function () {
    this.timeout(10000);
    const { DATA_STORE_NOT_STARTED } = require('business/src/platformConfig/schema.ts');
    // Started when the master wrote the cache (its load applied the row), not yet when the next process reads it.
    let started = true;
    const quota = { schema: { type: 'integer', minimum: 0, maximum: 100 }, appliesAt: 'live', sensitive: false, capability: 'config', localCheck: () => started ? null : DATA_STORE_NOT_STARTED };
    pc.setSchemaForTests({ ...PLATFORM, 'svc.quota': quota });
    try {
      await writeCache({ platform: { 'svc.name': 'Stored', 'svc.quota': 7 } });
      assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).platform['svc.quota'], 7);
      started = false;
      // A process that has not loaded the store yet.
      pc.setLoadedStateForTests(null);
      const config = boilerConfig();
      const state = bootCache.loadBootCache(config);
      assert.deepEqual(state.dropped, []);
      assert.deepEqual(state.waiting, ['platform:svc.quota']);
      assert.equal(config.get('svc:quota'), undefined, 'not yet');
      const db = await storeWith({ platform: { 'svc.name': 'Stored', 'svc.quota': 7 } });
      db.setDown(true);
      started = true;
      const master = await startMasterPlatformConfig({ config, db, logger: quietLogger });
      try {
        assert.equal(config.get('svc:quota'), 7, 'judged once the storages started');
        assert.deepEqual(bootCache.bootCacheState().waiting, []);
        assert.deepEqual(bootCache.bootCacheState().dropped, []);
        db.setDown(false);
        for (let i = 0; i < 40 && JSON.parse(db.rows.get(pc.CORE_REV_PREFIX + 'pcb-a') ?? '{}').hostBootRev == null; i++) await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(JSON.parse(db.rows.get(pc.CORE_REV_PREFIX + 'pcb-a')).hostBootRev, 3, 'the cache\'s revision, not 0');
      } finally {
        master.stop();
      }
    } finally {
      pc.setSchemaForTests(PLATFORM);
    }
  });

  it('[PCB16] started while the store does not answer, the master writes the file again without what its boot checks dropped, before it forks', async () => {
    await writeCache({ platform: { 'svc.name': 'Stored', 'svc.home': 'h' }, core: { 'node.size': 5 } });
    const before = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const config = boilerConfig();
    bootCache.loadBootCache(config);
    bootCache.dropCachedKeys(config, (key) => key === 'svc.home', 'test');
    const db = await storeWith({ platform: { 'svc.name': 'Stored', 'svc.home': 'h' } });
    db.setDown(true);
    const master = await startMasterPlatformConfig({ config, db, logger: quietLogger });
    try {
      const after = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      assert.equal(after.rev, before.rev, 'same revision');
      assert.deepEqual(after.platform, { 'svc.name': 'Stored' });
      assert.deepEqual(after.core, { 'node.size': 5 });
      // A worker started now reads what the master kept.
      const worker = boilerConfig();
      assert.equal(bootCache.loadBootCache(worker).usedAtBoot, true, 'still signed');
      assert.equal(worker.get('svc:home'), 'files-home');
    } finally {
      master.stop();
    }
  });

  it('[PCB17] a write of the cache that fails before the workers start: the revision recorded for them is the file\'s, the restart stays listed', async function () {
    if (typeof process.getuid === 'function' && process.getuid() === 0) this.skip();
    await writeCache({ platform: { 'svc.early': 'old' } });
    const config = boilerConfig();
    bootCache.loadBootCache(config);
    const db = await storeWith({ platform: { 'svc.early': 'new' }, rev: 7 });
    // The change of the key read at boot, as a write records it.
    await db.setPlatformKv(pc.RESTART_REV_KEY, JSON.stringify({ rev: 7, hostRev: 0 }));
    const errors = [];
    fs.chmodSync(path.dirname(cacheFile), 0o500);
    let master;
    try {
      master = await startMasterPlatformConfig({ config, db, logger: { ...quietLogger, error: (m) => errors.push(m) } });
      const recorded = JSON.parse(db.rows.get(pc.CORE_REV_PREFIX + 'pcb-a'));
      assert.equal(recorded.bootRev, 3, 'the workers start on the file as it is');
      assert.equal(recorded.hostBootRev, 3);
      assert.deepEqual(await pc.restartPending(db, ['pcb-a']), { workers: ['pcb-a'], host: ['pcb-a'] });
      assert.equal(errors.length, 1);
      assert.match(errors[0], /could not be written.*svc\.early/);
    } finally {
      fs.chmodSync(path.dirname(cacheFile), 0o700);
      master?.stop();
    }
  });

  it('[PCB18] platform.configStore.cacheFile: false or an absolute path; anything else is a boot problem and no cache', () => {
    const { cacheFileSettingProblem } = require('business/src/platformConfig/cachePath.ts');
    const { describeConfigStore } = require('business/src/platformConfig/localSwitch.ts');
    const reader = (cacheFile) => ({ get: (p) => p === 'platform:configStore:cacheFile' ? cacheFile : p === 'storages:engines:sqlite:path' ? '/data/pryv/users' : undefined });
    for (const ok of [undefined, null, false, 'false', '/abs/cache.json']) assert.equal(cacheFileSettingProblem(ok), null, String(ok));
    for (const bad of ['relative/cache.json', './cache.json', '', ' ', 12, { path: '/x' }, true]) {
      assert.match(cacheFileSettingProblem(bad) ?? '', /must be false or an absolute path/, JSON.stringify(bad));
      assert.equal(bootCache.cacheFilePath(reader(bad)), null, JSON.stringify(bad) + ': no cache');
      assert.ok(describeConfigStore(reader(bad)).problems.some((p) => p.message.startsWith('platform.configStore.cacheFile must be false or an absolute path')), JSON.stringify(bad));
    }
    assert.equal(bootCache.cacheFilePath(reader('/abs/cache.json')), '/abs/cache.json');
    assert.equal(bootCache.cacheFilePath(reader(undefined)), '/data/pryv/platform-config-cache.json');
  });

  it('[PCB19] the boiler lateSync step of the entry points, in a process of its own: the cached level reaches the configuration before the logger', function () {
    this.timeout(60000);
    const child = require('node:child_process');
    const childDir = path.join(dir, 'child');
    fs.mkdirSync(childDir);
    const file = path.join(childDir, 'platform-config-cache.json');
    fs.writeFileSync(path.join(childDir, 'default-config.yml'), JSON.stringify({ logs: { console: { active: false, level: 'error' }, file: { active: false } } }));
    fs.writeFileSync(path.join(childDir, 'override-config.yml'), JSON.stringify({ auth: { adminAccessKey: ADMIN_KEY }, core: { id: 'pcb-child' }, platform: { configStore: { cacheFile: file } } }));
    const content = signed({ v: 1, coreId: 'pcb-child', release: 'test', rev: 9, writtenAt: Date.now(), platform: {}, core: { 'logs.console.level': 'debug' } });
    fs.writeFileSync(file, JSON.stringify(content), { mode: 0o600 });
    const fixture = fileURLToPath(new URL('../fixtures/boot-cache-late-step.js', import.meta.url));
    const env = { ...process.env };
    delete env.NODE_ENV;
    const res = child.spawnSync('node', [fixture, childDir], { encoding: 'utf8', env, timeout: 50000 });
    const line = (res.stdout ?? '').split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line != null, 'exit ' + res.status + ': ' + res.stdout + res.stderr);
    const out = JSON.parse(line.slice('RESULT '.length));
    assert.equal(out.level, 'debug', 'the cached per-core row');
    assert.equal(out.scope, STORE_CACHE_SCOPE);
    assert.equal(out.state.usedAtBoot, true);
    assert.equal(out.state.rev, 9);
    assert.deepEqual(out.state.keys, { platform: [], core: ['logs.console.level'] });
    assert.ok(!/late configuration step failed/.test(res.stdout + res.stderr), res.stderr);
  });

  it('[PCB20] a cached log level that hides warnings (`error`, from an earlier state) is not applied; the files keep theirs', () => {
    pc.setCoreSchemaForTests(null);
    try {
      const config = boilerConfig({ logs: { console: { level: 'error' }, file: { level: 'error' } } });
      const content = signed({ v: 1, coreId: 'pcb-a', release: 'test', rev: 4, writtenAt: Date.now(), platform: {}, core: { 'logs.console.level': 'error', 'logs.file.level': 'warn' } });
      fs.writeFileSync(cacheFile, JSON.stringify(content), { mode: 0o600 });
      const state = bootCache.loadBootCache(config);
      assert.equal(state.usedAtBoot, true, JSON.stringify(state));
      assert.deepEqual(state.dropped, ['core:logs.console.level']);
      assert.equal(config.get('logs:file:level'), 'warn', 'a level a row may hold applies');
      assert.equal(config.get('logs:console:level'), 'error', 'the files\' own level');
      assert.notEqual(config.getScopeAndValue('logs:console:level').scope, STORE_CACHE_SCOPE);
    } finally {
      pc.setCoreSchemaForTests(CORE);
    }
  });

  it('[PCB21] the mac is keyed from the key root: auth.keyRoot when set (an admin key rotation keeps the file), else the admin key; a file of an earlier release is ignored once, then written again', async () => {
    const ROOT = 'pcb-key-root-of-at-least-thirty-two-characters';
    const ROTATED = 'pcb-rotated-admin-key-of-at-least-thirty-two-chars';
    const withRoot = (adminAccessKey, keyRoot = ROOT) => ({ auth: { adminAccessKey, keyRoot } });
    await writeCache({ platform: { 'svc.name': 'Stored' } }, withRoot(ADMIN_KEY));
    const content = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(content.mac, signed(content, ROOT).mac, 'keyed from auth.keyRoot');
    assert.notEqual(content.mac, signed(content, ADMIN_KEY).mac, 'not from the admin key');
    // The admin key rotated, the root kept: the file still verifies, and is not rewritten.
    let config = boilerConfig(withRoot(ROTATED));
    let state = bootCache.loadBootCache(config);
    assert.equal(state.usedAtBoot, true, JSON.stringify(state));
    assert.equal(config.get('svc:name'), 'Stored');
    await pc.loadScope(config, await storeWith({ platform: { 'svc.name': 'Stored' } }), 'pcb-a');
    assert.equal(bootCache.writeBootCache(config), 'unchanged');
    // Another root: refused.
    assert.match(bootCache.loadBootCache(boilerConfig(withRoot(ROTATED, 'pcb-another-key-root-of-thirty-two-chars-at-least'))).problem ?? '', /mac does not match.*key root changed/);
    // auth.keyRoot unset: the admin key is the root; a root equal to the admin key gives the same mac (nothing to migrate).
    fs.writeFileSync(cacheFile, JSON.stringify(signed(content, ADMIN_KEY)), { mode: 0o600 });
    assert.equal(bootCache.loadBootCache(boilerConfig()).usedAtBoot, true);
    assert.equal(bootCache.loadBootCache(boilerConfig(withRoot(ROTATED, ADMIN_KEY))).usedAtBoot, true);
    assert.match(bootCache.loadBootCache(boilerConfig({ auth: { adminAccessKey: ROTATED } })).problem ?? '', /mac does not match/, 'without a root, a rotated admin key invalidates it');
    // An auth.keyRoot that is not a string: no key root, never the admin key instead.
    assert.equal(bootCache.loadBootCache(boilerConfig(withRoot(ADMIN_KEY, 42))).problem, 'no key root (auth.keyRoot, else auth.adminAccessKey) to check it with');
    // The file an earlier release wrote (keyed from the admin key directly): ignored once, with why, no throw...
    for (const auth of [withRoot(ADMIN_KEY), { auth: { adminAccessKey: ADMIN_KEY } }]) {
      fs.writeFileSync(cacheFile, JSON.stringify(legacySigned(content)), { mode: 0o600 });
      config = boilerConfig(auth);
      state = bootCache.loadBootCache(config);
      assert.equal(state.usedAtBoot, false);
      assert.equal(state.present, true);
      assert.match(state.problem ?? '', /^its mac is keyed from auth\.adminAccessKey by an earlier release; .* ignored this once/);
      assert.equal(config.get('svc:name'), 'Files', 'the files until the store answers');
      // ...then written again by the master's next load, and used from then on.
      await pc.loadScope(config, await storeWith({ platform: { 'svc.name': 'Stored' } }), 'pcb-a');
      assert.equal(bootCache.writeBootCache(config), 'written');
      const again = boilerConfig(auth);
      assert.equal(bootCache.loadBootCache(again).usedAtBoot, true);
      assert.equal(again.get('svc:name'), 'Stored');
    }
  });

  it('[PCB22] the file names the release that wrote it as the API does (its apiVersion), not the version of the package manifest', async () => {
    const { getAPIVersion } = require('middleware/src/project_version.ts');
    const apiVersion = await getAPIVersion();
    await writeCache({ platform: { 'svc.name': 'Stored' } });
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).release, apiVersion);
    assert.equal(bootCache.describeCacheFile(boilerConfig()).release, apiVersion);
  });

  it('[PCB23] during a change of the key root: a file signed under auth.keyRootPrevious is signed again under the root in effect at the next load, even unchanged; once the platform row no longer records that root, such a file is refused', async () => {
    const keyRoot = require('business/src/keys/keyRoot.ts');
    const { KEY_ROOT_CHECK_ROW } = require('business/src/keys/keyRootGuard.ts');
    const R1 = 'pcb-the-former-key-root-of-thirty-two-chars';
    const R2 = 'pcb-the-new-key-root-of-at-least-thirty-two-chars';
    const S1 = { auth: { adminAccessKey: ADMIN_KEY, keyRoot: R2, keyRootPrevious: R1 } };
    const stored = { platform: { 'svc.name': 'Stored' } };
    keyRoot.forgetRecordedKeyRootsForTests();
    try {
      await writeCache(stored, { auth: { adminAccessKey: ADMIN_KEY, keyRoot: R1 } });
      const underR1 = fs.readFileSync(cacheFile, 'utf8');
      assert.equal(JSON.parse(underR1).mac, signed(JSON.parse(underR1), R1).mac);
      // A core switched to R2 with R1 as previous: the file is used...
      let config = boilerConfig(S1);
      assert.equal(bootCache.loadBootCache(config).usedAtBoot, true);
      // ...and the same content is written again, signed under R2 (not `unchanged`).
      const db = await storeWith(stored);
      await db.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [keyRoot.keyRootCheck(R1), keyRoot.keyRootCheck(R2)], writtenAt: 1, coreId: 'pcb-a' }));
      await pc.loadScope(config, db, 'pcb-a');
      assert.equal(bootCache.writeBootCache(config), 'written');
      const again = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      assert.equal(again.mac, signed(again, R2).mac, 'signed under the root in effect');
      assert.deepEqual(again.platform, JSON.parse(underR1).platform, 'the same content');
      assert.equal(bootCache.writeBootCache(config), 'unchanged', 'then left as it is');
      // The change finished: a load notes the row, and a file signed under R1 is no longer used.
      fs.writeFileSync(cacheFile, underR1, { mode: 0o600 });
      await db.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [keyRoot.keyRootCheck(R2)], writtenAt: 2, coreId: 'pcb-a', changed: { from: keyRoot.keyRootCheck(R1), at: 2 } }));
      await pc.loadScope(config, db, 'pcb-a');
      config = boilerConfig(S1);
      const state = bootCache.loadBootCache(config);
      assert.equal(state.usedAtBoot, false);
      assert.match(state.problem ?? '', /mac does not match/);
    } finally {
      keyRoot.forgetRecordedKeyRootsForTests();
    }
  });

  it('[KRBC1] a fresh process after a finished change (nothing noted yet) uses a file signed under auth.keyRootPrevious until its first read of the row: then its values are dropped and the file removed; during the change they stay; rewriteBootCache never signs such a file again', async () => {
    const keyRoot = require('business/src/keys/keyRoot.ts');
    const R1 = 'krbc-the-former-key-root-of-thirty-two-chars';
    const R2 = 'krbc-the-new-key-root-of-at-least-thirty-two-chars';
    const S1 = { auth: { adminAccessKey: ADMIN_KEY, keyRoot: R2, keyRootPrevious: R1 } };
    const stored = { platform: { 'svc.name': 'Stored', 'svc.home': 'stored-home' } };
    /** A fresh process under S1: the store not answered, nothing noted; the file read at its start. */
    const freshProcess = () => {
      pc.setLoadedStateForTests(null);
      keyRoot.forgetRecordedKeyRootsForTests();
      const config = boilerConfig(S1);
      assert.equal(bootCache.loadBootCache(config).usedAtBoot, true, 'read before the store: the setting as it is');
      assert.equal(config.get('svc:name'), 'Stored');
      return config;
    };
    keyRoot.forgetRecordedKeyRootsForTests();
    try {
      await writeCache(stored, { auth: { adminAccessKey: ADMIN_KEY, keyRoot: R1 } });
      const underR1 = fs.readFileSync(cacheFile, 'utf8');
      // During the change (the row records both roots): kept.
      let config = freshProcess();
      keyRoot.noteRecordedKeyRoots([keyRoot.keyRootCheck(R1), keyRoot.keyRootCheck(R2)]);
      assert.equal(bootCache.dropCacheOfFormerRoot(config), false);
      assert.equal(config.get('svc:name'), 'Stored');
      assert.equal(fs.readFileSync(cacheFile, 'utf8'), underR1);
      // After finish (the row records R2 only): dropped at the first read of the row, the file removed.
      config = freshProcess();
      keyRoot.noteRecordedKeyRoots([keyRoot.keyRootCheck(R2)]);
      assert.equal(bootCache.dropCacheOfFormerRoot(config), true);
      assert.equal(config.get('svc:name'), 'Files', 'the files\' value');
      assert.notEqual(config.getScopeAndValue('svc:name').scope, STORE_CACHE_SCOPE);
      assert.equal(fs.existsSync(cacheFile), false, 'the file removed');
      assert.equal(bootCache.dropCacheOfFormerRoot(config), false, 'once');
      // A store-down start that dropped a key: the file signed under R1 is removed, never signed again under R2.
      fs.writeFileSync(cacheFile, underR1, { mode: 0o600 });
      config = freshProcess();
      assert.deepEqual(bootCache.dropCachedKeys(config, (k) => k === 'svc.home', 'a boot check refused it'), ['platform:svc.home']);
      assert.equal(bootCache.rewriteBootCache(config), 'removed');
      assert.equal(fs.existsSync(cacheFile), false);
      // A file signed under the root in effect is not touched.
      await writeCache(stored, S1);
      const underR2 = fs.readFileSync(cacheFile, 'utf8');
      pc.setLoadedStateForTests(null);
      keyRoot.forgetRecordedKeyRootsForTests();
      config = boilerConfig(S1);
      bootCache.loadBootCache(config);
      keyRoot.noteRecordedKeyRoots([keyRoot.keyRootCheck(R2)]);
      assert.equal(bootCache.dropCacheOfFormerRoot(config), false);
      assert.equal(config.get('svc:name'), 'Stored');
      assert.equal(fs.readFileSync(cacheFile, 'utf8'), underR2);
    } finally {
      keyRoot.forgetRecordedKeyRootsForTests();
    }
  });
});

describe('[CVBC] the boot cache on the container\'s own filesystem (published image)', function () {
  const { bootCachePersistenceWarnings } = require('../../../../config/plugins/config-validation.js');
  const reader = (cacheFile) => ({ get: (p) => p === 'platform:configStore:cacheFile' ? cacheFile : p === 'storages:engines:sqlite:path' ? '/app/data/users' : undefined });
  const MOUNTS = [
    '22 1 0:21 / / rw,relatime - overlay overlay rw',
    '30 22 8:1 /var/lib/docker/volumes/data/_data /app/data rw,relatime - ext4 /dev/sda1 rw',
    '31 22 0:40 / /tmp rw - tmpfs tmpfs rw'
  ].join('\n') + '\n';
  const image = { env: { PRYV_IMAGE_TAG: '2.0.0' }, readMountinfo: () => MOUNTS };

  it('[CVBC1] a warning when its folder is the container\'s own or a tmpfs, none on a volume, outside the image, with the cache off or the ephemeral data accepted', () => {
    assert.deepEqual(bootCachePersistenceWarnings(reader(undefined), image), [], 'beside /app/data/users: on the volume');
    for (const file of ['/app/platform-config-cache.json', '/tmp/platform-config-cache.json']) {
      const warnings = bootCachePersistenceWarnings(reader(file), image);
      assert.equal(warnings.length, 1, file);
      assert.match(warnings[0], /is on the container's ephemeral filesystem .*platform\.configStore\.cacheFile/);
    }
    assert.deepEqual(bootCachePersistenceWarnings(reader('/app/platform-config-cache.json'), { ...image, env: {} }), [], 'a raw install');
    assert.deepEqual(bootCachePersistenceWarnings(reader(false), image), [], 'no cache');
    assert.deepEqual(bootCachePersistenceWarnings(reader('/app/x.json'), { ...image, env: { PRYV_IMAGE_TAG: '2.0.0', PRYV_EPHEMERAL_DATA_OK: 'true' } }), []);
  });
});

describe('[PCBW] the boot checks with the boot cache (config-validation.js validateWithStore, real schema)', function () {
  const validation = require('../../../../config/plugins/config-validation.js');
  let dir;
  let cacheFile;
  let filesTree;
  let loadedBefore;

  before(async () => {
    // The configuration of this test process (which boots), as the files of a core.
    filesTree = structuredClone((await require('@pryv/boiler').getConfig()).get());
    pc.setSchemaForTests(null);
    pc.setCoreSchemaForTests(null);
    loadedBefore = pc.loadedState();
  });
  after(() => pc.setLoadedStateForTests(loadedBefore));
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcbw-'));
    cacheFile = path.join(dir, 'platform-config-cache.json');
    bootCache.resetBootCacheStateForTests();
    deferred.resetDeferred();
    // Each case is a process at its boot checks: no load yet.
    pc.setLoadedStateForTests(null);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    bootCache.resetBootCacheStateForTests();
    deferred.resetDeferred();
  });

  /** A core whose files are this process's configuration changed by `edit`, and whose boot cache holds `platform`. */
  function coreWith (platform, edit = () => {}) {
    const tree = structuredClone(filesTree);
    // the key root is the admin key (as in the test configuration): the cache below is signed under it
    tree.auth = { ...tree.auth, adminAccessKey: ADMIN_KEY, keyRoot: ADMIN_KEY };
    tree.core = { ...tree.core, id: 'pcbw-a' };
    tree.platform = { ...tree.platform, configStore: { ignore: false, localOnly: [], cacheFile } };
    edit(tree);
    fs.writeFileSync(path.join(dir, 'default-config.yml'), JSON.stringify(tree));
    const content = signed({ v: 1, coreId: 'pcbw-a', release: 'test', rev: 5, writtenAt: Date.now(), platform, core: {} });
    fs.writeFileSync(cacheFile, JSON.stringify(content), { mode: 0o600 });
    const config = new Config().initSync({ baseConfigDir: dir }, logging);
    const state = bootCache.loadBootCache(config);
    assert.equal(state.usedAtBoot, true, state.problem ?? '');
    return config;
  }

  it('[PCBW1] the files of the test core pass the boot checks (the baseline of the cases below)', async () => {
    const config = coreWith({});
    assert.deepEqual((await validation.validateWithStore(config)).map((p) => p.message), []);
  });

  it('[PCBW2] a cached value under a refused path is left out, the other cached values stay, the boot passes; a required key it leaves empty waits for the store', async () => {
    const files = filesTree.service.home;
    const config = coreWith({ 'service.name': 'REPLACE-cached-name', 'service.home': 'https://cached.example.com' }, (t) => { delete t.service.name; });
    assert.deepEqual(await validation.validateWithStore(config), []);
    assert.deepEqual(bootCache.bootCacheState().dropped, ['platform:service.name']);
    assert.equal(config.get('service:name'), undefined, 'the files have none');
    assert.equal(config.get('service:home'), 'https://cached.example.com', 'kept');
    assert.notEqual(files, 'https://cached.example.com');
    const waiting = deferred.deferredRequirements();
    assert.deepEqual(waiting.filter((d) => !d.cached).map((d) => d.key), ['service.name'], 'deferred to the store');
    assert.deepEqual(waiting.filter((d) => d.cached).map((d) => d.key), ['service.home'], 'the cached value checked again after the load');
  });

  it('[PCBW3] a refusal at another path than the cached keys: the whole cache is left out, then the boot passes', async () => {
    const config = coreWith({ 'services.email.enabled': true, 'service.home': 'https://cached.example.com' }, (t) => {
      t.services.email = { ...t.services.email, enabled: false, smtp: { ...(t.services.email?.smtp ?? {}), host: 'REPLACE-smtp-host' } };
    });
    assert.deepEqual(await validation.validateWithStore(config), []);
    assert.deepEqual(bootCache.bootCacheState().dropped.sort(), ['platform:service.home', 'platform:services.email.enabled']);
    assert.equal(config.get('services:email:enabled'), false);
    assert.equal(bootCache.cacheInScope(), false);
  });

  it('[PCBW4] a problem of the files alone: still reported, with the cache left out', async () => {
    const config = coreWith({ 'service.home': 'https://cached.example.com' }, (t) => { t.service.terms = 'REPLACE-terms'; });
    const problems = await validation.validateWithStore(config);
    assert.ok(problems.some((p) => (p.path ?? []).join('.') === 'service.terms'), JSON.stringify(problems));
    assert.equal(bootCache.cacheInScope(), false);
    assert.equal(config.get('service:home'), filesTree.service.home);
  });

  it('[PCBW6] a secret of the files (auth.keyRoot, auth.adminAccessKey, every key the store never holds as a secret) is never written to the cache nor read from it', async () => {
    const { NOT_IN_STORE } = pc;
    const secrets = Object.entries(NOT_IN_STORE).filter(([, why]) => /^secret:/.test(why)).map(([k]) => k).filter((k) => !k.includes('*'));
    for (const key of ['auth.keyRoot', 'auth.adminAccessKey']) assert.ok(secrets.includes(key), key + ' is a secret the store never holds');
    // Not a key of the store: no row of it is applied, so the master never writes it.
    for (const key of secrets) {
      assert.equal(pc.keyDef(key), null, key);
      assert.equal(pc.coreKeyDef(key), null, key);
    }
    // A hand-made file signed with the right key and holding them: each refused, the files' values stay.
    const platform = Object.fromEntries(secrets.map((k) => [k, 'from-the-cache-' + k]));
    const config = coreWith(platform);
    const state = bootCache.bootCacheState();
    const refused = new Set(state.dropped);
    for (const key of secrets) {
      assert.ok(refused.has('platform:' + key), key + ' refused');
      assert.notEqual(config.get(key.split('.').join(':')), 'from-the-cache-' + key, key + ' never read from the cache');
    }
    assert.deepEqual(state.keys, { platform: [], core: [] });
    // And per-core: the same.
    const judged = bootCache.judgeCache(config, { platform: {}, core: { 'auth.keyRoot': 'x', 'auth.adminAccessKey': 'y' } });
    assert.deepEqual(judged.entries, []);
    assert.deepEqual(judged.refused.map((r) => r.id).sort(), ['core:auth.adminAccessKey', 'core:auth.keyRoot']);
  });

  it('[PCBW5] a required value only the cache gave, its row removed while the core was down: the settle step after the load stops the boot', async () => {
    const config = coreWith({ 'service.name': 'Cached name' }, (t) => { delete t.service.name; });
    assert.deepEqual(await validation.validateWithStore(config), []);
    assert.equal(config.get('service:name'), 'Cached name');
    assert.deepEqual(deferred.deferredRequirements().map((d) => [d.key, d.cached]), [['service.name', true]]);
    // The store answers without the row.
    await pc.loadScope(config, memoryKv(), 'pcbw-a');
    assert.equal(config.get('service:name'), undefined);
    const unmet = deferred.settleDeferred(config, true);
    assert.equal(unmet.length, 1);
    assert.match(unmet[0], /service\.name.*the platform store holds no value for it \(the boot cache gave it/);
    // With the row: met.
    pc.setLoadedStateForTests(null);
    const again = coreWith({ 'service.name': 'Cached name' }, (t) => { delete t.service.name; });
    assert.deepEqual(await validation.validateWithStore(again), []);
    const db = memoryKv();
    await db.setPlatformKv(pc.ROW_PREFIX + 'service.name', row('Stored name'));
    await db.setPlatformKv(pc.REV_KEY, '6');
    await pc.loadScope(again, db, 'pcbw-a');
    assert.deepEqual(deferred.settleDeferred(again, true), []);
    // The store did not answer: the cached value stands.
    pc.setLoadedStateForTests(null);
    const down = coreWith({ 'service.name': 'Cached name' }, (t) => { delete t.service.name; });
    assert.deepEqual(await validation.validateWithStore(down), []);
    assert.deepEqual(deferred.settleDeferred(down, false), []);
  });

  it('[PCBW7] a cached hosted sites row naming a site of the files (static or proxy) is left out before the master parses the sites; one that only adds a site stays', async () => {
    const { parseHostedSites } = require('business/src/hostedSites.ts');
    const row = { portal: { proxy: 'https://pages.example.com/portal/' } };
    const withSites = (hostedSites) => (t) => {
      t.dnsLess = { ...t.dnsLess, isActive: true };
      t.hostedSites = hostedSites;
    };
    // Baseline: a row adding a site to a core without one of that name stays.
    const adds = coreWith({ hostedSites: row }, withSites({ docs: { proxy: 'https://docs.example.org/' } }));
    assert.deepEqual((await validation.validateWithStore(adds)).map((p) => p.message), []);
    assert.deepEqual(bootCache.bootCacheState().dropped, []);
    assert.deepEqual([...parseHostedSites(adds).keys()].sort(), ['docs', 'portal']);
    for (const own of [{ static: '/srv/portal' }, { proxy: 'https://portal.example.org/' }]) {
      bootCache.resetBootCacheStateForTests();
      deferred.resetDeferred();
      const config = coreWith({ hostedSites: row }, withSites({ portal: own }));
      assert.equal(config.getScopeAndValue('hostedSites:portal').scope, STORE_CACHE_SCOPE, 'the cached row is read');
      assert.deepEqual((await validation.validateWithStore(config)).map((p) => p.message), [], JSON.stringify(own));
      assert.deepEqual(bootCache.bootCacheState().dropped, ['platform:hostedSites'], 'that row only');
      assert.deepEqual(config.get('hostedSites'), { portal: own }, 'the files\' site');
      assert.deepEqual([...parseHostedSites(config).keys()], ['portal']);
    }
  });
});

describe('[PCDF] boot requirements deferred to the store\'s load', function () {
  const { BOOT_REQUIRED_KEYS } = require('business/src/platformConfig/schema.ts');
  const validation = require('../../../../config/plugins/config-validation.js');
  const reader = (tree) => ({
    get: (p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree),
    getLocal: (p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree)
  });
  afterEach(() => deferred.resetDeferred());

  it('[PCDF1] a required value missing everywhere waits for the store (trusted apps, pages, service fields); settled by the store, fatal without it', () => {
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

  it('[PCDF2] nothing is deferred under ignore, for a pinned key, for a key not required at boot, nor for a value present but wrong', () => {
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
