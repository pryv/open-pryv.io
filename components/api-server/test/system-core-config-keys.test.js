/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');

/**
 * [PCK] the per-core keys of this release through the API: a row of a key
 * read at use reaches its reader at once; a key read at boot asks a restart
 * of this core only; `core.hosting` rewrites the core-info row; a read-only
 * key of the lockdown; the mail sender of a core over the platform's; the
 * readers an API worker sets up before its load; the guards of every key;
 * the command-line tool's `core` commands, export and import.
 */

const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const pc = require('business/src/platformConfig/index.ts');
const coreRows = require('business/src/platformConfig/coreRows.ts');

/* global initTests, initCore, coreRequest, assert */

const MIN = 60 * 1000;

/** A valid value of a per-core key other than `current`. */
function otherValue (key, def, current) {
  const s = def.schema;
  // A value the key's own check takes too (a log level that hides warnings is refused).
  if (Array.isArray(s.enum)) return s.enum.find((v) => v !== current && pc.valueErrors(key, v, 'core') == null) ?? null;
  if (s.type === 'boolean') return current !== true;
  if (s.type === 'integer') {
    // Away from the lowest bound: a limit of 1 would throttle the test's own calls.
    const low = s.not != null ? Math.max(s.minimum, (s.not.maximum ?? 0) + 1) : s.minimum;
    const value = Math.min(s.maximum, Math.max(low, 1000));
    return value === current ? value - 1 : value;
  }
  if (key === 'http.trustedProxies') return ['loopback', '10.9.0.0/16'];
  // The mail transport's destinations (its credentials are secrets: [PSRW]).
  if (key === 'services.email.smtp.host') return 'smtp-pck3.example.com';
  if (key === 'services.email.url') return 'https://mail-pck3.example.com/sendmail/';
  return null;
}

describe('[PCK] the per-core keys through the API', function () {
  this.timeout(120000);
  let db, adminKey, coreId, config, platform;
  const roleUsers = [];
  const base = () => '/system/admin/core-config/' + coreId;

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.coreConfig.list')) await require('api-server/src/methods/systemCoreConfig.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    platform = require('platform').platform;
    coreId = platform.coreId;
    await reset();
  });

  async function reset () {
    for (const prefix of [pc.ROW_PREFIX, pc.HISTORY_PREFIX, pc.CORE_ROW_PREFIX, pc.CORE_HISTORY_PREFIX, pc.CORE_RESTART_REV_PREFIX]) {
      for (const { key } of await db.listPlatformKvEntries(prefix)) await db.deletePlatformKv(key);
    }
    await db.deletePlatformKv(pc.RESTART_REV_KEY);
    await pc.loadScope(config, db, coreId);
  }

  afterEach(async () => {
    await reset();
    for (const id of roleUsers.splice(0)) await db.deletePlatformKv('admin-role/' + id);
  });

  after(async () => {
    await reset();
    await platform.registerSelf();
  });

  async function session (role, { scope = 'platform', mfaAt = Date.now() } = {}) {
    const userId = uniqueName('pck', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now: Date.now() - 1000, expiresAt: null });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const put = (key, value, auth = adminKey) => coreRequest.put(base() + '/' + key).set('authorization', auth).send({ value });
  const del = (key, auth = adminKey) => coreRequest.delete(base() + '/' + key).set('authorization', auth);

  it('[PCK3] every key read at use: its row is what this core reads at once, over the files; its removal gives the files back', async () => {
    // (A secret needs the keys that seal it: [PSRW].)
    const live = Object.entries(pc.CORE_SCHEMA).filter(([key, def]) => def.appliesAt === 'live' && key !== 'core.hosting' && def.secret == null);
    assert.ok(live.length >= 20);
    for (const [key, def] of live) {
      const path = pc.configPath(key);
      const local = config.get(path);
      const value = otherValue(key, def, local);
      // A strict-value key already at that value here (`oauth.audienceBoundSessions`): [PCK4].
      if (value == null && Array.isArray(def.schema.enum) && def.schema.enum.length === 1) continue;
      assert.notEqual(value, null, key);
      const res = await put(key, value);
      assert.equal(res.status, 200, key + ': ' + JSON.stringify(res.body));
      assert.deepEqual(config.get(path), value, key);
      assert.equal(res.body.entry.source, 'core-db', key);
      assert.equal(res.body.appliesAt, 'live', key);
      assert.equal((await del(key)).status, 200, key);
      assert.deepEqual(config.get(path), local, key + ': the files again');
    }
  });

  it('[PCK24] the log levels: a row never hides warnings (`error` refused with its reason, 400); a stored `error` row is not applied', async () => {
    for (const key of ['logs.console.level', 'logs.file.level']) {
      const path = pc.configPath(key);
      const local = config.get(path);
      const refused = await put(key, 'error');
      assert.equal(refused.status, 400, key + ': ' + JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'invalid-parameters-format');
      assert.match(refused.body.error.message, /is refused: a row may not hide warnings .*set "error" in the configuration files/);
      assert.equal(await pc.getCoreEntry(db, coreId, key), null, key + ': nothing written');
      for (const level of ['warn', 'info', 'debug']) assert.equal((await put(key, level)).status, 200, key + ' ' + level);
      // A row of an earlier state (written before the floor): skipped at the load, the files' value stays.
      await db.setPlatformKv(pc.coreRowPrefix(coreId) + key, JSON.stringify({ value: 'error', updatedAt: 1, updatedBy: { kind: 'cli', coreId } }));
      await pc.loadScope(config, db, coreId);
      assert.deepEqual(config.get(path), local, key + ': not applied');
      assert.notEqual(config.getScopeAndValue(path)?.scope, 'core-store', key);
      await db.deletePlatformKv(pc.coreRowPrefix(coreId) + key);
      await pc.loadScope(config, db, coreId);
    }
  });

  it('[PCK4] the readers follow: aliases per account, the call limits, the audience binding', async () => {
    const { maxAliasesPerAccount } = require('api-server/src/methods/helpers/addressAliases.ts');
    const { readCallLimits } = require('api-server/src/callLimits.ts');
    const { audienceBoundSessions } = require('oauth2/src/audienceBinding.ts');
    await withInjectedConfig({ oauth: { audienceBoundSessions: false } }, async () => {
      assert.equal(audienceBoundSessions(config), false);
      assert.equal((await put('accesses.maxAliasesPerAccount', 7)).status, 200);
      assert.equal(maxAliasesPerAccount(config), 7);
      assert.equal((await put('limits.requests.maxInflightPerUser', 3)).status, 200);
      assert.equal(readCallLimits((k) => config.get(k)).maxInflightPerUser, 3);
      assert.equal((await put('oauth.audienceBoundSessions', true)).status, 200);
      assert.equal(audienceBoundSessions(config), true, 'a row turns the binding on where the files turn it off');
      assert.equal((await put('oauth.audienceBoundSessions', false)).status, 400, 'turning it off stays a file line');
    });
  });

  it('[PCK5] a key read at boot: this core waits for a restart of its workers, or of the service on its host; the other cores do not', async () => {
    assert.equal((await put('http.responseIdleTimeoutMs', 60000)).status, 200);
    let list = (await coreRequest.get(base()).set('authorization', adminKey)).body;
    assert.deepEqual({ restartPending: list.restartPending, hostRestartPending: list.hostRestartPending }, { restartPending: true, hostRestartPending: false });
    assert.equal((await put('cluster.apiWorkers', 3)).status, 200);
    list = (await coreRequest.get(base()).set('authorization', adminKey)).body;
    assert.equal(list.hostRestartPending, true);
    const platformList = (await coreRequest.get('/system/admin/platform-config').set('authorization', adminKey)).body;
    assert.ok(platformList.hostRestartPending.includes(coreId));
    assert.deepEqual(await pc.restartPending(db, ['pck-other-core']), { workers: [], host: [] }, 'another core is not concerned');
  });

  it('[PCK6] core.hosting: the core-info row is written again with the hosting the row gives, and with the files\' one once removed', async () => {
    const hostings = { regions: { 'pck-r': { zones: { 'pck-z': { hostings: { 'pck-h1': {}, 'pck-h2': {} } } } } } };
    await platform.registerSelf();
    const stop = platform.followHostingRow();
    const rowHosting = async () => (await db.getCoreInfo(coreId))?.hosting;
    const settle = async (expected) => {
      const deadline = Date.now() + 5000;
      while (await rowHosting() !== expected && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      return await rowHosting();
    };
    try {
      await withInjectedConfig({ hostings }, async () => {
        const before = await rowHosting();
        const owner = await session('owner');
        const res = await put('core.hosting', 'pck-h2', owner);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(await settle('pck-h2'), 'pck-h2', 'republished');
        assert.equal((await del('core.hosting', owner)).status, 200);
        assert.equal(await settle(before), before, 'the files\' hosting again');
      });
    } finally {
      stop();
    }
  });

  it('[PCK7] a per-core key listed read-only by this core\'s lockdown: written, removed or seeded through it refused', async () => {
    await withInjectedConfig({ admin: { lockdown: { platformConfig: { readonly: ['cluster.apiWorkers'] } } } }, async () => {
      for (const res of [
        await put('cluster.apiWorkers', 3),
        await del('cluster.apiWorkers'),
        await coreRequest.post(base() + '/seed').set('authorization', adminKey).send({ keys: ['cluster.apiWorkers'] })
      ]) {
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'admin-lockdown-key');
      }
      const listed = (await coreRequest.get(base()).set('authorization', adminKey)).body.entries.find((e) => e.key === 'cluster.apiWorkers');
      assert.equal(listed.locked, true);
    });
  });

  it('[PCK8] the mail sender of this core over the platform\'s (owner only, a second factor); the others keep the platform row', async () => {
    const owner = await session('owner');
    assert.equal((await coreRequest.put('/system/admin/platform-config/services.email.from.address').set('authorization', owner).send({ value: 'platform@example.com' })).status, 200);
    const operator = await session('operator');
    assert.equal((await put('services.email.from.address', 'region@example.com', operator)).body.error?.data?.permission, 'coreConfig:security');
    const res = await put('services.email.from.address', 'region@example.com', owner);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(config.get('services:email:from:address'), 'region@example.com');
    assert.equal(res.body.entry.platformRow.value, 'platform@example.com');
    assert.equal((await del('services.email.from.address', owner)).status, 200);
    assert.equal(config.get('services:email:from:address'), 'platform@example.com');
  });

  it('[PCK11] the readers an API worker sets up before its load of the store hold this core\'s rows once it started: trusted proxies, access cache, password-check slots', async () => {
    const { loadStoreConfigAndReaders } = require('api-server/src/storeConfigBoot.ts');
    const { currentTrustedProxies, configureTrustedProxies } = require('middleware/src/clientIp.ts');
    const cache = require('cache').default;
    const { encryption } = require('utils');
    const proxiesBefore = currentTrustedProxies();
    const rows = {
      'http.trustedProxies': ['loopback', '10.9.0.0/16'],
      'caching.isActive': !cache.isActive,
      'caching.accessMaxAgeSeconds': 17,
      'auth.passwordCheckConcurrency': 1,
      'auth.passwordCheckQueue': 0
    };
    // Every key read at a restart of the workers by a reader set up before the load (the `early` ones,
    // read before the boiler's logger, reach their readers through the boot cache instead: [PCB]).
    assert.deepEqual(Object.keys(rows).sort(), Object.entries(pc.CORE_SCHEMA)
      .filter(([key, def]) => def.appliesAt === 'restart' && def.early !== true && !['http.responseIdleTimeoutMs', 'socketIO.maxMessageBytes'].includes(key)).map(([key]) => key).sort());
    for (const [key, value] of Object.entries(rows)) {
      assert.notDeepEqual(config.get(pc.configPath(key)), value, key + ': the files hold another value');
      await coreRows.setCoreEntry(db, coreId, key, value, { kind: 'cli', coreId });
    }
    encryption.configureBcryptLimit(null);
    const quiet = () => {};
    try {
      await loadStoreConfigAndReaders({ config, logger: { info: quiet, warn: quiet, debug: quiet }, db, poll: false, requestServing: true });
      assert.deepEqual(currentTrustedProxies(), rows['http.trustedProxies']);
      assert.equal(cache.isActive, rows['caching.isActive']);
      assert.equal(cache.getMaxAgeMs(), 17000);
      // One slot and no queue: a second password check while the first runs is refused.
      let release;
      const held = encryption.withBcryptSlot(() => new Promise((resolve) => { release = resolve; }));
      await assert.rejects(encryption.withBcryptSlot(async () => 'ran'));
      release();
      await held;
    } finally {
      await reset();
      configureTrustedProxies(proxiesBefore);
      await cache.loadConfiguration();
      encryption.configureBcryptLimit(null);
    }
  });

  it('[PCK12] the access deletion records\' retention: owner only; a row never keeps them less long than this core\'s files (0: forever)', async () => {
    const key = 'accesses.deletionRecords.retentionDays';
    const path = pc.configPath(key);
    const operator = await session('operator');
    const notOwner = await put(key, 0, operator);
    assert.equal(notOwner.status, 403, JSON.stringify(notOwner.body));
    assert.equal(notOwner.body.error.data.permission, 'coreConfig:security');
    const owner = await session('owner', { scope: 'core:' + coreId });
    // The shipped 0 keeps them forever: a row may hold 0 only.
    const shorter = await put(key, 30, owner);
    assert.equal(shorter.status, 409, JSON.stringify(shorter.body));
    assert.equal(shorter.body.error.id, 'platform-config-lengthen-only');
    assert.equal((await put(key, 0, owner)).status, 200);
    assert.equal((await del(key, owner)).status, 200, 'the removal goes: the files\' value again');
    await withInjectedConfig({ accesses: { deletionRecords: { retentionDays: 30 } } }, async () => {
      const dry = await coreRequest.put(base() + '/' + key).set('authorization', owner).send({ value: 10, validateOnly: true });
      assert.equal(dry.body.error?.id, 'platform-config-lengthen-only', JSON.stringify(dry.body));
      const refused = await put(key, 10, owner);
      assert.equal(refused.body.error?.id, 'platform-config-lengthen-only', JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.local, 30);
      assert.equal(await pc.getCoreEntry(db, coreId, key), null, 'nothing written');
      assert.equal((await put(key, 60, owner)).status, 200, 'longer');
      assert.equal(config.get(path), 60);
      assert.equal((await put(key, 0, owner)).status, 200, 'forever');
      // A shorter row put straight into the store is not loaded here.
      await coreRows.setCoreEntry(db, coreId, key, 10, { kind: 'cli', coreId });
      await pc.loadScope(config, db, coreId);
      assert.equal(config.get(path), 30, 'the files\' value stays');
    });
  });

  it('[PCK13] every guarded key of a row of this core: owner-only and placement keys refused to an operator, the others refused without a recent second factor', async () => {
    const operator = await session('operator');
    const stale = await session('operator', { mfaAt: Date.now() - 60 * MIN });
    let guarded = 0;
    for (const key of pc.coreRowKeys()) {
      const def = pc.coreKeyDef(key);
      const current = config.get(pc.configPath(key));
      // An enum value the key's own check takes (the log levels refuse `error`, their first).
      const value = Array.isArray(def.schema.enum) ? def.schema.enum.find((v) => pc.valueErrors(key, v, 'core') == null) : (otherValue(key, def, current) ?? current ?? 'x');
      if (def.platformScope === true || def.ownerOnly === true) {
        const res = await put(key, value, operator);
        assert.equal(res.status, 403, key + ': ' + JSON.stringify(res.body));
        assert.equal(res.body.error.data.permission, def.platformScope === true ? 'config:security' : 'coreConfig:security', key);
      } else if (def.sensitive || def.stepUp === true) {
        const res = await put(key, value, stale);
        assert.equal(res.status, 403, key + ': ' + JSON.stringify(res.body));
        assert.equal(res.body.error.data.stepUp, true, key);
      } else {
        continue;
      }
      guarded++;
    }
    assert.ok(guarded >= 15, String(guarded));
    assert.deepEqual(await pc.listCoreEntries(db, coreId), [], 'nothing written');
  });

  it('[PCK14] core.hosting: a core-info row written meanwhile with another hosting (a process of this core starting) is written again at the next load', async () => {
    const hostings = { regions: { 'pck-r': { zones: { 'pck-z': { hostings: { 'pck-h1': {}, 'pck-h2': {} } } } } } };
    await platform.registerSelf();
    const stop = platform.followHostingRow();
    const rowHosting = async () => (await db.getCoreInfo(coreId))?.hosting;
    const settle = async (expected) => {
      const deadline = Date.now() + 5000;
      while (await rowHosting() !== expected && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      return await rowHosting();
    };
    try {
      await withInjectedConfig({ hostings }, async () => {
        const before = await rowHosting();
        const owner = await session('owner');
        assert.equal((await put('core.hosting', 'pck-h2', owner)).status, 200);
        assert.equal(await settle('pck-h2'), 'pck-h2');
        // Another process of the core writes the row with the files' hosting.
        const info = { ...await db.getCoreInfo(coreId) };
        delete info.hosting;
        if (before != null) info.hosting = before;
        await db.setCoreInfo(coreId, info);
        assert.equal(await rowHosting(), before);
        // The next loads (one check at a time: a write in progress lets a load pass).
        const deadline = Date.now() + 5000;
        while (await rowHosting() !== 'pck-h2' && Date.now() < deadline) {
          await pc.loadScope(config, db, coreId);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.equal(await rowHosting(), 'pck-h2', 'compared with the stored row, written again');
        assert.equal((await del('core.hosting', owner)).status, 200);
        assert.equal(await settle(before), before);
      });
    } finally {
      stop();
    }
  });

  it('[PCK15] previews: an API worker dispatches them as the master decided at its start (the variable it hands over), whatever a row says since', () => {
    const { previewsWorkerRuns } = require('api-server/src/previewsIngress.ts');
    const reading = (v) => ({ get: () => v });
    assert.equal(previewsWorkerRuns(reading(true), { PRYV_PREVIEWS_WORKER: '0' }), false);
    assert.equal(previewsWorkerRuns(reading(false), { PRYV_PREVIEWS_WORKER: '1' }), true);
    assert.equal(previewsWorkerRuns(reading(false), {}), false, 'a single process: its configuration');
    assert.equal(previewsWorkerRuns(reading(undefined), {}), true, 'default');
    const fs = require('node:fs');
    const master = fs.readFileSync(new URL('../../../bin/master.js', import.meta.url), 'utf8');
    assert.match(master, /PRYV_PREVIEWS_WORKER: previewsEnabled \? '1' : '0'/, 'the master hands its decision to each API worker');
  });

  describe('bin/platform-config.js core, export, import --with-core-rows', function () {
    const nodePath = require('node:path');
    const fs = require('node:fs');
    const os = require('node:os');
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = nodePath.resolve(require.resolve('api-server/package.json'), '../../../');
    const run = (...args) => {
      const res = spawnSync('node', [nodePath.join(root, 'bin/platform-config.js'), ...args], {
        cwd: root, env: { ...process.env, ...childStorageEngineEnv() }, encoding: 'utf8', timeout: 60000
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };
    const hostings = { regions: { 'pck-r': { zones: { 'pck-z': { hostings: { 'pck-h1': {} } } } } } };
    const by = () => ({ kind: 'cli', coreId });
    const extraCores = [];

    afterEach(async () => {
      for (const id of extraCores.splice(0)) await db.deleteCoreInfo(id);
    });

    async function trailRecords (since, actions) {
      const storage = require('storages').auditStorage;
      if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return null;
      const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      return (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: actions.map((a) => 'action-' + a) }]] }] }))
        .filter((e) => e.time >= since).map((e) => e.content);
    }

    it('[PCK16] core set, get, list, history, unset: a row of this core, recorded in the platform trail; refused as the API refuses it', async () => {
      const since = Date.now() / 1000 - 1;
      const key = 'limits.batch.maxTotalItems';
      const set = run('core', 'set', key, '500');
      assert.equal(set.status, 0, set.stderr);
      const row = await pc.getCoreEntry(db, coreId, key);
      assert.deepEqual({ value: row.value, kind: row.updatedBy.kind }, { value: 500, kind: 'cli' });
      const got = run('core', 'get', key);
      assert.equal(got.status, 0, got.stderr);
      const view = JSON.parse(got.stdout);
      assert.deepEqual({ coreId: view.coreId, source: view.source, effective: view.effective }, { coreId, source: 'core-db', effective: 500 });
      const listed = run('core', 'list');
      assert.equal(listed.status, 0, listed.stderr);
      assert.match(listed.stdout, /limits\.batch\.maxTotalItems = 500 {2}\[core-db, live, per-core key\]/);
      assert.match(run('core', 'history').stdout, /limits\.batch\.maxTotalItems: \(no row\) -> 500/);
      const unset = run('core', 'unset', key);
      assert.equal(unset.status, 0, unset.stderr);
      assert.equal(await pc.getCoreEntry(db, coreId, key), null);
      assert.match(run('core', 'unset', key).stdout, /nothing to do/);
      // The checks of the API: the schema, the hierarchy of core.hosting, the retention kept at least as long as the files'.
      assert.equal(run('core', 'set', key, '0').status, 1, 'the schema');
      await pc.setEntry(db, 'hostings', hostings, by());
      const nowhere = run('core', 'set', 'core.hosting', 'pck-nowhere');
      assert.equal(nowhere.status, 1, nowhere.stdout);
      assert.match(nowhere.stderr, /not a hosting of the hierarchy/);
      const placed = run('core', 'set', 'core.hosting', 'pck-h1');
      assert.equal(placed.status, 0, placed.stderr);
      assert.equal((await pc.getCoreEntry(db, coreId, 'core.hosting')).value, 'pck-h1');
      assert.equal(run('core', 'unset', 'core.hosting').status, 0);
      const shorter = run('core', 'set', 'accesses.deletionRecords.retentionDays', '30');
      assert.equal(shorter.status, 1, shorter.stdout);
      assert.match(shorter.stderr, /forever/);
      assert.equal(await pc.getCoreEntry(db, coreId, 'accesses.deletionRecords.retentionDays'), null);
      const records = await trailRecords(since, ['admin.cli.coreConfig.set', 'admin.cli.coreConfig.unset']);
      if (records == null) return;
      const written = records.find((c) => c.action === 'admin.cli.coreConfig.set' && c.record.target?.key === key);
      assert.ok(written != null, JSON.stringify(records));
      assert.deepEqual({ target: written.record.target, diff: written.record.diff, via: written.record.subject.via }, { target: { coreId, key }, diff: { before: null, after: 500 }, via: 'cli' });
      assert.ok(records.some((c) => c.action === 'admin.cli.coreConfig.unset' && c.record.target?.key === key), JSON.stringify(records));
    });

    it('[PCK23] core unset --force: its platform-trail record says `force: true`; a core unset without it has no such field', async function () {
      const since = Date.now() / 1000 - 1;
      // (The log level floor, [PCK24], holds for the tool too.)
      const level = run('core', 'set', 'logs.console.level', 'error');
      assert.equal(level.status, 1, level.stdout);
      assert.match(level.stderr, /a row may not hide warnings/);
      const key = 'limits.batch.maxTotalItems';
      assert.equal(run('core', 'set', key, '501').status, 0);
      const forced = run('core', 'unset', key, '--force');
      assert.equal(forced.status, 0, forced.stderr);
      assert.equal(run('core', 'set', key, '502').status, 0);
      const plain = run('core', 'unset', key);
      assert.equal(plain.status, 0, plain.stderr);
      assert.equal(await pc.getCoreEntry(db, coreId, key), null);
      const records = await trailRecords(since, ['admin.cli.coreConfig.unset']);
      if (records == null) return this.skip();
      const forcedRecord = records.find((c) => c.record.target?.key === key && c.record.diff?.before === 501);
      const plainRecord = records.find((c) => c.record.target?.key === key && c.record.diff?.before === 502);
      assert.ok(forcedRecord != null && plainRecord != null, JSON.stringify(records));
      assert.equal(forcedRecord.record.force, true, JSON.stringify(forcedRecord.record));
      assert.equal('force' in plainRecord.record, false, JSON.stringify(plainRecord.record));
    });

    it('[PCK21] cache show, clear; core unset removes the key from this core\'s boot cache too (the file signed again)', () => {
      const crypto = require('node:crypto');
      const bootCache = require('business/src/platformConfig/bootCache.ts');
      const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'pck21-'));
      const file = nodePath.join(dir, 'platform-config-cache.json');
      const reader = {
        get: (k) => k === 'platform:configStore:cacheFile' ? file : config.get(k),
        getLocal: (k) => k === 'platform:configStore:cacheFile' ? file : config.getLocal(k)
      };
      const write = (content, root = config.get('auth:keyRoot') || config.get('auth:adminAccessKey')) => {
        const key = Buffer.from(crypto.hkdfSync('sha256', root, Buffer.alloc(0), 'platform-config-cache-v1:' + coreId, 32));
        const mac = crypto.createHmac('sha256', key).update(bootCache.canonical(content)).digest('hex');
        fs.writeFileSync(file, JSON.stringify({ ...content, mac }), { mode: 0o600 });
      };
      const cli = (...args) => {
        const res = spawnSync('node', [nodePath.join(root, 'bin/platform-config.js'), ...args], {
          cwd: root, env: { ...process.env, ...childStorageEngineEnv(), platform__configStore__cacheFile: file }, encoding: 'utf8', timeout: 60000
        });
        return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
      };
      try {
        assert.match(cli('cache', 'show').stdout, /No boot cache file/);
        write({ v: 1, coreId, release: 'test', rev: 5, writtenAt: Date.now(), platform: { 'service.name': 'Cached Name' }, core: { 'logs.console.level': 'warn' } });
        const shown = cli('cache', 'show');
        assert.equal(shown.status, 0, shown.stderr);
        assert.match(shown.stdout, /revision 5/);
        assert.match(shown.stdout, /\[platform\] service\.name = "Cached Name"/);
        assert.match(shown.stdout, /\[this core\] logs\.console\.level = "warn"/);
        // No row of this core for the key: nothing to do in the store, removed from the cache all the same.
        const unset = cli('core', 'unset', 'logs.console.level');
        assert.equal(unset.status, 0, unset.stderr);
        assert.match(unset.stdout, /removed from this core's boot cache too/);
        const after = bootCache.describeCacheFile(reader);
        assert.equal(after.problem, null, 'still signed');
        assert.deepEqual(after.entries.map((e) => e.key), ['service.name']);
        // A file signed with another key: shown as not used.
        write({ v: 1, coreId, release: 'test', rev: 5, writtenAt: Date.now(), platform: {}, core: {} }, 'another-admin-key-of-at-least-thirty-two-chars');
        assert.match(cli('cache', 'show').stdout, /not used, its mac does not match/);
        const cleared = cli('cache', 'clear');
        assert.equal(cleared.status, 0, cleared.stderr);
        assert.match(cleared.stdout, /removed/);
        assert.equal(fs.existsSync(file), false);
        assert.match(cli('cache', 'clear').stdout, /nothing to do/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('[PCK17] export carries the rows of every core; import --with-core-rows writes this core\'s after the checks of core set; prune refuses this core and a registered core', async () => {
      const key = 'limits.batch.maxTotalItems';
      await coreRows.setCoreEntry(db, coreId, key, 600, by());
      await coreRows.setCoreEntry(db, 'pck-gone', key, 700, { kind: 'cli', coreId: 'pck-gone' });
      const exported = run('export');
      assert.equal(exported.status, 0, exported.stderr);
      const doc = JSON.parse(exported.stdout);
      assert.deepEqual(doc.cores[coreId], { [key]: 600 });
      assert.deepEqual(doc.cores['pck-gone'], { [key]: 700 });
      await coreRows.unsetCoreEntry(db, coreId, key, by());
      const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'pck-'));
      try {
        const file = (name, content) => { const p = nodePath.join(dir, name); fs.writeFileSync(p, JSON.stringify(content)); return p; };
        const exportFile = file('export.json', doc);
        const withoutRows = run('import', exportFile);
        assert.equal(withoutRows.status, 0, withoutRows.stderr);
        assert.match(withoutRows.stdout, /--with-core-rows imports this core's/);
        assert.equal(await pc.getCoreEntry(db, coreId, key), null);
        const withRows = run('import', exportFile, '--with-core-rows');
        assert.equal(withRows.status, 0, withRows.stderr);
        assert.match(withRows.stdout, /other than this one: import them on each core\): pck-gone/);
        assert.equal((await pc.getCoreEntry(db, coreId, key)).value, 600);
        // A row of this core that `core set` refuses: nothing imported.
        const stale = run('import', file('stale.json', { entries: {}, cores: { [coreId]: { 'core.hosting': 'pck-no-such-hosting' } } }), '--with-core-rows');
        assert.equal(stale.status, 1, stale.stdout);
        assert.match(stale.stderr, /row of this core core\.hosting: .*not a hosting of the hierarchy/);
        assert.equal(await pc.getCoreEntry(db, coreId, 'core.hosting'), null);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      // prune: never this core, never a core still registered.
      const self = run('core', 'prune', coreId);
      assert.equal(self.status, 1);
      assert.match(self.stderr, /is this core/);
      extraCores.push('pck-registered');
      await db.setCoreInfo('pck-registered', { id: 'pck-registered', ip: null, ipv6: null, cname: null, available: true });
      await coreRows.setCoreEntry(db, 'pck-registered', key, 800, { kind: 'cli', coreId: 'pck-registered' });
      const registered = run('core', 'prune', 'pck-registered');
      assert.equal(registered.status, 1);
      assert.match(registered.stderr, /still registered/);
      assert.equal((await pc.getCoreEntry(db, 'pck-registered', key)).value, 800);
      const pruned = run('core', 'prune', 'pck-gone');
      assert.equal(pruned.status, 0, pruned.stderr);
      assert.match(pruned.stdout, /[1-9]\d* row\(s\) of core pck-gone removed/);
      assert.deepEqual(await pc.listCoreEntries(db, 'pck-gone'), []);
    });

    it('[PCK18] a write whose platform-trail record this process cannot write: refused, nothing written; with --force written, exit 3', async function () {
      const storage = require('storages').auditStorage;
      if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
      if (typeof storage.existingPathForUser !== 'function' || process.getuid?.() === 0) return this.skip(); // a file per account, not run as root
      const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
      await storage.forUser(PLATFORM_TRAIL_USER_ID); // the trail file exists
      const trailFile = storage.existingPathForUser(PLATFORM_TRAIL_USER_ID);
      const mode = fs.statSync(trailFile).mode & 0o777;
      const key = 'limits.batch.maxTotalItems';
      const REFUSED = /refused, nothing written: this write is recorded in the platform trail of this core and this process cannot write it: .*Run this tool as the OS user the server runs as/;
      await coreRows.setCoreEntry(db, 'pck-gone2', key, 700, by());
      fs.chmodSync(trailFile, 0o444);
      try {
        const set = run('core', 'set', key, '900');
        assert.equal(set.status, 1, set.stdout + set.stderr);
        assert.match(set.stderr, REFUSED);
        assert.match(set.stderr, /--force writes it without its record/);
        assert.equal(await pc.getCoreEntry(db, coreId, key), null, 'nothing written');
        const forced = run('core', 'set', key, '900', '--force');
        assert.equal(forced.status, 3, forced.stdout + forced.stderr);
        assert.match(forced.stderr, /written without its platform-trail record \(--force\)/);
        assert.match(forced.stderr, /platform-trail record of the write was not written \(written anyway: --force\)/);
        assert.equal((await pc.getCoreEntry(db, coreId, key)).value, 900, 'the row is written');
        const unset = run('core', 'unset', key);
        assert.equal(unset.status, 1, unset.stdout + unset.stderr);
        assert.match(unset.stderr, REFUSED);
        assert.equal((await pc.getCoreEntry(db, coreId, key)).value, 900, 'not removed');
        assert.equal(run('core', 'unset', key, '--force').status, 3);
        assert.equal(await pc.getCoreEntry(db, coreId, key), null);
        // No row: nothing to write, nothing refused.
        assert.match(run('core', 'unset', key).stdout, /nothing to do/);
        // A command without --force: no way around it.
        const pruned = run('core', 'prune', 'pck-gone2');
        assert.equal(pruned.status, 1, pruned.stdout + pruned.stderr);
        assert.match(pruned.stderr, REFUSED);
        assert.doesNotMatch(pruned.stderr, /--force/);
        assert.equal((await pc.listCoreEntries(db, 'pck-gone2')).length, 1, 'not pruned');
      } finally {
        fs.chmodSync(trailFile, mode);
      }
      assert.equal(run('core', 'prune', 'pck-gone2').status, 0);
    });
  });
});
