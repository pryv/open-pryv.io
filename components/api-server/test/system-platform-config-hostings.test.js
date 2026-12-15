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
 * [PCH] the hostings hierarchy held in the platform store (one row that
 * replaces the files' value whole), its in-use guard, the command-line tool's
 * `--allow-orphans`, and the availability of a core to new accounts
 * (`PUT /system/admin/cores/:coreId/availability`).
 */

const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const platformConfig = require('business/src/platformConfig/index.ts');

/* global initTests, initCore, coreRequest, assert */

const MIN = 60 * 1000;
const BASE = '/system/admin/platform-config';
const HOSTING_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

describe('[PCH] the hostings hierarchy in the platform store, and the availability of a core', function () {
  this.timeout(120000);
  let db, adminKey, coreId, config, platform;
  // The hostings the core-info rows name (this core's `default` included): a first hierarchy must list them all.
  let known;
  const roleUsers = [];
  const coreRows = [];

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    platform = require('platform').platform;
    coreId = platform.coreId;
    known = [...new Set(['default', ...(await db.getAllCoreInfos()).map((c) => c?.hosting || 'default')])].filter((h) => HOSTING_KEY.test(h));
    await reset();
  });

  async function reset () {
    for (const { key } of await db.listPlatformKvEntries(platformConfig.ROW_PREFIX)) await db.deletePlatformKv(key);
    for (const { key } of await db.listPlatformKvEntries(platformConfig.HISTORY_PREFIX)) await db.deletePlatformKv(key);
    await platformConfig.loadScope(config, db, coreId);
  }

  afterEach(async () => {
    await reset();
    for (const id of roleUsers.splice(0)) await db.deletePlatformKv('admin-role/' + id);
    for (const id of coreRows.splice(0)) await db.deleteCoreInfo(id);
  });

  after(async () => {
    await reset();
    config.replaceScopeConfig('platform-store', {});
    // This core's row as its files say.
    await platform.registerSelf();
  });

  async function grant (role, scope, opts = {}) {
    const userId = uniqueName('pch', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now: opts.now ?? Date.now() - 1000, expiresAt: opts.expiresAt ?? null });
    return userId;
  }
  async function session (role, { scope = 'platform', mfaAt = Date.now() } = {}) {
    const userId = await grant(role, scope);
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  async function coreRow (id, row) {
    coreRows.push(id);
    await db.setCoreInfo(id, { id, ip: null, ipv6: null, cname: null, ...row });
  }
  const put = (value, { auth = adminKey, extra = {} } = {}) => coreRequest.put(BASE + '/hostings').set('authorization', auth).send({ value, ...extra });
  const del = (auth = adminKey) => coreRequest.delete(BASE + '/hostings').set('authorization', auth);
  const regHostings = async () => (await coreRequest.get('/reg/hostings')).body.regions;

  /** Region pch-r1 holds every known hosting; region pch-r2 holds pch-h2 in zone pch-z2. */
  function base (r2zones = { 'pch-z2': ['pch-h2'] }, r1hostings = known) {
    const zones = (spec) => Object.fromEntries(Object.entries(spec).map(([z, hs]) => [z, { name: 'Zone ' + z, hostings: Object.fromEntries(hs.map((h) => [h, { name: 'Hosting ' + h }])) }]));
    return {
      regions: {
        'pch-r1': { name: 'Region 1', zones: zones({ 'pch-z1': r1hostings }) },
        'pch-r2': { name: 'Region 2', zones: zones(r2zones) }
      }
    };
  }
  function inUse (res) {
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.error.id, 'platform-config-in-use');
    return res.body.error.data;
  }

  it('[PCH1] the row replaces the files\' hierarchy whole, read at once; its removal gives the files back', async () => {
    const files = base();
    files.regions['pch-rfile'] = { name: 'Files only', zones: { 'pch-zfile': { hostings: { 'pch-hfile': {} } } } };
    await withInjectedConfig({ hostings: files }, async () => {
      assert.ok((await regHostings())['pch-rfile'], 'the files\' region is listed');
      const res = await put(base());
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.entry.source, 'platform-db');
      assert.equal(res.body.appliesAt, 'live');
      const listed = await regHostings();
      assert.deepEqual(Object.keys(listed).sort(), ['pch-r1', 'pch-r2'], 'not merged with the files\' value');
      assert.deepEqual(config.get('hostings'), base());
      assert.equal(config.get('hostings:regions:pch-rfile'), undefined);
      assert.deepEqual(config.getLocal('hostings'), files, 'the files\' value is still there');
      // The effective configuration shows the row's value.
      const effective = await coreRequest.get('/system/admin/config/effective').set('authorization', adminKey);
      assert.equal(effective.status, 200, JSON.stringify(effective.body));
      assert.equal(JSON.stringify(effective.body).includes('pch-rfile'), false, 'no merge with the files');
      // A region:<id> grant follows: the files' region is an orphan now.
      const scopes = require('business/src/admin/scopes.ts');
      assert.equal(scopes.scopeState('region:pch-rfile', scopes.hostingsOf(config), [coreId]), 'orphan');
      const removed = await del();
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.ok((await regHostings())['pch-rfile'], 'the files\' hierarchy is back');
    });
  });

  it('[PCH2] owner only, with a recent second factor; the schema refuses an invalid hierarchy', async () => {
    const operator = await session('operator');
    const refused = await put(base(), { auth: operator });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.permission, 'config:security');
    const stale = await session('owner', { mfaAt: Date.now() - 60 * MIN });
    const noStepUp = await put(base(), { auth: stale });
    assert.equal(noStepUp.status, 403, JSON.stringify(noStepUp.body));
    assert.equal(noStepUp.body.error.data.stepUp, true);
    const dryRun = await put(base(), { auth: stale, extra: { validateOnly: true } });
    assert.equal(dryRun.status, 200, 'the dry run asks no second factor: ' + JSON.stringify(dryRun.body));
    assert.equal(dryRun.body.stepUp, true);
    const owner = await session('owner');
    assert.equal((await put(base(), { auth: owner })).status, 200);
    const duplicate = base({ 'pch-z1': ['pch-h2'] });
    assert.equal((await put(duplicate, { auth: owner })).status, 400, 'a zone key listed in two regions');
    assert.equal((await put({ regions: { 'pch-r1': { zones: {}, other: 1 } } }, { auth: owner })).status, 400, 'an unknown field');
  });

  it('[PCH3] the in-use guard: a hosting a core names, a zone or region a grant names; the dry run answers the same', async () => {
    await coreRow('pch-core-x', { hosting: 'pch-h2', available: true, release: 'test' });
    assert.equal((await put(base())).status, 200);
    // The core's hosting dropped.
    const withoutH2 = base({ 'pch-z2': [] });
    const data = inUse(await put(withoutH2));
    assert.deepEqual(data.cores, [{ id: 'pch-core-x', hosting: 'pch-h2' }]);
    assert.equal(data.coresTotal, 1);
    assert.equal(data.key, 'hostings');
    assert.deepEqual(inUse(await put(withoutH2, { extra: { validateOnly: true } })).cores, data.cores, 'the dry run');
    // A grant's zone dropped (the hosting moved to another zone of the same region): refused; an expired grant does not count.
    const moved = base({ 'pch-z3': ['pch-h2'] });
    const expired = await grant('operator', 'zone:pch-z2', { now: Date.now() - 10000, expiresAt: Date.now() - 5000 });
    assert.equal((await put(moved, { extra: { validateOnly: true } })).status, 200, 'an expired grant is not counted');
    const active = await grant('operator', 'zone:pch-z2');
    const zoneData = inUse(await put(moved));
    assert.deepEqual(zoneData.cores, []);
    assert.deepEqual(zoneData.grants, [{ userId: active, role: 'operator', scope: 'zone:pch-z2' }]);
    assert.ok(!zoneData.grants.some((g) => g.userId === expired));
    // The region dropped.
    await grant('support', 'region:pch-r2');
    const regionData = inUse(await put({ regions: { 'pch-r1': base().regions['pch-r1'], 'pch-r3': { zones: { 'pch-z2': { hostings: { 'pch-h2': {} } } } } } }));
    assert.deepEqual(regionData.grants.map((g) => g.scope), ['region:pch-r2']);
    assert.deepEqual((await platformConfig.getEntry(db, 'hostings')).value, base(), 'nothing written');
  });

  it('[PCH4] a first hierarchy lists every core\'s hosting, `default` included (and `hosting:default` grants); a core already outside does not block', async () => {
    const holder = await grant('operator', 'hosting:default');
    const withoutDefault = base(undefined, known.filter((h) => h !== 'default').concat('pch-h1'));
    const data = inUse(await put(withoutDefault));
    assert.ok(data.cores.some((c) => c.id === coreId && c.hosting === 'default'), JSON.stringify(data.cores));
    assert.ok(data.grants.some((g) => g.userId === holder && g.scope === 'hosting:default'), JSON.stringify(data.grants));
    assert.equal((await put(base())).status, 200);
    // A core joining later with a hosting the row does not list: other edits go on.
    await coreRow('pch-core-y', { hosting: 'pch-unlisted', available: true, release: 'test' });
    const renamed = base();
    renamed.regions['pch-r2'].name = 'Region two';
    assert.equal((await put(renamed)).status, 200, 'already outside: not blocking');
    const cores = (await coreRequest.get('/system/admin/cores').set('authorization', adminKey)).body.cores;
    const y = cores.find((c) => c.id === 'pch-core-y');
    assert.deepEqual({ place: y.place, hierarchy: y.hierarchy }, { place: null, hierarchy: true }, 'shown as not in the hierarchy');
    const self = cores.find((c) => c.id === coreId);
    assert.deepEqual(self.place, { region: 'pch-r1', zone: 'pch-z1' });
  });

  it('[PCH5] the removal of the row is guarded too (judged on this core\'s files); a seed of this core\'s value goes through', async () => {
    assert.equal((await put(base())).status, 200);
    const holder = await grant('operator', 'region:pch-r2');
    const data = inUse(await del());
    assert.deepEqual(data.cores, [], 'no hierarchy after: no core is outside one');
    assert.ok(data.grants.some((g) => g.userId === holder && g.scope === 'region:pch-r2'), JSON.stringify(data.grants));
    assert.ok(await platformConfig.getEntry(db, 'hostings'), 'kept');
    await reset();
    await withInjectedConfig({ hostings: base() }, async () => {
      const seeded = await coreRequest.post(BASE + '/seed').set('authorization', adminKey).send({ keys: ['hostings'] });
      assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
      assert.deepEqual(seeded.body.written, ['hostings']);
    });
    assert.deepEqual(config.get('hostings'), base(), 'the seeded row applies once the files no longer say it');
  });

  it('[PCH8] the first row is judged against every core: a seed (or a first write) of files that leave a core out is refused', async () => {
    await coreRow('pch-core-s', { hosting: 'pch-hs', available: true, release: 'test' });
    await withInjectedConfig({ hostings: base() }, async () => {
      // On this core the files already leave pch-hs out: still refused, the row would be every core's.
      const seeded = await coreRequest.post(BASE + '/seed').set('authorization', adminKey).send({ keys: ['hostings'] });
      const data = inUse(seeded);
      assert.deepEqual(data.cores, [{ id: 'pch-core-s', hosting: 'pch-hs' }]);
      assert.deepEqual(inUse(await put(base())).cores, data.cores, 'a first write the same');
      assert.equal(await platformConfig.getEntry(db, 'hostings'), null, 'nothing written');
      const listed = base({ 'pch-z2': ['pch-h2', 'pch-hs'] });
      assert.equal((await put(listed)).status, 200, 'listing it: accepted');
    });
  });

  it('[PCH6] live: a `region:` grant starts and stops covering this core as the row moves its hosting', async () => {
    const auth = await session('operator', { scope: 'region:pch-r1' });
    const users = () => coreRequest.get('/system/admin/users').set('authorization', auth);
    assert.notEqual((await users()).status, 200, 'no hierarchy: the region names nothing');
    assert.equal((await put(base())).status, 200);
    assert.equal((await users()).status, 200, 'this core is in pch-r1');
    // `default` moved to pch-r2 (pch-r1 stays, so the grant is not an orphan).
    const moved = base({ 'pch-z2': ['pch-h2', 'default'] }, known.filter((h) => h !== 'default'));
    const res = await put(moved);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.notEqual((await users()).status, 200, 'no longer covered');
  });

  it('[PCH7] bin/platform-config.js: set and unset refused without --allow-orphans, accepted with it and recorded; the command-line tools read the row', async function () {
    this.timeout(180000);
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = path.resolve(require.resolve('api-server/package.json'), '../../../');
    const run = (tool, ...args) => {
      const res = spawnSync('node', [path.join(root, 'bin', tool), ...args], {
        cwd: root, env: { ...process.env, ...childStorageEngineEnv() }, encoding: 'utf8', timeout: 60000
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };
    const since = Date.now() / 1000 - 1;
    await coreRow('pch-core-x', { hosting: 'pch-h2', available: true, release: 'test' });
    assert.equal((await put(base())).status, 200);
    const withoutH2 = JSON.stringify(base({ 'pch-z2': [] }));
    const refused = run('platform-config.js', 'set', 'hostings', withoutH2);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /would leave 1 core\(s\)/);
    assert.match(refused.stderr, /--allow-orphans does/);
    assert.equal((await run('platform-config.js', 'set', 'hostings', withoutH2, '--force')).status, 1, '--force does not lift it');
    assert.deepEqual((await platformConfig.getEntry(db, 'hostings')).value, base());
    // bin/admin.js reads the row: a zone only the row knows is not an orphan.
    const userId = await grant('operator', 'zone:pch-z2');
    const listed = run('admin.js', 'roles', 'list');
    assert.equal(listed.status, 0, listed.stdout + listed.stderr);
    const line = listed.stdout.split('\n').find((l) => l.includes('zone:pch-z2'));
    assert.ok(line != null && !line.includes('[orphan scope]'), listed.stdout);
    await db.deletePlatformKv('admin-role/' + userId);
    // With the flag.
    const allowed = run('platform-config.js', 'set', 'hostings', withoutH2, '--allow-orphans');
    assert.ok([0, 3].includes(allowed.status), allowed.stdout + allowed.stderr);
    assert.deepEqual((await platformConfig.getEntry(db, 'hostings')).value, JSON.parse(withoutH2));
    const unsetRefused = run('platform-config.js', 'unset', 'hostings');
    assert.equal(unsetRefused.status, 0, 'no grant named, no hierarchy after: nothing in use; ' + unsetRefused.stdout + unsetRefused.stderr);
    // The flag on a command that does not write.
    assert.equal(run('platform-config.js', 'list', '--allow-orphans').status, 2);
    // The trail record: checked where audit keeps the platform trail (CI runs with it on); a run without it proves nothing here.
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true || allowed.status === 3) return;
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.platformConfig.orphansAllowed'] }]] }] }))
      .filter((e) => e.time >= since).map((e) => e.content.record);
    assert.equal(records.length, 1, JSON.stringify(records));
    assert.deepEqual(records[0].orphans.cores, [{ id: 'pch-core-x', hosting: 'pch-h2' }]);
    assert.equal(records[0].subject.via, 'cli');
  });

  describe('availability of a core (`PUT /system/admin/cores/:coreId/availability`)', function () {
    const path = (id) => '/system/admin/cores/' + id + '/availability';
    const setAvailable = (id, available, auth = adminKey) => coreRequest.put(path(id)).set('authorization', auth).send({ available });
    const row = async (id) => await db.getCoreInfo(id);
    const listed = async (id) => (await coreRequest.get('/system/admin/cores').set('authorization', adminKey)).body.cores.find((c) => c.id === id);

    it('[PCHA1] close and reopen another core; the list and the registration follow', async () => {
      // With its url: /reg/hostings lists a hosting available only when one of its cores has a usable URL here.
      await coreRow('pch-core-a', { hosting: 'pch-ha', available: true, release: 'test', url: 'https://pch-core-a.example.org/' });
      const closed = await setAvailable('pch-core-a', false);
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      assert.deepEqual({ available: closed.body.core.available, closed: closed.body.core.closed, joined: closed.body.core.joined, closedInFiles: closed.body.core.closedInFiles },
        { available: false, closed: true, joined: true, closedInFiles: false });
      assert.equal(closed.body.core.closedBy, 'admin-key');
      // The test platform runs a single core: the closure does not keep registrations out, the answer says so.
      assert.equal(platform.isSingleCore, true);
      assert.match(closed.body.warnings?.[0] ?? '', /single core: registrations still create accounts/);
      assert.equal((await row('pch-core-a')).available, false);
      const entry = await listed('pch-core-a');
      assert.deepEqual({ available: entry.available, closed: entry.closed, closedInFiles: entry.closedInFiles, joined: entry.joined, closedBy: entry.closedBy },
        { available: false, closed: true, closedInFiles: false, joined: true, closedBy: 'admin-key' });
      assert.equal(entry.closedAt, closed.body.core.closedAt);
      assert.equal(typeof entry.closedAt, 'number');
      await withInjectedConfig({ hostings: { regions: { 'pch-r': { zones: { 'pch-z': { hostings: { 'pch-ha': {} } } } } } } }, async () => {
        assert.equal((await regHostings())['pch-r'].zones['pch-z'].hostings['pch-ha'].available, false, '/reg/hostings');
        const opened = await setAvailable('pch-core-a', true);
        assert.equal(opened.status, 200, JSON.stringify(opened.body));
        assert.deepEqual({ available: opened.body.core.available, closed: opened.body.core.closed }, { available: true, closed: false });
        assert.equal(opened.body.warnings, undefined, 'opening: no warning');
        assert.equal((await regHostings())['pch-r'].zones['pch-z'].hostings['pch-ha'].available, true);
      });
      assert.equal((await row('pch-core-a')).closed, undefined);
    });

    it('[PCHA2] the files\' `core.available: false` wins and cannot be opened; a core that did not join cannot be opened; an unknown core is 404', async () => {
      await coreRow('pch-core-f', { hosting: 'pch-hf', available: false, availableFile: false, release: 'test' });
      const refused = await setAvailable('pch-core-f', true);
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'core-closed-in-files');
      assert.equal((await listed('pch-core-f')).closedInFiles, true);
      // A row of an earlier release (no availableFile, closed without an administrator's closure): its files too.
      await coreRow('pch-core-o', { available: false, release: 'test' });
      assert.equal((await setAvailable('pch-core-o', true)).body.error.id, 'core-closed-in-files');
      await coreRow('pch-core-n', { available: false });
      const notJoined = await setAvailable('pch-core-n', true);
      assert.equal(notJoined.status, 409, JSON.stringify(notJoined.body));
      assert.equal(notJoined.body.error.id, 'core-not-joined');
      const closeIt = await setAvailable('pch-core-n', false);
      assert.equal(closeIt.status, 200, 'closing one is allowed: ' + JSON.stringify(closeIt.body));
      assert.equal((await row('pch-core-n')).available, false);
      assert.equal((await setAvailable('pch-unknown-core', false)).status, 404);
      assert.equal((await coreRequest.put(path('pch-core-n')).set('authorization', adminKey).send({ available: 'no' })).status, 400);
    });

    it('[PCHA3] this core: a closure survives its restart (registerSelf); its files\' false wins at the next start', async () => {
      try {
        const closed = await setAvailable(coreId, false);
        assert.equal(closed.status, 200, JSON.stringify(closed.body));
        await platform.registerSelf();
        const after = await row(coreId);
        assert.deepEqual({ available: after.available, closedBy: after.closed?.by }, { available: false, closedBy: 'admin-key' }, 'kept over the restart');
        assert.equal((await setAvailable(coreId, true)).status, 200);
        await platform.registerSelf();
        assert.equal((await row(coreId)).available, true);
        await withInjectedConfig({ core: { available: false } }, async () => {
          await platform.registerSelf();
          const fileClosed = await row(coreId);
          assert.deepEqual({ available: fileClosed.available, availableFile: fileClosed.availableFile }, { available: false, availableFile: false });
          const refused = await setAvailable(coreId, true);
          assert.equal(refused.body.error?.id, 'core-closed-in-files', JSON.stringify(refused.body));
        });
      } finally {
        await platform.registerSelf();
      }
      const back = await row(coreId);
      assert.deepEqual({ available: back.available, availableFile: back.availableFile, closed: back.closed }, { available: true, availableFile: undefined, closed: undefined });
    });

    it('[PCHA4] `cores:write` and `cores:availability` at scope platform (operator), a recent second factor, the lockdown of `cores`; the act is recorded', async () => {
      await coreRow('pch-core-p', { hosting: 'pch-hp', available: true, release: 'test' });
      const since = Date.now() / 1000 - 1;
      const viewer = await session('viewer');
      assert.equal((await setAvailable('pch-core-p', false, viewer)).status, 404, 'no cores:write');
      // An operator scoped to this core, or to its hosting: the platform-only writes are not given.
      for (const scope of ['core:' + coreId, 'hosting:default']) {
        const scoped = await session('operator', { scope });
        assert.notEqual((await setAvailable('pch-core-p', false, scoped)).status, 200, scope);
      }
      const stale = await session('operator', { mfaAt: Date.now() - 60 * MIN });
      const noStepUp = await setAvailable('pch-core-p', false, stale);
      assert.equal(noStepUp.status, 403, JSON.stringify(noStepUp.body));
      assert.equal(noStepUp.body.error.data.stepUp, true);
      await withInjectedConfig({ admin: { lockdown: { capabilities: { cores: 'readonly' } } } }, async () => {
        const locked = await setAvailable('pch-core-p', false);
        assert.equal(locked.status, 403, JSON.stringify(locked.body));
        assert.equal(locked.body.error.id, 'admin-lockdown-capability');
      });
      assert.equal((await row('pch-core-p')).available, true, 'nothing written');
      const operator = await session('operator');
      const ok = await setAvailable('pch-core-p', false, operator);
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal((await row('pch-core-p')).available, false);
      // The trail record: checked where audit keeps the platform trail (CI runs with it on); a run without it proves nothing here.
      const storage = require('storages').auditStorage;
      if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return;
      const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
      const deadline = Date.now() + 5000;
      let records = [];
      while (records.length === 0 && Date.now() < deadline) {
        const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
        records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-system.cores.setAvailability'] }]] }] }))
          .filter((e) => e.time >= since && e.content?.record?.target?.coreId === 'pch-core-p').map((e) => e.content.record);
        if (records.length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(records.length >= 1, 'recorded in the platform trail');
    });

    it('[PCHA5] the gitops lockdown profile refuses the hostings write and `cores:availability`; the restart of the workers and the reads go on', async () => {
      const fs = require('node:fs');
      const yaml = require('js-yaml');
      const gitops = yaml.load(fs.readFileSync(new URL('../../../config/lockdown-profiles/gitops.yml', import.meta.url), 'utf8')).admin.lockdown;
      assert.ok(gitops.platformConfig.readonly.includes('hostings'));
      assert.ok(gitops.permissions.refused.includes('cores:availability'));
      assert.equal(gitops.capabilities.cores, undefined, 'the cores capability stays editable');
      await coreRow('pch-core-g', { hosting: 'pch-hg', available: true, release: 'test' });
      await withInjectedConfig({ admin: { lockdown: gitops } }, async () => {
        const write = await put(base());
        assert.equal(write.status, 403, JSON.stringify(write.body));
        assert.equal(write.body.error.id, 'admin-lockdown-key');
        const close = await setAvailable('pch-core-g', false);
        assert.equal(close.status, 403, JSON.stringify(close.body));
        assert.deepEqual({ id: close.body.error.id, permission: close.body.error.data?.permission }, { id: 'admin-lockdown-permission', permission: 'cores:availability' });
        // Not refused by the lockdown (no master in this test process: 503).
        const restart = await coreRequest.post('/system/admin/core/restart-workers').set('authorization', adminKey);
        assert.notEqual(restart.body.error?.id, 'admin-lockdown-capability', JSON.stringify(restart.body));
        assert.equal(restart.status, 503, JSON.stringify(restart.body));
        assert.equal((await coreRequest.get('/system/admin/cores').set('authorization', adminKey)).status, 200);
      });
      assert.equal((await row('pch-core-g')).available, true);
    });
  });
});
