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
 * [PCR] the rows of one core in the platform store through the API
 * (`/system/admin/core-config/:coreId`): served by that core only, written
 * with `coreConfig:write` (a grant scoped to the core gives it), the
 * owner-only keys with `coreConfig:security`, the key that places the core
 * (`core.hosting`) with `config:security` at scope platform and a second
 * factor; lockdown, pins, the seed, the history and the audit records.
 * Run with test schemas (the keys of the release: [PCK]).
 */

const { withInjectedConfig, withMemoryConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const pc = require('business/src/platformConfig/index.ts');
const coreRows = require('business/src/platformConfig/coreRows.ts');

/* global initTests, initCore, coreRequest, assert */

const MIN = 60 * 1000;

const PLATFORM = Object.freeze({
  'pcr.sender': { schema: { type: 'string', minLength: 1, maxLength: 50 }, appliesAt: 'restart', sensitive: false, stepUp: true, ownerOnly: true, capability: 'config', perCore: true },
  'pcr.platformOnly': { schema: { type: 'string', maxLength: 50 }, appliesAt: 'live', sensitive: false, capability: 'config' }
});
const CORE = Object.freeze({
  'pcr.size': { schema: { type: 'integer', minimum: 1, maximum: 100 }, appliesAt: 'live', sensitive: false, capability: 'coreConfig' },
  'pcr.proxies': { schema: { type: 'array', items: { type: 'string' } }, appliesAt: 'restart', sensitive: false, stepUp: true, ownerOnly: true, capability: 'coreConfig' },
  'core.hosting': { schema: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' }, appliesAt: 'live', sensitive: false, stepUp: true, capability: 'coreConfig', platformScope: true }
});

describe('[PCR] the rows of one core through the API', function () {
  this.timeout(120000);
  let db, adminKey, coreId, config;
  const roleUsers = [];
  const base = () => '/system/admin/core-config/' + coreId;

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.coreConfig.list')) await require('api-server/src/methods/systemCoreConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    pc.setSchemaForTests({ ...pc.SCHEMA, ...PLATFORM });
    pc.setCoreSchemaForTests(CORE);
    await reset();
  });

  async function reset () {
    for (const prefix of [pc.ROW_PREFIX, pc.HISTORY_PREFIX, pc.CORE_ROW_PREFIX, pc.CORE_HISTORY_PREFIX, pc.CORE_RESTART_REV_PREFIX]) {
      for (const { key } of await db.listPlatformKvEntries(prefix)) await db.deletePlatformKv(key);
    }
    await pc.loadScope(config, db, coreId);
  }

  afterEach(async () => {
    await reset();
    for (const id of roleUsers.splice(0)) await db.deletePlatformKv('admin-role/' + id);
  });

  after(async () => {
    await reset();
    pc.setSchemaForTests(null);
    pc.setCoreSchemaForTests(null);
    for (const s of ['core-store', 'platform-store']) config.replaceScopeConfig(s, {});
  });

  async function grant (role, scope) {
    const userId = uniqueName('pcr', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now: Date.now() - 1000, expiresAt: null });
    return userId;
  }
  async function session (role, { scope = 'platform', mfaAt = Date.now() } = {}) {
    const userId = await grant(role, scope);
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const put = (key, value, { auth = adminKey, extra = {}, core = coreId } = {}) =>
    coreRequest.put('/system/admin/core-config/' + core + '/' + key).set('authorization', auth).send({ value, ...extra });
  const del = (key, { auth = adminKey, query = '' } = {}) => coreRequest.delete(base() + '/' + key + query).set('authorization', auth);
  const get = (path = '', auth = adminKey) => coreRequest.get(base() + path).set('authorization', auth);

  it('[PCR1] a core answers for its own rows only: another core id is 409 with this core\'s id; an unknown key is 404', async () => {
    for (const res of [
      await coreRequest.get('/system/admin/core-config/pcr-other').set('authorization', adminKey),
      await put('pcr.size', 3, { core: 'pcr-other' }),
      await coreRequest.delete('/system/admin/core-config/pcr-other/pcr.size').set('authorization', adminKey)
    ]) {
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'core-config-wrong-core');
      assert.equal(res.body.error.data.coreId, coreId);
    }
    assert.equal((await coreRequest.get('/system/admin/core-config/pcr-other/history').set('authorization', adminKey)).status, 409);
    assert.equal((await pc.listCoreEntries(db, 'pcr-other')).length, 0, 'nothing written');
    assert.equal(await pc.getCoreEntry(db, 'pcr-other', 'pcr.size'), null, 'not for the core named');
    assert.equal(await pc.getCoreEntry(db, coreId, 'pcr.size'), null, 'nor for this core');
    assert.equal((await put('pcr.platformOnly', 'x')).status, 404, 'a platform key without perCore');
    assert.equal((await put('pcr.unknown', 'x')).status, 404);
    assert.equal((await put('pcr.size', 0)).status, 400, 'the schema');
  });

  it('[PCR2] write, read back, list (both families), history, removal; the value applies at once; ifRev and the dry run', async () => {
    const res = await put('pcr.size', 7);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.entry.source, 'core-db');
    assert.equal(res.body.entry.value, 7);
    assert.equal(config.get('pcr:size'), 7, 'loaded at once');
    const listed = await get();
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.coreId, coreId);
    const keys = listed.body.entries.map((e) => e.key);
    for (const k of ['core.hosting', 'pcr.proxies', 'pcr.sender', 'pcr.size']) assert.ok(keys.includes(k), k);
    assert.ok(!keys.includes('pcr.platformOnly'));
    const size = listed.body.entries.find((e) => e.key === 'pcr.size');
    assert.deepEqual({ family: size.family, source: size.source, effective: size.effective }, { family: 'core', source: 'core-db', effective: 7 });
    assert.equal(listed.body.entries.find((e) => e.key === 'pcr.sender').family, 'platform');
    assert.equal(typeof listed.body.restartPending, 'boolean');
    // The platform row of a key marked perCore, then this core's row over it: the platform list says so.
    assert.equal((await coreRequest.put('/system/admin/platform-config/pcr.sender').set('authorization', adminKey).send({ value: 'Platform' })).status, 200);
    assert.equal((await get('/pcr.sender')).body.entry.source, 'platform-db');
    assert.equal((await put('pcr.sender', 'Core')).status, 200);
    assert.equal(config.get('pcr:sender'), 'Core');
    const platformList = (await coreRequest.get('/system/admin/platform-config').set('authorization', adminKey)).body;
    const sender = platformList.entries.find((e) => e.key === 'pcr.sender');
    assert.deepEqual({ perCore: sender.perCore, coreOverride: sender.coreOverride, source: sender.source }, { perCore: true, coreOverride: { value: 'Core' }, source: 'platform-db' });
    assert.ok(platformList.restartPending.includes(coreId), 'a key read at boot: this core waits for a restart');
    assert.equal((await get()).body.restartPending, true);
    // ifRev, and the dry run.
    const rev = (await get()).body.rev;
    assert.equal((await put('pcr.size', 8, { extra: { ifRev: rev - 1 } })).body.error?.id, 'platform-config-rev-moved');
    const dry = await put('pcr.size', 9, { extra: { validateOnly: true } });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.deepEqual({ valid: dry.body.valid, wouldApplyHere: dry.body.wouldApplyHere }, { valid: true, wouldApplyHere: true });
    assert.equal(config.get('pcr:size'), 7, 'nothing written');
    // History, then the removal.
    const history = await get('/history');
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.ok(history.body.entries.some((h) => h.changes.some((c) => c.key === 'pcr.size' && c.revertible === true)));
    const removed = await del('pcr.size');
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.deleted, true);
    assert.equal(config.get('pcr:size'), undefined);
    assert.equal((await del('pcr.size')).body.deleted, false);
  });

  it('[PCR3] coreConfig:write from a grant scoped to this core; not from one scoped to another core; requireLocalScope withholds it', async () => {
    const scoped = await session('operator', { scope: 'core:' + coreId });
    const ok = await put('pcr.size', 4, { auth: scoped });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await pc.getCoreEntry(db, coreId, 'pcr.size')).updatedBy.kind, 'session');
    const elsewhere = await session('operator', { scope: 'core:pcr-elsewhere' });
    assert.notEqual((await put('pcr.size', 5, { auth: elsewhere })).status, 200);
    const viewer = await session('viewer');
    assert.notEqual((await put('pcr.size', 5, { auth: viewer })).status, 200, 'config:read only');
    assert.equal((await get('', viewer)).status, 200, 'but it reads');
    await withInjectedConfig({ admin: { localPolicy: { requireLocalScope: ['coreConfig:write'] } } }, async () => {
      const withheld = await session('operator');
      assert.notEqual((await put('pcr.size', 6, { auth: withheld })).status, 200);
    });
    assert.equal((await pc.getCoreEntry(db, coreId, 'pcr.size')).value, 4, 'nothing else written');
  });

  it('[PCR4] an owner-only key: an owner scoped to this core writes it with a second factor; an operator is refused', async () => {
    const operator = await session('operator');
    const refused = await put('pcr.proxies', ['10.0.0.1'], { auth: operator });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.permission, 'coreConfig:security');
    const stale = await session('owner', { scope: 'core:' + coreId, mfaAt: Date.now() - 60 * MIN });
    const noStepUp = await put('pcr.proxies', ['10.0.0.1'], { auth: stale });
    assert.equal(noStepUp.body.error?.data?.stepUp, true, JSON.stringify(noStepUp.body));
    const owner = await session('owner', { scope: 'core:' + coreId });
    assert.equal((await put('pcr.proxies', ['10.0.0.1'], { auth: owner })).status, 200);
    // The removal asks the same.
    assert.equal((await del('pcr.proxies', { auth: operator })).status, 403);
    assert.equal((await del('pcr.proxies', { auth: owner })).status, 200);
  });

  it('[PCR5] core.hosting: config:security at scope platform and a second factor; a hosting of the hierarchy only; grants follow at once', async () => {
    const hostings = { regions: { 'pcr-r': { zones: { 'pcr-z': { hostings: { 'pcr-h1': {}, 'pcr-h2': {} } } } } } };
    await withInjectedConfig({ hostings }, async () => {
      const scopedOwner = await session('owner', { scope: 'core:' + coreId });
      const refused = await put('core.hosting', 'pcr-h1', { auth: scopedOwner });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.permission, 'config:security');
      const stale = await session('owner', { mfaAt: Date.now() - 60 * MIN });
      assert.equal((await put('core.hosting', 'pcr-h1', { auth: stale })).body.error?.data?.stepUp, true);
      const owner = await session('owner');
      const unknown = await put('core.hosting', 'pcr-nowhere', { auth: owner });
      assert.equal(unknown.status, 409, JSON.stringify(unknown.body));
      assert.equal(unknown.body.error.id, 'core-hosting-unknown');
      assert.deepEqual(unknown.body.error.data.hostings, ['pcr-h1', 'pcr-h2']);
      // A grant scoped to pcr-h2 covers this core once the row names it.
      const h2 = await session('operator', { scope: 'hosting:pcr-h2' });
      const users = () => coreRequest.get('/system/admin/users').set('authorization', h2);
      assert.notEqual((await users()).status, 200);
      const ok = await put('core.hosting', 'pcr-h2', { auth: owner });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(config.get('core:hosting'), 'pcr-h2');
      assert.equal((await users()).status, 200, 'the hosting grant covers this core now');
      assert.equal((await del('core.hosting', { auth: owner })).status, 200);
      assert.notEqual((await users()).status, 200);
    });
    // No hierarchy: only the removal.
    const none = await put('core.hosting', 'pcr-h1');
    assert.equal(none.body.error?.id, 'core-hosting-unknown', JSON.stringify(none.body));
  });

  it('[PCR6] lockdown (the capability coreConfig, the gitops profile) and a key pinned to this core\'s files', async () => {
    await withInjectedConfig({ admin: { lockdown: { capabilities: { coreConfig: 'readonly' } } } }, async () => {
      const res = await put('pcr.size', 3);
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'admin-lockdown-capability');
      assert.equal((await get()).status, 200, 'reads go on');
    });
    // A read-only key of `platformConfig.readonly`: with the keys of the release ([PCK]).
    const fs = require('node:fs');
    const yaml = require('js-yaml');
    const gitops = yaml.load(fs.readFileSync(new URL('../../../config/lockdown-profiles/gitops.yml', import.meta.url), 'utf8')).admin.lockdown;
    assert.equal(gitops.capabilities.coreConfig, 'readonly');
    await withInjectedConfig({ admin: { lockdown: gitops } }, async () => {
      assert.equal((await put('pcr.size', 3)).body.error?.id, 'admin-lockdown-capability');
    });
    await withInjectedConfig({ platform: { configStore: { localOnly: ['pcr.size'] } } }, async () => {
      const pinned = await put('pcr.size', 3);
      assert.equal(pinned.status, 403, JSON.stringify(pinned.body));
      assert.equal(pinned.body.error.id, 'platform-config-pinned');
    });
    assert.equal(await pc.getCoreEntry(db, coreId, 'pcr.size'), null, 'nothing written');
  });

  it('[PCR7] the seed copies this core\'s local values (second factor, owner keys owner only); the writes are recorded in the platform trail', async () => {
    const since = Date.now() / 1000 - 1;
    await withInjectedConfig({ pcr: { size: 12, proxies: ['10.1.1.1'] } }, async () => {
      const operator = await session('operator');
      const refused = await coreRequest.post(base() + '/seed').set('authorization', operator).send({ keys: ['pcr.size', 'pcr.proxies'] });
      assert.equal(refused.body.error?.data?.permission, 'coreConfig:security', JSON.stringify(refused.body));
      const stale = await session('operator', { mfaAt: Date.now() - 60 * MIN });
      assert.equal((await coreRequest.post(base() + '/seed').set('authorization', stale).send({ keys: ['pcr.size'] })).body.error?.data?.stepUp, true);
      const seeded = await coreRequest.post(base() + '/seed').set('authorization', operator).send({ keys: ['pcr.size'] });
      assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
      assert.deepEqual(seeded.body.written, ['pcr.size']);
    });
    assert.equal(config.get('pcr:size'), 12, 'the seeded row applies once the files no longer say it');
    assert.equal((await put('pcr.size', 13)).status, 200);
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return;
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const deadline = Date.now() + 5000;
    // The record of a call is written after its response: wait for the one of the last write itself.
    const isLastSet = (r) => r.key === 'pcr.size' && r.after === 13;
    const landed = (records) => records.length >= 2 && records.some(isLastSet);
    let records = [];
    while (!landed(records) && Date.now() < deadline) {
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-system.coreConfig.set', 'action-system.coreConfig.seed'] }]] }] }))
        .filter((e) => e.time >= since).map((e) => e.content.record);
      if (!landed(records)) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(records.length >= 2, JSON.stringify(records));
    const set = records.find(isLastSet);
    assert.ok(set != null, JSON.stringify(records));
    assert.deepEqual({ target: set.target, before: set.before }, { target: { coreId }, before: 12 });
  });

  it('[PCR12] the audit record of a removal asked with force=true says `force: true`; a removal not forced has no such field', async function () {
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const since = Date.now() / 1000 - 1;
    assert.equal((await put('pcr.size', 21)).status, 200);
    assert.equal((await del('pcr.size', { query: '?force=true' })).status, 200);
    assert.equal((await put('pcr.size', 22)).status, 200);
    assert.equal((await del('pcr.size')).status, 200);
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    // The record of a call is written after its response: wait for both.
    const deadline = Date.now() + 10000;
    let records = [];
    const find = (before) => records.find((r) => r.key === 'pcr.size' && r.before === before);
    while ((find(21) == null || find(22) == null) && Date.now() < deadline) {
      if (records.length > 0) await new Promise((resolve) => setTimeout(resolve, 50));
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-system.coreConfig.delete'] }]] }] }))
        .filter((e) => e.time >= since).map((e) => e.content.record);
    }
    const forced = find(21);
    const plain = find(22);
    assert.ok(forced != null && plain != null, JSON.stringify(records));
    assert.deepEqual({ target: forced.target, after: forced.after, changed: forced.changed, force: forced.force },
      { target: { coreId }, after: null, changed: true, force: true });
    assert.deepEqual({ target: plain.target, after: plain.after }, { target: { coreId }, after: null });
    assert.equal('force' in plain, false, JSON.stringify(plain));
  });

  it('[PCR13] a core\'s own row of a key the boot checks require: its removal is refused (409) only when no platform row would give this core a value', async () => {
    // No such key is `perCore` in this release: a test schema marks one so (the guard reads the key list itself).
    assert.ok(pc.BOOT_REQUIRED_KEYS.includes('service.name'));
    pc.setSchemaForTests({ ...pc.SCHEMA, ...PLATFORM, 'service.name': { ...pc.SCHEMA['service.name'], perCore: true } });
    try {
      assert.equal((await put('service.name', 'Core name')).status, 200);
      const refused = await del('service.name');
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'core-config-boot-required');
      assert.equal(refused.body.error.data.key, 'service.name');
      assert.equal((await pc.getCoreEntry(db, coreId, 'service.name')).value, 'Core name', 'kept');
      // A platform row this core applies stays behind: removed without force.
      await pc.setEntry(db, 'service.name', 'Platform name', { kind: 'cli', coreId });
      const removed = await del('service.name');
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(removed.body.deleted, true);
      assert.equal(await pc.getCoreEntry(db, coreId, 'service.name'), null);
      // That platform row pinned away by this core (its files decide): refused again; forced: removed.
      assert.equal((await put('service.name', 'Core name again')).status, 200);
      await withInjectedConfig({ platform: { configStore: { localOnly: ['service.name'] } } }, async () => {
        assert.equal((await del('service.name')).status, 409, 'a platform row this core does not apply gives it nothing');
        assert.equal((await del('service.name', { query: '?force=true' })).status, 200);
      });
      assert.equal(await pc.getCoreEntry(db, coreId, 'service.name'), null);
    } finally {
      pc.setSchemaForTests({ ...pc.SCHEMA, ...PLATFORM });
    }
  });

  it('[PCR9] a platform key with a row of this core: the lockdown of its own capability refuses it; a dry run tells nothing to a caller without the owner permission', async () => {
    await withInjectedConfig({ admin: { lockdown: { capabilities: { config: 'readonly' } } } }, async () => {
      for (const res of [await put('pcr.sender', 'Locked'), await del('pcr.sender')]) {
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'admin-lockdown-capability');
      }
      assert.equal((await put('pcr.size', 3)).status, 200, 'a per-core key of its own capability is not concerned');
    });
    assert.equal(await pc.getCoreEntry(db, coreId, 'pcr.sender'), null, 'nothing written');
    const operator = await session('operator');
    const dry = await put('pcr.proxies', ['10.0.0.1'], { auth: operator, extra: { validateOnly: true } });
    assert.equal(dry.status, 403, JSON.stringify(dry.body));
    assert.equal(dry.body.error.data.permission, 'coreConfig:security');
    for (const field of ['valid', 'wouldApplyHere', 'notApplied', 'clampedBy']) assert.equal(dry.body[field], undefined, field);
  });

  it('[PCR10] the row of a key this release does not know: removed by an owner with a second factor, refused to an operator', async () => {
    const stale = pc.coreRowPrefix(coreId) + 'pcr.gone';
    await db.setPlatformKv(stale, JSON.stringify({ value: 'old', updatedAt: 1, updatedBy: { kind: 'cli', coreId } }));
    const operator = await session('operator');
    const refused = await del('pcr.gone', { auth: operator });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.permission, 'coreConfig:security');
    assert.notEqual(await db.getPlatformKv(stale), null, 'kept');
    const owner = await session('owner', { scope: 'core:' + coreId });
    const removed = await del('pcr.gone', { auth: owner });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.deleted, true);
    assert.equal(await db.getPlatformKv(stale), null);
    assert.equal((await del('pcr.gone', { auth: owner })).status, 404, 'gone: an unknown key again');
  });

  it('[PCR11] core.hosting: an owner scoped to this core can neither remove its row nor seed it', async () => {
    const hostings = { regions: { 'pcr-r': { zones: { 'pcr-z': { hostings: { 'pcr-h1': {} } } } } } };
    await withInjectedConfig({ hostings }, async () => {
      const owner = await session('owner');
      assert.equal((await put('core.hosting', 'pcr-h1', { auth: owner })).status, 200);
      const scopedOwner = await session('owner', { scope: 'core:' + coreId });
      const removal = await del('core.hosting', { auth: scopedOwner });
      assert.equal(removal.status, 403, JSON.stringify(removal.body));
      assert.equal(removal.body.error.data.permission, 'config:security');
      assert.equal((await pc.getCoreEntry(db, coreId, 'core.hosting')).value, 'pcr-h1', 'kept');
      assert.equal((await del('core.hosting', { auth: owner })).status, 200);
      const seed = await coreRequest.post(base() + '/seed').set('authorization', scopedOwner).send({ keys: ['core.hosting'] });
      assert.equal(seed.status, 403, JSON.stringify(seed.body));
      assert.equal(seed.body.error.data.permission, 'config:security');
      assert.equal(await pc.getCoreEntry(db, coreId, 'core.hosting'), null, 'not seeded');
    });
  });

  it('[PCR8] a row written straight into the store for another core is never loaded here; the history of this core holds its own changes only', async () => {
    await coreRows.setCoreEntry(db, 'pcr-other', 'pcr.size', 50, { kind: 'cli', coreId: 'pcr-other' });
    await pc.loadScope(config, db, coreId);
    assert.equal(config.get('pcr:size'), undefined);
    assert.equal((await get('/history')).body.entries.length, 0);
  });

  it('[PCR14] history: an entry kept in clear for a key now sensitive, secret or unknown is served masked and not revertible', async () => {
    const LATER = {
      ...CORE,
      'pcr.token': { schema: { type: 'string', maxLength: 50 }, appliesAt: 'live', sensitive: true, capability: 'coreConfig' },
      'pcr.sealed': { schema: { type: 'string', maxLength: 50 }, appliesAt: 'live', sensitive: true, secret: true, capability: 'coreConfig' }
    };
    const rev = (await pc.currentRev(db)) + 1000;
    const historyRow = pc.CORE_HISTORY_PREFIX + coreId + '/' + String(rev).padStart(12, '0');
    const clear = (value) => ({ value });
    await db.setPlatformKv(historyRow, JSON.stringify({
      rev,
      at: Date.now(),
      updatedBy: { kind: 'cli', coreId },
      coreId,
      changes: [
        { key: 'pcr.token', before: null, after: clear('clear-token-6114') },
        { key: 'pcr.sealed', before: clear('clear-sealed-6115'), after: null },
        { key: 'pcr.platformOnly', before: clear('clear-gone-6116'), after: null },
        { key: 'pcr.size', before: null, after: clear(12) }
      ]
    }));
    pc.setCoreSchemaForTests(LATER);
    // A fingerprint key (the test value of auth.filesReadTokenSecret is refused as one).
    try {
      await withInjectedConfig({ auth: { filesReadTokenSecret: 'history-mask-k7Qz9Lw2Xc4Vb8Nm1Pr6Ts3Yh5Jd0Fg' } }, () => pcr14(rev));
    } finally {
      pc.setCoreSchemaForTests(CORE);
    }
  });

  async function pcr14 (rev) {
    const res = await get('/history');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const entry = res.body.entries.find((h) => h.rev === rev);
    const [sensitive, secret, unknown, plain] = entry.changes;
    for (const needle of ['clear-token-6114', 'clear-sealed-6115', 'clear-gone-6116']) assert.ok(!JSON.stringify(entry).includes(needle), needle);
    // The keyed fingerprint the write path records (writeOptionsFor).
    const { fingerprint } = require('api-server/src/methods/helpers/platformConfigShared.ts').writeOptionsFor(config);
    assert.equal(typeof fingerprint('pcr.token', 'x'), 'string', 'a fingerprint key is set');
    assert.deepEqual(sensitive.after, { set: true, fingerprint: fingerprint('pcr.token', 'clear-token-6114') });
    assert.deepEqual({ revertible: sensitive.revertible, why: /sensitive/.test(sensitive.notRevertible) }, { revertible: false, why: true });
    assert.deepEqual(secret.before, { set: true, fingerprint: fingerprint('pcr.sealed', 'clear-sealed-6115') });
    assert.deepEqual({ revertible: secret.revertible, why: /sensitive/.test(secret.notRevertible) }, { revertible: false, why: true });
    // A platform key without perCore is no key of a core's rows: only that it changed.
    assert.deepEqual(unknown.before, { set: true });
    assert.deepEqual({ revertible: unknown.revertible, why: /not a per-core key/.test(unknown.notRevertible) }, { revertible: false, why: true });
    assert.deepEqual(plain.after, { value: 12 }, 'a key that is not sensitive is shown');
  }

  it('[COID2] a core whose core.id is off the store\'s core id pattern: every per-core read and write is 400 invalid-operation naming core.id, nothing is written; the platform list still answers', async () => {
    // Set in the memory scope (where config.set() writes, above every injected
    // scope): an earlier file of the same process may have left a core.id
    // there, which an injection of the test scope would not override.
    await withMemoryConfig({ 'core:id': 'bad id' }, async () => {
      assert.equal(config.get('core:id'), 'bad id');
      const refused = [
        await get(),
        await get('/pcr.size'),
        await get('/history'),
        await put('pcr.size', 3),
        await put('pcr.size', 3, { extra: { validateOnly: true } }),
        await del('pcr.size'),
        await coreRequest.post(base() + '/seed').set('authorization', adminKey).send({ keys: ['pcr.size'] }),
        await coreRequest.get('/system/admin/core-config/' + encodeURIComponent('bad id')).set('authorization', adminKey),
        await put('pcr.size', 3, { core: encodeURIComponent('bad id') })
      ];
      for (const res of refused) {
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'invalid-operation');
        assert.deepEqual(res.body.error.data, { setting: 'core.id', pattern: pc.STORE_CORE_ID_PATTERN });
        assert.match(res.body.error.message, /Per-core rows do not apply on this core: core\.id /);
      }
      const list = await coreRequest.get('/system/admin/platform-config').set('authorization', adminKey);
      assert.equal(list.status, 200, JSON.stringify(list.body));
    });
    for (const prefix of [pc.CORE_ROW_PREFIX, pc.CORE_HISTORY_PREFIX, pc.CORE_RESTART_REV_PREFIX]) {
      assert.equal((await db.listPlatformKvEntries(prefix)).length, 0, prefix + ': nothing written');
    }
    // Back to this core's id: its rows are served again.
    assert.equal((await get()).status, 200);
  });
});
