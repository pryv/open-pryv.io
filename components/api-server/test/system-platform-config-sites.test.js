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
const { buildHostedSitesIngress, checkHostedSitesWithRows, hostedSitesToServe } = require('../src/hostedSitesIngress.ts');
const { describeHostedSites, hostedSiteNames, withholdSiteNames, DNSLESS_ROUTE_SEGMENTS, DISTRIBUTION_NAMES } = require('business/src/hostedSites.ts');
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
    // This core's row back to this process's own names (judged: nothing kept from the tests' rows).
    withholdSiteNames([]);
    await platform.registerSelf();
    withholdSiteNames(null);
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
    for (const [key, value] of [['hostedSites', { psraportal: PROXY }], ['adapterRoutes', { psracal: { paths: [] } }]]) {
      const operator = await put(key, value, { auth: await session('operator') });
      assert.equal(operator.status, 403, key + ' ' + JSON.stringify(operator.body));
      assert.equal(operator.body.error.data.permission, 'config:security', key);
      const stale = await put(key, value, { auth: await session('owner', { mfaAt: Date.now() - 60 * MIN }) });
      assert.equal(stale.status, 403, key + ' ' + JSON.stringify(stale.body));
      assert.equal(stale.body.error.data.stepUp, true, key);
    }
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
    // A core id of the platform (another core's row), a name it answers itself, one of its static entries, a DNS record.
    await db.setCoreInfo('psracore', { id: 'psracore', ip: null, ipv6: null, cname: null, dnsNames: ['psrastatic'], staticNames: ['psraentry'] });
    await db.setDnsRecord('psrarecord', { a: ['93.184.216.34'] });
    try {
      const core = await put('hostedSites', { psracore: PROXY, psrastatic: PROXY, psraentry: PROXY, psrarecord: PROXY, psrafree: PROXY });
      assert.equal(core.status, 409, JSON.stringify(core.body));
      assert.deepEqual(core.body.error.data.names, [
        { name: 'psracore', heldBy: 'core' }, { name: 'psrastatic', heldBy: 'dns-name' },
        { name: 'psraentry', heldBy: 'dns-name' }, { name: 'psrarecord', heldBy: 'dns-name' }
      ]);
    } finally {
      await db.deleteCoreInfo('psracore');
      await db.deleteDnsRecord('psrarecord');
    }
    assert.equal((await platformConfig.getEntry(db, 'hostedSites')), null, 'nothing written');
  });

  it('[PSRA4] the schema and the cross-check: no static folder, https to a public host, no site named like a site of this core\'s files', async () => {
    for (const value of [{ s: { static: '/srv/s' } }, { s: { proxy: 'http://pages.example.com/' } }, { s: { proxy: 'https://127.0.0.1/' } },
      { s: { ...PROXY, headers: { 'access-control-allow-origin': '*' } } }, { s: { ...PROXY, hsts: 'never' } }]) {
      const res = await put('hostedSites', value);
      assert.equal(res.status, 400, JSON.stringify(value) + ' ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'invalid-parameters-format');
    }
    // A row only adds sites: a site of the files, static or proxy, is changed in the files.
    for (const own of [{ static: '/srv/portal' }, { proxy: 'https://portal.example.org/' }]) {
      await withInjectedConfig({ hostedSites: { psraportal: own } }, async () => {
        const res = await put('hostedSites', { psraportal: PROXY, psraother: PROXY });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'platform-config-cross-check');
        assert.match(res.body.error.data.problems.join(), /hostedSites\.psraportal: a site of this core's files \(static or proxy\): a row only adds sites, change this one in the files/);
        assert.equal(await platformConfig.getEntry(db, 'hostedSites'), null);
      });
    }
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
    // What the master and the API workers serve, from a row loaded into this core's configuration
    // (the account created after the write, which the 409 refuses): the row site it holds left out,
    // the other row site served and guarded, the site of the files served unguarded.
    const later = 'psra' + cuid().slice(-8).toLowerCase();
    await withInjectedConfig({ hostedSites: { psrafiles: { proxy: 'https://files.psra.example.org/' } } }, async () => {
      const res = await put('hostedSites', { [later]: PROXY, psrarow: PROXY });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      await fixtures.user(later);
      const served = await hostedSitesToServe(config, usersRepository, platform);
      assert.deepEqual(served.problems, []);
      assert.deepEqual([...served.dropped.keys()], [later]);
      assert.match(served.dropped.get(later).join(), /a user named/);
      assert.deepEqual([...served.sites.keys()].sort(), ['psrafiles', 'psrarow']);
      assert.deepEqual([...served.guardedSites], ['psrarow']);
    });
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
    // A guarded site whose upstream is http, or an IP address (Node connects to an address without a
    // lookup; never from a row, the schema refuses both): refused, the guarded lookup never asked.
    const literal = describeHostedSites({ hostedSites: { psraip: { proxy: 'https://10.0.0.1/' }, psraip6: { proxy: 'https://[fd00::1]/' } }, domain: 'psra.example', dnsLessActive: false }).sites;
    const plainGuarded = buildHostedSitesIngress({
      sites: new Map([...sites, ...literal]),
      domain: 'psra.example',
      dnsLess: false,
      logger,
      guardedSites: new Set(['psraplain', 'psraip', 'psraip6'])
    });
    const server2 = http.createServer((req, res) => plainGuarded(req, res, (_q, r) => { r.writeHead(404); r.end(); }));
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    types._setGuardedResolverForTests((hostname, _opts, cb) => { resolved.push(hostname); cb(null, [{ address: '93.184.216.34', family: 4 }]); });
    resolved.length = 0;
    warnings.length = 0;
    try {
      for (const name of ['psraplain', 'psraip', 'psraip6']) {
        const status = await new Promise((resolve, reject) => {
          const r = http.request({ host: '127.0.0.1', port: server2.address().port, path: '/', headers: { host: name + '.psra.example' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
          r.on('error', reject);
          r.end();
        });
        assert.equal(status, 502, name);
      }
      assert.equal(warnings.filter((w) => /fetched over https from a host name only/.test(w)).length, 3, warnings.join('\n'));
      assert.deepEqual(resolved, []);
    } finally {
      types._setGuardedResolverForTests(null);
      await new Promise((resolve) => server2.close(resolve));
    }
  });

  it('[PSRA8] the site names of a row reach this core\'s core-info row after the load (the embedded DNS and the reserved names follow)', async () => {
    // A follower given no judgement of the row sites writes this process's names as they are.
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
      const before = hostedSiteNames(config).sort();
      const res = await put('hostedSites', { psrasite: PROXY });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const want = [...new Set([...before, 'psrasite'])].sort();
      assert.deepEqual((await settle(want))?.sites, want);
      await del('hostedSites');
      assert.deepEqual((await settle(before))?.sites ?? [], before);
    } finally {
      stop();
      withholdSiteNames(null);
    }
  });

  it('[PSRA9] bin/platform-config.js set and import: the site name check of the API (refused without --force)', async function () {
    this.timeout(180000);
    const path = require('node:path');
    const fs = require('node:fs');
    const os = require('node:os');
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = path.resolve(require.resolve('api-server/package.json'), '../../../');
    // A topology for the sites (the cross-check refuses a site without one).
    const run = (...args) => {
      const res = spawnSync('node', [path.join(root, 'bin', 'platform-config.js'), ...args], {
        cwd: root, env: { ...process.env, ...childStorageEngineEnv(), dns__domain: 'psra-cli.example' }, encoding: 'utf8', timeout: 60000
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };
    const username = 'psra' + cuid().slice(-8).toLowerCase();
    await fixtures.user(username);
    const value = JSON.stringify({ [username]: PROXY, psraclifree: PROXY });
    const refused = run('set', 'hostedSites', value);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /hosted-site-name-in-use/);
    assert.match(refused.stderr, new RegExp(`"${username}" \\(an account\\)`));
    assert.equal(await platformConfig.getEntry(db, 'hostedSites'), null, 'nothing written');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'psra-')), 'rows.json');
    try {
      fs.writeFileSync(file, JSON.stringify({ entries: { hostedSites: JSON.parse(value) } }));
      const imported = run('import', file);
      assert.equal(imported.status, 1, imported.stdout + imported.stderr);
      assert.match(imported.stderr, /hosted-site-name-in-use[\s\S]*nothing imported/);
      assert.equal(await platformConfig.getEntry(db, 'hostedSites'), null, 'nothing imported');
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
    const forced = run('set', 'hostedSites', value, '--force');
    assert.ok([0, 3].includes(forced.status), forced.stdout + forced.stderr);
    assert.match(forced.stdout, /Written although a site name is held already/);
    assert.deepEqual((await platformConfig.getEntry(db, 'hostedSites')).value, JSON.parse(value));
  });

  it('[PSRA12] bin/platform-config.js revert: the site name check of set (refused without --force); a forced set, import and revert say --force in the tool\'s log', async function () {
    this.timeout(240000);
    const path = require('node:path');
    const fs = require('node:fs');
    const os = require('node:os');
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = path.resolve(require.resolve('api-server/package.json'), '../../../');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psra12-'));
    const run = (...args) => {
      const res = spawnSync('node', [path.join(root, 'bin', 'platform-config.js'), ...args], {
        cwd: root,
        // The tool's log lines (info) on its stderr.
        env: { ...process.env, ...childStorageEngineEnv(), dns__domain: 'psra-cli.example', logs__console__active: 'true', logs__console__level: 'info' },
        encoding: 'utf8',
        timeout: 60000
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };
    try {
      const username = 'psra' + cuid().slice(-8).toLowerCase();
      // A value naming a free site, replaced; the account of that name created afterwards.
      const by = { kind: 'cli', coreId };
      await platformConfig.setEntry(db, 'hostedSites', { [username]: PROXY }, by);
      const { rev } = await platformConfig.setEntry(db, 'hostedSites', { psrarevfree: PROXY }, by);
      await fixtures.user(username);
      const refused = run('revert', String(rev));
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, /hosted-site-name-in-use[\s\S]*nothing reverted/);
      assert.match(refused.stderr, new RegExp(`"${username}" \\(an account\\)`));
      assert.deepEqual((await platformConfig.getEntry(db, 'hostedSites')).value, { psrarevfree: PROXY }, 'nothing reverted');
      const forced = run('revert', String(rev), '--force');
      assert.ok([0, 3].includes(forced.status), forced.stdout + forced.stderr);
      assert.match(forced.stdout, /Written although a site name is held already/);
      assert.deepEqual((await platformConfig.getEntry(db, 'hostedSites')).value, { [username]: PROXY });
      assert.match(forced.stderr, new RegExp(`platform-config-cli revert ${rev} hostedSites --force`));
      // set and import with --force: the log line says so; without it, it does not.
      const value = JSON.stringify({ [username]: PROXY, psraclifree: PROXY });
      const set = run('set', 'hostedSites', value, '--force');
      assert.ok([0, 3].includes(set.status), set.stdout + set.stderr);
      assert.match(set.stderr, /platform-config-cli set hostedSites --force/);
      const file = path.join(dir, 'rows.json');
      fs.writeFileSync(file, JSON.stringify({ entries: { hostedSites: JSON.parse(value) } }));
      const imported = run('import', file, '--force');
      assert.ok([0, 3].includes(imported.status), imported.stdout + imported.stderr);
      assert.match(imported.stderr, /platform-config-cli import hostedSites --force/);
      const plain = run('set', 'hostedSites', JSON.stringify({ psraclifree: PROXY }));
      assert.ok([0, 3].includes(plain.status), plain.stdout + plain.stderr);
      assert.match(plain.stderr, /platform-config-cli set hostedSites osUser:/, 'no --force without it');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[PSRA10] an alias is held like the account: the 409 names it, a core\'s boot leaves out a row site of its name', async () => {
    const username = 'psra' + cuid().slice(-8).toLowerCase();
    const user = await fixtures.user(username);
    const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    const alias = await usersRepository.mintAlias(username, user.attrs.id);
    assert.match(alias, /^r-[a-z0-9]{8}$/);
    assert.equal(await usersRepository.usernameExistsOnPlatform(alias), true, 'this core: the alias index');
    assert.equal(await platform.getUserCore(alias), coreId, 'the name -> core row another core reads');
    const res = await put('hostedSites', { [alias]: PROXY });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.deepEqual(res.body.error.data.names, [{ name: alias, heldBy: 'account' }]);
    const { sites } = describeHostedSites({ hostedSites: { [alias]: PROXY }, domain: 'psra.example', dnsLessActive: false });
    const checked = await checkHostedSitesWithRows(sites, new Set([alias]), usersRepository, platform);
    assert.deepEqual([...checked.dropped.keys()], [alias]);
  });

  it('[PSRA11] in dnsLess no first segment of an API route can be a site name: each is in the names a site may not take', () => {
    const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
    const segments = new Set();
    // Express 4: a layer of a route carries its path; a mounted router or middleware its regexp.
    const walk = (stack) => {
      for (const layer of stack) {
        if (layer.route != null) {
          for (const p of [].concat(layer.route.path)) {
            const m = typeof p === 'string' ? /^\/([^/]+)/.exec(p) : null;
            if (m != null) segments.add(m[1].toLowerCase());
          }
          continue;
        }
        const source = layer.regexp?.source ?? '';
        const literal = /^\^\\\/([a-z0-9-]+)(?:\\\/|\(\?=|\\\/\?|$)/i.exec(source);
        if (literal != null && layer.regexp.fast_slash !== true) segments.add(literal[1].toLowerCase());
        else if (Array.isArray(layer.handle?.stack)) walk(layer.handle.stack);
      }
    };
    walk(globalThis.app.expressApp._router.stack);
    const asSiteName = [...segments].filter((s) => NAME.test(s));
    assert.ok(asSiteName.includes('system') && asSiteName.includes('reg'), 'the walk reads the routes: ' + asSiteName.join(', '));
    const allowed = new Set([...DNSLESS_ROUTE_SEGMENTS, ...DISTRIBUTION_NAMES]);
    assert.deepEqual(asSiteName.filter((s) => !allowed.has(s)), [], 'route segments a dnsLess site would shadow');
  });
});
