/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [CCB] client_credentials of a registry client bound to one account, at the
 * oauth2 component level: the registry rules of `accountBinding`, the token
 * route with an in-memory platform store, a toy grammar and real ES256
 * assertions; the grant, meet and session glue are injected. Also the
 * binding keyspace and the `jku` rule of client assertions.
 */

import assert from 'node:assert/strict';
import crypto, { webcrypto } from 'node:crypto';
import * as extension from '../src/extension.ts';
import * as scopeGrammar from '../src/scopeGrammar.ts';
import { handleToken } from '../src/routes/token.ts';
import { persistClient, changedVettedFields, narrowedGrantFields, VETTED_FIELDS } from '../src/clientRegistry.ts';
import { mintSecret } from '../src/clientSecret.ts';
import { getClient, getSessionIndex, getClientBinding, bindClientIfAbsent, deleteClientBinding, pruneRevokedClients } from '../src/storage.ts';
import { handleAuthorize } from '../src/routes/authorize.ts';
import { handleOffer } from '../src/routes/offer.ts';
import { handleAccept } from '../src/routes/accept.ts';
import { verifyClientAssertion, CLIENT_ASSERTION_TYPE } from '../src/clientAssertion.ts';
import { MAX_BOUND_SESSION_TTL, MAX_BOUND_SESSIONS, BOUND_SESSION_REUSE_MIN_MS } from '../src/grants/bound_client_credentials.ts';

const { subtle } = webcrypto;
const ISSUER = 'https://core.example.com';
const TOKEN_ENDPOINT = ISSUER + '/oauth2/token';
const CORE_ID = 'core-a';
const AUD = 'https://rs.example.com/rs';
const USER_ID = 'u-0001';
const CLIENT_ID = 'bound-app';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function toyExtension () {
  return {
    apiVersion: 1,
    name: 'toy-bound-cc',
    scopeGrammar: {
      parse (scopeString) {
        const tokens = scopeString.split(/\s+/).filter((t) => t !== '');
        return { ok: true, tokens, offer: { permissions: tokens.filter((t) => t.startsWith('read/')).map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
      },
      echo ({ permissions, requestedTokens }) {
        const all = permissions.filter((p) => p.level === 'read').map((p) => 'read/' + p.streamId);
        return requestedTokens.length === 0 ? all : requestedTokens.filter((t) => all.includes(t));
      },
    },
  };
}

function fakeConfig (overrides = {}) {
  const m = { 'service:api': ISSUER, 'core:id': CORE_ID, 'oauth:accessTokenTTL': 3600, ...overrides };
  return { get: (k) => m[k] };
}

function fakePlatform () {
  const state = new Map();
  const kv = new Map();
  return {
    async setAccessState (k, v, exp) { state.set(k, { value: v, expiresAt: exp }); },
    async setAccessStateIfAbsent (k, v, exp) {
      const e = state.get(k);
      if (e != null && Date.now() <= e.expiresAt) return false;
      state.set(k, { value: v, expiresAt: exp });
      return true;
    },
    async getAccessState (k) {
      const e = state.get(k);
      if (e == null) return null;
      if (Date.now() > e.expiresAt) { state.delete(k); return null; }
      return e;
    },
    async deleteAccessState (k) { state.delete(k); },
    async setPlatformKv (k, v) { kv.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { if (kv.has(k)) return false; kv.set(k, v); return true; },
    async replacePlatformKvIfValue (k, expected, next) {
      if (kv.get(k) !== expected) return false;
      if (next == null) kv.delete(k); else kv.set(k, next);
      return true;
    },
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvKeys (p) { return [...kv.keys()].filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return [...kv.entries()].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
    _kv: kv,
  };
}

function fakeRes () {
  return {
    statusCode: 200,
    headers: {},
    setHeader (k, v) { this.headers[k.toLowerCase()] = v; },
    end (b) {
      try { this.body = b ? JSON.parse(b) : null; } catch { this.body = null; }
    },
  };
}

/** `live`, whose node-local reads (a read mode given) answer from a snapshot taken now, as a lagging copy. */
function lagging (live) {
  const snapshot = new Map(live._kv);
  return Object.assign(Object.create(live), {
    async getPlatformKv (k, read) {
      if (read == null) return await live.getPlatformKv(k);
      return snapshot.has(k) ? snapshot.get(k) : await live.getPlatformKv(k);
    },
  });
}

async function makeKey () {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await subtle.exportKey('jwk', pair.publicKey);
  return { pair, publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } };
}

async function assertionOf (key, { header = {}, payload = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', ...header }));
  const p = b64url(JSON.stringify({ iss: CLIENT_ID, sub: CLIENT_ID, aud: TOKEN_ENDPOINT, jti: 'jti-' + crypto.randomUUID(), exp: now + 120, iat: now, ...payload }));
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.pair.privateKey, Buffer.from(h + '.' + p, 'utf8'));
  return h + '.' + p + '.' + b64url(sig);
}

function boundRow (key, overrides = {}) {
  return {
    clientId: CLIENT_ID,
    kind: 'registry',
    redirectUris: ['https://app.example.com/redirect'],
    scope: ['read/a', 'read/b'],
    grantTypes: ['authorization_code', 'client_credentials'],
    allowedAudiences: [AUD],
    subjectType: 'public',
    tokenEndpointAuthMethod: 'private_key_jwt',
    jwks: { keys: [key.publicJwk] },
    accountBinding: true,
    ...overrides,
  };
}

function liveGrant (overrides = {}) {
  return {
    grantId: 'grant-1',
    username: 'alice',
    created: Date.now() / 1000 - 60,
    permissions: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'contribute' }, { feature: 'webhooks', setting: 'forbidden' }],
    subject: USER_ID,
    aliased: false,
    version: 'v1',
    ...overrides,
  };
}

/** The glue of the bound grant, recording its calls. */
function glue ({ grant = liveGrant(), issueError = null, reused = false } = {}) {
  const calls = { read: [], meet: [], issue: [] };
  return {
    calls,
    readBoundGrant: async (p) => { calls.read.push(p); return typeof grant === 'function' ? grant(p) : grant; },
    meetWithGrant: async (p) => {
      calls.meet.push(p);
      const permissions = p.requested.filter((r) => typeof r.streamId === 'string' && p.grant.permissions.some((g) => g.streamId === r.streamId))
        .map((r) => ({ streamId: r.streamId, level: 'read' }))
        .concat(p.grant.permissions.filter((g) => typeof g.feature === 'string'));
      return { permissions, hasReach: permissions.some((x) => typeof x.streamId === 'string') };
    },
    issueBoundSession: async (p) => {
      calls.issue.push(p);
      if (issueError != null) throw Object.assign(new Error(issueError), { code: issueError });
      return { accessId: 'cc-session-' + calls.issue.length, accessToken: 'cc-token-' + calls.issue.length, expires: Math.floor(p.expiresAt / 1000), reused };
    },
  };
}

async function auditRows (body) {
  const rows = [];
  const saved = process.env.OAUTH_AUDIT_DEBUG;
  const debug = console.debug;
  process.env.OAUTH_AUDIT_DEBUG = '1';
  console.debug = (tag, event, payload) => { if (tag === '[oauth.audit]') rows.push({ event, payload }); };
  try {
    await body();
  } finally {
    console.debug = debug;
    if (saved == null) delete process.env.OAUTH_AUDIT_DEBUG; else process.env.OAUTH_AUDIT_DEBUG = saved;
  }
  return rows;
}

describe('[CCB] OAuth2: client_credentials of a client bound to one account', () => {
  let key;
  let secret;
  before(async () => {
    key = await makeKey();
    secret = await mintSecret();
  });
  beforeEach(() => {
    extension.setExtension(toyExtension());
    scopeGrammar._resetForTests();
  });
  afterEach(() => extension._resetForTests());

  async function seeded ({ row = {}, bind = true } = {}) {
    const platform = fakePlatform();
    await persistClient(platform, boundRow(key, row));
    if (bind) await bindClientIfAbsent(platform, CLIENT_ID, { userId: USER_ID, coreId: CORE_ID, boundAt: Date.now() });
    return platform;
  }

  async function token (platform, { body = {}, g = glue(), config = fakeConfig(), resolveUsername = async (id) => (id === USER_ID ? 'alice' : null), more = {}, assertion } = {}) {
    const res = fakeRes();
    const a = assertion === undefined ? await assertionOf(key) : assertion;
    await handleToken({
      config,
      platform,
      resolveUsername,
      boundClientCredentials: { readBoundGrant: g.readBoundGrant, meetWithGrant: g.meetWithGrant, issueBoundSession: g.issueBoundSession },
      coreUrlFor: async (id) => (id === 'core-b' ? 'https://core-b.example.com' : null),
      ...more,
    })({
      headers: {},
      body: {
        grant_type: 'client_credentials',
        client_id: CLIENT_ID,
        ...(a != null ? { client_assertion: a, client_assertion_type: CLIENT_ASSERTION_TYPE } : {}),
        ...body,
      },
    }, res);
    return res;
  }

  it('[CCB1] registry rules: private_key_jwt, no secret, one fixed audience, the consent grant; client_credentials needs the flag; vetted', async () => {
    const platform = fakePlatform();
    const ok = boundRow(key);
    await persistClient(platform, ok);
    assert.equal((await getClient(platform, CLIENT_ID)).accountBinding, true);
    const refused = [
      [{ tokenEndpointAuthMethod: 'client_secret_basic', jwks: undefined, clientSecretHash: secret.hash }, /needs private_key_jwt/],
      [{ clientSecretHash: secret.hash }, /takes no client secret/],
      [{ allowedAudiences: [], anyAudience: true }, /exactly one fixed audience/],
      [{ allowedAudiences: [AUD, 'https://rs2.example.com/x'] }, /exactly one fixed audience/],
      [{ allowedAudiences: ['https://{username}.example.com/rs'] }, /exactly one fixed audience/],
      [{ grantTypes: ['client_credentials'] }, /needs authorization_code/],
      [{ accountBinding: 'yes' }, /accountBinding must be true or false/],
      [{ accountBinding: undefined }, /client_credentials is not available/],
    ];
    for (const [change, re] of refused) {
      await assert.rejects(persistClient(fakePlatform(), { ...ok, clientId: 'bound-x', ...change }), re, JSON.stringify(change));
    }
    // Without client_credentials the flag still binds (the consent side only).
    await persistClient(fakePlatform(), { ...ok, grantTypes: ['authorization_code'] });
    // A vetted field; withdrawing it is a narrowing of what the grants may give.
    assert.ok(VETTED_FIELDS.includes('accountBinding'));
    const { accountBinding: _a, ...withoutFlag } = ok;
    assert.deepEqual(changedVettedFields({ ...withoutFlag, grantTypes: ['authorization_code'] }, ok), ['grantTypes', 'accountBinding']);
    assert.ok(narrowedGrantFields(ok, withoutFlag).includes('accountBinding'));
  });

  it('[CCB2] an account-backed client takes the existing grant: no dependency of the bound branch is called', async () => {
    const platform = fakePlatform();
    await persistClient(platform, {
      clientId: 'app-acct',
      redirectUris: ['https://app.example.com/cb'],
      scope: ['pryv:read'],
      grantTypes: ['client_credentials'],
      accountUserId: USER_ID,
      clientSecretHash: secret.hash,
      tokenEndpointAuthMethod: 'client_secret_basic',
    });
    const g = glue();
    const res = fakeRes();
    await handleToken({
      config: fakeConfig(),
      platform,
      resolveUsername: async () => 'alice',
      resolveAccountUserId: async () => USER_ID,
      mintClientAccess: async () => ({ accessId: 'own-1', accessToken: 'own-token', apiEndpoint: 'https://own-token@alice.example.com/' }),
      boundClientCredentials: { readBoundGrant: g.readBoundGrant, meetWithGrant: g.meetWithGrant, issueBoundSession: g.issueBoundSession },
    })({ headers: { authorization: 'Basic ' + Buffer.from('app-acct:' + secret.plaintext).toString('base64') }, body: { grant_type: 'client_credentials' } }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.access_token, 'own-token');
    assert.deepEqual(g.calls, { read: [], meet: [], issue: [] });
  });

  it('[CCB2b] issuance: the grant\'s permissions, audience-bound, five minutes at most, no refresh token, id_token nor apiEndpoint; indexed and audited', async () => {
    const platform = await seeded();
    const g = glue();
    let res;
    const rows = await auditRows(async () => { res = await token(platform, { g }); });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body.access_token, 'cc-token-1');
    assert.equal(res.body.token_type, 'Bearer');
    assert.ok(res.body.expires_in > 0 && res.body.expires_in <= MAX_BOUND_SESSION_TTL, String(res.body.expires_in));
    assert.equal(res.body.scope, 'read/a read/b');
    for (const k of ['refresh_token', 'id_token', 'apiEndpoint', 'api_base']) assert.equal(res.body[k], undefined, k);
    const issued = g.calls.issue[0];
    assert.equal(issued.userId, USER_ID);
    assert.equal(issued.grantId, 'grant-1');
    assert.equal(issued.audience, AUD);
    assert.deepEqual(issued.grammarTokens, []);
    assert.equal(issued.reuseMinMs, BOUND_SESSION_REUSE_MIN_MS);
    assert.equal(issued.maxSessions, MAX_BOUND_SESSIONS);
    // No scope: the chain is everything the grant holds.
    assert.deepEqual(issued.chain, liveGrant().permissions);
    const index = await getSessionIndex(platform, 'cc-token-1');
    assert.equal(index.audience, AUD);
    assert.equal(index.dataGrantAccessId, 'grant-1');
    assert.equal(index.clientId, CLIENT_ID);
    const row = rows.find((r) => r.event === 'oauth.token.issued.client_credentials');
    assert.equal(row.payload.userId, USER_ID);
    assert.equal(row.payload.bound, true);
    assert.equal(row.payload.reused, false);
    assert.ok(!JSON.stringify(rows).includes('cc-token-1'));
    // The client's own lifetime, below the cap, is kept.
    await persistClient(platform, boundRow(key, { accessTokenTTL: 120 }));
    const short = await token(platform);
    assert.ok(short.body.expires_in <= 120, String(short.body.expires_in));
  });

  it('[CCB2c] scope: the grammar narrows within the grant; a core token, a stream the grant does not hold, another resource are refused', async () => {
    const platform = await seeded();
    const g = glue();
    const narrowed = await token(platform, { g, body: { scope: 'read/a' } });
    assert.equal(narrowed.statusCode, 200, JSON.stringify(narrowed.body));
    assert.equal(narrowed.body.scope, 'read/a');
    assert.deepEqual(g.calls.issue[0].grammarTokens, ['read/a']);
    assert.deepEqual(g.calls.issue[0].chain, [{ streamId: 'a', level: 'read' }]);
    for (const scope of ['openid', 'offline_access read/a']) {
      const r = await token(platform, { g, body: { scope } });
      assert.equal(r.statusCode, 400, scope);
      assert.equal(r.body.error, 'invalid_scope', scope);
    }
    const outside = await token(platform, { g: glue({ grant: liveGrant({ permissions: [{ streamId: 'b', level: 'read' }] }) }), body: { scope: 'read/a' } });
    assert.equal(outside.body.error, 'invalid_scope');
    const notRegistered = await token(platform, { g, body: { scope: 'read/zzz' } });
    assert.equal(notRegistered.body.error, 'invalid_scope');
    const other = await token(platform, { g, body: { resource: 'https://other.example.com/x' } });
    assert.equal(other.statusCode, 400);
    assert.equal(other.body.error, 'invalid_target');
    const same = await token(platform, { g, body: { resource: AUD } });
    assert.equal(same.statusCode, 200, JSON.stringify(same.body));
  });

  it('[CCB3] no binding, no live grant, a grant from before a revoke, a suspended client or account: refused and audited', async () => {
    let platform = await seeded({ bind: false });
    let res;
    let rows = await auditRows(async () => { res = await token(platform); });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'invalid_grant');
    assert.match(res.body.error_description, /no account is bound/);
    assert.equal(rows.find((r) => r.event === 'oauth.token.client_credentials_refused').payload.reason, 'no-binding');

    platform = await seeded();
    rows = await auditRows(async () => { res = await token(platform, { g: glue({ grant: null }) }); });
    assert.equal(res.body.error, 'invalid_grant');
    assert.equal(rows.find((r) => r.event === 'oauth.token.client_credentials_refused').payload.reason, 'no-grant');

    // The client revoked after the grant was made (registered again since).
    await platform.setPlatformKv('oauth-client-revoked/' + CLIENT_ID, JSON.stringify({ revokedAt: Date.now() - 1000 }));
    res = await token(platform, { g: glue({ grant: liveGrant({ created: Date.now() / 1000 - 3600 }) }) });
    assert.equal(res.body.error, 'invalid_grant');
    // A grant made after the revoke (and its clock margin) is used.
    res = await token(platform, { g: glue({ grant: liveGrant({ created: Date.now() / 1000 + 10 }) }) });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));

    platform = await seeded();
    res = await token(platform, { more: { isAccountSuspended: async () => true } });
    assert.equal(res.body.error, 'invalid_grant');

    platform = await seeded({ row: { status: 'suspended' } });
    res = await token(platform);
    assert.equal(res.body.error, 'unauthorized_client');
    // A bound row that does not list the grant type.
    platform = await seeded({ row: { grantTypes: ['authorization_code'] } });
    res = await token(platform);
    assert.equal(res.body.error, 'unauthorized_client');
  });

  it('[CCB4] assertion only: no assertion, a replayed jti, a wrong aud, an expired one, a jku other than the registered key set: 401', async () => {
    const platform = await seeded();
    const g = glue();
    const none = await token(platform, { g, assertion: null, body: { client_secret: 'whatever' } });
    assert.equal(none.statusCode, 401);
    const replayed = await assertionOf(key, { payload: { jti: 'fixed-jti' } });
    assert.equal((await token(platform, { g, assertion: replayed })).statusCode, 200);
    assert.equal((await token(platform, { g, assertion: replayed })).statusCode, 401);
    assert.equal((await token(platform, { g, assertion: await assertionOf(key, { payload: { aud: 'https://elsewhere.example.com' } }) })).statusCode, 401);
    const past = Math.floor(Date.now() / 1000) - 600;
    assert.equal((await token(platform, { g, assertion: await assertionOf(key, { payload: { exp: past, iat: past - 60 } }) })).statusCode, 401);
    // An inline key set: no registered jwks_uri, so any jku is refused.
    assert.equal((await token(platform, { g, assertion: await assertionOf(key, { header: { jku: 'https://keys.example.com/jwks' } }) })).statusCode, 401);
    assert.equal(g.calls.issue.length, 1);
  });

  it('[CCB4b] jku: absent or equal to the registered jwks_uri passes; another URL, or a jku without a registered one, fails', async () => {
    const opts = { clientId: CLIENT_ID, jwks: { keys: [key.publicJwk] }, expectedAudiences: [TOKEN_ENDPOINT] };
    const registered = 'https://keys.example.com/jwks';
    await verifyClientAssertion(await assertionOf(key), { ...opts, registeredJwksUri: registered });
    await verifyClientAssertion(await assertionOf(key, { header: { jku: registered } }), { ...opts, registeredJwksUri: registered });
    await assert.rejects(verifyClientAssertion(await assertionOf(key, { header: { jku: registered + '?x' } }), { ...opts, registeredJwksUri: registered }),
      (err) => err.reason === 'header.jku is not the registered jwks_uri');
    await assert.rejects(verifyClientAssertion(await assertionOf(key, { header: { jku: registered } }), { ...opts, registeredJwksUri: null }),
      (err) => err.reason === 'header.jku is not the registered jwks_uri');
    await assert.rejects(verifyClientAssertion(await assertionOf(key, { header: { jku: 42 } }), { ...opts, registeredJwksUri: registered }),
      (err) => err.reason === 'header.jku is not the registered jwks_uri');
  });

  it('[CCB5] the bound account on another core: 421 with that core\'s URL; unknown: invalid_grant', async () => {
    const platform = fakePlatform();
    await persistClient(platform, boundRow(key));
    await bindClientIfAbsent(platform, CLIENT_ID, { userId: 'u-elsewhere', coreId: 'core-b', boundAt: Date.now() });
    const g = glue();
    const res = await token(platform, { g });
    assert.equal(res.statusCode, 421);
    assert.equal(res.body.error, 'wrong_core');
    assert.equal(res.body.coreUrl, 'https://core-b.example.com');
    assert.equal(g.calls.read.length, 0);
    // The hint names this core, or a core without a known URL: invalid_grant.
    const here = fakePlatform();
    await persistClient(here, boundRow(key));
    await bindClientIfAbsent(here, CLIENT_ID, { userId: 'u-gone', coreId: CORE_ID, boundAt: Date.now() });
    let hereRes;
    const rows = await auditRows(async () => { hereRes = await token(here, { g }); });
    assert.equal(hereRes.body.error, 'invalid_grant');
    // Bound on this core and unknown here: an erased account, told apart in the audit.
    assert.equal(rows.find((r) => r.event === 'oauth.token.client_credentials_refused').payload.reason, 'account-unknown');
    const unknown = fakePlatform();
    await persistClient(unknown, boundRow(key));
    await bindClientIfAbsent(unknown, CLIENT_ID, { userId: 'u-gone', coreId: 'core-z', boundAt: Date.now() });
    assert.equal((await token(unknown, { g })).body.error, 'invalid_grant');
  });

  it('[CCB6] the binding: first writer wins, the second reads the first, a compare-and-delete never removes another, unreadable fails closed', async () => {
    const platform = fakePlatform();
    const first = { userId: 'u-1', coreId: CORE_ID, boundAt: 1 };
    const second = { userId: 'u-2', coreId: CORE_ID, boundAt: 2 };
    const [a, b] = await Promise.all([bindClientIfAbsent(platform, CLIENT_ID, first), bindClientIfAbsent(platform, CLIENT_ID, second)]);
    assert.deepEqual([a.created, b.created], [true, false]);
    assert.deepEqual(b.binding, first);
    assert.equal(await deleteClientBinding(platform, CLIENT_ID, second), false);
    assert.deepEqual(await getClientBinding(platform, CLIENT_ID), first);
    assert.equal(await deleteClientBinding(platform, CLIENT_ID, first), true);
    assert.equal(await getClientBinding(platform, CLIENT_ID), null);
    // No username in the stored value: user id, core, time.
    await bindClientIfAbsent(platform, CLIENT_ID, first);
    assert.deepEqual(Object.keys(JSON.parse(platform._kv.get('oauth-client-binding/' + CLIENT_ID))).sort(), ['boundAt', 'coreId', 'userId']);
    platform._kv.set('oauth-client-binding/' + CLIENT_ID, '{not json');
    await assert.rejects(getClientBinding(platform, CLIENT_ID), /unreadable/);
    // At the token endpoint: a server error, never "unbound".
    await persistClient(platform, boundRow(key));
    const res = await token(platform).catch((err) => err);
    assert.ok(res instanceof Error || res.statusCode === 500, JSON.stringify(res?.body));
  });

  it('[CCB7] audience-bound sessions off on the core: refused, nothing issued', async () => {
    const platform = await seeded();
    const g = glue();
    let res;
    const rows = await auditRows(async () => { res = await token(platform, { g, config: fakeConfig({ 'oauth:audienceBoundSessions': false }) }); });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'unauthorized_client');
    assert.equal(g.calls.issue.length, 0);
    assert.equal(rows.find((r) => r.event === 'oauth.token.client_credentials_refused').payload.reason, 'audience-binding-off');
  });

  it('[CCB9] session limits from the glue: too many sessions is invalid_request, a grant changed meanwhile invalid_grant; a reuse is audited as such', async () => {
    const platform = await seeded();
    let res = await token(platform, { g: glue({ issueError: 'too-many-sessions' }) });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'invalid_request');
    res = await token(platform, { g: glue({ issueError: 'grant-inactive' }) });
    assert.equal(res.body.error, 'invalid_grant');
    const rows = await auditRows(async () => { res = await token(platform, { g: glue({ reused: true }) }); });
    assert.equal(res.statusCode, 200);
    assert.equal(rows.find((r) => r.event === 'oauth.token.issued.client_credentials').payload.reused, true);
  });

  it('[CCB10] a revoked bound client keeps its tombstone while bound; a grant given before the current registration never serves it', async () => {
    const DAY = 86400 * 1000;
    const platform = await seeded();
    const tombstone = 'oauth-client-revoked/' + CLIENT_ID;
    await platform.setPlatformKv(tombstone, JSON.stringify({ revokedAt: Date.now() - 100 * DAY }));
    await platform.setPlatformKv('oauth-client-revoked/other-app', JSON.stringify({ revokedAt: Date.now() - 100 * DAY }));
    // Past the prune age: the unbound client's tombstone goes, the bound one's stays.
    assert.equal(await pruneRevokedClients(platform, 90 * DAY), 1);
    assert.notEqual(await platform.getPlatformKv(tombstone), null);
    const oldGrant = liveGrant({ created: (Date.now() - 101 * DAY) / 1000 });
    assert.equal((await token(platform, { g: glue({ grant: oldGrant }) })).body.error, 'invalid_grant');
    // Released: prunable again.
    await deleteClientBinding(platform, CLIENT_ID);
    assert.equal(await pruneRevokedClients(platform, 90 * DAY), 1);
    assert.equal(await platform.getPlatformKv(tombstone), null);
    // Registered again (`registeredAt` now) and bound again without a consent
    // (the operator's bind): the earlier registration's grant is still refused.
    await persistClient(platform, boundRow(key, { registeredAt: Date.now() }));
    await bindClientIfAbsent(platform, CLIENT_ID, { userId: USER_ID, coreId: CORE_ID, boundAt: Date.now() });
    let res;
    const rows = await auditRows(async () => { res = await token(platform, { g: glue({ grant: oldGrant }) }); });
    assert.equal(res.body.error, 'invalid_grant');
    assert.equal(rows.find((r) => r.event === 'oauth.token.client_credentials_refused').payload.reason, 'no-grant');
    // A grant of the current registration is served.
    assert.equal((await token(platform, { g: glue({ grant: liveGrant({ created: Date.now() / 1000 }) }) })).statusCode, 200);
  });

  it('[CCB12] the row the route read decides too: a suspension or a withdrawn flag not yet on this core\'s copy is seen', async () => {
    const live = await seeded();
    const copy = lagging(live);
    await persistClient(live, boundRow(key, { status: 'suspended' }));
    const g = glue();
    const res = await token(copy, { g });
    assert.deepEqual([res.statusCode, res.body.error], [400, 'unauthorized_client']);
    assert.equal(g.calls.read.length, 0);
    const live2 = await seeded();
    const copy2 = lagging(live2);
    await persistClient(live2, boundRow(key, { grantTypes: ['authorization_code'] }));
    assert.equal((await token(copy2, { g })).body.error, 'unauthorized_client');
  });

  it('[CCB14] dispatch: a Basic header naming an account-backed client next to the bound client\'s assertion takes that client, refused', async () => {
    const platform = await seeded();
    await persistClient(platform, {
      clientId: 'app-acct',
      redirectUris: ['https://app.example.com/cb'],
      scope: ['pryv:read'],
      grantTypes: ['client_credentials'],
      accountUserId: USER_ID,
      clientSecretHash: secret.hash,
      tokenEndpointAuthMethod: 'client_secret_basic',
    });
    const g = glue();
    const res = fakeRes();
    await handleToken({
      config: fakeConfig(),
      platform,
      resolveUsername: async () => 'alice',
      resolveAccountUserId: async () => USER_ID,
      mintClientAccess: async () => { throw new Error('not reached'); },
      boundClientCredentials: { readBoundGrant: g.readBoundGrant, meetWithGrant: g.meetWithGrant, issueBoundSession: g.issueBoundSession },
    })({
      headers: { authorization: 'Basic ' + Buffer.from('app-acct:' + secret.plaintext).toString('base64') },
      body: { grant_type: 'client_credentials', client_id: CLIENT_ID, client_assertion: await assertionOf(key), client_assertion_type: CLIENT_ASSERTION_TYPE },
    }, res);
    assert.equal(res.statusCode, 401, JSON.stringify(res.body));
    assert.deepEqual(g.calls, { read: [], meet: [], issue: [] });
  });

  describe('[CCB11] the binding at the consent', () => {
    const REDIRECT = 'https://app.example.com/redirect';
    const VERIFIER = 'v'.repeat(50);
    const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
    const consentConfig = fakeConfig({
      'oauth:consentUrl': 'https://consent.example.com/authorize', 'oauth:stateKey': 'state-key-for-tests-0123456789abcdef', 'auth:adminAccessKey': 'admin',
    });
    const users = { alice: 'u-alice', bob: 'u-bob' };
    const created = (n) => ({ accessId: 'session-' + n, accessToken: 'session-token-' + n, apiEndpoint: 'https://x/', dataGrantAccessId: 'grant-' + n, permissions: [{ streamId: 'a', level: 'read' }] });

    async function stateOf (platform) {
      const res = fakeRes();
      await handleAuthorize({ config: consentConfig, platform })({
        method: 'GET',
        query: { client_id: CLIENT_ID, redirect_uri: REDIRECT, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 's', scope: 'read/a', aud: AUD },
      }, res);
      assert.ok(res.headers.location?.startsWith('https://consent.example.com/'), String(res.headers.location));
      return new URL(res.headers.location).searchParams.get('state');
    }

    async function acceptAs (platform, who, { createAccess, readRegistryGrant = async () => null }) {
      const state = await stateOf(platform);
      const res = fakeRes();
      await handleAccept({
        config: consentConfig,
        platform,
        resolveUser: async () => ({ userId: users[who], username: who }),
        createAccess,
        readRegistryGrant,
      })({ body: { state, username: who, userToken: 'personal', grantedPermissions: [{ streamId: 'a', level: 'read' }] } }, res);
      return res;
    }

    async function offerAs (platform, who) {
      const state = await stateOf(platform);
      const res = fakeRes();
      await handleOffer({
        config: consentConfig,
        platform,
        resolveUser: async () => ({ userId: users[who], username: who, personal: true }),
      })({ body: { state, username: who, userToken: 'personal' } }, res);
      return res;
    }

    it('[CCB11] a failed first consent removes its binding (another account then binds); two accounts racing: one bound, the other refused, one grant', async () => {
      const platform = await seeded({ bind: false });
      const failed = await acceptAs(platform, 'alice', { createAccess: async () => { throw new Error('boom'); } });
      assert.equal(failed.statusCode, 500);
      assert.equal(await getClientBinding(platform, CLIENT_ID), null);
      const bob = await acceptAs(platform, 'bob', { createAccess: async () => created(1) });
      assert.equal(bob.statusCode, 200, JSON.stringify(bob.body));
      assert.equal((await getClientBinding(platform, CLIENT_ID)).userId, 'u-bob');

      const racing = await seeded({ bind: false });
      const calls = [];
      const make = async (p) => { calls.push(p.session.userId); return created(calls.length); };
      const [a, b] = await Promise.all([acceptAs(racing, 'alice', { createAccess: make }), acceptAs(racing, 'bob', { createAccess: make })]);
      const statuses = [a.statusCode, b.statusCode].sort();
      assert.deepEqual(statuses, [200, 403]);
      const refused = a.statusCode === 403 ? a : b;
      assert.equal(refused.body.reason, 'client-bound-elsewhere');
      assert.equal(calls.length, 1);
      assert.equal((await getClientBinding(racing, CLIENT_ID)).userId, calls[0]);
    });

    it('[CCB11b] two consents of one account at once, the binding one failing after the other succeeded: the binding stays', async () => {
      const platform = await seeded({ bind: false });
      let release;
      const otherDone = new Promise((resolve) => { release = resolve; });
      let granted = false;
      const readRegistryGrant = async () => (granted ? { permissions: [{ streamId: 'a', level: 'read' }], aliased: false } : null);
      const first = acceptAs(platform, 'alice', { createAccess: async () => { await otherDone; throw new Error('the concurrent create won'); }, readRegistryGrant });
      // The first request wrote the binding before the second starts.
      for (let i = 0; i < 200 && platform._kv.get('oauth-client-binding/' + CLIENT_ID) == null; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.notEqual(await getClientBinding(platform, CLIENT_ID), null);
      const second = await acceptAs(platform, 'alice', { createAccess: async () => { granted = true; release(); return created(2); }, readRegistryGrant });
      assert.equal(second.statusCode, 200, JSON.stringify(second.body));
      assert.equal((await first).statusCode, 500);
      assert.equal((await getClientBinding(platform, CLIENT_ID)).userId, 'u-alice');
    });

    it('[CCB11c] an account the operator bound beforehand: another is refused at /offer and /accept, the bound one consents', async () => {
      const platform = await seeded({ bind: false });
      await bindClientIfAbsent(platform, CLIENT_ID, { userId: 'u-alice', coreId: CORE_ID, boundAt: Date.now() });
      const offer = await offerAs(platform, 'bob');
      assert.deepEqual([offer.statusCode, offer.body.reason], [403, 'client-bound-elsewhere']);
      const calls = [];
      const accept = await acceptAs(platform, 'bob', { createAccess: async () => { calls.push(1); return created(1); } });
      assert.deepEqual([accept.statusCode, accept.body.reason, calls.length], [403, 'client-bound-elsewhere', 0]);
      assert.equal((await offerAs(platform, 'alice')).statusCode, 200);
      assert.equal((await acceptAs(platform, 'alice', { createAccess: async () => created(2) })).statusCode, 200);
      assert.equal((await getClientBinding(platform, CLIENT_ID)).userId, 'u-alice');
    });
  });
});
