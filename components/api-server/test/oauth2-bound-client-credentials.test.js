/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [CCG] client_credentials of a registry client bound to one account, end to
 * end: the first consent binds the client, another account is refused at
 * /offer and /accept; with its key and no user present the client then gets a
 * session of at most five minutes under that account's grant, issued for its
 * one resource server (refused at the data API, introspected and exchanged by
 * that resource server), reused per scope, bounded per grant, and following
 * every change of the grant.
 */

/* global initTests, initCore, coreRequest, getNewFixture, cuid */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as oauth2 from 'oauth2';
import * as storage from 'oauth2/src/storage.ts';
import { mintSecret } from 'oauth2/src/clientSecret.ts';
import { tokenEndpointAudiences } from 'oauth2/src/issuer.ts';
import * as storages from 'storages';
import { injectTestConfigSnapshot } from 'test-helpers';
import { getConfigUnsafe } from '@pryv/boiler';
import auditModule from 'audit';
import cache from 'cache';
import { createRequire } from 'node:module';
import { hasLiveRegistryGrant } from '../src/methods/helpers/oauthGrantPurge.ts';

const require = createRequire(import.meta.url);
const cli = require('../../../bin/oauth-client.js');

const REDIRECT_URI = 'https://app.bound.test/redirect';
const CONSENT_URL = 'https://auth.test/oauth2-authorize';
const STATE_KEY = 'test-oauth-state-key-' + 'a1B2c3D4e5'.repeat(2);
const RS_AUD = 'https://rs.bound.test/rs';
const OAUTH = { consentUrl: CONSENT_URL, stateKey: STATE_KEY };
const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const MANY = Array.from({ length: 17 }, (_, i) => 's' + (i + 1));

// Toy grammar: `read/<s>` gives one stream `read`; the echo names the streams
// held at `read` (all of them when nothing was asked).
const toyExtension = {
  apiVersion: 1,
  name: 'toy-bound',
  scopeGrammar: {
    parse (scopeString) {
      const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
      const permissions = [];
      for (const t of tokens) {
        if (!t.startsWith('read/')) return { ok: false, description: 'unknown token ' + t };
        permissions.push({ streamId: t.slice('read/'.length), level: 'read' });
      }
      return { ok: true, tokens, offer: { permissions, allowUserChoice: true } };
    },
    echo ({ permissions, requestedTokens }) {
      const held = permissions.filter((p) => typeof p.streamId === 'string' && p.level === 'read').map((p) => 'read/' + p.streamId);
      return requestedTokens.length === 0 ? held : requestedTokens.filter((t) => held.includes(t));
    },
  },
};

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function pkce () {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

describe('[CCG] OAuth client_credentials of a client bound to one account, end to end', function () {
  this.timeout(120000);

  let fixtures, restoreConfig, platformDB, key, rsId, rsSecret;
  const clientIds = [];

  async function registerBound (extra = {}) {
    const clientId = 'Bnd.' + cuid().slice(-10);
    await oauth2.persistClient(platformDB, {
      clientId,
      kind: 'registry',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'client_credentials'],
      tokenEndpointAuthMethod: 'private_key_jwt',
      jwks: { keys: [key.publicJwk] },
      allowedAudiences: [RS_AUD],
      subjectType: 'public',
      scope: ['read/a', 'read/b', ...MANY.map((s) => 'read/' + s)],
      accountBinding: true,
      ...extra,
    });
    clientIds.push(clientId);
    return clientId;
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    restoreConfig = injectTestConfigSnapshot({ oauth: OAUTH });
    oauth2.extension.setExtension(toyExtension);
    platformDB = storages.platformDB;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pub = publicKey.export({ format: 'jwk' });
    key = { privateKey, publicJwk: { kty: 'EC', crv: pub.crv, x: pub.x, y: pub.y } };
    rsSecret = await mintSecret();
    rsId = 'BndRs.' + cuid().slice(-10);
    await oauth2.persistClient(platformDB, {
      clientId: rsId,
      kind: 'registry',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code'],
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: rsSecret.hash,
      allowedAudiences: [RS_AUD],
      subjectType: 'public',
      scope: ['read/a'],
      canExchange: true,
      canIntrospect: true,
    });
    clientIds.push(rsId);
  });

  after(async function () {
    oauth2.extension._resetForTests();
    if (restoreConfig != null) restoreConfig();
    for (const id of clientIds) {
      try { await storage.deleteClientBinding(platformDB, id); } catch (_) { /* best-effort */ }
      try { await storage.deleteClient(platformDB, id); } catch (_) { /* best-effort */ }
    }
    if (fixtures != null) await fixtures.clean();
  });

  async function newUser (streams = ['a', 'b']) {
    const username = cuid();
    const token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    for (const id of streams) {
      const s = await coreRequest.post('/' + username + '/streams').set('Authorization', token).send({ id, name: id });
      assert.equal(s.status, 201, JSON.stringify(s.body));
    }
    return { username, token, userId: user.attrs.id };
  }

  /** /authorize then the signed-in /offer: the state and the answer. */
  async function offerFor (who, cid, scope) {
    const { challenge, verifier } = pkce();
    const res = await coreRequest.get('/oauth2/authorize').query({
      client_id: cid,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      state: 'csrf-' + cuid(),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope,
      aud: RS_AUD,
    });
    assert.equal(res.status, 302, res.text);
    const state = new URL(res.headers.location).searchParams.get('state');
    const offer = await coreRequest.post('/oauth2/authorize/offer').send({ state, username: who.username, userToken: who.token });
    return { state, offer, verifier };
  }

  /** What the operator's `bind` writes: the account the client serves. */
  async function bind (who, cid) {
    return await storage.bindClientIfAbsent(platformDB, cid, { userId: who.userId, coreId: String(getConfigUnsafe(true).get('core:id') ?? 'single'), boundAt: Date.now() });
  }

  /**
   * Consent to every offered entry; the /accept answer (with the PKCE
   * verifier). A client no account is bound to is first bound to `who`, as
   * the operator does before a consent (`bindFirst: false` leaves it unbound).
   */
  async function consent (who, cid, scope = 'read/a read/b', { bindFirst = true } = {}) {
    if (bindFirst && await storage.getClientBinding(platformDB, cid) == null) await bind(who, cid);
    const { state, offer, verifier } = await offerFor(who, cid, scope);
    assert.equal(offer.status, 200, JSON.stringify(offer.body));
    const granted = offer.body.offer.permissions.map(({ currentlyGranted: _c, currentLevel: _l, ...p }) => p);
    const res = await coreRequest.post('/oauth2/authorize/accept')
      .send({ state, username: who.username, userToken: who.token, grantedPermissions: granted, shownDigest: offer.body.shownDigest });
    res.verifier = verifier;
    return res;
  }

  /** The code of an /accept answer exchanged at the token endpoint. */
  function exchangeCode (cid, accepted) {
    const code = new URL(accepted.body.redirectTo).searchParams.get('code');
    return coreRequest.post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: accepted.verifier,
      redirect_uri: REDIRECT_URI,
      client_id: cid,
      client_assertion: assertionFor(cid),
      client_assertion_type: ASSERTION_TYPE,
    });
  }

  function refresh (cid, refreshToken) {
    return coreRequest.post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token', refresh_token: refreshToken, client_id: cid, client_assertion: assertionFor(cid), client_assertion_type: ASSERTION_TYPE,
    });
  }

  function assertionFor (cid, header = {}) {
    const now = Math.floor(Date.now() / 1000);
    const [tokenEndpoint] = tokenEndpointAudiences(getConfigUnsafe(true)).slice(-1);
    const h = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', ...header }));
    const p = b64url(JSON.stringify({ iss: cid, sub: cid, aud: tokenEndpoint, jti: crypto.randomUUID(), iat: now, exp: now + 120 }));
    const sig = crypto.sign('sha256', Buffer.from(h + '.' + p), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
    return h + '.' + p + '.' + b64url(sig);
  }

  function ccToken (cid, body = {}) {
    return coreRequest.post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials', client_id: cid, client_assertion: assertionFor(cid), client_assertion_type: ASSERTION_TYPE, ...body,
    });
  }

  async function issued (cid, body = {}) {
    const res = await ccToken(cid, body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  function rsAuth () {
    return 'Basic ' + Buffer.from(rsId + ':' + rsSecret.plaintext).toString('base64');
  }

  function exchange (subjectToken) {
    return coreRequest.post('/oauth2/token').type('form').set('Authorization', rsAuth())
      .send({ grant_type: TOKEN_EXCHANGE, subject_token: subjectToken, subject_token_type: ACCESS_TOKEN_TYPE });
  }

  function introspect (token) {
    return coreRequest.post('/oauth2/introspect').type('form').set('Authorization', rsAuth()).send({ token });
  }

  async function accesses (who, query = {}) {
    const res = await coreRequest.get('/' + who.username + '/accesses').query(query).set('Authorization', who.token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.accesses;
  }

  async function rowOf (who, token) {
    return (await accesses(who)).find((a) => a.token === token) ?? null;
  }

  /** Bring a row's expiry to `seconds` from now, storage-direct (as time passing would). */
  async function shorten (who, token, seconds) {
    const row = await rowOf(who, token);
    const repo = storages.storageLayer.accesses;
    await new Promise((resolve, reject) => repo.updateOne({ id: who.userId, username: who.username }, { id: row.id },
      { expires: Math.floor(Date.now() / 1000) + seconds, modified: Date.now() / 1000 }, (err) => (err != null ? reject(err) : resolve())));
    cache.unsetUserData(who.userId);
    return row;
  }

  async function grantOf (who, cid) {
    return (await accesses(who)).find((a) => a.name === 'oauth-grant:' + cid) ?? null;
  }

  function streamsOf (row) {
    return (row.permissions ?? []).filter((p) => typeof p.streamId === 'string').map((p) => p.streamId + ':' + p.level).sort();
  }

  function readStream (who, token, streamId) {
    return coreRequest.get('/' + who.username + '/events').query({ streams: JSON.stringify([streamId]) }).set('Authorization', token);
  }

  async function auditRows (body) {
    const original = auditModule.eventForUser;
    const rows = [];
    auditModule.eventForUser = async function (userId, row, event) {
      if (String(event).startsWith('oauth.')) rows.push({ event, userId, record: row.content.record });
      return await original.apply(this, arguments);
    };
    try {
      await body();
    } finally {
      auditModule.eventForUser = original;
    }
    return rows;
  }

  it('[ABND1] no account bound: every consent is refused client-not-bound at /offer and /accept, no binding is written, the attempt is audited', async () => {
    const cid = await registerBound();
    const alice = await newUser();
    let offer, accepted;
    const rows = await auditRows(async () => {
      const o = await offerFor(alice, cid, 'read/a read/b');
      offer = o.offer;
      accepted = await coreRequest.post('/oauth2/authorize/accept')
        .send({ state: o.state, username: alice.username, userToken: alice.token, grantedPermissions: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }] });
    });
    assert.deepEqual([offer.status, offer.body.error, offer.body.reason], [403, 'access_denied', 'client-not-bound'], JSON.stringify(offer.body));
    assert.deepEqual([accepted.status, accepted.body.error, accepted.body.reason], [403, 'access_denied', 'client-not-bound'], JSON.stringify(accepted.body));
    assert.equal(await storage.getClientBinding(platformDB, cid), null, 'a consent writes no binding');
    assert.equal(await grantOf(alice, cid), null);
    const refused = rows.filter((r) => r.event === 'oauth.consent.refused');
    assert.equal(refused.length, 2);
    for (const r of refused) {
      assert.equal(r.record.reason, 'client-not-bound');
      assert.equal(r.record.attemptedBy, alice.userId);
    }
  });

  it('[CCG1] the account the operator bound consents; another account is refused at /offer and /accept, nothing written for it', async () => {
    const cid = await registerBound();
    const alice = await newUser();
    const bob = await newUser();
    assert.equal(await storage.getClientBinding(platformDB, cid), null);
    const first = await consent(alice, cid);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const binding = await storage.getClientBinding(platformDB, cid);
    assert.equal(binding.userId, alice.userId);
    let offer, accepted;
    const rows = await auditRows(async () => {
      const o = await offerFor(bob, cid, 'read/a read/b');
      offer = o.offer;
      // /accept straight away (a consent UI that skipped /offer).
      accepted = await coreRequest.post('/oauth2/authorize/accept')
        .send({ state: o.state, username: bob.username, userToken: bob.token, grantedPermissions: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }] });
    });
    assert.deepEqual([offer.status, offer.body.error, offer.body.reason], [403, 'access_denied', 'client-bound-elsewhere']);
    assert.deepEqual([accepted.status, accepted.body.error, accepted.body.reason], [403, 'access_denied', 'client-bound-elsewhere']);
    assert.equal(await grantOf(bob, cid), null);
    assert.equal((await accesses(bob)).filter((a) => String(a.name).endsWith(cid)).length, 0);
    assert.deepEqual(await storage.getClientBinding(platformDB, cid), binding);
    const refused = rows.filter((r) => r.event === 'oauth.consent.refused');
    assert.equal(refused.length, 2);
    for (const r of refused) {
      assert.equal(r.record.reason, 'client-bound-elsewhere');
      assert.equal(r.record.attemptedBy, bob.userId);
    }
    // The bound account consents again: allowed, the binding unchanged.
    assert.equal((await consent(alice, cid, 'read/a')).status, 200);
    assert.deepEqual(await storage.getClientBinding(platformDB, cid), binding);
  });

  it('[CCG2] the token: exactly the grant\'s permissions, five minutes at most, no apiEndpoint, refresh token nor id_token', async () => {
    const cid = await registerBound();
    const who = await newUser();
    assert.equal((await consent(who, cid)).status, 200);
    const t = await issued(cid);
    assert.equal(t.token_type, 'Bearer');
    assert.ok(Number.isInteger(t.expires_in) && t.expires_in > 0 && t.expires_in <= 300, String(t.expires_in));
    for (const k of ['apiEndpoint', 'api_base', 'refresh_token', 'id_token']) assert.equal(t[k], undefined, k);
    assert.deepEqual(t.scope.split(' ').sort(), ['read/a', 'read/b']);
    const row = await rowOf(who, t.access_token);
    const grant = await grantOf(who, cid);
    assert.equal(row.type, 'app');
    assert.equal(row.name, 'oauth:' + cid);
    assert.deepEqual(streamsOf(row), streamsOf(grant));
    assert.equal(row.clientData.oauth.clientCredentials, true);
    assert.equal(row.clientData.oauth.audience, RS_AUD);
    assert.equal(row.clientData.oauth.dataGrantId.split(':')[0], grant.id.split(':')[0]);
    assert.ok(row.expires - Date.now() / 1000 <= 300 + 1, String(row.expires));
    // The grant's restrictions reach the session (a registry grant's default forbids).
    assert.ok(row.permissions.some((p) => p.feature === 'webhooks' && p.setting === 'forbidden'), JSON.stringify(row.permissions));
  });

  it('[CCG3] scope narrows through the grammar; outside the grant or the client\'s scope, or a core token: invalid_scope', async () => {
    const cid = await registerBound();
    const who = await newUser();
    assert.equal((await consent(who, cid, 'read/a')).status, 200);
    const narrowed = await issued(cid, { scope: 'read/a' });
    assert.equal(narrowed.scope, 'read/a');
    assert.deepEqual(streamsOf(await rowOf(who, narrowed.access_token)), ['a:read']);
    for (const scope of ['read/b', 'read/zzz', 'openid', 'offline_access']) {
      const r = await ccToken(cid, { scope });
      assert.deepEqual([r.status, r.body.error], [400, 'invalid_scope'], scope + ' ' + JSON.stringify(r.body));
    }
  });

  it('[CCG4] the token is refused at the data API; its resource server introspects and exchanges it; the derived session reads', async () => {
    const cid = await registerBound();
    const who = await newUser();
    assert.equal((await consent(who, cid)).status, 200);
    const t = await issued(cid);
    const refused = await readStream(who, t.access_token, 'a');
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    const info = await introspect(t.access_token);
    assert.equal(info.body.active, true, JSON.stringify(info.body));
    assert.equal(info.body.client_id, cid);
    const x = await exchange(t.access_token);
    assert.equal(x.status, 200, JSON.stringify(x.body));
    assert.equal((await readStream(who, x.body.access_token, 'a')).status, 200);
    assert.equal((await readStream(who, x.body.access_token, 'b')).status, 200);
    const other = await coreRequest.post('/' + who.username + '/streams').set('Authorization', who.token).send({ id: 'c', name: 'c' });
    assert.equal(other.status, 201);
    assert.equal((await readStream(who, x.body.access_token, 'c')).status, 403);
  });

  it('[CCG5] the same scope again: the same token; another scope: another session; past sixteen live sessions: refused', async () => {
    const cid = await registerBound();
    const who = await newUser(['a', 'b', ...MANY]);
    assert.equal((await consent(who, cid, ['read/a', ...MANY.map((s) => 'read/' + s)].join(' '))).status, 200);
    const first = await issued(cid, { scope: 'read/s1' });
    const again = await issued(cid, { scope: 'read/s1' });
    assert.equal(again.access_token, first.access_token);
    const sessions = () => accesses(who).then((all) => all.filter((a) => a.name === 'oauth:' + cid && a.clientData?.oauth?.clientCredentials === true));
    assert.equal((await sessions()).length, 1);
    for (const s of MANY.slice(1, 16)) await issued(cid, { scope: 'read/' + s });
    assert.equal((await sessions()).length, 16);
    const seventeenth = await ccToken(cid, { scope: 'read/s17' });
    assert.deepEqual([seventeenth.status, seventeenth.body.error], [400, 'invalid_request'], JSON.stringify(seventeenth.body));
    // A scope already held is still answered.
    assert.equal((await issued(cid, { scope: 'read/s1' })).access_token, first.access_token);
    // At the bound, a scope whose session runs out gets a new one beside it
    // (one scope, two live rows); a new scope is still refused.
    await shorten(who, first.access_token, 30);
    const renewed = await issued(cid, { scope: 'read/s1' });
    assert.notEqual(renewed.access_token, first.access_token);
    assert.equal((await sessions()).length, 17);
    assert.equal((await ccToken(cid, { scope: 'read/s17' })).body.error, 'invalid_request');
  });

  it('[CCG6] the grant deleted: no issuance, the live session and its derived session inactive at once', async () => {
    const cid = await registerBound();
    const who = await newUser();
    assert.equal((await consent(who, cid)).status, 200);
    const t = await issued(cid);
    const x = await exchange(t.access_token);
    assert.equal(x.status, 200, JSON.stringify(x.body));
    const grant = await grantOf(who, cid);
    const del = await coreRequest.delete('/' + who.username + '/accesses/' + encodeURIComponent(grant.id)).set('Authorization', who.token);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.deepEqual((await introspect(t.access_token)).body, { active: false });
    assert.equal((await readStream(who, x.body.access_token, 'a')).status, 403);
    assert.equal(await rowOf(who, t.access_token), null);
    const r = await ccToken(cid);
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_grant'], JSON.stringify(r.body));
  });

  // A client that may hold refresh tokens: the refresh grant and `offline_access`.
  const OFFLINE = { grantTypes: ['authorization_code', 'refresh_token', 'client_credentials'], scope: ['read/a', 'read/b', 'offline_access'] };
  const OFFLINE_SCOPE = 'read/a read/b offline_access';

  it('[ABND3] a binding a first consent wrote in an earlier release (the platform key alone) is honoured as it is', async () => {
    const cid = await registerBound();
    const alice = await newUser();
    const bob = await newUser();
    await platformDB.setPlatformKvIfAbsent('oauth-client-binding/' + cid, JSON.stringify({ userId: alice.userId, coreId: 'single', boundAt: Date.now() - 86_400_000 }));
    assert.equal((await consent(alice, cid, 'read/a read/b', { bindFirst: false })).status, 200);
    assert.notEqual(await rowOf(alice, (await issued(cid)).access_token), null);
    assert.equal((await offerFor(bob, cid, 'read/a')).offer.body.reason, 'client-bound-elsewhere');
  });

  it('[ABND4] unbind --force, then bind to another account: the former account\'s refresh token and code answer invalid_grant, its client_credentials too; the new account is served', async () => {
    const cid = await registerBound(OFFLINE);
    const alice = await newUser();
    const bob = await newUser();
    const first = await consent(alice, cid, OFFLINE_SCOPE);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const tokens = await exchangeCode(cid, first);
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    assert.equal(typeof tokens.body.refresh_token, 'string', JSON.stringify(tokens.body));
    const pendingCode = await consent(alice, cid, OFFLINE_SCOPE);
    assert.equal(pendingCode.status, 200, JSON.stringify(pendingCode.body));
    // unbind --force, then bind to bob (what the CLI writes).
    assert.equal(await storage.deleteClientBinding(platformDB, cid), true);
    await bind(bob, cid);
    const refreshed = await refresh(cid, tokens.body.refresh_token);
    assert.deepEqual([refreshed.status, refreshed.body.error], [400, 'invalid_grant'], JSON.stringify(refreshed.body));
    const exchanged = await exchangeCode(cid, pendingCode);
    assert.deepEqual([exchanged.status, exchanged.body.error], [400, 'invalid_grant'], JSON.stringify(exchanged.body));
    const cc = await ccToken(cid);
    assert.equal(cc.body.error, 'invalid_grant', 'no grant of bob yet: nothing of alice\'s is read');
    // Bob consents and is served; his refresh works.
    const bobs = await consent(bob, cid, OFFLINE_SCOPE);
    assert.equal(bobs.status, 200, JSON.stringify(bobs.body));
    const bobTokens = await exchangeCode(cid, bobs);
    assert.equal(bobTokens.status, 200, JSON.stringify(bobTokens.body));
    assert.equal((await refresh(cid, bobTokens.body.refresh_token)).status, 200);
    assert.notEqual(await rowOf(bob, (await issued(cid)).access_token), null);
  });

  it('[ABND5] a binding that cannot be read refuses the consent and the refresh (never read as unbound)', async () => {
    const cid = await registerBound(OFFLINE);
    const alice = await newUser();
    const accepted = await consent(alice, cid, OFFLINE_SCOPE);
    const tokens = await exchangeCode(cid, accepted);
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    await platformDB.setPlatformKv('oauth-client-binding/' + cid, 'not json');
    try {
      const { offer } = await offerFor(alice, cid, 'read/a');
      assert.equal(offer.status, 500, JSON.stringify(offer.body));
      const refreshed = await refresh(cid, tokens.body.refresh_token);
      assert.equal(refreshed.status, 500, JSON.stringify(refreshed.body));
    } finally {
      await platformDB.deletePlatformKv('oauth-client-binding/' + cid);
    }
  });

  it('[ABND9] unbind with nobody bound after: the refresh token and the pending code answer invalid_grant; the code\'s session minted at /accept is gone; binding the account again does not bring the refused chain back', async () => {
    const cid = await registerBound(OFFLINE);
    const alice = await newUser();
    const tokens = await exchangeCode(cid, await consent(alice, cid, OFFLINE_SCOPE));
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    const pendingCode = await consent(alice, cid, OFFLINE_SCOPE);
    assert.equal(pendingCode.status, 200, JSON.stringify(pendingCode.body));
    const sessionIds = async () => (await accesses(alice)).filter((a) => a.name === 'oauth:' + cid).map((a) => a.id).sort();
    const before = await sessionIds();
    assert.equal(before.length, 2, 'the exchanged code\'s session and the pending code\'s');
    // unbind, nobody bound.
    assert.equal(await storage.deleteClientBinding(platformDB, cid), true);
    const refreshed = await refresh(cid, tokens.body.refresh_token);
    assert.deepEqual([refreshed.status, refreshed.body.error], [400, 'invalid_grant'], JSON.stringify(refreshed.body));
    const exchanged = await exchangeCode(cid, pendingCode);
    assert.deepEqual([exchanged.status, exchanged.body.error], [400, 'invalid_grant'], JSON.stringify(exchanged.body));
    const after = await sessionIds();
    assert.equal(after.length, 1, JSON.stringify(after));
    assert.equal((await rowOf(alice, tokens.body.access_token))?.id, after[0], 'the pending code\'s session is the one gone');
    // Bound again: the refused chain stays ended; a new consent is served.
    await bind(alice, cid);
    const again = await refresh(cid, tokens.body.refresh_token);
    assert.deepEqual([again.status, again.body.error], [400, 'invalid_grant'], JSON.stringify(again.body));
    const fresh = await exchangeCode(cid, await consent(alice, cid, OFFLINE_SCOPE));
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    assert.equal((await refresh(cid, fresh.body.refresh_token)).status, 200);
  });

  it('[ABND10] a binding that cannot be read at the late check of /accept (read once already by its early check), or at the code exchange: 500, nothing written for the consent, never read as unbound', async () => {
    const cid = await registerBound(OFFLINE);
    const alice = await newUser();
    await bind(alice, cid);
    const pendingCode = await consent(alice, cid, OFFLINE_SCOPE);
    assert.equal(pendingCode.status, 200, JSON.stringify(pendingCode.body));
    const grantBefore = await grantOf(alice, cid);
    const sessionsBefore = (await accesses(alice)).filter((a) => a.name === 'oauth:' + cid).length;
    const { state, offer } = await offerFor(alice, cid, 'read/a read/b');
    assert.equal(offer.status, 200, JSON.stringify(offer.body));
    const key = 'oauth-client-binding/' + cid;
    // During /accept: the first read of the binding (the early check) answers,
    // the next one (the late check, just before the consent is written) fails.
    const getPlatformKv = platformDB.getPlatformKv;
    let reads = 0;
    platformDB.getPlatformKv = async function (k, ...rest) {
      if (k === key && ++reads >= 2) throw new Error('injected binding read failure');
      return await getPlatformKv.call(this, k, ...rest);
    };
    let accepted;
    try {
      const granted = offer.body.offer.permissions.map(({ currentlyGranted: _c, currentLevel: _l, ...p }) => p);
      accepted = await coreRequest.post('/oauth2/authorize/accept')
        .send({ state, username: alice.username, userToken: alice.token, grantedPermissions: granted, shownDigest: offer.body.shownDigest });
    } finally {
      platformDB.getPlatformKv = getPlatformKv;
    }
    assert.equal(reads, 2, 'the early check and the late one');
    assert.equal(accepted.status, 500, JSON.stringify(accepted.body));
    assert.equal(accepted.body.redirectTo, undefined);
    assert.deepEqual(await grantOf(alice, cid), grantBefore, 'the grant unchanged');
    assert.equal((await accesses(alice)).filter((a) => a.name === 'oauth:' + cid).length, sessionsBefore, 'no session minted');
    // The code exchange.
    const saved = await platformDB.getPlatformKv(key);
    await platformDB.setPlatformKv(key, 'not json');
    try {
      const exchanged = await exchangeCode(cid, pendingCode);
      assert.equal(exchanged.status, 500, JSON.stringify(exchanged.body));
    } finally {
      await platformDB.setPlatformKv(key, saved);
    }
  });

  it('[CCG7] after the grant is deleted: the same account consents again and gets tokens; another account is refused until unbind, then bind names it', async () => {
    const cid = await registerBound();
    const alice = await newUser();
    const bob = await newUser();
    assert.equal((await consent(alice, cid)).status, 200);
    const grant = await grantOf(alice, cid);
    assert.equal((await coreRequest.delete('/' + alice.username + '/accesses/' + encodeURIComponent(grant.id)).set('Authorization', alice.token)).status, 200);
    // The binding outlives the grant: nobody else takes the client meanwhile.
    assert.equal((await offerFor(bob, cid, 'read/a')).offer.body.reason, 'client-bound-elsewhere');
    assert.equal((await consent(alice, cid)).status, 200);
    await issued(cid);
    // The operator releases it (the CLI's unbind writes this): nobody consents until bind names an account.
    assert.equal(await storage.deleteClientBinding(platformDB, cid), true);
    assert.equal((await offerFor(bob, cid, 'read/a')).offer.body.reason, 'client-not-bound');
    assert.equal((await consent(bob, cid)).status, 200);
    assert.equal((await storage.getClientBinding(platformDB, cid)).userId, bob.userId);
    const t = await issued(cid);
    assert.notEqual(await rowOf(bob, t.access_token), null);
    assert.equal((await offerFor(alice, cid, 'read/a')).offer.body.reason, 'client-bound-elsewhere');
  });

  it('[CCG8] the owner narrows the grant: the live session follows at once, the next token too', async () => {
    const cid = await registerBound();
    const who = await newUser();
    assert.equal((await consent(who, cid)).status, 200);
    const t = await issued(cid);
    assert.deepEqual(streamsOf(await rowOf(who, t.access_token)), ['a:read', 'b:read']);
    const grant = await grantOf(who, cid);
    const upd = await coreRequest.put('/' + who.username + '/accesses/' + encodeURIComponent(grant.id)).set('Authorization', who.token)
      .send({ permissions: [{ streamId: 'a', level: 'read' }] });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    assert.deepEqual(streamsOf(await rowOf(who, t.access_token)), ['a:read']);
    const next = await issued(cid);
    assert.deepEqual(streamsOf(await rowOf(who, next.access_token)), ['a:read']);
    assert.equal(next.scope, 'read/a');
  });

  it('[CCG10] the client revoked, then registered again: the sessions made before are refused; a new consent is needed', async () => {
    const cid = await registerBound();
    const who = await newUser();
    assert.equal((await consent(who, cid)).status, 200);
    const t = await issued(cid);
    const row = await storage.getClient(platformDB, cid);
    await storage.deleteClient(platformDB, cid);
    // Past the revoke clock margin, then registered again under the same id.
    await new Promise((resolve) => setTimeout(resolve, 5200));
    const { updatedAt: _u, ...fields } = row;
    await oauth2.persistClient(platformDB, { ...fields, registeredAt: Date.now() });
    assert.deepEqual((await introspect(t.access_token)).body, { active: false });
    assert.equal((await exchange(t.access_token)).body.error, 'invalid_grant');
    // The grant belongs to the revoked registration.
    const r = await ccToken(cid);
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_grant'], JSON.stringify(r.body));
    // (The prune keeps a bound client's tombstone, [CCB10].) Even without the tombstone (an unbound client's is pruned), the grant
    // given before the current registration does not serve it.
    await platformDB.deletePlatformKv('oauth-client-revoked/' + cid);
    const stillRefused = await ccToken(cid);
    assert.deepEqual([stillRefused.status, stillRefused.body.error], [400, 'invalid_grant'], JSON.stringify(stillRefused.body));
    // The binding was kept: the same account consents again and is served.
    assert.equal((await consent(who, cid)).status, 200);
    const fresh = await issued(cid);
    assert.notEqual(fresh.access_token, t.access_token);
    assert.equal((await exchange(fresh.access_token)).status, 200);
  });

  it('[CCG11] audit: no binding written by a consent, the issuance with the account, the refusals with their reason; no assertion nor token in them', async () => {
    const cid = await registerBound();
    const who = await newUser();
    let t;
    const assertions = [];
    const rows = await auditRows(async () => {
      const noBinding = await ccToken(cid);
      assert.equal(noBinding.body.error, 'invalid_grant');
      assert.equal((await consent(who, cid)).status, 200);
      t = await issued(cid);
      const again = await issued(cid);
      assert.equal(again.access_token, t.access_token);
      const outside = await ccToken(cid, { scope: 'read/zzz' });
      assert.equal(outside.body.error, 'invalid_scope');
      assertions.push(assertionFor(cid));
    });
    // The account was bound by the operator (its audit row is the CLI's, [CCG12]); the consent binds nothing.
    assert.equal(rows.filter((r) => r.event === 'oauth.client.account_bound').length, 0);
    const issuedRows = rows.filter((r) => r.event === 'oauth.token.issued.client_credentials');
    assert.equal(issuedRows.length, 2);
    for (const r of issuedRows) {
      assert.equal(r.record.userId, who.userId);
      assert.equal(r.record.bound, true);
    }
    assert.deepEqual(issuedRows.map((r) => r.record.reused), [false, true]);
    const refused = rows.filter((r) => r.event === 'oauth.token.client_credentials_refused').map((r) => r.record.reason);
    assert.deepEqual(refused, ['no-binding', 'scope-refused']);
    for (const r of rows.filter((x) => x.event === 'oauth.token.client_credentials_refused')) assert.equal(r.userId, undefined);
    const all = JSON.stringify(rows);
    assert.ok(!all.includes(t.access_token), 'no token in the audit rows');
    assert.ok(!all.includes('client_assertion') && !all.includes(assertions[0].split('.')[1]), 'no assertion in the audit rows');
  });

  it('[CCG12] [ABND2] the operator binds the account (bind): another account is refused at /offer and /accept, the bound one consents and is served', async () => {
    const cid = await registerBound();
    const alice = await newUser();
    const bob = await newUser();
    const saved = { ...cli.cliEnv };
    const audited = [];
    cli.cliEnv.auditBound = async (clientId, userId) => { audited.push([clientId, userId]); };
    const log = console.log;
    console.log = () => {};
    try {
      await cli.runBind(platformDB, cli.parseArgs(['bind', cid, '--username', alice.username]), storage.getClient);
    } finally {
      console.log = log;
      Object.assign(cli.cliEnv, saved);
    }
    assert.equal((await storage.getClientBinding(platformDB, cid)).userId, alice.userId);
    assert.deepEqual(audited, [[cid, alice.userId]]);
    const { state, offer } = await offerFor(bob, cid, 'read/a read/b');
    assert.deepEqual([offer.status, offer.body.reason], [403, 'client-bound-elsewhere']);
    const accepted = await coreRequest.post('/oauth2/authorize/accept')
      .send({ state, username: bob.username, userToken: bob.token, grantedPermissions: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }] });
    assert.deepEqual([accepted.status, accepted.body.reason], [403, 'client-bound-elsewhere']);
    assert.equal(await grantOf(bob, cid), null);
    // Nothing to read before the bound account consents.
    assert.equal((await ccToken(cid)).body.error, 'invalid_grant');
    assert.equal((await consent(alice, cid)).status, 200);
    const t = await issued(cid);
    assert.notEqual(await rowOf(alice, t.access_token), null);
  });

  it('[CCG13] a session with a minute or less left is not ended by the next request of its scope: it runs to its expiry beside a new one', async () => {
    const cid = await registerBound();
    const who = await newUser();
    assert.equal((await consent(who, cid)).status, 200);
    const first = await issued(cid);
    await shorten(who, first.access_token, 40);
    const x = await exchange(first.access_token);
    assert.equal(x.status, 200, JSON.stringify(x.body));
    const second = await issued(cid);
    assert.notEqual(second.access_token, first.access_token);
    // The first one and its derived session still work until their own expiry.
    assert.equal((await introspect(first.access_token)).body.active, true);
    assert.equal((await readStream(who, x.body.access_token, 'a')).status, 200);
    // The new one is answered again; a narrowing still re-cuts every live one at once.
    assert.equal((await issued(cid)).access_token, second.access_token);
    const grant = await grantOf(who, cid);
    assert.equal((await coreRequest.put('/' + who.username + '/accesses/' + encodeURIComponent(grant.id)).set('Authorization', who.token)
      .send({ permissions: [{ streamId: 'a', level: 'read' }] })).status, 200);
    const third = await issued(cid);
    assert.deepEqual(streamsOf(await rowOf(who, third.access_token)), ['a:read']);
  });

  it('[CCG14] the live-grant check of unbind against storage: a live grant, an expired one, a deleted one, an account of no core', async () => {
    const cid = await registerBound();
    const who = await newUser();
    assert.equal(await hasLiveRegistryGrant(cid, who.userId), false);
    assert.equal((await consent(who, cid)).status, 200);
    assert.equal(await hasLiveRegistryGrant(cid, who.userId), true);
    assert.equal(await hasLiveRegistryGrant(cid, 'no-such-user-id'), null);
    const grant = await grantOf(who, cid);
    const repo = storages.storageLayer.accesses;
    await new Promise((resolve, reject) => repo.updateOne({ id: who.userId, username: who.username }, { id: grant.id },
      { expires: Math.floor(Date.now() / 1000) - 10, modified: Date.now() / 1000 }, (err) => (err != null ? reject(err) : resolve())));
    cache.unsetUserData(who.userId);
    assert.equal(await hasLiveRegistryGrant(cid, who.userId), false);
    // A new consent replaces the expired grant; deleting it leaves none.
    assert.equal((await consent(who, cid)).status, 200);
    assert.equal(await hasLiveRegistryGrant(cid, who.userId), true);
    const current = await grantOf(who, cid);
    assert.equal((await coreRequest.delete('/' + who.username + '/accesses/' + encodeURIComponent(current.id)).set('Authorization', who.token)).status, 200);
    assert.equal(await hasLiveRegistryGrant(cid, who.userId), false);
  });
});
