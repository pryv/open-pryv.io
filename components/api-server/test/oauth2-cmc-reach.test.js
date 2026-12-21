/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import * as oauth2 from 'oauth2';
import * as storage from 'oauth2/src/storage.ts';
import * as storages from 'storages';
const require = createRequire(import.meta.url);

/**
 * [OAREACH] relationship reach through an OAuth registry session, two accounts
 * on one core through the fetch shim: a practice whose application is an OAuth
 * registry client holding `relationshipReach` and an anchor on the practice's
 * app scope, and a patient who accepted the practice's invites with reach.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { injectTestConfigSnapshot } = require('test-helpers');
const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 10_000;
const APP = 'clinic';
const APP_ROOT = ':_cmc:apps:' + APP;
const REDIRECT_URI = 'https://app.oareach.test/redirect';
const CONSENT_URL = 'https://auth.test/oauth2-authorize';
const STATE_KEY = 'test-oauth-state-key-' + 'o1A2r3E4a5'.repeat(2);
const AUD = 'https://resource.oareach.test/base';

const launches = new Map();

// `reach` asks relationshipReach; `anchor/<path>` reads `:_cmc:apps:<path>`.
const extension = {
  apiVersion: 1,
  name: 'toy-oauth-reach',
  scopeGrammar: {
    parse (scopeString) {
      const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
      const permissions = [];
      for (const t of tokens) {
        if (t === 'reach') { permissions.push({ feature: 'relationshipReach', setting: 'allowed' }); continue; }
        if (!t.startsWith('anchor/')) return { ok: false, description: 'unknown token ' + t };
        permissions.push({ streamId: ':_cmc:apps:' + t.slice('anchor/'.length), level: 'read' });
      }
      return { ok: true, tokens, offer: { permissions, allowUserChoice: true } };
    },
    echo ({ permissions, requestedTokens }) {
      const reach = permissions.some((p) => p.feature === 'relationshipReach' && p.setting === 'allowed');
      return reach ? requestedTokens : [];
    },
  },
  verifyLaunch ({ launch }) {
    return launches.get(launch) ?? { ok: false, description: 'unknown launch' };
  },
};

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function pollUntil (label, fn, timeoutMs = POLL_TIMEOUT_MS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v != null && v !== false) return v;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('poll timeout: ' + label);
}

describe('[OAREACH] relationship reach through an OAuth registry session', function () {
  this.timeout(120_000);

  let practice, patient, patient2, fixtures, restoreConfig, originalFetch, platformDB, clientId;
  let relA, entryA, entryB;

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/cmcReach.ts').default(global.app.api);
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    restoreConfig = injectTestConfigSnapshot({
      cmc: { reach: { enabled: true } },
      oauth: { consentUrl: CONSENT_URL, stateKey: STATE_KEY, audienceBoundSessions: false },
    });
    oauth2.extension.setExtension(extension);
    platformDB = storages.platformDB;
    clientId = 'OaReach.' + cuid().slice(-10);
    await oauth2.persistClient(platformDB, {
      clientId,
      kind: 'registry',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
      tokenEndpointAuthMethod: 'none',
      allowedAudiences: [AUD],
      subjectType: 'public',
      scope: ['reach', 'anchor/' + APP],
      allowFeatures: ['relationshipReach', 'accessCreation'],
    });
    fixtures = getNewFixture();
    practice = await makeActor('oaclinic-' + cuid().slice(-8));
    patient = await makeActor('oapat-' + cuid().slice(-8));
    patient2 = await makeActor('oapat2-' + cuid().slice(-8));
    await ensureStream(practice, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    for (const p of [patient, patient2]) {
      for (const id of ['vitals', 'notes']) await ensureStream(p, { id, name: id });
      await ensureStream(p, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    }
    // Two counterparties, one scope each: two roster ids.
    relA = await relate('oa-a', patient);
    await relate('oa-b', patient2);
    entryA = await entryOf(practice.token, 'oa-a');
    entryB = await entryOf(practice.token, 'oa-b');
  });

  after(async function () {
    oauth2.extension._resetForTests();
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (restoreConfig != null) restoreConfig();
    try { await storage.deleteClient(platformDB, clientId); } catch (_e) { /* best-effort */ }
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username, token, accessesPath: '/' + username + '/accesses', eventsPath: '/' + username + '/events' };
  }

  async function ensureStream (actor, params) {
    const res = await coreRequest.post('/' + actor.username + '/streams').set('Authorization', actor.token).send(params);
    if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') throw new Error(JSON.stringify(res.body));
  }

  async function accessesOf (actor) {
    const res = await coreRequest.get(actor.accessesPath).set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.accesses;
  }

  async function relate (scope, accepter) {
    const inviteStream = APP_ROOT + ':' + scope;
    await ensureStream(practice, { id: inviteStream, parentId: APP_ROOT, name: scope });
    const reqRes = await coreRequest.post(practice.eventsPath).set('Authorization', practice.token).send({
      streamIds: [inviteStream],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: {
          title: { en: 'Share' },
          description: { en: 'invite' },
          consent: { en: 'I consent.' },
          accessType: 'app',
          permissions: [{ streamId: 'vitals', level: 'contribute' }, { streamId: 'notes', level: 'read' }],
          features: { chat: false, reach: true },
        },
        requesterMeta: { username: practice.username, appId: APP },
      },
    });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const accRes = await coreRequest.post(accepter.eventsPath).set('Authorization', accepter.token).send({
      streamIds: [APP_ROOT],
      type: 'consent/accept-cmc',
      content: { capabilityUrl: reqRes.body.event.content.capabilityUrl, accessName: 'grant-' + scope + '-' + Date.now(), features: { reach: true } },
    });
    assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
    const find = (actor, peer) => async () => (await accessesOf(actor)).find((a) => a.clientData?.cmc?.role === 'counterparty' &&
      a.clientData.cmc.counterparty?.username === peer.username && a.clientData.cmc.scopeStreamId === inviteStream &&
      typeof a.clientData.cmc.counterparty.apiEndpoint === 'string');
    const relationship = await pollUntil('practice relationship', find(practice, accepter));
    const grant = await pollUntil('patient grant', find(accepter, practice));
    return { inviteStream, relationship, grant };
  }

  function roster (token) {
    return coreRequest.get('/' + practice.username + '/cmc/reach/roster').set('Authorization', token);
  }

  function reachAccess (token, body) {
    return coreRequest.post('/' + practice.username + '/cmc/reach/access').set('Authorization', token).send(body);
  }

  async function entryOf (token, scopeName) {
    const res = await roster(token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const scope = res.body.scopes.find((s) => s.name === scopeName);
    return scope == null ? null : res.body.entries.find((e) => e.scope === scope.id) ?? null;
  }

  async function tokenLivesOn (owner, token) {
    const res = await coreRequest.get('/' + owner.username + '/access-info').set('Authorization', token);
    return res.status === 200 ? res.body : null;
  }

  /** Consent on the practice account and the authorization code exchanged: the session token. */
  async function session ({ launch } = {}) {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const res = await coreRequest.get('/oauth2/authorize').query({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      state: 'csrf-' + cuid(),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'reach anchor/' + APP,
      aud: AUD,
      ...(launch != null ? { launch } : {}),
    });
    assert.strictEqual(res.status, 302, res.text);
    const state = new URL(res.headers.location).searchParams.get('state');
    const o = await coreRequest.post('/oauth2/authorize/offer').send({ state, username: practice.username, userToken: practice.token });
    assert.strictEqual(o.status, 200, JSON.stringify(o.body));
    const granted = o.body.offer.permissions.map(({ currentlyGranted: _c, currentLevel: _l, ...p }) => p);
    const a = await coreRequest.post('/oauth2/authorize/accept')
      .send({ state, username: practice.username, userToken: practice.token, grantedPermissions: granted, shownDigest: o.body.shownDigest });
    assert.strictEqual(a.status, 200, JSON.stringify(a.body));
    const code = new URL(a.body.redirectTo).searchParams.get('code');
    const t = await coreRequest.post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT_URI,
    });
    assert.strictEqual(t.status, 200, JSON.stringify(t.body));
    return t.body.access_token;
  }

  async function registryGrant () {
    return (await accessesOf(practice)).find((a) => a.name === 'oauth-grant:' + clientId) ?? null;
  }

  function newLaunch (reachId) {
    const value = 'launch-' + cuid();
    launches.set(value, { ok: true, context: { c: 1 }, burnId: 'burn-' + cuid(), exp: Math.floor(Date.now() / 1000) + 600, reach: { id: reachId } });
    return value;
  }

  it('[RAS1B] an OAuth session lists and reaches the anchored relationships; the child names the client on the patient account', async function () {
    const token = await session();
    const a = await entryOf(token, 'oa-a');
    assert.ok(a != null && a.id === entryA.id, 'the same ids as for the owner');
    const res = await reachAccess(token, { id: a.id, permissions: [{ streamId: 'notes', level: 'read' }] });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const childToken = new URL(res.body.access.apiEndpoint).username;
    const info = await tokenLivesOn(patient, childToken);
    assert.strictEqual(info.clientData.cmc.role, 'reach-child');
    assert.strictEqual(info.clientData.cmc.actor.clientId, clientId, JSON.stringify(info.clientData.cmc.actor));
    assert.strictEqual((await coreRequest.get(patient.eventsPath).set('Authorization', childToken).query({ streams: ['notes'] })).status, 200);
    // the anchor opens no read of the relationship records on the practice account
    const records = await coreRequest.get(practice.eventsPath).set('Authorization', token).query({ streams: [relA.inviteStream] });
    assert.notStrictEqual(records.status, 200, JSON.stringify(records.body));
  });

  it('[RAS7] a session with a launch reach id: the roster shows that entry only, the mint refuses another, an access the session created is held to the same id', async function () {
    const token = await session({ launch: newLaunch(entryA.id) });
    const list = await roster(token);
    assert.strictEqual(list.status, 200, JSON.stringify(list.body));
    assert.deepStrictEqual(list.body.entries.map((e) => e.id), [entryA.id], JSON.stringify(list.body.entries));
    const other = await reachAccess(token, { id: entryB.id });
    assert.strictEqual(other.status, 400, JSON.stringify(other.body));
    assert.deepStrictEqual(other.body.error.data, { id: 'cmc-reach-unavailable' });
    const own = await reachAccess(token, { id: entryA.id });
    assert.strictEqual(own.status, 200, JSON.stringify(own.body));
    const child = await coreRequest.post(practice.accessesPath).set('Authorization', token).send({
      type: 'shared',
      name: 'oa-child-' + cuid().slice(-8),
      permissions: [{ streamId: APP_ROOT, level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }],
    });
    assert.strictEqual(child.status, 201, JSON.stringify(child.body));
    const childList = await roster(child.body.access.token);
    assert.strictEqual(childList.status, 200, JSON.stringify(childList.body));
    assert.deepStrictEqual(childList.body.entries.map((e) => e.id), [entryA.id], JSON.stringify(childList.body.entries));
    const childOther = await reachAccess(child.body.access.token, { id: entryB.id });
    assert.deepStrictEqual(childOther.body.error?.data, { id: 'cmc-reach-unavailable' }, JSON.stringify(childOther.body));
  });

  it('[RSW4D] the owner takes relationshipReach from the registry grant: the children of its sessions are deleted', async function () {
    const token = await session();
    const res = await reachAccess(token, { id: entryB.id });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const childToken = new URL(res.body.access.apiEndpoint).username;
    const grant = await registryGrant();
    const upd = await coreRequest.put(practice.accessesPath + '/' + encodeURIComponent(grant.id)).set('Authorization', practice.token)
      .send({ permissions: grant.permissions.filter((p) => p.feature !== 'relationshipReach') });
    assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
    await pollUntil('child deleted', async () => (await tokenLivesOn(patient2, childToken)) == null);
  });

  it('[RSW2] the registry grant is deleted through the shared deletion the OAuth routes use: the children are deleted through the grants', async function () {
    const token = await session();
    const res = await reachAccess(token, { id: entryA.id });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const childToken = new URL(res.body.access.apiEndpoint).username;
    const grant = await registryGrant();
    const { deleteAccessChain } = require('api-server/src/methods/helpers/accessDeletion.ts');
    const users = await require('business/src/users/index.ts').getUsersRepository();
    const userId = await users.getUserIdForUsername(practice.username);
    const outcome = await deleteAccessChain({ id: userId, username: practice.username }, { id: grant.id.split(':')[0] });
    assert.strictEqual(outcome.deleted, true);
    assert.strictEqual(await tokenLivesOn(practice, token), null, 'the session went with its grant');
    await pollUntil('child deleted', async () => (await tokenLivesOn(patient, childToken)) == null);
  });
});
