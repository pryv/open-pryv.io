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
 * [PSRA] the hosted sites and the adapter routes held in the platform store
 * (`hostedSites`, `adapterRoutes`) through the API: the write and its
 * refusals (owner, second factor, schema, cross-check, a site name already
 * held: 409 `hosted-site-name-in-use`), where a row applies, the boot checks
 * of a row site, the guarded upstream, and the republished site names.
 */

const http = require('node:http');
const { withInjectedConfig } = require('test-helpers');
const { injectTestConfigSnapshot } = require('test-helpers/src/withInjectedConfig.ts');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const platformConfig = require('business/src/platformConfig/index.ts');
const { followHostedSiteNames } = require('business/src/platformConfig/siteSources.ts');
const { heldSiteNames } = require('../src/methods/helpers/hostedSiteNames.ts');
const { buildHostedSitesIngress, checkHostedSitesWithRows } = require('../src/hostedSitesIngress.ts');
const { describeHostedSites } = require('business/src/hostedSites.ts');
const types = require('business/src/types.ts');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const MIN = 60 * 1000;
const BASE = '/system/admin/platform-config';
const PROXY = { proxy: 'https://pages.example.com/portal/' };

describe('[PSRA] hosted sites and adapter routes in the platform store', function () {
  this.timeout(120000);
  let db, adminKey, coreId, config, platform, fixtures, restoreTopology;
  const roleUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    // A topology the sites can answer on (the hosted sites' boot checks refuse a site without one),
    // whatever an earlier test file of the run left in the test scope.
    restoreTopology = injectTestConfigSnapshot({ dnsLess: { isActive: true } });
    assert.equal(config.get('dnsLess:isActive'), true, 'dnsLess for the sites of this file');
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    platform = require('platform').platform;
    coreId = platform.coreId;
    fixtures = getNewFixture();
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
  });

  after(async () => {
    await reset();
    config.replaceScopeConfig('platform-store', {});
    restoreTopology?.();
    await platform.registerSelf();
    await fixtures.clean();
  });

  async function session (role, { mfaAt = Date.now() } = {}) {
    const userId = uniqueName('psra', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000, expiresAt: null });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const put = (key, value, { auth = adminKey, extra = {} } = {}) => coreRequest.put(BASE + '/' + key).set('authorization', auth).send({ value, ...extra });
  const del = (key) => coreRequest.delete(BASE + '/' + key).set('authorization', adminKey);

  it('[PSRA1] a row of sites merges with the files\' sites by name, applies at a restart of the workers, and its removal gives the files back', async () => {
    const files = { account: { static: '/srv/account' } };
    await withInjectedConfig({ hostedSites: files }, async () => {
      const res = await put('hostedSites', { psraportal: PROXY });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.entry.source, 'platform-db');
      assert.equal(res.body.appliesAt, 'restart');
      assert.deepEqual(Object.keys(config.get('hostedSites')).sort(), ['account', 'psraportal'], 'merged with the files');
      assert.deepEqual(config.getLocal('hostedSites'), files);
      const list = await coreRequest.get(BASE).set('authorization', adminKey);
      assert.ok(list.body.restartPending.includes(coreId), 'the workers must restart to serve it');
      const entry = list.body.entries.find((e) => e.key === 'hostedSites');
      assert.deepEqual([entry.ownerOnly, entry.stepUp, entry.appliesAt], [true, true, 'restart']);
      const removed = await del('hostedSites');
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.deepEqual(config.get('hostedSites'), files);
    });
  });

  it('[PSRA2] owner only, with a recent second factor', async () => {
    const operator = await put('hostedSites', { psraportal: PROXY }, { auth: await session('operator') });
    assert.equal(operator.status, 403, JSON.stringify(operator.body));
    assert.equal(operator.body.error.data.permission, 'config:security');
    const stale = await put('adapterRoutes', { psracal: { paths: [] } }, { auth: await session('owner', { mfaAt: Date.now() - 60 * MIN }) });
    assert.equal(stale.status, 403, JSON.stringify(stale.body));
    assert.equal(stale.body.error.data.stepUp, true);
    const owner = await put('hostedSites', { psraportal: PROXY }, { auth: await session('owner') });
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
  });

  it('[PSRA3] a site name an account, a core id or a name of the platform holds: 409 hosted-site-name-in-use, the dry run too', async () => {
    const username = 'psra' + cuid().slice(-8).toLowerCase();
    await fixtures.user(username);
    const res = await put('hostedSites', { [username]: PROXY, psrafree: PROXY });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.error.id, 'hosted-site-name-in-use');
    assert.deepEqual(res.body.error.data.names, [{ name: username, heldBy: 'account' }]);
    const dry = await put('hostedSites', { [username]: PROXY }, { extra: { validateOnly: true } });
    assert.equal(dry.status, 409, JSON.stringify(dry.body));
    assert.equal(dry.body.error.id, 'hosted-site-name-in-use');
    // A core id of the platform (another core's row).
    await db.setCoreInfo('psracore', { id: 'psracore', ip: null, ipv6: null, cname: null, dnsNames: ['psrastatic'] });
    try {
      const core = await put('hostedSites', { psracore: PROXY, psrastatic: PROXY });
      assert.equal(core.status, 409, JSON.stringify(core.body));
      assert.deepEqual(core.body.error.data.names, [{ name: 'psracore', heldBy: 'core' }, { name: 'psrastatic', heldBy: 'dns-name' }]);
    } finally {
      await db.deleteCoreInfo('psracore');
    }
    assert.equal((await platformConfig.getEntry(db, 'hostedSites')), null, 'nothing written');
  });

  it('[PSRA4] the schema and the cross-check: no static folder, https to a public host, no site named like a static site of this core', async () => {
    for (const value of [{ s: { static: '/srv/s' } }, { s: { proxy: 'http://pages.example.com/' } }, { s: { proxy: 'https://127.0.0.1/' } },
      { s: { ...PROXY, headers: { 'access-control-allow-origin': '*' } } }, { s: { ...PROXY, hsts: 'never' } }]) {
      const res = await put('hostedSites', value);
      assert.equal(res.status, 400, JSON.stringify(value) + ' ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'invalid-parameters-format');
    }
    await withInjectedConfig({ hostedSites: { psraportal: { static: '/srv/portal' } } }, async () => {
      const res = await put('hostedSites', { psraportal: PROXY });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'platform-config-cross-check');
      assert.match(res.body.error.data.problems.join(), /set exactly one of "static"/);
    });
    // dnsLess (this file's topology): a site never takes an API route's place.
    const route = await put('hostedSites', { system: PROXY });
    assert.equal(route.status, 400, JSON.stringify(route.body));
    assert.equal(route.body.error.id, 'platform-config-cross-check');
    assert.match(route.body.error.data.problems.join(), /API route/);
  });

  it('[PSRA5] a row of routes holds names and paths; it applies where this core\'s files give a route an upstream', async () => {
    const refused = await put('adapterRoutes', { psracal: { paths: [], upstream: 'http://172.17.0.1:7450' } });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    const value = { psracal: { paths: ['/adapter/psracal/x/'] } };
    const dryHere = await put('adapterRoutes', value, { extra: { validateOnly: true } });
    assert.equal(dryHere.status, 200, JSON.stringify(dryHere.body));
    assert.equal(dryHere.body.wouldApplyHere, false);
    assert.match(dryHere.body.notApplied, /has an upstream in this core's files/);
    await withInjectedConfig({ adapterRoutes: { psracal: { upstream: 'http://172.17.0.1:7450' } } }, async () => {
      const dry = await put('adapterRoutes', value, { extra: { validateOnly: true } });
      assert.equal(dry.body.wouldApplyHere, true, JSON.stringify(dry.body));
      const res = await put('adapterRoutes', value);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.appliesAt, 'restart');
      assert.deepEqual(config.get('adapterRoutes:psracal'), { upstream: 'http://172.17.0.1:7450', paths: ['/adapter/psracal/x/'] });
    });
  });

  it('[PSRA6] the boot checks: a row site an account holds is left out, a site of the files an account holds stops the boot', async () => {
    const username = 'psra' + cuid().slice(-8).toLowerCase();
    await fixtures.user(username);
    const { sites } = describeHostedSites({ hostedSites: { [username]: PROXY, psraok: PROXY }, domain: 'psra.example', dnsLessActive: false });
    const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    const rowOnly = await checkHostedSitesWithRows(sites, new Set([username, 'psraok']), usersRepository, platform);
    assert.deepEqual(rowOnly.problems, []);
    assert.deepEqual([...rowOnly.dropped.keys()], [username]);
    assert.match(rowOnly.dropped.get(username).join(), /a user named/);
    const files = await checkHostedSitesWithRows(sites, new Set(), usersRepository, platform);
    assert.equal(files.problems.length, 1);
    assert.equal(files.dropped.size, 0);
    // The helper the API uses.
    const held = await heldSiteNames([username, 'psraok'], {
      usernameExistsOnPlatform: (n) => usersRepository.usernameExistsOnPlatform(n),
      getAllCoreInfos: async () => [{ id: 'other' }],
      getAllDnsRecords: async () => [{ subdomain: 'psraok' }]
    });
    assert.deepEqual(held, [{ name: username, heldBy: 'account' }, { name: 'psraok', heldBy: 'dns-name' }]);
  });

  it('[PSRA7] an upstream a row gives is fetched through the guarded lookup: an address of a private network is refused (502)', async () => {
    const { sites } = describeHostedSites({ hostedSites: { psrarow: { proxy: 'https://pages.psra.example.org/' }, psraplain: { proxy: 'http://127.0.0.1:1/' } }, domain: 'psra.example', dnsLessActive: false });
    const warnings = [];
    const logger = { debug: () => {}, info: () => {}, warn: (m) => warnings.push(m), error: () => {} };
    const resolved = [];
    types._setGuardedResolverForTests((hostname, _opts, cb) => { resolved.push(hostname); cb(null, [{ address: '10.1.2.3', family: 4 }]); });
    const dispatch = buildHostedSitesIngress({ sites, domain: 'psra.example', dnsLess: false, logger, guardedSites: new Set(['psrarow']) });
    const server = http.createServer((req, res) => dispatch(req, res, (_q, r) => { r.writeHead(404); r.end(); }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const get = (host) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: server.address().port, path: '/', headers: { host } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      r.on('error', reject);
      r.end();
    });
    try {
      assert.equal(await get('psrarow.psra.example'), 502);
      assert.deepEqual(resolved, ['pages.psra.example.org'], 'resolved by the guarded lookup');
      assert.ok(warnings.some((w) => /refused/.test(w)), warnings.join('\n'));
      // A site of the files is not guarded (its own lookup; nothing listens there: 502 too, without the guard).
      resolved.length = 0;
      assert.equal(await get('psraplain.psra.example'), 502);
      assert.deepEqual(resolved, []);
    } finally {
      types._setGuardedResolverForTests(null);
      await new Promise((resolve) => server.close(resolve));
    }
    // A guarded site whose upstream is http (never from a row, the schema refuses it): refused.
    const plainGuarded = buildHostedSitesIngress({ sites, domain: 'psra.example', dnsLess: false, logger, guardedSites: new Set(['psraplain']) });
    const server2 = http.createServer((req, res) => plainGuarded(req, res, (_q, r) => { r.writeHead(404); r.end(); }));
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    try {
      const status = await new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port: server2.address().port, path: '/', headers: { host: 'psraplain.psra.example' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        r.on('error', reject);
        r.end();
      });
      assert.equal(status, 502);
      assert.ok(warnings.some((w) => /https only/.test(w)));
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  });

  it('[PSRA8] the site names of a row reach this core\'s core-info row after the load (the embedded DNS and the reserved names follow)', async () => {
    const stop = followHostedSiteNames(platform, config);
    const settle = async (want) => {
      for (let i = 0; i < 50; i++) {
        const info = await db.getCoreInfo(coreId);
        if (JSON.stringify(info?.sites ?? []) === JSON.stringify(want)) return info;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return await db.getCoreInfo(coreId);
    };
    try {
      const before = (await db.getCoreInfo(coreId))?.sites ?? [];
      const res = await put('hostedSites', { psrasite: PROXY });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const want = [...new Set([...before, 'psrasite'])].sort();
      assert.deepEqual((await settle(want))?.sites, want);
      await del('hostedSites');
      assert.deepEqual((await settle(before))?.sites ?? [], before);
    } finally {
      stop();
    }
  });
});
