/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [RFOA] OAuth registry clients and relationship reach: an offer may hold
 * `relationshipReach: allowed` with `read` entries on the account's app scope
 * streams; for an access under a registry client's consent those entries are
 * anchors and open no read under `:_cmc:`; an app-account client's sessions
 * are unchanged.
 */

/* global initTests, initCore, coreRequest, getNewFixture, cuid */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import * as oauth2 from 'oauth2';
import * as storage from 'oauth2/src/storage.ts';
import * as storages from 'storages';
import { injectTestConfigSnapshot } from 'test-helpers';

const require = createRequire(import.meta.url);

const REDIRECT_URI = 'https://app.reach.test/redirect';
const CONSENT_URL = 'https://auth.test/oauth2-authorize';
const STATE_KEY = 'test-oauth-state-key-' + 'r1E2a3C4h5'.repeat(2);
const AUD = 'https://resource.reach.test/base';
const SCOPE_STREAM = ':_cmc:apps:study';

// Toy grammar: `read/<s>` reads a stream; `reach` asks relationshipReach;
// `anchor/<path>` reads `:_cmc:apps:<path>`. The user may untick entries.
const toyExtension = {
  apiVersion: 1,
  name: 'toy-reach',
  scopeGrammar: {
    parse (scopeString) {
      const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
      const permissions = [];
      for (const t of tokens) {
        if (t === 'reach') { permissions.push({ feature: 'relationshipReach', setting: 'allowed' }); continue; }
        const slash = t.indexOf('/');
        const kind = t.slice(0, slash);
        const rest = t.slice(slash + 1);
        if (kind === 'read') permissions.push({ streamId: rest, level: 'read' });
        else if (kind === 'anchor') permissions.push({ streamId: ':_cmc:apps:' + rest, level: 'read' });
        else return { ok: false, description: 'unknown token ' + t };
      }
      return { ok: true, tokens, offer: { permissions, allowUserChoice: true } };
    },
    // An anchor is echoed only with the feature (the core refuses one alone).
    echo ({ permissions, requestedTokens }) {
      const reach = permissions.some((p) => p.feature === 'relationshipReach' && p.setting === 'allowed');
      return requestedTokens.filter((t) => {
        if (t === 'reach') return reach;
        const [kind, s] = t.split('/');
        if (kind === 'anchor') return reach && permissions.some((p) => p.streamId === ':_cmc:apps:' + s);
        return permissions.some((p) => p.streamId === s);
      });
    },
  },
};

function pkce () {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

function featuresOf (permissions) {
  return permissions.filter((p) => p.feature != null).map((p) => p.feature + ':' + p.setting).sort();
}

describe('[RFOA] OAuth registry clients: relationship reach offers', function () {
  this.timeout(90000);

  let fixtures, restoreConfig, platformDB, clientId;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    restoreConfig = injectTestConfigSnapshot({ oauth: { consentUrl: CONSENT_URL, stateKey: STATE_KEY, audienceBoundSessions: false } });
    oauth2.extension.setExtension(toyExtension);
    platformDB = storages.platformDB;
    clientId = 'Reach.' + cuid().slice(-10);
    await oauth2.persistClient(platformDB, {
      clientId,
      kind: 'registry',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
      tokenEndpointAuthMethod: 'none',
      allowedAudiences: [AUD],
      subjectType: 'public',
      scope: ['read/diary', 'reach', 'anchor/study'],
      allowFeatures: ['relationshipReach', 'accessCreation'],
    });
  });

  after(async function () {
    oauth2.extension._resetForTests();
    if (restoreConfig != null) restoreConfig();
    try { await storage.deleteClient(platformDB, clientId); } catch (_) { /* best-effort */ }
    if (fixtures != null) await fixtures.clean();
  });

  /** A fresh user with a `diary` stream, an app scope stream `:_cmc:apps:study` (and a chats stream below), one event in each. */
  async function newUser ({ withScope = true } = {}) {
    const username = cuid();
    const token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    const streams = [['diary', null]];
    if (withScope) streams.push([SCOPE_STREAM, ':_cmc:apps'], [SCOPE_STREAM + ':s1', SCOPE_STREAM]);
    const events = {};
    for (const [id, parentId] of streams) {
      const s = await coreRequest.post('/' + username + '/streams').set('Authorization', token).send({ id, name: id.replace(/:/g, '-'), parentId });
      assert.equal(s.status, 201, JSON.stringify(s.body));
      const e = await coreRequest.post('/' + username + '/events').set('Authorization', token)
        .send({ streamIds: [id], type: 'note/txt', content: id });
      assert.equal(e.status, 201, JSON.stringify(e.body));
      events[id] = e.body.event.id;
    }
    return { username, token, userId: user.attrs.id, events };
  }

  async function consentAndToken (who, scope, { keep = null } = {}) {
    const { verifier, challenge } = pkce();
    const res = await coreRequest.get('/oauth2/authorize').query({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      state: 'csrf-' + cuid(),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope,
      aud: AUD,
    });
    assert.equal(res.status, 302, res.text);
    const state = new URL(res.headers.location).searchParams.get('state');
    const o = await coreRequest.post('/oauth2/authorize/offer').send({ state, username: who.username, userToken: who.token });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    const shown = o.body.offer.permissions;
    const granted = (keep == null ? shown : shown.filter(keep)).map(({ currentlyGranted: _c, currentLevel: _l, ...p }) => p);
    const a = await coreRequest.post('/oauth2/authorize/accept')
      .send({ state, username: who.username, userToken: who.token, grantedPermissions: granted, shownDigest: o.body.shownDigest });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const code = new URL(a.body.redirectTo).searchParams.get('code');
    const t = await coreRequest.post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT_URI,
    });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    return t.body;
  }

  async function accesses (who) {
    const res = await coreRequest.get('/' + who.username + '/accesses').set('Authorization', who.token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.accesses;
  }

  async function grantOf (who) {
    return (await accesses(who)).find((a) => a.name === 'oauth-grant:' + clientId) ?? null;
  }

  async function byToken (who, token) {
    return (await accesses(who)).find((a) => a.token === token) ?? null;
  }

  function readStream (who, token, streamId) {
    return coreRequest.get('/' + who.username + '/events').query({ streams: JSON.stringify([streamId]) }).set('Authorization', token);
  }

  it('[RFO6] consent with the pair: the grant and its session hold both entries; the app root exists', async () => {
    const who = await newUser({ withScope: false });
    const t = await consentAndToken(who, 'read/diary reach anchor/study');
    const grant = await grantOf(who);
    assert.ok(featuresOf(grant.permissions).includes('relationshipReach:allowed'), JSON.stringify(grant.permissions));
    assert.ok(grant.permissions.some((p) => p.streamId === SCOPE_STREAM && p.level === 'read'), JSON.stringify(grant.permissions));
    const session = await byToken(who, t.access_token);
    assert.ok(featuresOf(session.permissions).includes('relationshipReach:allowed'), JSON.stringify(session.permissions));
    assert.ok(session.permissions.some((p) => p.streamId === SCOPE_STREAM), JSON.stringify(session.permissions));
    const streams = await coreRequest.get('/' + who.username + '/streams').query({ parentId: ':_cmc:apps' }).set('Authorization', who.token);
    assert.equal(streams.status, 200, JSON.stringify(streams.body));
    assert.ok(streams.body.streams.some((s) => s.id === SCOPE_STREAM), JSON.stringify(streams.body.streams.map((s) => s.id)));
  });

  it('[RFO7] composed consent: a declined feature is not on the grant; an accepted one is kept on a re-consent', async () => {
    const who = await newUser();
    await consentAndToken(who, 'read/diary reach anchor/study', { keep: (p) => p.feature !== 'relationshipReach' });
    let grant = await grantOf(who);
    assert.ok(!featuresOf(grant.permissions).includes('relationshipReach:allowed'), JSON.stringify(grant.permissions));
    await consentAndToken(who, 'read/diary reach anchor/study');
    grant = await grantOf(who);
    assert.ok(featuresOf(grant.permissions).includes('relationshipReach:allowed'), JSON.stringify(grant.permissions));
    // asked again and accepted: kept
    await consentAndToken(who, 'read/diary reach anchor/study');
    grant = await grantOf(who);
    assert.ok(featuresOf(grant.permissions).includes('relationshipReach:allowed'), 'kept: ' + JSON.stringify(grant.permissions));
    // declined at a later consent: withdrawn
    const declined = await consentAndToken(who, 'read/diary reach anchor/study', { keep: (p) => p.feature !== 'relationshipReach' });
    grant = await grantOf(who);
    assert.ok(!featuresOf(grant.permissions).includes('relationshipReach:allowed'), JSON.stringify(grant.permissions));
    // the feature declined, the anchor kept: the session still reads nothing under :_cmc:
    const session = await byToken(who, declined.access_token);
    assert.ok(!featuresOf(session.permissions).includes('relationshipReach:allowed'), JSON.stringify(session.permissions));
    assert.equal(session.clientData?.oauth?.lineage, 'registry');
    for (const id of [SCOPE_STREAM, SCOPE_STREAM + ':s1', ':_cmc:']) {
      const r = await readStream(who, declined.access_token, id);
      assert.equal(r.status, 403, id + ' ' + JSON.stringify(r.body));
    }
    const streams = await coreRequest.get('/' + who.username + '/streams').set('Authorization', declined.access_token);
    assert.ok(!JSON.stringify(streams.body.streams).includes(':_cmc'), JSON.stringify(streams.body.streams));
  });

  it('[RFO8] the session reads nothing under :_cmc: (the scope stream, below it, the listing, a single event): answered as an unknown stream there', async () => {
    const who = await newUser();
    const t = await consentAndToken(who, 'read/diary reach anchor/study');
    assert.equal((await readStream(who, t.access_token, 'diary')).status, 200);
    const missing = await readStream(who, t.access_token, SCOPE_STREAM + ':never-created');
    assert.equal(missing.status, 403, JSON.stringify(missing.body));
    for (const id of [SCOPE_STREAM, SCOPE_STREAM + ':s1', ':local:' + SCOPE_STREAM, SCOPE_STREAM + ':s1:chats', SCOPE_STREAM + ':collectors:x', ':_cmc:']) {
      const r = await readStream(who, t.access_token, id);
      assert.equal(r.status, missing.status, id + ' ' + JSON.stringify(r.body));
      assert.deepEqual(r.body.error, { ...missing.body.error, message: r.body.error.message }, id);
    }
    // the whole-account read leaves the namespace out
    const all = await coreRequest.get('/' + who.username + '/events').set('Authorization', t.access_token);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.ok(all.body.events.every((e) => e.streamIds.every((s) => !s.startsWith(':_cmc'))), JSON.stringify(all.body.events.map((e) => e.streamIds)));
    const streams = await coreRequest.get('/' + who.username + '/streams').set('Authorization', t.access_token);
    assert.equal(streams.status, 200, JSON.stringify(streams.body));
    assert.ok(!JSON.stringify(streams.body.streams).includes(':_cmc'), JSON.stringify(streams.body.streams));
    const one = await coreRequest.get('/' + who.username + '/events/' + who.events[SCOPE_STREAM]).set('Authorization', t.access_token);
    // refused as an event of a stream the access may not read (no content)
    assert.equal(one.status, 403, JSON.stringify(one.body));
    assert.equal(one.body.event, undefined);
    // no write either
    const write = await coreRequest.post('/' + who.username + '/events').set('Authorization', t.access_token)
      .send({ streamIds: [SCOPE_STREAM], type: 'note/txt', content: 'x' });
    assert.equal(write.status, 403, JSON.stringify(write.body));
  });

  it('[RFO9] an access the session creates holds no reach unless asked, and reads nothing under :_cmc:', async () => {
    const who = await newUser();
    const t = await consentAndToken(who, 'read/diary reach anchor/study');
    const plain = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', t.access_token)
      .send({ type: 'shared', name: 'child-' + cuid().slice(-8), permissions: [{ streamId: 'diary', level: 'read' }] });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    assert.ok(!featuresOf(plain.body.access.permissions).includes('relationshipReach:allowed'));
    const asked = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', t.access_token)
      .send({
        type: 'shared',
        name: 'child-' + cuid().slice(-8),
        permissions: [{ streamId: SCOPE_STREAM, level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }],
      });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    assert.ok(featuresOf(asked.body.access.permissions).includes('relationshipReach:allowed'));
    const r = await readStream(who, asked.body.access.token, SCOPE_STREAM);
    assert.equal(r.status, 403, JSON.stringify(r.body));
    // the anchor without the feature: still nothing under :_cmc:, and the row carries the lineage
    const anchorOnly = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', t.access_token)
      .send({ type: 'shared', name: 'child-' + cuid().slice(-8), permissions: [{ streamId: SCOPE_STREAM, level: 'read' }] });
    assert.equal(anchorOnly.status, 201, JSON.stringify(anchorOnly.body));
    assert.ok(!featuresOf(anchorOnly.body.access.permissions).includes('relationshipReach:allowed'));
    const r2 = await readStream(who, anchorOnly.body.access.token, SCOPE_STREAM);
    assert.equal(r2.status, 403, JSON.stringify(r2.body));
    const stored = await byToken(who, anchorOnly.body.access.token);
    assert.equal(stored.clientData?.oauth?.lineage, 'registry', JSON.stringify(stored.clientData));
  });

  it('[RFO10] the owner takes the feature from the grant: the live session loses it, and it and its child still read and write nothing under :_cmc:', async () => {
    const who = await newUser();
    const t = await consentAndToken(who, 'read/diary reach anchor/study');
    const child = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', t.access_token)
      .send({ type: 'shared', name: 'child-' + cuid().slice(-8), permissions: [{ streamId: SCOPE_STREAM, level: 'read' }] });
    assert.equal(child.status, 201, JSON.stringify(child.body));
    const grant = await grantOf(who);
    assert.equal(grant.clientData?.oauth?.lineage, 'registry');
    const upd = await coreRequest.put('/' + who.username + '/accesses/' + encodeURIComponent(grant.id)).set('Authorization', who.token)
      .send({ permissions: grant.permissions.filter((p) => p.feature !== 'relationshipReach') });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    const session = await byToken(who, t.access_token);
    assert.ok(session != null, 'the session is still live');
    assert.ok(!featuresOf(session.permissions).includes('relationshipReach:allowed'), JSON.stringify(session.permissions));
    // the reconcile kept the stamp
    assert.equal(session.clientData?.oauth?.lineage, 'registry');
    assert.equal((await grantOf(who)).clientData?.oauth?.lineage, 'registry');
    for (const token of [t.access_token, child.body.access.token]) {
      const r = await readStream(who, token, SCOPE_STREAM);
      assert.equal(r.status, 403, JSON.stringify(r.body));
    }
    const write = await coreRequest.post('/' + who.username + '/events').set('Authorization', t.access_token)
      .send({ streamIds: [SCOPE_STREAM], type: 'note/txt', content: 'x' });
    assert.equal(write.status, 403, JSON.stringify(write.body));
    const storedChild = await byToken(who, child.body.access.token);
    if (storedChild != null) assert.equal(storedChild.clientData?.oauth?.lineage, 'registry');
  });

  it('[RFO11] an ordinary app access with a permission on an app scope stream reads it as today', async () => {
    const who = await newUser();
    const app = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', who.token)
      .send({ type: 'app', name: 'scope-reader', permissions: [{ streamId: SCOPE_STREAM, level: 'read' }] });
    assert.equal(app.status, 201, JSON.stringify(app.body));
    const r = await readStream(who, app.body.access.token, SCOPE_STREAM);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.events.some((e) => e.id === who.events[SCOPE_STREAM]));
  });

  // --- the lineage stamp ---

  function sessionsGlue () {
    const { createSessions } = require('api-server/src/routes/oauth2/sessions.ts');
    return createSessions({ config: { get: () => undefined }, storageLayer: storageLayerRef, logger: { warn: () => {}, debug: () => {}, info: () => {} } });
  }

  let storageLayerRef;
  async function rowOf (who, id) {
    storageLayerRef ??= await require('storage').getStorageLayer();
    return await new Promise((resolve, reject) => storageLayerRef.accesses.findOne({ id: who.userId, username: who.username }, { id }, null,
      (err, row) => (err != null ? reject(err) : resolve(row))));
  }

  async function insertRow (who, row) {
    storageLayerRef ??= await require('storage').getStorageLayer();
    const now = Date.now() / 1000;
    const token = cuid();
    await new Promise((resolve, reject) => storageLayerRef.accesses.insertOne({ id: who.userId, username: who.username },
      { type: 'app', name: 'rfo-row-' + cuid().slice(-8), deviceName: 'rfo-' + cuid(), token, created: now, createdBy: 'system', modified: now, modifiedBy: 'system', ...row },
      (err, created) => (err != null ? reject(err) : resolve(created))));
    return token;
  }

  it('[RFO14] an app-account (cmc offer) session holding an app scope stream lists it, reads it and writes it as before; so does an access it creates; rows carry lineage cmc', async () => {
    const { buildFetchShim } = require('./cmc-fetch-shim.cjs');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    const appUsername = 'app' + cuid().slice(-12);
    const appToken = cuid();
    const cmcClientId = 'app-rfo14-' + cuid().slice(-8);
    try {
      const who = await newUser();
      const appUser = await fixtures.user(appUsername);
      await appUser.access({ token: appToken, type: 'personal' });
      await appUser.session(appToken);
      const s = await coreRequest.post('/' + appUsername + '/streams').set('Authorization', appToken)
        .send({ id: ':_cmc:apps:rfo14', parentId: ':_cmc:apps', name: 'rfo14 offers' });
      assert.equal(s.status, 201, JSON.stringify(s.body));
      const permissions = [{ streamId: 'diary', level: 'read' }, { streamId: SCOPE_STREAM, level: 'contribute' }];
      const offer = await coreRequest.post('/' + appUsername + '/events').set('Authorization', appToken).send({
        streamIds: [':_cmc:apps:rfo14'],
        type: 'consent/request-cmc',
        content: {
          to: null,
          capabilityRequested: true,
          capability: { mode: 'open-link' },
          request: { title: { en: 'rfo14' }, description: { en: 'rfo14' }, consent: { en: 'rfo14' }, permissions },
          requesterMeta: { displayName: 'RFO14 App', appId: 'rfo14' },
        },
      });
      assert.equal(offer.status, 201, JSON.stringify(offer.body));
      await storage.setClient(platformDB, {
        clientId: cmcClientId,
        redirectUris: [REDIRECT_URI],
        scope: ['cmc:rfo14'],
        cmcOffers: { rfo14: { capabilityUrl: offer.body.event.content.capabilityUrl } },
        grantTypes: ['authorization_code'],
        clientName: 'RFO14 App',
        updatedAt: Date.now(),
      });
      const { verifier, challenge } = pkce();
      const res = await coreRequest.get('/oauth2/authorize').query({
        client_id: cmcClientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        state: 'csrf-' + cuid(),
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'cmc:rfo14',
      });
      assert.equal(res.status, 302, res.text);
      const state = new URL(res.headers.location).searchParams.get('state');
      const a = await coreRequest.post('/oauth2/authorize/accept')
        .send({ state, username: who.username, userToken: who.token, grantedPermissions: permissions });
      assert.equal(a.status, 200, JSON.stringify(a.body));
      const code = new URL(a.body.redirectTo).searchParams.get('code');
      const t = await coreRequest.post('/oauth2/token').type('form').send({
        grant_type: 'authorization_code', code, code_verifier: verifier, client_id: cmcClientId, redirect_uri: REDIRECT_URI,
      });
      assert.equal(t.status, 200, JSON.stringify(t.body));
      const token = t.body.access_token;
      const session = await byToken(who, token);
      assert.equal(session.clientData?.oauth?.lineage, 'cmc', JSON.stringify(session.clientData));
      // lists, reads, writes
      const streams = await coreRequest.get('/' + who.username + '/streams').set('Authorization', token);
      assert.equal(streams.status, 200, JSON.stringify(streams.body));
      assert.ok(JSON.stringify(streams.body.streams).includes(SCOPE_STREAM), JSON.stringify(streams.body.streams));
      const r = await readStream(who, token, SCOPE_STREAM);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.events.some((e) => e.id === who.events[SCOPE_STREAM]));
      const w = await coreRequest.post('/' + who.username + '/events').set('Authorization', token)
        .send({ streamIds: [SCOPE_STREAM], type: 'note/txt', content: 'from the app' });
      assert.equal(w.status, 201, JSON.stringify(w.body));
      // an access it creates
      const child = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', token)
        .send({ type: 'shared', name: 'rfo14-child-' + cuid().slice(-8), permissions: [{ streamId: SCOPE_STREAM, level: 'read' }] });
      assert.equal(child.status, 201, JSON.stringify(child.body));
      const rc = await readStream(who, child.body.access.token, SCOPE_STREAM);
      assert.equal(rc.status, 200, JSON.stringify(rc.body));
      assert.equal((await byToken(who, child.body.access.token)).clientData?.oauth?.lineage, 'cmc');
    } finally {
      globalThis.fetch = originalFetch;
      try { await storage.deleteClient(platformDB, cmcClientId); } catch (_) { /* best-effort */ }
    }
  });

  it('[RFO15] rows written before the stamp: under a cmc grant they read as before; with the feature they are anchored', async () => {
    const who = await newUser();
    const shared = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', who.token)
      .send({ type: 'shared', name: 'rfo15-' + cuid().slice(-8), permissions: [{ streamId: 'diary', level: 'read' }] });
    assert.equal(shared.status, 201, JSON.stringify(shared.body));
    const oauth = { dataGrantId: shared.body.access.id, chain: [{ streamId: SCOPE_STREAM, level: 'read' }] };
    const plain = await insertRow(who, { permissions: [{ streamId: SCOPE_STREAM, level: 'read' }], clientData: { oauth } });
    const r = await readStream(who, plain, SCOPE_STREAM);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const holder = await insertRow(who, {
      permissions: [{ streamId: SCOPE_STREAM, level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }],
      clientData: { oauth },
    });
    const r2 = await readStream(who, holder, SCOPE_STREAM);
    assert.equal(r2.status, 403, JSON.stringify(r2.body));
  });

  it('[RFO16] every mint path stores the stamp', async () => {
    const who = await newUser();
    storageLayerRef ??= await require('storage').getStorageLayer();
    const sessions = sessionsGlue();
    // code exchange (and the grant)
    const t = await consentAndToken(who, 'read/diary reach anchor/study');
    const session = await byToken(who, t.access_token);
    assert.equal(session.clientData.oauth.lineage, 'registry');
    const grant = await grantOf(who);
    assert.equal(grant.clientData.oauth.lineage, 'registry');
    // refresh (the refresh grant's mint, with the chain the refresh row holds)
    const refreshed = await sessions.mintRefreshedAccess({
      userId: who.userId,
      username: who.username,
      clientId,
      scope: [],
      expiresAt: Date.now() + 60_000,
      dataGrantAccessId: grant.id,
      permissions: session.clientData.oauth.chain,
    });
    assert.equal((await rowOf(who, refreshed.accessId)).clientData.oauth.lineage, 'registry');
    // token exchange from a stamped subject
    const derived = await sessions.issueDerivedSession({
      userId: who.userId,
      username: who.username,
      clientId: 'rs-' + cuid().slice(-8),
      subjectAccessId: session.id,
      subjectClientId: clientId,
      expiresAt: Date.now() + 60_000,
      notBefore: null,
    });
    assert.equal((await rowOf(who, derived.accessId)).clientData.oauth.lineage, 'registry');
    // token exchange from an unstamped subject (the stamp removed storage-direct): from its grant
    const subjectRow = await rowOf(who, session.id);
    const { lineage: _l, ...unstamped } = subjectRow.clientData.oauth;
    await new Promise((resolve, reject) => storageLayerRef.accesses.updateOne({ id: who.userId, username: who.username }, { id: session.id },
      { clientData: { ...subjectRow.clientData, oauth: unstamped }, modified: Date.now() / 1000 }, (err) => (err != null ? reject(err) : resolve())));
    assert.equal((await rowOf(who, session.id)).clientData.oauth.lineage, undefined);
    const derived2 = await sessions.issueDerivedSession({
      userId: who.userId,
      username: who.username,
      clientId: 'rs-' + cuid().slice(-8),
      subjectAccessId: session.id,
      subjectClientId: clientId,
      expiresAt: Date.now() + 60_000,
      notBefore: null,
    });
    assert.equal((await rowOf(who, derived2.accessId)).clientData.oauth.lineage, 'registry');
    // bound client_credentials
    const bound = await sessions.readBoundGrant({ userId: who.userId, username: who.username, clientId });
    assert.ok(bound != null);
    const chain = [{ streamId: 'diary', level: 'read' }];
    const cc = await sessions.issueBoundSession({
      userId: who.userId,
      username: who.username,
      clientId,
      grantId: bound.grantId,
      grantVersion: bound.version,
      audience: AUD,
      grammarTokens: ['read/diary'],
      chain,
      permissions: chain,
      expiresAt: Date.now() + 60_000,
      notBefore: null,
      reuseMinMs: 0,
      maxSessions: 16,
    });
    assert.equal((await rowOf(who, cc.accessId)).clientData.oauth.lineage, 'registry');
    // access exchange: of a registry session's child, and of an ordinary shared access
    const child = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', t.access_token)
      .send({ type: 'shared', name: 'rfo16-' + cuid().slice(-8), permissions: [{ streamId: 'diary', level: 'read' }] });
    assert.equal(child.status, 201, JSON.stringify(child.body));
    const ordinary = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', who.token)
      .send({ type: 'shared', name: 'rfo16-' + cuid().slice(-8), permissions: [{ streamId: 'diary', level: 'read' }] });
    assert.equal(ordinary.status, 201, JSON.stringify(ordinary.body));
    for (const [access, expected] of [[child.body.access, 'registry'], [ordinary.body.access, 'access']]) {
      const subject = await sessions.readSubjectAccess({ userId: who.userId, token: access.token, name: who.username, isCanonical: true });
      assert.ok(subject != null, 'subject read');
      const ex = await sessions.issueAccessSession({
        userId: who.userId,
        username: who.username,
        clientId: 'rs-' + cuid().slice(-8),
        subjectAccessId: subject.accessId,
        subjectVersion: subject.version,
        audience: AUD,
        grammarTokens: ['read/diary'],
        permissions: chain,
        expiresAt: Date.now() + 60_000,
        notBefore: null,
        maxSessions: 4,
      });
      assert.equal((await rowOf(who, ex.accessId)).clientData.oauth.lineage, expected, access.name);
    }
  });

  it('[RFO17] mintAccessDirect of a session of a grant without a lineage throws', async () => {
    const who = await newUser({ withScope: false });
    storageLayerRef ??= await require('storage').getStorageLayer();
    const sessions = sessionsGlue();
    const base = { userId: who.userId, username: who.username, clientId, permissions: [{ streamId: 'diary', level: 'read' }], expiresAt: Date.now() + 60_000, dataGrantAccessId: 'g-' + cuid(), chainPermissions: [{ streamId: 'diary', level: 'read' }] };
    await assert.rejects(sessions.mintAccessDirect(base), /lineage/);
    await assert.rejects(sessions.mintAccessDirect({ ...base, lineage: 'other' }), /lineage/);
    assert.throws(() => sessions.sessionClientData('g-1', [], undefined), /lineage/);
  });

  it('[RFO18] clientData.oauth.lineage is refused in accesses.create and accesses.update', async () => {
    const who = await newUser({ withScope: false });
    const c = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', who.token)
      .send({ type: 'shared', name: 'rfo18-' + cuid().slice(-8), permissions: [{ streamId: 'diary', level: 'read' }], clientData: { oauth: { lineage: 'cmc' } } });
    assert.equal(c.status, 403, JSON.stringify(c.body));
    const t = await consentAndToken(who, 'read/diary');
    const session = await byToken(who, t.access_token);
    for (const lineage of ['cmc', 'access', undefined]) {
      const { lineage: _l, ...rest } = session.clientData.oauth;
      const oauth = lineage === undefined ? rest : { ...rest, lineage };
      const u = await coreRequest.put('/' + who.username + '/accesses/' + encodeURIComponent(session.id)).set('Authorization', who.token)
        .send({ clientData: { ...session.clientData, oauth } });
      assert.equal(u.status, 403, String(lineage) + ' ' + JSON.stringify(u.body));
    }
    assert.equal((await byToken(who, t.access_token)).clientData.oauth.lineage, 'registry');
  });
});
