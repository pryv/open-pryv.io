/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PR2C] the core-to-core credential across two cores: signed calls
 * (`cluster.peerKey`, `cluster.peerAuth`) instead of the admin key.
 *
 * One process plays both cores. This core sends as core A (multi-core,
 * `core.id` A, the delegate account mapped to core B by the platform); every
 * call it makes to core B's URL is captured, then delivered to this same
 * process's real routes acting as core B: `core.url` set to core B's URL (the
 * destination a signed call names) and core B's own `cluster.*` settings,
 * restored before the answer reaches the sender. So the sender's real
 * headers meet the receiver's real gate.
 *
 * Sequential: it moves core identity and cluster settings, shared state.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { getConfig } = require('@pryv/boiler');
const { injectTestConfigSnapshot, withInjectedConfig } = require('test-helpers');
const { platform } = require('platform');
const charlatan = require('charlatan');

const DOMAIN = 'test-peer-auth-2core.pryv.li';
const CORE_A = 'prac-core-a';
const CORE_B = 'prac-core-b';
const CORE_B_URL = 'https://' + CORE_B + '.' + DOMAIN + '/';
const HOSTING_B = 'prac-hosting-b';
const PEER_KEY = 'prac-peer-key-0123456789-abcdefghijklmn';
const NS = 'prac-ns-' + Date.now().toString(36);

describe('[PR2C] core-to-core credential across two cores', function () {
  this.timeout(60_000);

  let config, adminKey, fixtures;
  let bob; // the controlled account, on core A
  let alice; // the delegate: an account of this process, mapped to core B
  let savedCore, restoreDomain, realFetch, savedPlatformData;
  let calls; // every call made to core B
  let receiver; // core B's cluster settings: { peerKey, peerAuth }

  function platformDB () { return require('storages').platformDB; }

  async function resetPlatformRegistry () {
    const all = await platformDB().exportAll();
    savedPlatformData = all.filter(e => e.username != null);
    await platformDB().clearAll();
    if (savedPlatformData.length > 0) await platformDB().importAll(savedPlatformData);
  }

  /** Deliver a captured call to this process's routes, acting as core B. */
  async function deliverToCoreB (url, options) {
    const restoreCluster = injectTestConfigSnapshot({ cluster: { peerKey: receiver.peerKey ?? '', peerAuth: receiver.peerAuth ?? 'adminKey' } });
    const savedUrl = config.get('core:url');
    config.set('core:url', CORE_B_URL);
    try {
      const target = new URL(url);
      let req = coreRequest.post(target.pathname + target.search);
      for (const [k, v] of Object.entries(options.headers ?? {})) req = req.set(k, v);
      const res = await req.send(options.body);
      return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body };
    } finally {
      config.set('core:url', savedUrl);
      restoreCluster();
    }
  }

  /** What a core sends as core A: its cluster settings for the time of `body`. */
  function asCoreA (cluster, body) {
    return withInjectedConfig({ cluster: Object.assign({ peerKey: '', peerAuth: 'adminKey' }, cluster) }, body);
  }

  before(async function () {
    await initTests();
    await initCore();
    config = await getConfig();
    adminKey = config.get('auth:adminAccessKey');
    const app = global.app;
    if (!app.systemAPI.has('system.extIdHolds')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.api.has('auth.register')) await require('api-server/src/methods/auth/register.ts').default(app.api);

    savedCore = { isSingleCore: config.get('core:isSingleCore'), url: config.get('core:url'), id: config.get('core:id') };
    await resetPlatformRegistry();
    config.set('core:isSingleCore', false);
    config.set('core:id', CORE_A);
    config.set('core:url', null);
    restoreDomain = injectTestConfigSnapshot({ dns: { domain: DOMAIN } });
    await platform.registerSelf();
    await platformDB().setCoreInfo(CORE_B, { id: CORE_B, ip: null, ipv6: null, cname: null, hosting: HOSTING_B, available: true });
    await platform._refreshCoreUrlCache();
    // Registered after the identity change: the methods read core.id once.
    await require('api-server/src/methods/delegations.ts').default(app.api);

    fixtures = getNewFixture();
    const bobName = 'pracb-' + cuid().slice(-8);
    const token = cuid();
    const u = await fixtures.user(bobName);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    bob = { username: bobName, token, delegationsPath: '/' + bobName + '/delegations' };
    alice = 'praca-' + cuid().slice(-8);
    await fixtures.user(alice);
    await platform.setUserCore(alice, CORE_B);
    const ns = await coreRequest.put('/system/admin/ext-id-ns/' + NS).set('authorization', adminKey).send({ label: 'PR2C' });
    assert.strictEqual(ns.status, 201, JSON.stringify(ns.body));

    realFetch = global.fetch;
    global.fetch = async function (url, options) {
      if (String(url).startsWith(CORE_B_URL)) {
        calls.push({ url: String(url), options });
        return await deliverToCoreB(String(url), options);
      }
      return realFetch(url, options);
    };
  });

  after(async function () {
    if (realFetch != null) global.fetch = realFetch;
    try { await coreRequest.delete('/system/admin/ext-id-ns/' + NS + '?force=true').set('authorization', adminKey); } catch (_e) { /* best-effort */ }
    try { await platform.setUserCore(alice, CORE_A); } catch (_e) { /* best-effort */ }
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
    config.set('core:isSingleCore', savedCore.isSingleCore);
    config.set('core:id', savedCore.id);
    config.set('core:url', savedCore.url);
    if (restoreDomain != null) restoreDomain();
    try { await resetPlatformRegistry(); } catch (_e) { /* best-effort */ }
    try { await platform.registerSelf(); } catch (_e) { /* best-effort */ }
    try { await platform._refreshCoreUrlCache(); } catch (_e) { /* best-effort */ }
  });

  beforeEach(function () {
    calls = [];
    receiver = {};
  });

  async function attachRequest () {
    return await coreRequest.post(bob.delegationsPath + '/attach-request')
      .set('Authorization', bob.token)
      .send({ delegateUsername: alice });
  }
  async function cancelInvite () {
    try {
      await coreRequest.post(bob.delegationsPath + '/delegates/' + alice + '/cancel').set('Authorization', bob.token).send({});
    } catch (_e) { /* best-effort */ }
  }
  const sent = (path) => calls.filter((c) => new URL(c.url).pathname === path);

  it('[PR2C1] both cores signed: the delegation invite is delivered with a signed call, the admin key nowhere in it', async () => {
    receiver = { peerKey: PEER_KEY, peerAuth: 'signed' };
    await asCoreA({ peerKey: PEER_KEY, peerAuth: 'signed' }, async () => {
      const res = await attachRequest();
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const invites = sent('/system/delegation/invite');
      assert.strictEqual(invites.length, 1);
      const { options } = invites[0];
      assert.match(options.headers.authorization, /^CorePeer v1;from=prac-core-a;to=prac-core-b\.test-peer-auth-2core\.pryv\.li;ts=\d+;bh=[0-9a-f]{64};sig=[0-9a-f]{64}$/);
      assert.ok(!JSON.stringify(options.headers).includes(adminKey), 'the admin key is not in the headers');
      assert.ok(!String(options.body).includes(adminKey), 'nor in the body');
      assert.ok(!JSON.stringify(options.headers).includes(PEER_KEY), 'nor the peer key');
      await cancelInvite();
    });
    // The account creation route takes the same signed call (refused or not by
    // its own checks, as the admin key would be).
    const body = JSON.stringify({});
    const { peerCallAuthorization } = require('business/src/auth/peerSignature.ts');
    await asCoreA({ peerKey: PEER_KEY, peerAuth: 'signed' }, async () => {
      const signed = peerCallAuthorization(config, { url: CORE_B_URL, method: 'POST', path: '/system/delegation/create-account', body, from: CORE_A });
      const bySignature = await deliverToCoreB(CORE_B_URL + 'system/delegation/create-account', { headers: { 'content-type': 'application/json', authorization: signed.authorization }, body });
      const byKey = await deliverToCoreB(CORE_B_URL + 'system/delegation/create-account', { headers: { 'content-type': 'application/json', authorization: adminKey }, body });
      assert.notStrictEqual(byKey.status, 404, 'the route answers the key');
      assert.strictEqual(bySignature.status, byKey.status, 'and the signed call the same way');
    });
  });

  it('[PR2C2] rollout: a sender still on the admin key, a receiver that has the peer key (adminKey or signed): accepted', async () => {
    for (const peerAuth of ['adminKey', 'signed']) {
      calls = [];
      receiver = { peerKey: PEER_KEY, peerAuth };
      await asCoreA({}, async () => {
        const res = await attachRequest();
        assert.strictEqual(res.status, 201, peerAuth + ': ' + JSON.stringify(res.body));
        assert.strictEqual(sent('/system/delegation/invite')[0].options.headers.authorization, adminKey);
        await cancelInvite();
      });
    }
  });

  it('[PR2C3] a signed sender, a receiver without the peer key: refused, the call fails closed, no admin key is sent after', async () => {
    receiver = { peerKey: '', peerAuth: 'adminKey' };
    await asCoreA({ peerKey: PEER_KEY, peerAuth: 'signed' }, async () => {
      const res = await attachRequest();
      assert.ok(res.status >= 400, 'the invite is not delivered: ' + JSON.stringify(res.body));
      assert.ok(res.status !== 201);
      assert.ok(calls.length >= 1);
      for (const c of calls) {
        assert.match(c.options.headers.authorization, /^CorePeer /, 'never the admin key');
        assert.ok(!JSON.stringify(c.options.headers).includes(adminKey));
      }
      await cancelInvite();
    });
  });

  it('[PR2C4] the forced external-id check across cores works signed', async () => {
    const { checkForcedAcceptance } = require('../src/routes/reg/externalIdCheck.ts');
    const { extIdLookupBudget } = require('../src/routes/reg/extIdLookupBudget.ts');
    const remotePlatform = { isSingleCore: false, coreId: CORE_A, getUserCore: async () => CORE_B, coreIdToUrl: (id) => 'https://' + id + '.' + DOMAIN + '/' };
    // access-info answered as core B would for an app access; the holder question goes to core B's real route.
    const fetchFn = async (url, init) => {
      if (String(url).endsWith('/access-info')) return { status: 200, ok: true, json: async () => ({ id: 'acc-1', type: 'app', permissions: [] }) };
      calls.push({ url: String(url), options: init });
      return await deliverToCoreB(String(url), init);
    };
    const APP = { storageLayer: {}, getCustomAuthFunction: () => null, config };
    const check = () => checkForcedAcceptance(
      { app: APP, username: bob.username, token: 'tok-1', externalId: { namespace: NS, blindedValue: 'v'.repeat(43) }, ip: '203.0.113.40' },
      { platform: remotePlatform, fetch: fetchFn });
    try {
      receiver = { peerKey: PEER_KEY, peerAuth: 'signed-only' };
      await asCoreA({ peerKey: PEER_KEY, peerAuth: 'signed' }, async () => {
        const outcome = await check();
        // Core B answered the question (not a holder here): the call was admitted.
        assert.deepStrictEqual(outcome, { ok: false, kind: 'mismatch', reason: 'not-holder' });
        assert.match(calls[0].options.headers.authorization, /^CorePeer v1;from=prac-core-a;/);
      });
      // The same check without the key on core B cannot be performed: never a pass.
      calls = [];
      receiver = { peerKey: '', peerAuth: 'adminKey' };
      await asCoreA({ peerKey: PEER_KEY, peerAuth: 'signed' }, async () => {
        const outcome = await check();
        assert.strictEqual(outcome.kind, 'unavailable');
        assert.match(outcome.detail, /answered 404 \(the target core refused the call: check that cluster.peerKey is set and identical/);
      });
    } finally {
      await extIdLookupBudget.clear();
    }
  });

  it('[PR2C5] the registration forward is signed with the peer key; signed-only refuses one signed with the admin key, signed accepts both', async () => {
    const { REGISTRATION_FORWARD_HEADER, signRegistrationForward, verifyRegistrationForward } = require('business/src/auth/registrationForward.ts');
    // The sender: core B answers as if it created the account (nothing is created here).
    const username = 'pracf' + cuid().slice(-8).toLowerCase();
    const forwarded = [];
    const savedFetch = global.fetch;
    global.fetch = async (url, options) => {
      if (String(url) === CORE_B_URL + 'users') {
        forwarded.push(options);
        return { ok: true, status: 201, json: async () => ({ username, apiEndpoint: 'https://tok@' + username + '.' + DOMAIN + '/' }) };
      }
      return savedFetch(url, options);
    };
    try {
      await asCoreA({ peerKey: PEER_KEY, peerAuth: 'signed' }, async () => {
        const res = await coreRequest.post('/users').send({
          appId: 'test-app', username, email: charlatan.Internet.email(), password: 'testpassword', hosting: HOSTING_B, insurancenumber: charlatan.Number.number(3)
        });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      });
    } finally {
      global.fetch = savedFetch;
    }
    assert.strictEqual(forwarded.length, 1);
    const header = forwarded[0].headers[REGISTRATION_FORWARD_HEADER];
    assert.ok(verifyRegistrationForward(header, PEER_KEY, forwarded[0].body) != null, 'signed with the peer key');
    assert.strictEqual(verifyRegistrationForward(header, adminKey, forwarded[0].body), null, 'not with the admin key');

    // The receiver. The body fails the registration's own checks (no password),
    // so nothing is created: 403 is the forward refused, anything else is the
    // forward accepted and the registration refused.
    const body = { appId: 'test-app', username: 'pracr' + cuid().slice(-8).toLowerCase(), email: charlatan.Internet.email(), hosting: HOSTING_B };
    const forward = (key) => coreRequest.post('/users').set(REGISTRATION_FORWARD_HEADER, signRegistrationForward(key, CORE_B, '203.0.113.41', JSON.stringify(body))).send(body);
    await withInjectedConfig({ cluster: { peerKey: PEER_KEY, peerAuth: 'signed-only' } }, async () => {
      assert.strictEqual((await forward(adminKey)).status, 403, 'signed-only: the admin key is refused');
      const byPeer = await forward(PEER_KEY);
      assert.notStrictEqual(byPeer.status, 403, JSON.stringify(byPeer.body));
    });
    await withInjectedConfig({ cluster: { peerKey: PEER_KEY, peerAuth: 'signed' } }, async () => {
      for (const key of [adminKey, PEER_KEY]) {
        const res = await forward(key);
        assert.notStrictEqual(res.status, 403, JSON.stringify(res.body));
      }
    });
    await withInjectedConfig({ cluster: { peerKey: '', peerAuth: 'adminKey' } }, async () => {
      assert.strictEqual((await forward(PEER_KEY)).status, 403, 'no peer key here: only the admin key');
      assert.notStrictEqual((await forward(adminKey)).status, 403);
    });
  });

  it('[PR2C6] signed-only on both: the admin key on POST /system/ext-id/holds answers 404, the signed call does not', async () => {
    receiver = { peerKey: PEER_KEY, peerAuth: 'signed-only' };
    const body = JSON.stringify({ username: bob.username, namespace: NS, blindedValue: 'v'.repeat(43) });
    const byKey = await deliverToCoreB(CORE_B_URL + 'system/ext-id/holds', { headers: { 'content-type': 'application/json', authorization: adminKey }, body });
    assert.strictEqual(byKey.status, 404);
    const { peerCallAuthorization } = require('business/src/auth/peerSignature.ts');
    await asCoreA({ peerKey: PEER_KEY, peerAuth: 'signed-only' }, async () => {
      const signed = peerCallAuthorization(config, { url: CORE_B_URL, method: 'POST', path: '/system/ext-id/holds', body, from: CORE_A });
      const res = await deliverToCoreB(CORE_B_URL + 'system/ext-id/holds', { headers: { 'content-type': 'application/json', authorization: signed.authorization }, body });
      assert.strictEqual(res.status, 200, JSON.stringify(await res.json()));
      assert.strictEqual((await res.json()).holds, false);
    });
  });

  it('[PR2C7] signed-only: the admin key on a trailing-slash or other-case path is refused too; a signed call with a query string is refused', async () => {
    receiver = { peerKey: PEER_KEY, peerAuth: 'signed-only' };
    const body = JSON.stringify({ username: bob.username, namespace: NS, blindedValue: 'v'.repeat(43) });
    const json = { 'content-type': 'application/json' };
    for (const path of ['system/ext-id/holds/', 'System/Ext-Id/Holds', 'SYSTEM/EXT-ID/HOLDS/']) {
      const byKey = await deliverToCoreB(CORE_B_URL + path, { headers: { ...json, authorization: adminKey }, body });
      assert.strictEqual(byKey.status, 404, path + ': ' + JSON.stringify(await byKey.json()));
    }
    // Under adminKey the same variants reach the route (the matcher sees them as the route).
    receiver = { peerKey: PEER_KEY, peerAuth: 'adminKey' };
    for (const path of ['system/ext-id/holds/', 'System/Ext-Id/Holds']) {
      const byKey = await deliverToCoreB(CORE_B_URL + path, { headers: { ...json, authorization: adminKey }, body });
      assert.strictEqual(byKey.status, 200, path + ': ' + JSON.stringify(await byKey.json()));
    }
    receiver = { peerKey: PEER_KEY, peerAuth: 'signed-only' };
    const { peerCallAuthorization } = require('business/src/auth/peerSignature.ts');
    await asCoreA({ peerKey: PEER_KEY, peerAuth: 'signed-only' }, async () => {
      const signed = peerCallAuthorization(config, { url: CORE_B_URL, method: 'POST', path: '/system/ext-id/holds', body, from: CORE_A });
      const withQuery = await deliverToCoreB(CORE_B_URL + 'system/ext-id/holds?force=true', { headers: { ...json, authorization: signed.authorization }, body });
      assert.strictEqual(withQuery.status, 404, JSON.stringify(await withQuery.json()));
      const without = await deliverToCoreB(CORE_B_URL + 'system/ext-id/holds', { headers: { ...json, authorization: signed.authorization }, body });
      assert.strictEqual(without.status, 200, JSON.stringify(await without.json()));
    });
  });

  it('[PR2C8] a signed account creation with a non-ASCII payload, sent by the real sender, is admitted by core B', async () => {
    // The name is already taken on the platform (alice, mapped to core B): core B
    // admits the call and answers 409, nothing is created. A refused call would be
    // a 404 (a creation failure on core A).
    const password = 'Pässwörd-ünïcødé-日本語-✓-0123456789';
    receiver = { peerKey: PEER_KEY, peerAuth: 'signed-only' };
    await asCoreA({ peerKey: PEER_KEY, peerAuth: 'signed-only' }, async () => {
      const res = await coreRequest.post(bob.delegationsPath + '/controlled')
        .set('Authorization', bob.token)
        .send({ username: alice, password, core: CORE_B, language: 'fr' });
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'delegation-username-taken');
    });
    const creates = sent('/system/delegation/create-account');
    assert.strictEqual(creates.length, 1);
    const { options } = creates[0];
    assert.match(options.headers.authorization, /^CorePeer v1;from=prac-core-a;to=prac-core-b\./);
    assert.ok(String(options.body).includes(password), 'the body went as UTF-8 JSON, not escaped');
  });
});
