/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [OAUTH-TKN-PKJ] POST /oauth2/token — private_key_jwt client
 * authentication (RFC 7521/7523) on the authorization_code and
 * client_credentials grants. Real P-256 key pairs + real ES256
 * assertions signed with node:crypto webcrypto — no mocked crypto.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { webcrypto } = require('node:crypto');
const { handleToken: rawHandleToken } = require('../src/routes/token.ts');
const { setCode, setRefresh } = require('../src/storage.ts');
const { mintSecret, authenticateClient } = require('../src/clientSecret.ts');
const { CLIENT_ASSERTION_TYPE } = require('../src/clientAssertion.ts');

const { subtle } = webcrypto;

const ISSUER = 'https://reg.pryv.me';
const TOKEN_ENDPOINT = ISSUER + '/oauth2/token';
const CORE_ID = 'core-a';
const CLIENT_ID = 'myapp';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function fakeConfig (overrides = {}) {
  const m = {
    'service:api': ISSUER,
    'core:id': CORE_ID,
    'oauth:accessTokenTTL': 3600,
    'oauth:refreshTokenTTL': 30 * 24 * 3600,
    'oauth:refreshTokenAbsoluteTTL': 90 * 24 * 3600,
    ...overrides,
  };
  return { get: (k) => m[k] };
}

function fakePlatform () {
  const kv = new Map();
  const state = new Map();
  return {
    async setPlatformKv (k, v) { kv.set(k, v); },
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvKeys (p) { return Array.from(kv.keys()).filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return Array.from(kv.entries()).filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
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
    async consumeAccessState (k) {
      const e = state.get(k); state.delete(k);
      if (e == null) return null;
      if (Date.now() > e.expiresAt) return null;
      return e;
    },
  };
}

function fakeRes () {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader (k, v) { this.headers[k.toLowerCase()] = v; },
    end (b) { this.body = b ? JSON.parse(b) : null; },
  };
}

async function makeKeyPair () {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await subtle.exportKey('jwk', pair.publicKey);
  return { pair, publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } };
}

async function makeAssertion (key, over = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'ES256', typ: 'JWT' };
  const payload = {
    iss: CLIENT_ID,
    sub: CLIENT_ID,
    aud: TOKEN_ENDPOINT,
    jti: 'jti-' + crypto.randomUUID(),
    exp: nowSec + 120,
    iat: nowSec,
    ...over,
  };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.pair.privateKey, Buffer.from(`${h}.${p}`, 'utf8'));
  return `${h}.${p}.${b64url(sig)}`;
}

async function registerClient (platform, meta) {
  await platform.setPlatformKv('oauth-client/' + CLIENT_ID, JSON.stringify({
    clientId: CLIENT_ID,
    redirectUris: ['https://app.example/cb'],
    scope: ['pryv:read', 'pryv:write'],
    grantTypes: ['authorization_code', 'refresh_token', 'client_credentials'],
    accountUserId: 'u-' + CLIENT_ID,
    ...meta,
  }));
}

const VERIFIER = 'verifier-1234567890-abcdefg-hijklmnop-qrstuv';
function challenge (v) {
  return crypto.createHash('sha256').update(v).digest('base64')
    .replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
// The code row carries only the access id; the exchange reads the access
// back from the issuing core's storage.
function handleToken (deps) {
  return rawHandleToken({
    resolveAccess: async () => ({ accessToken: 'tok-u-alice-myapp', apiEndpoint: 'https://alice.pryv.me/' }),
    revokeAccessLocal: async () => {},
    resolveUsername: async (userId) => ({ 'u-alice': 'alice', ['u-' + CLIENT_ID]: CLIENT_ID })[userId] ?? null,
    ...deps,
  });
}
async function seedCode (platform, code) {
  await setCode(platform, code, {
    clientId: CLIENT_ID,
    redirectUri: 'https://app.example/cb',
    codeChallenge: challenge(VERIFIER),
    codeChallengeMethod: 'S256',
    userId: 'u-alice',
    scope: ['pryv:read'],
    expiresAt: Date.now() + 60_000,
    accessId: 'acc-u-alice',
    coreId: CORE_ID,
  });
}
function codeBody (code, assertion, extra = {}) {
  return {
    grant_type: 'authorization_code',
    code,
    code_verifier: VERIFIER,
    client_id: CLIENT_ID,
    redirect_uri: 'https://app.example/cb',
    ...(assertion != null ? { client_assertion: assertion, client_assertion_type: CLIENT_ASSERTION_TYPE } : {}),
    ...extra,
  };
}

const MINT_CLIENT = async ({ username, clientId }) => ({
  accessId: 'acc-cc', accessToken: 'cc-tok-' + clientId, apiEndpoint: 'https://' + username + '.pryv.me/',
});
const RESOLVE_ACCOUNT = async (username) => (username === CLIENT_ID ? 'u-' + username : null);

describe('[OAUTH-TKN-PKJ] /oauth2/token — private_key_jwt client auth', () => {
  let key;
  before(async () => { key = await makeKeyPair(); });

  // A failed authorization_code exchange (after the code is consumed) self-revokes
  // the pre-minted access via an HTTP DELETE. Stub fetch so those revokes do not
  // reach the network (the revoke failure is swallowed either way).
  let originalFetch;
  beforeEach(() => { originalFetch = globalThis.fetch; globalThis.fetch = async () => ({ status: 200 }); });
  afterEach(() => { globalThis.fetch = originalFetch; });

  describe('[OAUTH-TKN-PKJ-AC] authorization_code grant', () => {
    it('[OTPK1] valid assertion authenticates a jwks-registered client → 200', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      await seedCode(platform, 'PKJ-1');
      const handler = handleToken({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler({ body: codeBody('PKJ-1', await makeAssertion(key)) }, res);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.token_type, 'Bearer');
    });

    it('[OTPK2] an assertion signed by an unregistered key → 401 invalid_client', async () => {
      const other = await makeKeyPair();
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      await seedCode(platform, 'PKJ-2');
      const handler = handleToken({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler({ body: codeBody('PKJ-2', await makeAssertion(other)) }, res);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.error, 'invalid_client');
    });

    it('[OTPK3] jti single-use: replaying the same assertion jti → 401 invalid_client', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      await seedCode(platform, 'PKJ-3a');
      await seedCode(platform, 'PKJ-3b');
      const handler = handleToken({ config: fakeConfig(), platform });
      const assertion = await makeAssertion(key, { jti: 'replay-once' });
      const r1 = fakeRes();
      await handler({ body: codeBody('PKJ-3a', assertion) }, r1);
      assert.equal(r1.statusCode, 200, JSON.stringify(r1.body));
      // Same assertion (same jti) again on a fresh code → refused.
      const r2 = fakeRes();
      await handler({ body: codeBody('PKJ-3b', assertion) }, r2);
      assert.equal(r2.statusCode, 401);
      assert.equal(r2.body.error, 'invalid_client');
    });

    it('[OTPK4] a bad assertion fails even when a valid secret is also presented (precedence)', async () => {
      const other = await makeKeyPair();
      const { plaintext, hash } = await mintSecret();
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] }, clientSecretHash: hash });
      await seedCode(platform, 'PKJ-4a');
      await seedCode(platform, 'PKJ-4b');
      const handler = handleToken({ config: fakeConfig(), platform });
      // Bad assertion (wrong key) + valid secret → assertion takes precedence → 401.
      const r1 = fakeRes();
      await handler({ body: codeBody('PKJ-4a', await makeAssertion(other), { client_secret: plaintext }) }, r1);
      assert.equal(r1.statusCode, 401);
      assert.equal(r1.body.error, 'invalid_client');
      // Same client authenticates fine with the secret alone (no assertion).
      const r2 = fakeRes();
      await handler({ body: codeBody('PKJ-4b', null, { client_secret: plaintext }) }, r2);
      assert.equal(r2.statusCode, 200, JSON.stringify(r2.body));
    });

    it('[OTPK5] wrong client_assertion_type → 401 invalid_client', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      await seedCode(platform, 'PKJ-5');
      const handler = handleToken({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler({ body: codeBody('PKJ-5', await makeAssertion(key), { client_assertion_type: 'wrong-type' }) }, res);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.error, 'invalid_client');
    });

    it('[OTPK6] an assertion with an aud for a different server → 401 invalid_client', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      await seedCode(platform, 'PKJ-6');
      const handler = handleToken({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler({ body: codeBody('PKJ-6', await makeAssertion(key, { aud: 'https://evil.example/oauth2/token' })) }, res);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.error, 'invalid_client');
    });
  });

  describe('[OAUTH-TKN-PKJ-CC] client_credentials grant', () => {
    function ccDeps (platform) {
      return { config: fakeConfig(), platform, mintClientAccess: MINT_CLIENT, resolveAccountUserId: RESOLVE_ACCOUNT };
    }
    it('[OTPK7] valid assertion → 200 with access_token, NO refresh_token', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      const handler = handleToken(ccDeps(platform));
      const res = fakeRes();
      await handler({ body: { grant_type: 'client_credentials', client_id: CLIENT_ID, client_assertion: await makeAssertion(key), client_assertion_type: CLIENT_ASSERTION_TYPE } }, res);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.token_type, 'Bearer');
      assert.equal(res.body.refresh_token, undefined);
    });

    it('[OTPK8] wrong-key assertion → 401 invalid_client', async () => {
      const other = await makeKeyPair();
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      const handler = handleToken(ccDeps(platform));
      const res = fakeRes();
      await handler({ body: { grant_type: 'client_credentials', client_id: CLIENT_ID, client_assertion: await makeAssertion(other), client_assertion_type: CLIENT_ASSERTION_TYPE } }, res);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.error, 'invalid_client');
    });

    it('[OTPK9] a jwks-only client presenting NO credential → 401 invalid_client', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      const handler = handleToken(ccDeps(platform));
      const res = fakeRes();
      await handler({ body: { grant_type: 'client_credentials', client_id: CLIENT_ID } }, res);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.error, 'invalid_client');
    });

    it('[OTPK10] jti single-use across client_credentials calls', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      const handler = handleToken(ccDeps(platform));
      const assertion = await makeAssertion(key, { jti: 'cc-once' });
      const r1 = fakeRes();
      await handler({ body: { grant_type: 'client_credentials', client_id: CLIENT_ID, client_assertion: assertion, client_assertion_type: CLIENT_ASSERTION_TYPE } }, r1);
      assert.equal(r1.statusCode, 200, JSON.stringify(r1.body));
      const r2 = fakeRes();
      await handler({ body: { grant_type: 'client_credentials', client_id: CLIENT_ID, client_assertion: assertion, client_assertion_type: CLIENT_ASSERTION_TYPE } }, r2);
      assert.equal(r2.statusCode, 401);
      assert.equal(r2.body.error, 'invalid_client');
    });
  });
  describe('[OAUTH-TKN-PKJ-JTI] the jti stays burnt for as long as the assertion is accepted', () => {
    // The platform store judges a burn's expiry on the real clock; the
    // assertion's acceptance is judged on the injected one.
    const realSec = () => Math.floor(Date.now() / 1000);
    function burnRecorder (platform) {
      const burns = [];
      const setIfAbsent = platform.setAccessStateIfAbsent.bind(platform);
      platform.setAccessStateIfAbsent = async (k, v, exp) => { burns.push({ key: k, expiresAt: exp }); return await setIfAbsent(k, v, exp); };
      return burns;
    }
    const present = (platform, assertion, nowMs) => authenticateClient({
      client: { jwks: { keys: [key.publicJwk] } },
      clientId: CLIENT_ID,
      assertion,
      assertionType: CLIENT_ASSERTION_TYPE,
      platform,
      expectedAudiences: [TOKEN_ENDPOINT],
      now: nowMs,
    });

    it('[CAJ1] an assertion used before its exp and presented again within the tolerance after it is refused', async () => {
      const platform = fakePlatform();
      const exp = realSec() - 10;
      const assertion = await makeAssertion(key, { exp, iat: exp - 60 });
      const first = await present(platform, assertion, (exp - 10) * 1000);
      assert.equal(first.ok, true, JSON.stringify(first));
      const replay = await present(platform, assertion, (exp + 10) * 1000);
      assert.equal(replay.ok, false, 'replayed at exp + 10');
    });

    it('[CAJ2] an assertion first presented within the tolerance after its exp is accepted once, then refused', async () => {
      const platform = fakePlatform();
      const burns = burnRecorder(platform);
      const exp = realSec() - 30;
      const assertion = await makeAssertion(key, { exp, iat: exp - 60 });
      const first = await present(platform, assertion, Date.now());
      assert.equal(first.ok, true, JSON.stringify(first));
      const replay = await present(platform, assertion, Date.now());
      assert.equal(replay.ok, false);
      assert.equal(burns[0].expiresAt, (exp + 60) * 1000, 'burnt until exp + the tolerance');
    });

    it('[CAJ3] past the tolerance the assertion is refused as expired, as before; a fractional exp is burnt to the end of its acceptance', async () => {
      const platform = fakePlatform();
      const burns = burnRecorder(platform);
      const exp = realSec() - 61;
      const expired = await present(platform, await makeAssertion(key, { exp, iat: exp - 60 }), Date.now());
      assert.equal(expired.ok, false);
      assert.equal(burns.length, 0, 'nothing burnt for a refused assertion');
      // Accepted while floor(now) < exp + 60: with exp = X.5, up to X + 61.
      const x = realSec() - 30;
      const fractional = await makeAssertion(key, { exp: x + 0.5, iat: x - 60 });
      assert.equal((await present(platform, fractional, (x + 60) * 1000 + 900)).ok, true, 'accepted in the last second');
      assert.equal(burns[0].expiresAt, (x + 61) * 1000);
    });
  });

  describe('[OAUTH-TKN-PKJ-ID] client named by the assertion alone (no client_id in the body)', () => {
    function assertionOnly (body, assertion, type = CLIENT_ASSERTION_TYPE) {
      const { client_id: _omitted, ...rest } = body;
      return { ...rest, client_assertion: assertion, client_assertion_type: type };
    }
    async function seedRefreshFor (platform, token) {
      const now = Date.now();
      await setRefresh(platform, CORE_ID, token, {
        clientId: CLIENT_ID,
        userId: 'u-alice',
        scope: ['pryv:read'],
        issuedAt: now,
        lastUsedAt: now,
        expiresAt: now + 3600 * 1000,
        absoluteExpiresAt: now + 7200 * 1000,
      });
    }
    const MINT_REFRESHED = async ({ clientId, username }) => ({
      accessId: 'acc-refreshed', accessToken: 'new-tok-' + clientId, apiEndpoint: 'https://' + username + '.pryv.me/',
    });
    const UNIFORM = { error: 'invalid_client', error_description: 'client authentication failed' };

    it('[OTPA1] code exchange with only grant_type, code, redirect_uri, code_verifier and the assertion → 200', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      await seedCode(platform, 'PKA-1');
      const handler = handleToken({ config: fakeConfig(), platform });
      const res = fakeRes();
      const body = assertionOnly(codeBody('PKA-1'), await makeAssertion(key));
      assert.deepEqual(Object.keys(body).sort(), ['client_assertion', 'client_assertion_type', 'code', 'code_verifier', 'grant_type', 'redirect_uri']);
      await handler({ body }, res);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.token_type, 'Bearer');
      assert.ok(typeof res.body.refresh_token === 'string');
    });

    it('[OTPA2] refresh with the assertion and no client_id → 200; client_credentials too', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      await seedRefreshFor(platform, 'rt-pka-2');
      const handler = handleToken({
        config: fakeConfig(), platform, mintRefreshedAccess: MINT_REFRESHED, mintClientAccess: MINT_CLIENT, resolveAccountUserId: RESOLVE_ACCOUNT,
      });
      const res = fakeRes();
      await handler({ body: assertionOnly({ grant_type: 'refresh_token', refresh_token: 'rt-pka-2' }, await makeAssertion(key)) }, res);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.access_token, 'new-tok-' + CLIENT_ID);
      const cc = fakeRes();
      await handler({ body: assertionOnly({ grant_type: 'client_credentials' }, await makeAssertion(key)) }, cc);
      assert.equal(cc.statusCode, 200, JSON.stringify(cc.body));
      assert.equal(cc.body.access_token, 'cc-tok-' + CLIENT_ID);
    });

    it('[OTPA3] a body client_id or Basic id other than the assertion iss → 401 invalid_client', async () => {
      const { plaintext, hash } = await mintSecret();
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] }, clientSecretHash: hash });
      await platform.setPlatformKv('oauth-client/other-app', JSON.stringify({
        clientId: 'other-app', redirectUris: ['https://app.example/cb'], scope: ['pryv:read'], grantTypes: ['authorization_code'], jwks: { keys: [key.publicJwk] },
      }));
      await seedCode(platform, 'PKA-3a');
      await seedCode(platform, 'PKA-3b');
      const handler = handleToken({ config: fakeConfig(), platform });
      const otherIss = { iss: 'other-app', sub: 'other-app' };
      const r1 = fakeRes();
      await handler({ body: codeBody('PKA-3a', await makeAssertion(key, otherIss)) }, r1);
      assert.equal(r1.statusCode, 401);
      assert.deepEqual(r1.body, UNIFORM);
      const r2 = fakeRes();
      const basicAuth = 'Basic ' + Buffer.from(CLIENT_ID + ':' + plaintext).toString('base64');
      await handler({ headers: { authorization: basicAuth }, body: assertionOnly(codeBody('PKA-3b'), await makeAssertion(key, otherIss)) }, r2);
      assert.equal(r2.statusCode, 401);
      assert.equal(r2.body.error, 'invalid_client');
    });

    it('[OTPA4] iss and sub differ → 401 invalid_client and the code is not used up', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      await seedCode(platform, 'PKA-4');
      const handler = handleToken({ config: fakeConfig(), platform });
      const r1 = fakeRes();
      await handler({ body: assertionOnly(codeBody('PKA-4'), await makeAssertion(key, { sub: 'someone-else' })) }, r1);
      assert.equal(r1.statusCode, 401);
      assert.deepEqual(r1.body, UNIFORM);
      const r2 = fakeRes();
      await handler({ body: assertionOnly(codeBody('PKA-4'), await makeAssertion(key)) }, r2);
      assert.equal(r2.statusCode, 200, JSON.stringify(r2.body));
    });

    it('[OTPA5] malformed assertions, an unknown iss, and a client without a key set all get the same 401 body', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      const { hash } = await mintSecret();
      await platform.setPlatformKv('oauth-client/secret-app', JSON.stringify({
        clientId: 'secret-app', redirectUris: ['https://app.example/cb'], scope: ['pryv:read'], grantTypes: ['authorization_code'], clientSecretHash: hash,
      }));
      await seedCode(platform, 'PKA-5');
      const handler = handleToken({ config: fakeConfig(), platform });
      const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const valid = await makeAssertion(key);
      const cases = {
        'not a JWT': ['not-a-jwt', CLIENT_ASSERTION_TYPE],
        'payload not JSON': [b64({ alg: 'ES256' }) + '.bm90LWpzb24.c2ln', CLIENT_ASSERTION_TYPE],
        'no iss': [b64({ alg: 'ES256' }) + '.' + b64({ sub: CLIENT_ID }) + '.c2ln', CLIENT_ASSERTION_TYPE],
        'wrong assertion type': [valid, 'wrong-type'],
        'unknown iss': [await makeAssertion(key, { iss: 'nobody', sub: 'nobody' }), CLIENT_ASSERTION_TYPE],
        'client without a key set': [await makeAssertion(key, { iss: 'secret-app', sub: 'secret-app' }), CLIENT_ASSERTION_TYPE],
      };
      for (const [name, [assertion, type]] of Object.entries(cases)) {
        const res = fakeRes();
        await handler({ body: assertionOnly(codeBody('PKA-5'), assertion, type) }, res);
        assert.equal(res.statusCode, 401, name);
        assert.deepEqual(res.body, UNIFORM, name);
      }
      // None of them used the code up.
      const ok = fakeRes();
      await handler({ body: assertionOnly(codeBody('PKA-5'), valid) }, ok);
      assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    });

    it('[OTPA6] a refused assertion-only request leaves its DPoP proof unused: the same proof then binds a valid exchange', async () => {
      const platform = fakePlatform();
      await registerClient(platform, { jwks: { keys: [key.publicJwk] } });
      await seedCode(platform, 'PKA-6');
      const bound = [];
      const handler = handleToken({ config: fakeConfig(), platform, bindAccessDpop: async (p) => { bound.push(p.jkt); } });
      const dpopKey = await makeKeyPair();
      const h = b64url(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk: dpopKey.publicJwk }));
      const p = b64url(JSON.stringify({ jti: 'dpop-' + crypto.randomUUID(), htm: 'POST', htu: 'http://api.example.com/oauth2/token', iat: Math.floor(Date.now() / 1000) }));
      const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, dpopKey.pair.privateKey, Buffer.from(`${h}.${p}`, 'utf8'));
      const proof = `${h}.${p}.${b64url(sig)}`;
      const req = (body) => ({ body, originalUrl: '/oauth2/token', url: '/oauth2/token', headers: { host: 'api.example.com', dpop: proof } });
      const refused = fakeRes();
      await handler(req(assertionOnly(codeBody('PKA-6'), await makeAssertion(key, { iss: 'nobody', sub: 'nobody' }))), refused);
      assert.equal(refused.statusCode, 401);
      assert.deepEqual(refused.body, UNIFORM);
      const ok = fakeRes();
      await handler(req(assertionOnly(codeBody('PKA-6'), await makeAssertion(key))), ok);
      assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.token_type, 'DPoP');
      assert.equal(bound.length, 1);
    });
  });
});
