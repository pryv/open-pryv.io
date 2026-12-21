/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [RFOA] OAuth registry clients and relationship reach: an offer may hold
 * `relationshipReach: allowed` with `read` entries on the account's app scope
 * streams; for an access of OAuth lineage those entries are anchors and open
 * no read under `:_cmc:`.
 */

/* global initTests, initCore, coreRequest, getNewFixture, cuid */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as oauth2 from 'oauth2';
import * as storage from 'oauth2/src/storage.ts';
import * as storages from 'storages';
import { injectTestConfigSnapshot } from 'test-helpers';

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
    await consentAndToken(who, 'read/diary reach anchor/study', { keep: (p) => p.feature !== 'relationshipReach' });
    grant = await grantOf(who);
    assert.ok(!featuresOf(grant.permissions).includes('relationshipReach:allowed'), JSON.stringify(grant.permissions));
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
  });

  it('[RFO10] the owner takes the feature from the grant: the live session loses it', async () => {
    const who = await newUser();
    const t = await consentAndToken(who, 'read/diary reach anchor/study');
    const grant = await grantOf(who);
    const upd = await coreRequest.put('/' + who.username + '/accesses/' + encodeURIComponent(grant.id)).set('Authorization', who.token)
      .send({ permissions: grant.permissions.filter((p) => p.feature !== 'relationshipReach') });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    const session = await byToken(who, t.access_token);
    assert.ok(session != null, 'the session is still live');
    assert.ok(!featuresOf(session.permissions).includes('relationshipReach:allowed'), JSON.stringify(session.permissions));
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
});
