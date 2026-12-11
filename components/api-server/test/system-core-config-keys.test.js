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
 * key of the lockdown; the mail sender of a core over the platform's.
 */

const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const pc = require('business/src/platformConfig/index.ts');

/* global initTests, initCore, coreRequest, assert */

const MIN = 60 * 1000;

/** A valid value of a per-core key other than `current`. */
function otherValue (key, def, current) {
  const s = def.schema;
  if (Array.isArray(s.enum)) return s.enum.find((v) => v !== current) ?? null;
  if (s.type === 'boolean') return current !== true;
  if (s.type === 'integer') {
    // Away from the lowest bound: a limit of 1 would throttle the test's own calls.
    const low = s.not != null ? Math.max(s.minimum, (s.not.maximum ?? 0) + 1) : s.minimum;
    const value = Math.min(s.maximum, Math.max(low, 1000));
    return value === current ? value - 1 : value;
  }
  if (key === 'http.trustedProxies') return ['loopback', '10.9.0.0/16'];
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

  async function session (role, { scope = 'platform' } = {}) {
    const userId = uniqueName('pck', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now: Date.now() - 1000, expiresAt: null });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt: Date.now(), now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const put = (key, value, auth = adminKey) => coreRequest.put(base() + '/' + key).set('authorization', auth).send({ value });
  const del = (key, auth = adminKey) => coreRequest.delete(base() + '/' + key).set('authorization', auth);

  it('[PCK3] every key read at use: its row is what this core reads at once, over the files; its removal gives the files back', async () => {
    const live = Object.entries(pc.CORE_SCHEMA).filter(([key, def]) => def.appliesAt === 'live' && key !== 'core.hosting');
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
});
