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
 * [PCX] the sign-in pages, allow-lists and portal addresses held in the
 * platform store, over HTTP: a row changes what the core does at once and its
 * removal gives the files' value back; the owner gate and the second factor;
 * the lockout guard of the portal keys; the seed route.
 */

const nock = require('nock');
const { useNock } = require('test-helpers/src/nockScope.ts');
const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const platformConfig = require('business/src/platformConfig/index.ts');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const MIN = 60 * 1000;
const BASE = '/system/admin/platform-config';
const CLI = { kind: 'cli', coreId: 'other-core' };
// A trusted app with a wildcard origin in the test config.
const TRUSTED_APP = 'pryv-test-no-cors';
// Each also needs a recent second factor.
const OWNER_KEYS = ['service.account', 'auth.passwordResetPageURL', 'auth.emailVerificationPageURL', 'access.defaultAuthUrl', 'access.trustedAuthUrls',
  'access.returnOrigins', 'access.logoHosts', 'oauth.consentUrl', 'oauth.logoHosts', 'portal.site', 'portal.url', 'portal.cors.allowedOrigins'];
const VALID = {
  'service.account': 'https://account.example.com/',
  'auth.passwordResetPageURL': 'https://account.example.com/reset-password',
  'auth.emailVerificationPageURL': 'https://account.example.com/verify-email',
  'access.defaultAuthUrl': 'https://account.example.com/auth',
  'access.trustedAuthUrls': ['https://auth.example.com/my-auth/'],
  'access.returnOrigins': 'pcx-app@https://app.example.com',
  'access.logoHosts': ['logos.example.com'],
  'oauth.consentUrl': 'https://account.example.com/oauth2-authorize',
  'oauth.logoHosts': ['logos.example.com'],
  'portal.site': 'admin',
  'portal.url': 'https://portal.example.com/app/',
  'portal.cors.allowedOrigins': ['https://portal.example.com'],
  'portal.customCapabilities': ['x-reports']
};

describe('[PCX] sign-in pages, allow-lists and portal addresses in the platform store', function () {
  this.timeout(60000);
  let db, adminKey, coreId, config, fixtures;
  const roleUsers = [];
  useNock();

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
    coreId = require('platform').platform.coreId;
    fixtures = getNewFixture();
    await reset();
  });

  async function reset () {
    for (const { key } of await db.listPlatformKvEntries(platformConfig.ROW_PREFIX)) await db.deletePlatformKv(key);
    for (const { key } of await db.listPlatformKvEntries(platformConfig.HISTORY_PREFIX)) await db.deletePlatformKv(key);
    await platformConfig.loadScope(config, db, coreId);
  }

  afterEach(reset);

  after(async () => {
    await reset();
    config.replaceScopeConfig('platform-store', {});
    for (const id of roleUsers) await db.deletePlatformKv('admin-role/' + id);
    await fixtures.clean();
  });

  async function session (role, mfaAt = Date.now()) {
    const userId = uniqueName('pcx', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  function call (method, path, { auth = adminKey, origin, body } = {}) {
    let req = coreRequest[method](path).set('authorization', auth);
    if (origin != null) req = req.set('Origin', origin);
    return body === undefined ? req : req.send(body);
  }
  const put = (key, value, opts = {}) => call('put', BASE + '/' + key, { ...opts, body: { value, ...(opts.extra ?? {}) } });
  // Forced: the pages the mails link to are required at boot (their own guard, [SYPC29]); the guards tested here come first.
  const del = (key, opts = {}) => call('delete', BASE + '/' + key + '?force=true', opts);
  async function set (key, value) {
    const res = await put(key, value);
    assert.equal(res.status, 200, key + ': ' + JSON.stringify(res.body));
    assert.equal(res.body.entry.source, 'platform-db', key + ' applied here');
    assert.equal(res.body.appliesAt, 'live', key);
  }
  async function remove (key) {
    const res = await del(key);
    assert.equal(res.status, 200, key + ': ' + JSON.stringify(res.body));
  }
  const info = async () => (await coreRequest.get('/reg/service/info')).body;

  // --- what each row changes

  it('[PCX1] service.account: in the service information', async () => {
    await withInjectedConfig({ service: { account: 'https://files.example.com/' } }, async () => {
      assert.equal((await info()).account, 'https://files.example.com/');
      await set('service.account', VALID['service.account']);
      assert.equal((await info()).account, VALID['service.account']);
      await remove('service.account');
      assert.equal((await info()).account, 'https://files.example.com/');
    });
  });

  it('[PCX2] auth.passwordResetPageURL: the link of the reset mail', async () => {
    const username = 'pcx' + cuid().toLowerCase().slice(1, 12);
    await fixtures.user(username, { email: username + '@reset.example.com' });
    const captured = [];
    nock('https://mandrillapp.local').post('/api/1.0/messages/send-template.json')
      .reply(200, (uri, body) => { captured.push(body); return {}; });
    await set('auth.passwordResetPageURL', VALID['auth.passwordResetPageURL']);
    await withInjectedConfig({ services: { email: { sendResetPassword: true } }, auth: { passwordResetPageURL: 'https://files.example.com/reset' } }, async () => {
      const res = await coreRequest.post('/' + username + '/account/request-password-reset').send({ appId: TRUSTED_APP });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });
    assert.equal(captured.length, 1);
    const link = new URL(captured[0].message.global_merge_vars.find((v) => v.name === 'RESET_LINK').content);
    assert.equal(link.origin + link.pathname, VALID['auth.passwordResetPageURL']);
    assert.ok(link.searchParams.get('resetToken'));
  });

  it('[PCX3] auth.emailVerificationPageURL: the link of the verification mail, and whether the feature is on', async () => {
    const username = 'pcx' + cuid().toLowerCase().slice(1, 12);
    const token = cuid();
    const user = await fixtures.user(username, { email: username + '@verify.example.com' });
    await user.access({ token, type: 'personal' });
    await user.session(token);
    const captured = [];
    nock('https://mandrillapp.local').post('/api/1.0/messages/send-template.json')
      .reply(200, (uri, body) => { captured.push(body); return {}; });
    await withInjectedConfig({ services: { email: { sendVerifyEmail: true } }, auth: { emailVerificationPageURL: '' } }, async () => {
      assert.equal((await info()).features.emailVerification.onAccount, false, 'no page in the files');
      await set('auth.emailVerificationPageURL', VALID['auth.emailVerificationPageURL']);
      assert.equal((await info()).features.emailVerification.onAccount, true, 'the row gives one');
      const res = await coreRequest.put('/' + username + '/account').set('Authorization', token).send({ emails: { add: [cuid() + '@link.example.com'] } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });
    assert.equal(captured.length, 1);
    const link = new URL(captured[0].message.global_merge_vars.find((v) => v.name === 'VERIFY_LINK').content);
    assert.equal(link.origin + link.pathname, VALID['auth.emailVerificationPageURL']);
  });

  it('[PCX4] access.*: the auth page, the pages and return addresses an access request may name, the hosts of its logo', async () => {
    const BODY = { requestingAppId: 'pcx-app', requestedPermissions: [{ streamId: 'diary', level: 'read', defaultName: 'Diary' }] };
    const create = (extra = {}) => coreRequest.post('/reg/access').send({ ...BODY, ...extra });
    const LOGO = { requesterDisplay: { name: 'App', logoUri: 'https://logos.example.com/a.png' } };
    const OWN_PAGE = { authUrl: 'https://auth.example.com/my-auth/custom.html' };
    const ELSEWHERE = { returnURL: 'https://elsewhere.example.com/back' };
    await withInjectedConfig({ access: { defaultAuthUrl: 'https://files.example.com/auth', trustedAuthUrls: [], returnOrigins: '', logoHosts: [] } }, async () => {
      const before = await create(LOGO);
      assert.equal(before.status, 201, JSON.stringify(before.body));
      assert.ok(before.body.authUrl.startsWith('https://files.example.com/auth?'), before.body.authUrl);
      assert.equal('logoUri' in before.body.requesterDisplay, false, 'no host allowed');
      assert.equal((await create(OWN_PAGE)).status, 400);
      assert.equal((await create(ELSEWHERE)).status, 201, 'no app bound');
      for (const key of ['access.defaultAuthUrl', 'access.trustedAuthUrls', 'access.returnOrigins', 'access.logoHosts']) await set(key, VALID[key]);
      const after = await create(LOGO);
      assert.equal(after.status, 201, JSON.stringify(after.body));
      assert.ok(after.body.authUrl.startsWith(VALID['access.defaultAuthUrl'] + '?'), after.body.authUrl);
      assert.equal(after.body.requesterDisplay.logoUri, 'https://logos.example.com/a.png');
      const own = await create(OWN_PAGE);
      assert.equal(own.status, 201, JSON.stringify(own.body));
      assert.ok(own.body.authUrl.startsWith(OWN_PAGE.authUrl));
      assert.equal((await create(ELSEWHERE)).status, 400, 'the app is bound to its origin');
      assert.equal((await create({ returnURL: 'https://app.example.com/back' })).status, 201);
      for (const key of ['access.defaultAuthUrl', 'access.trustedAuthUrls', 'access.returnOrigins', 'access.logoHosts']) await remove(key);
      const back = await create(ELSEWHERE);
      assert.equal(back.status, 201, JSON.stringify(back.body));
      assert.ok(back.body.authUrl.startsWith('https://files.example.com/auth?'));
    });
  });

  it('[PCX5] oauth.consentUrl: the authorization flow of the core; a core without its state key is not given one', async () => {
    const authorize = () => coreRequest.get('/oauth2/authorize');
    await withInjectedConfig({ oauth: { consentUrl: '', stateKey: 'pcx-state-key-0123456789-abcdefghij' } }, async () => {
      const off = await authorize();
      assert.equal(off.status, 500, 'no consent page: ' + off.text);
      await set('oauth.consentUrl', VALID['oauth.consentUrl']);
      const on = await authorize();
      assert.equal(on.status, 400, 'the flow is on (a parameter is missing): ' + on.text);
      assert.match(on.text, /client_id/);
    });
    await withInjectedConfig({ oauth: { consentUrl: '', stateKey: '' } }, async () => {
      await platformConfig.loadScope(config, db, coreId);
      assert.equal(config.get('oauth:consentUrl'), '', 'the stored page is not loaded without the state key');
      const entry = (await call('get', BASE + '/oauth.consentUrl')).body.entry;
      assert.equal(entry.source, 'local');
      assert.match(entry.notApplied, /oauth\.stateKey/);
      const refused = await put('oauth.consentUrl', 'https://other.example.com/consent');
      assert.equal(refused.status, 400, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'platform-config-cross-check');
    });
  });

  it('[PCX6] oauth.logoHosts: the logo the consent screen gets', async () => {
    const { servedLogoUri } = require('oauth2/src/clientRegistry.ts');
    const client = { clientId: 'pcx', logoUri: 'https://logos.example.com/a.png' };
    await withInjectedConfig({ oauth: { logoHosts: [] } }, async () => {
      assert.equal(servedLogoUri(client, config), undefined);
      await set('oauth.logoHosts', VALID['oauth.logoHosts']);
      assert.equal(servedLogoUri(client, config), client.logoUri);
      await remove('oauth.logoHosts');
      assert.equal(servedLogoUri(client, config), undefined);
    });
  });

  it('[PCX7] portal.site and portal.url: the portal\'s address in the service information, and its origin', async () => {
    const owner = await session('owner');
    const status = async (origin) => (await call('get', BASE, { auth: owner, origin })).status;
    const SITES = { hostedSites: { admin: { proxy: 'https://portal.example.net/' } }, dns: { domain: 'pcx.example.com' }, dnsLess: { isActive: false } };
    await withInjectedConfig({ ...SITES, portal: { site: null, url: null } }, async () => {
      assert.equal((await info()).portal, undefined);
      assert.equal(await status('https://admin.pcx.example.com'), 404);
      await set('portal.site', 'admin');
      assert.equal((await info()).portal.url, 'https://admin.pcx.example.com/');
      assert.equal(await status('https://admin.pcx.example.com'), 200);
      // Both at once: refused, with the reason.
      const both = await put('portal.url', VALID['portal.url']);
      assert.equal(both.status, 400, JSON.stringify(both.body));
      assert.match(both.body.error.data.problems[0], /both set/);
      await set('portal.site', '');
      assert.equal((await info()).portal, undefined, 'the empty row: no portal served by the platform');
      await set('portal.url', VALID['portal.url']);
      assert.equal((await info()).portal.url, VALID['portal.url']);
      assert.equal(await status('https://portal.example.com'), 200);
      assert.equal(await status('https://admin.pcx.example.com'), 404);
      assert.equal((await put('portal.site', 'nowhere')).status, 400, 'a site this core does not serve');
    });
  });

  it('[PCX8] portal.cors.allowedOrigins: who may call /system with a session; portal.customCapabilities: the portal context', async () => {
    const owner = await session('owner');
    const ORIGIN = 'https://portal.example.com';
    assert.equal((await call('get', BASE, { auth: owner, origin: ORIGIN })).status, 404);
    await set('portal.cors.allowedOrigins', [ORIGIN]);
    const ok = await call('get', BASE, { auth: owner, origin: ORIGIN });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.headers['access-control-allow-origin'], ORIGIN);
    assert.equal((await call('get', BASE, { auth: owner, origin: 'https://portal.example.com.evil.example' })).status, 404);
    const capabilities = async () => (await call('get', '/system/admin/portal/context', { auth: owner })).body.portalContext.capabilities;
    assert.ok(!(await capabilities()).includes('x-reports'));
    await set('portal.customCapabilities', VALID['portal.customCapabilities']);
    assert.ok((await capabilities()).includes('x-reports'));
  });

  // --- who may write them

  it('[PCX9] the owner gate and the second factor, to write, to check and to remove', async () => {
    const operator = await session('operator');
    const stale = await session('owner', Date.now() - 60 * MIN);
    for (const key of OWNER_KEYS) {
      const refused = await put(key, VALID[key], { auth: operator });
      assert.equal(refused.status, 403, key + ': ' + JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.permission, 'config:security', key);
      assert.equal((await put(key, VALID[key], { auth: operator, extra: { validateOnly: true } })).status, 403, key + ' dry run');
      assert.equal((await del(key, { auth: operator })).status, 403, key + ' removal');
    }
    await withInjectedConfig({ hostedSites: { admin: { proxy: 'https://portal.example.net/' } }, portal: { site: null, url: null }, oauth: { stateKey: 'pcx-state-key-0123456789-abcdefghij' } }, async () => {
      for (const key of OWNER_KEYS) {
        const refused = await put(key, VALID[key], { auth: stale });
        assert.equal(refused.status, 403, key + ': ' + JSON.stringify(refused.body));
        assert.equal(refused.body.error.data.stepUp, true, key);
      }
      assert.deepEqual(await platformConfig.listEntries(db), [], 'nothing written');
      const owner = await session('owner');
      for (const key of OWNER_KEYS.filter((k) => k !== 'portal.site')) {
        const ok = await put(key, VALID[key], { auth: owner });
        assert.equal(ok.status, 200, key + ': ' + JSON.stringify(ok.body));
      }
      // Not owner-only: the operator (config:write), except a key of the OAuth clients.
      assert.equal((await put('portal.customCapabilities', VALID['portal.customCapabilities'], { auth: operator })).status, 200);
      assert.equal((await put('oauth.clientRegistration.mode', 'curated', { auth: operator })).body.error.data.permission, 'oauthClients:write');
    });
  });

  // --- lockout guard

  it('[PCXA] a write or a removal after which the request\'s own origin would be refused: 409 would-lock-out, nothing written', async () => {
    const owner = await session('owner');
    const ORIGIN = 'https://portal.example.com';
    const OTHER = 'https://other.example.com';
    const KEY = 'portal.cors.allowedOrigins';
    const locked = (res, key = KEY) => {
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'would-lock-out');
      assert.deepEqual(res.body.error.data, { key, origin: ORIGIN });
      assert.match(res.body.error.message, /portal\.cors\.allowedOrigins/, 'says what to change first');
    };
    await set(KEY, [ORIGIN]);
    const from = { auth: owner, origin: ORIGIN };
    locked(await put(KEY, [OTHER], from));
    locked(await put(KEY, [], from));
    locked(await put(KEY, [OTHER], { ...from, extra: { validateOnly: true } }));
    locked(await del(KEY, from));
    assert.deepEqual((await platformConfig.getEntry(db, KEY)).value, [ORIGIN], 'kept');
    assert.equal((await put(KEY, [OTHER, ORIGIN], from)).status, 200, 'the origin stays: accepted');
    // Accepted through the portal's own address: then the list may change, the address not.
    assert.equal((await put('portal.url', ORIGIN + '/app/', from)).status, 200);
    assert.equal((await put(KEY, [OTHER], from)).status, 200, 'the portal\'s address still accepts it');
    locked(await put('portal.url', OTHER + '/app/', from), 'portal.url');
    locked(await del('portal.url', from), 'portal.url');
    assert.equal((await put(KEY, [OTHER, ORIGIN], from)).status, 200, 'first add it');
    assert.equal((await put('portal.url', OTHER + '/app/', from)).status, 200, 'then move the portal');
    // A request of the core's own origin, one without an origin, and the admin key lose nothing.
    const host = (await coreRequest.get('/reg/service/info')).request.host;
    assert.equal((await put(KEY, [], { auth: owner, origin: 'http://' + host })).status, 200, 'own origin');
    assert.equal((await put(KEY, [ORIGIN], { auth: owner })).status, 200, 'no origin');
    assert.equal((await put(KEY, [], { origin: ORIGIN })).status, 200, 'the admin key is bound to no origin');
  });

  it('[PCXF] the guard on portal.site: the empty value, and the removal of the empty row that lets portal.url apply', async () => {
    const owner = await session('owner');
    const SITE = 'https://admin.pcx.example.com';
    const ORIGIN = 'https://portal.example.com';
    const SITES = { hostedSites: { admin: { proxy: 'https://portal.example.net/' } }, dns: { domain: 'pcx.example.com' }, dnsLess: { isActive: false } };
    const locked = (res, origin) => {
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.deepEqual([res.body.error.id, res.body.error.data], ['would-lock-out', { key: 'portal.site', origin }]);
    };
    await withInjectedConfig({ ...SITES, portal: { site: 'admin', url: null } }, async () => {
      locked(await put('portal.site', '', { auth: owner, origin: SITE }), SITE);
      await set('portal.cors.allowedOrigins', [SITE]);
      assert.equal((await put('portal.site', '', { auth: owner, origin: SITE })).status, 200, 'in the list: accepted');
      await set('portal.url', ORIGIN + '/app/');
      // Without the empty row, the files' site is back and portal.url no longer applies.
      locked(await del('portal.site', { auth: owner, origin: ORIGIN }), ORIGIN);
      assert.equal((await del('portal.site', { auth: owner, origin: SITE })).status, 200);
      assert.equal((await info()).portal.url, SITE + '/');
    });
  });

  it('[PCXB] the guard follows the files too: the removal of a row that hides a laxer or a stricter file value', async () => {
    const owner = await session('owner');
    const ORIGIN = 'https://portal.example.com';
    const KEY = 'portal.cors.allowedOrigins';
    await withInjectedConfig({ portal: { cors: { allowedOrigins: [ORIGIN] } } }, async () => {
      await platformConfig.setEntry(db, KEY, [ORIGIN, 'https://other.example.com'], CLI);
      await platformConfig.loadScope(config, db, coreId);
      assert.equal((await del(KEY, { auth: owner, origin: ORIGIN })).status, 200, 'the files accept it');
    });
    await withInjectedConfig({ portal: { cors: { allowedOrigins: ['https://files.example.com'] } } }, async () => {
      await platformConfig.setEntry(db, KEY, [ORIGIN], CLI);
      await platformConfig.loadScope(config, db, coreId);
      const refused = await del(KEY, { auth: owner, origin: ORIGIN });
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      // Pinned here: what the row says does not change what this core accepts.
      await withInjectedConfig({ portal: { cors: { allowedOrigins: [ORIGIN] } }, platform: { configStore: { localOnly: [KEY] } } }, async () => {
        await platformConfig.loadScope(config, db, coreId);
        assert.equal((await del(KEY, { auth: owner, origin: ORIGIN })).status, 200);
      });
    });
  });

  it('[PCXC] a row the schema takes and the portal\'s checks refuse (written straight into the store) does not break the administration of a core', async () => {
    const owner = await session('owner');
    await platformConfig.setEntry(db, 'portal.cors.allowedOrigins', ['https://p.example.com:99999'], CLI);
    await platformConfig.setEntry(db, 'portal.site', 'not-served-here', CLI);
    await platformConfig.loadScope(config, db, coreId);
    const list = await call('get', BASE, { auth: owner });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    for (const key of ['portal.cors.allowedOrigins', 'portal.site']) {
      const entry = list.body.entries.find((e) => e.key === key);
      assert.equal(entry.source, 'local', key);
      assert.equal(typeof entry.notApplied, 'string', key);
    }
    // The step-up reads the administration configuration, which a problem would make throw.
    assert.equal((await put('service.account', VALID['service.account'], { auth: owner })).status, 200);
    assert.equal((await del('portal.site', { auth: owner })).status, 200, 'the row can be removed');
  });

  // --- seed route

  it('[PCXD] seed: this core\'s values copied where no row exists; what it reads does not change; recorded with the values', async function () {
    const seed = (body, opts = {}) => call('post', BASE + '/seed', { ...opts, body });
    const audit = require('audit').default;
    const original = audit.validApiCall;
    const records = [];
    audit.validApiCall = async function (context, result) {
      if (context.methodId === 'system.platformConfig.seed' && audit.filter.isAudited(context.methodId)) records.push(context.auditIntegrityPayload);
      return await original.call(this, context, result);
    };
    try {
      await withInjectedConfig({ service: { account: 'https://files.example.com/' }, access: { defaultAuthUrl: 'https://files.example.com/auth', logoHosts: ['logos.example.com'] }, portal: { url: null }, oauth: { consentUrl: 'not a url' } }, async () => {
        await set('access.defaultAuthUrl', 'https://stored.example.com/auth');
        const res = await seed({ keys: ['service.account', 'access.logoHosts', 'access.defaultAuthUrl', 'portal.url', 'oauth.consentUrl', 'oauth.logoHosts'] });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.deepEqual([...res.body.written].sort(), ['access.logoHosts', 'service.account']);
        assert.deepEqual(Object.fromEntries(res.body.skipped.map((s) => [s.key, s.reason])), {
          'access.defaultAuthUrl': 'already in the store',
          'portal.url': 'no local value',
          'oauth.consentUrl': 'the local value does not match the schema',
          'oauth.logoHosts': 'default value: nothing to take over'
        });
        assert.deepEqual(res.body.entries.map((e) => [e.key, e.source]), [['access.defaultAuthUrl', 'platform-db'], ['access.logoHosts', 'platform-db'],
          ['oauth.consentUrl', 'local'], ['oauth.logoHosts', 'local'], ['portal.url', 'local'], ['service.account', 'platform-db']]);
        assert.equal((await platformConfig.getEntry(db, 'service.account')).value, 'https://files.example.com/');
        assert.equal((await platformConfig.getEntry(db, 'service.account')).updatedBy.kind, 'admin-key');
        // A key with a row and no value in the files: its row is shown.
        await set('access.trustedAuthUrls', ['https://auth.example.com/']);
        const rowOnly = await seed({ keys: ['access.trustedAuthUrls'] });
        assert.deepEqual([rowOnly.body.skipped[0].reason, rowOnly.body.entries[0].source], ['no local value', 'platform-db']);
        const again = await seed({ keys: ['service.account'] });
        assert.deepEqual([again.status, again.body.written, again.body.rev], [200, [], res.body.rev + 1], 'nothing more to write (the revision is the set above)');
        for (let i = 0; i < 20 && records.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 50));
      });
    } finally {
      audit.validApiCall = original;
    }
    if (config.get('audit:active') === true) {
      const changes = records[0].changes.sort((a, b) => a.key < b.key ? -1 : 1);
      assert.deepEqual(changes, [{ key: 'access.logoHosts', before: null, after: ['logos.example.com'] }, { key: 'service.account', before: null, after: 'https://files.example.com/' }]);
      assert.equal(records[1].changes, undefined);
    }
  });

  it('[PCXE] seed: the lockdown, permission, owner and pin refusals of a write, on any of the keys, and nothing is written', async () => {
    const seed = (body, opts = {}) => call('post', BASE + '/seed', { ...opts, body });
    for (const body of [{}, { keys: [] }, { keys: 'service.account' }, { keys: ['service.account', 'service.account'] }, { keys: ['service.account'], force: true }]) {
      assert.equal((await seed(body)).status, 400, JSON.stringify(body));
    }
    for (const key of ['service.serial', 'auth.adminAccessKey', 'not_a.key', 3, null, '__proto__']) assert.equal((await seed({ keys: ['service.name', key] })).status, 404, String(key));
    assert.equal((await seed({ keys: ['service.name'] }, { auth: 'nope' })).status, 404, 'no credential');
    assert.equal((await seed({ keys: ['service.name'] }, { auth: await session('viewer') })).status, 404, 'no config:write');
    const stale = await seed({ keys: ['service.name'] }, { auth: await session('owner', Date.now() - 60 * MIN) });
    assert.equal(stale.status, 403, 'always a recent second factor, whatever the keys');
    assert.equal(stale.body.error.data.stepUp, true);
    const operator = await session('operator');
    assert.equal((await seed({ keys: ['service.name', 'access.logoHosts'] }, { auth: operator })).body.error.data.permission, 'config:security');
    assert.equal((await seed({ keys: ['service.name', 'oauth.clientRegistration.mode'] }, { auth: operator })).body.error.data.permission, 'oauthClients:write');
    const cases = [
      [{ admin: { lockdown: { platformConfig: { readonly: ['service.home'] } } } }, 'admin-lockdown-key'],
      [{ admin: { lockdown: { capabilities: { config: 'readonly' } } } }, 'admin-lockdown-capability'],
      [{ admin: { lockdown: { capabilities: { oauthClients: 'readonly' } } } }, 'admin-lockdown-capability'],
      [{ platform: { configStore: { localOnly: ['service.home'] } } }, 'platform-config-pinned']
    ];
    for (const [injected, id] of cases) {
      await withInjectedConfig(injected, async () => {
        const res = await seed({ keys: ['service.name', 'service.home', 'oauth.logoHosts'] });
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.error.id, id);
      });
    }
    assert.deepEqual(await platformConfig.listEntries(db), [], 'nothing written');
    assert.equal((await seed({ keys: ['service.name'] }, { auth: operator })).status, 200, 'an operator seeds the keys it may write');
  });

  // --- mail templates that carry a one-time secret

  it('[PCXG] the hosts such a template may link to: from the owner-only rows, never from a row an operator writes', async () => {
    const { templateLinkHosts } = require('business/src/emails/sensitiveTemplates.ts');
    const operator = await session('operator');
    const allowed = async (host) => {
      const pug = `p #{RESET_LINK}\na(href="https://${host}/") x`;
      const res = await call('put', '/system/admin/mail/templates/reset-password/en/html', { body: { pug, validateOnly: true } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.valid;
    };
    const before = templateLinkHosts(config);
    assert.equal(await allowed('evil.example'), false);

    // Every key of the store, with each form of the host its schema takes.
    const forms = ['https://evil.example/', 'https://evil.example', 'evil.example', 'evil', ['evil.example'], ['https://evil.example/'], ['https://evil.example'],
      'pcx-app@https://evil.example'];
    const written = new Set();
    const refused = new Set();
    for (const [key, def] of Object.entries(platformConfig.schema())) {
      for (const value of forms.filter((v) => platformConfig.valueErrors(key, v) == null)) {
        const res = await put(key, value, { auth: operator });
        if (res.status === 200) {
          written.add(key);
          assert.notEqual(def.ownerOnly, true, key);
        } else if (def.ownerOnly === true) {
          assert.equal(res.status, 403, key + ': ' + JSON.stringify(res.body));
          assert.deepEqual(res.body.error.data, { permission: 'config:security' }, key);
          refused.add(key);
        }
      }
    }
    for (const key of ['service.home', 'service.support', 'service.terms']) assert.ok(written.has(key), key + ' is written by an operator');
    const HOST_KEYS = ['service.account', 'auth.passwordResetPageURL', 'auth.emailVerificationPageURL', 'portal.url'];
    for (const key of HOST_KEYS) assert.ok(refused.has(key), key);
    assert.equal(config.get('service:home'), 'https://evil.example', 'the row is applied here');
    assert.deepEqual(templateLinkHosts(config), before);
    assert.equal(await allowed('evil.example'), false);

    // A row of an owner-only host key counts while it is there.
    for (const [i, key] of HOST_KEYS.entries()) {
      const host = `host${i}.example.net`;
      assert.equal(await allowed(host), false, key);
      await set(key, `https://${host}/app`);
      assert.equal(await allowed(host), true, key);
      assert.equal((await del(key, { auth: operator })).status, 403, key);
      await remove(key);
      assert.equal(await allowed(host), false, key);
    }
  });
});
