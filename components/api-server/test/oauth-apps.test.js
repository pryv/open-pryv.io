/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [OAPP] The developer API over HTTP, on the real platform store: the
 * methods answer "unavailable" in mode curated; the personal token (and only
 * it, or a delegate's) creates, lists, submits a draft written with the
 * events API, withdraws, rotates, sets testers and deletes; the developer's
 * client is served with its level and its tester list at the consent; the
 * limits answer 429; the developer terms are accepted with a record in the
 * account; the public portal settings say the policy; an account's deletion
 * removes its clients.
 */

/* global initTests, initCore, coreRequest, getNewFixture, cuid */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const oauth2 = require('oauth2');
const storage = require('oauth2/src/storage.ts');
const cv = require('oauth2/src/clientValidation.ts');

const REDIRECT_URI = 'https://app.developer.test/redirect';
const CONSENT_URL = 'https://auth.test/oauth2-authorize';
const STATE_KEY = 'test-oauth-state-key-' + 'k3J4h5G6f7'.repeat(2);
const AUD = 'https://resource.test/developer';
const APP_ROOT = ':_cmc:apps:pryv-platform-portal';

const toyExtension = {
  apiVersion: 1,
  name: 'toy-developer',
  scopeGrammar: {
    parse (scopeString) {
      const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
      for (const t of tokens) if (!/^read\/[a-z]+$/.test(t)) return { ok: false, description: 'unknown token ' + t };
      return { ok: true, tokens, offer: { permissions: tokens.map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
    },
    echo: ({ requestedTokens }) => requestedTokens,
  },
};

const REG = { name: 'Developer app', redirectUris: [REDIRECT_URI], scope: ['read/a'], allowedAudiences: [AUD], subjectType: 'public' };

// Every method of the developer API and its route: a method added to the
// audit list without a route here fails [OAPP0].
const ROUTES = {
  'oauthApps.list': ['get', '/oauth-apps'],
  'oauthApps.get': ['get', '/oauth-apps/x'],
  'oauthApps.create': ['post', '/oauth-apps'],
  'oauthApps.submit': ['post', '/oauth-apps/x/submit'],
  'oauthApps.withdraw': ['post', '/oauth-apps/x/withdraw'],
  'oauthApps.delete': ['delete', '/oauth-apps/x'],
  'oauthApps.rotateSecret': ['post', '/oauth-apps/x/rotate-secret'],
  'oauthApps.setTesters': ['put', '/oauth-apps/x/testers'],
  'oauthPublisher.get': ['get', '/oauth-publisher'],
  'oauthPublisher.request': ['post', '/oauth-publisher/request'],
};

function pkce () {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

describe('[OAPP] developer API', function () {
  this.timeout(90000);

  let fixtures, platformDB, restoreConfig, adminKey;
  const created = [];

  function setMode (clientRegistration, extra = {}) {
    if (restoreConfig != null) restoreConfig();
    restoreConfig = require('test-helpers').injectTestConfigSnapshot({
      oauth: { consentUrl: CONSENT_URL, stateKey: STATE_KEY, audienceBoundSessions: false, clientRegistration: { audiences: [AUD], ...clientRegistration }, ...extra },
    });
  }

  before(async function () {
    await initTests();
    await initCore();
    // The shared in-process core registers a fixed method-family list: make
    // sure these two are there (api.register overwrites idempotently).
    await require('api-server/src/methods/oauthApps.ts').default(global.app.api);
    await require('api-server/src/methods/auth/delete.ts').default(global.app.api);
    // `/system/portal/settings` (read by [OAPP1-2]): its method is registered
    // by the system-admin methods, which this suite may run without.
    if (!global.app.systemAPI.has('system.portalSettings.get')) await require('api-server/src/methods/systemAdmin.ts').default(global.app.systemAPI);
    fixtures = getNewFixture();
    platformDB = require('storages').platformDB;
    adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
    oauth2.extension.setExtension(toyExtension);
    setMode({ mode: 'delegated', whoMayRegister: 'anyAccount' });
  });

  after(async function () {
    oauth2.extension._resetForTests();
    if (restoreConfig != null) restoreConfig();
    for (const id of created) {
      try { await cv.releaseLevelGrants(platformDB, id); } catch (_) { /* best-effort */ }
      try { await storage.deleteClient(platformDB, id); } catch (_) { /* best-effort */ }
    }
    if (fixtures != null) await fixtures.clean();
  });

  async function newUser (prefix = 'dev') {
    const username = prefix + cuid().slice(-10);
    const token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    return { username, token, user, base: '/' + username };
  }

  async function create (who, body = REG, token = who.token) {
    const res = await coreRequest.post(who.base + '/oauth-apps').set('Authorization', token).send(body);
    if (res.status === 201) created.push(res.body.app.clientId);
    return res;
  }

  async function ensureAppStream (who, clientId) {
    for (const [id, parentId] of [[APP_ROOT, ':_cmc:apps'], [APP_ROOT + ':' + clientId, APP_ROOT]]) {
      const s = await coreRequest.post(who.base + '/streams').set('Authorization', who.token).send({ id, parentId, name: id.split(':').pop() });
      assert.ok(s.status === 201 || s.body?.error?.id === 'item-already-exists', JSON.stringify(s.body));
    }
  }

  async function writeDraft (who, clientId, content, token = who.token) {
    const res = await coreRequest.post(who.base + '/events').set('Authorization', token)
      .send({ streamIds: [APP_ROOT + ':' + clientId], type: 'oauth-app/draft', content });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  it('[OAPP0] every method of the developer API has a route the tests below reach', () => {
    assert.deepEqual(Object.keys(ROUTES).sort(), [...require('audit/src/apiMethods/oauthApps.ts').all].sort());
  });

  it('[OAPP1] mode curated: every method answers unavailable', async () => {
    setMode({ mode: 'curated' });
    try {
      const who = await newUser();
      for (const [verb, path] of Object.values(ROUTES)) {
        const res = await coreRequest[verb](who.base + path).set('Authorization', who.token).send({});
        assert.equal(res.status, 451, verb + ' ' + path + ' ' + JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'unavailable-method');
      }
      const settings = await coreRequest.get('/system/portal/settings');
      assert.deepEqual(settings.body.developer, { registration: 'curated', whoMayRegister: 'validatedPublishers' });
    } finally {
      setMode({ mode: 'delegated', whoMayRegister: 'anyAccount' });
    }
  });

  it('[OAPP2] only the personal token: an app or shared token gets 403', async () => {
    const who = await newUser();
    const appToken = cuid();
    await who.user.access({ token: appToken, type: 'app', permissions: [{ streamId: '*', level: 'manage' }] });
    const sharedToken = cuid();
    await who.user.access({ token: sharedToken, type: 'shared', permissions: [{ streamId: '*', level: 'read' }] });
    for (const token of [appToken, sharedToken]) {
      for (const [verb, path] of Object.values(ROUTES)) {
        const res = await coreRequest[verb](who.base + path).set('Authorization', token).send(verb === 'post' && path === '/oauth-apps' ? REG : {});
        assert.equal(res.status, 403, verb + ' ' + path + ' ' + JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'forbidden');
      }
    }
    const settings = await coreRequest.get('/system/portal/settings');
    assert.deepEqual(settings.body.developer, { registration: 'delegated', whoMayRegister: 'anyAccount' });
  });

  it('[OAPP3] create, draft, submit, withdraw, rotate, testers, delete: the secret answered once, never stored nor shown again', async () => {
    const who = await newUser();
    const tester = await newUser('tst');
    const res = await create(who, { ...REG, tokenEndpointAuthMethod: 'client_secret_basic' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const { app, clientSecret } = res.body;
    assert.equal(typeof clientSecret, 'string');
    assert.deepEqual(app.validation, { level: 'nonValidated' });
    assert.equal(app.status, 'active');
    const raw = await platformDB.getPlatformKv('oauth-client/' + app.clientId);
    assert.ok(!raw.includes(clientSecret), 'the store holds the hash only');
    const got = await coreRequest.get(who.base + '/oauth-apps/' + app.clientId).set('Authorization', who.token);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.ok(!JSON.stringify(got.body).includes('SecretHash') && !JSON.stringify(got.body).includes(clientSecret));
    const list = await coreRequest.get(who.base + '/oauth-apps').set('Authorization', who.token);
    assert.deepEqual(list.body.apps.map((a) => a.clientId), [app.clientId]);

    // A draft is a plain event of the app's stream: it changes nothing by itself.
    await ensureAppStream(who, app.clientId);
    const draft = await writeDraft(who, app.clientId, { ...REG, tokenEndpointAuthMethod: 'client_secret_basic', redirectUris: [REDIRECT_URI, REDIRECT_URI + '2'] });
    const draftId = draft.id;
    assert.deepEqual((await storage.getClient(platformDB, app.clientId)).redirectUris, [REDIRECT_URI]);
    // Changed after it was read: the submit of what was read is refused.
    const upd = await coreRequest.put(who.base + '/events/' + draftId).set('Authorization', who.token)
      .send({ content: { ...REG, tokenEndpointAuthMethod: 'client_secret_basic', redirectUris: [REDIRECT_URI, REDIRECT_URI + '2', REDIRECT_URI + '3'] } });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    const stale = await coreRequest.post(who.base + '/oauth-apps/' + app.clientId + '/submit').set('Authorization', who.token)
      .send({ draftEventId: draftId, draftModified: draft.modified });
    assert.deepEqual([stale.status, stale.body.error?.id], [409, 'draft-changed'], JSON.stringify(stale.body));
    assert.deepEqual((await storage.getClient(platformDB, app.clientId)).redirectUris, [REDIRECT_URI], 'nothing applied');
    const back = await coreRequest.put(who.base + '/events/' + draftId).set('Authorization', who.token).send({ content: draft.content });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const sub = await coreRequest.post(who.base + '/oauth-apps/' + app.clientId + '/submit').set('Authorization', who.token)
      .send({ draftEventId: draftId, draftModified: back.body.event.modified });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));
    assert.deepEqual([sub.body.applied, sub.body.pending], [true, true]);
    const row = await storage.getClient(platformDB, app.clientId);
    assert.deepEqual([row.redirectUris, row.status, row.pending.eventId], [[REDIRECT_URI, REDIRECT_URI + '2'], 'active', draftId]);
    const bad = await coreRequest.post(who.base + '/oauth-apps/' + app.clientId + '/submit').set('Authorization', who.token).send({ draftEventId: 'nope' + cuid(), draftModified: 1 });
    assert.deepEqual([bad.status, bad.body.error.id], [404, 'unknown-draft']);
    // A redirect URI that is not a web address: refused at creation.
    const js = await create(tester, { ...REG, redirectUris: ['javascript:fetch(1)//'] });
    assert.deepEqual([js.status, js.body.error?.id], [400, 'invalid-registration'], JSON.stringify(js.body));
    const w = await coreRequest.post(who.base + '/oauth-apps/' + app.clientId + '/withdraw').set('Authorization', who.token).send({});
    assert.deepEqual([w.status, w.body.withdrawn, w.body.app.pending], [200, true, undefined]);

    const rot = await coreRequest.post(who.base + '/oauth-apps/' + app.clientId + '/rotate-secret').set('Authorization', who.token).send({ keepPreviousSeconds: 60 });
    assert.equal(rot.status, 200, JSON.stringify(rot.body));
    assert.notEqual(rot.body.clientSecret, clientSecret);
    assert.ok(rot.body.app.previousSecretExpiresAt > Date.now());

    const t1 = await coreRequest.put(who.base + '/oauth-apps/' + app.clientId + '/testers').set('Authorization', who.token).send({ testers: [tester.username, 'ghost' + cuid().slice(-8)] });
    assert.deepEqual([t1.status, t1.body.error.id], [400, 'unknown-testers']);
    const t2 = await coreRequest.put(who.base + '/oauth-apps/' + app.clientId + '/testers').set('Authorization', who.token).send({ testers: [tester.username, who.username] });
    assert.deepEqual([t2.status, t2.body.app.testers], [200, [tester.username]]);

    const del = await coreRequest.delete(who.base + '/oauth-apps/' + app.clientId).set('Authorization', who.token);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(await storage.getClient(platformDB, app.clientId), null);
    assert.ok(await storage.getRevokedAt(platformDB, app.clientId) != null, 'its tokens die on every core');
    const gone = await coreRequest.get(who.base + '/oauth-apps/' + app.clientId).set('Authorization', who.token);
    assert.equal(gone.status, 404);

    // The acts are in the account's trail, the reads are not; no secret there.
    let actions = [];
    let trail = [];
    for (let i = 0; i < 50; i++) {
      const r = await coreRequest.get(who.base + '/events').set('Authorization', who.token).query({ streams: [':_audit:'], limit: 1000 });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      trail = r.body.events;
      actions = trail.map((e) => e.content?.action);
      if (actions.includes('oauthApps.delete')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const id of ['oauthApps.create', 'oauthApps.submit', 'oauthApps.withdraw', 'oauthApps.rotateSecret', 'oauthApps.setTesters', 'oauthApps.delete']) {
      assert.ok(actions.includes(id), id + ' in ' + JSON.stringify(actions));
    }
    for (const id of ['oauthApps.list', 'oauthApps.get']) assert.ok(!actions.includes(id), id);
    // Each act names its application (and a submit its draft); nothing of a body or result.
    for (const e of trail.filter((r) => typeof r.content?.action === 'string' && r.content.action.startsWith('oauthApps.'))) {
      assert.equal(e.content.query?.clientId, app.clientId, JSON.stringify(e.content));
      if (e.content.action === 'oauthApps.submit') assert.equal(typeof e.content.query.draftEventId, 'string');
      assert.equal(e.content.query.redirectUris, undefined);
    }
    assert.ok(trail.some((e) => e.content?.action === 'oauthApps.submit' && e.content.query?.draftEventId === draftId), 'the submit names its draft');
    const text = JSON.stringify(trail);
    assert.ok(!text.includes(clientSecret) && !text.includes(rot.body.clientSecret), 'no secret in the trail');
  });

  it('[OAPP4] the developer\'s client at the consent: Non-Validated, and under a testers policy the owner and a listed tester only', async () => {
    setMode({ mode: 'delegated', whoMayRegister: 'anyAccount', levels: { nonValidated: { consent: 'testers' } } });
    try {
      const owner = await newUser();
      const tester = await newUser('tst');
      const stranger = await newUser('str');
      for (const u of [owner, tester, stranger]) {
        const s = await coreRequest.post(u.base + '/streams').set('Authorization', u.token).send({ id: 'a', name: 'a' });
        assert.equal(s.status, 201, JSON.stringify(s.body));
      }
      const res = await create(owner);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const cid = res.body.app.clientId;
      const t = await coreRequest.put(owner.base + '/oauth-apps/' + cid + '/testers').set('Authorization', owner.token).send({ testers: [tester.username] });
      assert.equal(t.status, 200, JSON.stringify(t.body));
      async function consent (who) {
        const { challenge } = pkce();
        const a = await coreRequest.get('/oauth2/authorize').query({
          client_id: cid, redirect_uri: REDIRECT_URI, response_type: 'code', state: 'csrf-' + cuid(), code_challenge: challenge, code_challenge_method: 'S256', scope: 'read/a', aud: AUD,
        });
        assert.equal(a.status, 302, a.text);
        const state = new URL(a.headers.location).searchParams.get('state');
        assert.ok(state, a.headers.location);
        const o = await coreRequest.post('/oauth2/authorize/offer').send({ state, username: who.username, userToken: who.token });
        assert.equal(o.status, 200, JSON.stringify(o.body));
        assert.equal(o.body.client.validation.level, 'nonValidated');
        const granted = o.body.offer.permissions.map(({ currentlyGranted: _c, ...p }) => p);
        return coreRequest.post('/oauth2/authorize/accept').send({ state, username: who.username, userToken: who.token, grantedPermissions: granted, shownDigest: o.body.shownDigest });
      }
      assert.equal((await consent(owner)).status, 200);
      assert.equal((await consent(tester)).status, 200);
      const refused = await consent(stranger);
      assert.deepEqual([refused.status, refused.body.reason], [403, 'client-testers-only']);
    } finally {
      setMode({ mode: 'delegated', whoMayRegister: 'anyAccount' });
    }
  });

  it('[OAPP5] limits: the account past its limit gets 429 with Retry-After', async () => {
    setMode({ mode: 'delegated', whoMayRegister: 'anyAccount', limits: { appsPerAccount: 20, creationsPerDay: 1 } });
    try {
      const who = await newUser();
      assert.equal((await create(who)).status, 201);
      const second = await create(who);
      assert.equal(second.status, 429, JSON.stringify(second.body));
      assert.equal(second.body.error.data.id, 'too-many-creations');
      assert.ok(Number(second.headers['retry-after']) > 0, JSON.stringify(second.headers));
    } finally {
      setMode({ mode: 'delegated', whoMayRegister: 'anyAccount' });
    }
  });

  it('[OAPP6] publisher request with the developer terms: validated publishers only, the agreement recorded in the account', async () => {
    setMode({ mode: 'delegated', whoMayRegister: 'validatedPublishers' }, { developerTerms: { url: 'https://terms.developer.test/v3', version: 'v3' } });
    try {
      const who = await newUser();
      const refused = await create(who);
      assert.deepEqual([refused.status, refused.body.error.id], [403, 'publisher-not-validated']);
      const wrong = await coreRequest.post(who.base + '/oauth-publisher/request').set('Authorization', who.token).send({ displayName: 'Dev Co', termsVersion: 'v2' });
      assert.deepEqual([wrong.status, wrong.body.error.id], [400, 'developer-terms-version-mismatch']);
      const ok = await coreRequest.post(who.base + '/oauth-publisher/request').set('Authorization', who.token).send({ displayName: 'Dev Co', termsVersion: 'v3' });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.deepEqual([ok.body.publisher.status, ok.body.publisher.displayName, ok.body.publisher.agreement.version], ['pending', 'Dev Co', 'v3']);
      const events = await coreRequest.get(who.base + '/events').set('Authorization', who.token).query({ streams: [APP_ROOT], types: ['oauth-publisher/agreement'] });
      assert.equal(events.status, 200, JSON.stringify(events.body));
      assert.deepEqual(events.body.events.map((e) => [e.content.version, e.content.url]), [['v3', 'https://terms.developer.test/v3']]);
      const pubGet = await coreRequest.get(who.base + '/oauth-publisher').set('Authorization', who.token);
      assert.deepEqual([pubGet.status, pubGet.body.terms.version, pubGet.body.policy.whoMayRegister], [200, 'v3', 'validatedPublishers']);
    } finally {
      setMode({ mode: 'delegated', whoMayRegister: 'anyAccount' });
    }
  });

  it('[OAPP7] an account deleted: its clients and its publisher row go, its tokens die everywhere', async () => {
    const who = await newUser();
    const res = await create(who);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const cid = res.body.app.clientId;
    const req = await coreRequest.post(who.base + '/oauth-publisher/request').set('Authorization', who.token).send({});
    assert.equal(req.status, 200, JSON.stringify(req.body));
    const ownerId = (await storage.getClient(platformDB, cid)).owner.userId;
    assert.ok(await cv.readPublisher(platformDB, ownerId) != null);
    const del = await coreRequest.delete('/users/' + who.username).set('Authorization', adminKey);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(await storage.getClient(platformDB, cid), null);
    assert.ok(await storage.getRevokedAt(platformDB, cid) != null);
    assert.equal(await cv.readPublisher(platformDB, ownerId), null);
    assert.deepEqual(await platformDB.listPlatformKvKeys('oauth-dev-app/' + ownerId + '/'), []);
  });

  it('[OAPP8] the publisher answer lists the audiences an application may name, as configured; empty or invalid: none', async () => {
    const PER_USER = 'https://{username}.resource.test/';
    const who = await newUser();
    async function audiences (path, verb = 'get') {
      const r = await coreRequest[verb](who.base + path).set('Authorization', who.token).send({});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.audiences;
    }
    try {
      setMode({ mode: 'delegated', whoMayRegister: 'anyAccount', audiences: [AUD, PER_USER] });
      assert.deepEqual(await audiences('/oauth-publisher'), [AUD, PER_USER]);
      assert.deepEqual(await audiences('/oauth-publisher/request', 'post'), [AUD, PER_USER]);
      // An entry of the list is accepted as written; another audience is refused.
      const ok = await create(who, { ...REG, allowedAudiences: [PER_USER] });
      assert.equal(ok.status, 201, JSON.stringify(ok.body));
      const other = await create(who, { ...REG, allowedAudiences: ['https://elsewhere.test/'] });
      assert.deepEqual([other.status, other.body.error?.id], [400, 'invalid-registration'], JSON.stringify(other.body));
      setMode({ mode: 'delegated', whoMayRegister: 'anyAccount', audiences: [] });
      assert.deepEqual(await audiences('/oauth-publisher'), []);
      setMode({ mode: 'delegated', whoMayRegister: 'anyAccount', audiences: [AUD, 'http://plain.resource.test/'] });
      assert.deepEqual(await audiences('/oauth-publisher'), [], 'an invalid list offers none');
    } finally {
      setMode({ mode: 'delegated', whoMayRegister: 'anyAccount' });
    }
  });
});
