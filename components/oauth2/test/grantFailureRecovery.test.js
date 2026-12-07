/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [OGFR] token grants and revocation under refusals and server failures:
 * a refusal or a failure never spends a token the client still needs, a
 * spent code never leaves its access behind, client_credentials tokens are
 * revocable and introspectable, a wrong-core revocation is never answered as
 * done, and an unreadable client tombstone fails closed.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { handleRefreshToken } from '../src/grants/refresh_token.ts';
import { handleAuthorizationCode } from '../src/grants/authorization_code.ts';
import { handleClientCredentials } from '../src/grants/client_credentials.ts';
import { handleRevoke } from '../src/revocation.ts';
import { handleIntrospect } from '../src/introspection.ts';
import { mintSecret } from '../src/clientSecret.ts';
import * as storage from '../src/storage.ts';
import * as revokedClientsCache from '../src/revokedClientsCache.ts';

const ISSUER = 'https://core.example.com';
const CORE_ID = 'core-a';
const USER_ID = 'u-alice';
const CODE_VERIFIER = 'verifier-1234567890-abcdefg-hijklmnop-qrstuv';
const CODE_CHALLENGE = crypto.createHash('sha256').update(CODE_VERIFIER).digest('base64url');

function fakeConfig (overrides = {}) {
  const m = {
    'service:api': ISSUER,
    'core:id': CORE_ID,
    'oauth:accessTokenTTL': 3600,
    'oauth:refreshTokenTTL': 30 * 24 * 3600,
    'oauth:refreshTokenAbsoluteTTL': 90 * 24 * 3600,
    // Any replay of a rotated token is past the grace window.
    'oauth:refreshReuseGraceSeconds': 0,
    ...overrides,
  };
  return { get: (k) => m[k] };
}

/** In-memory platform store; `failNextWrite(prefix)` makes the next access-state write under `prefix` throw once. */
function fakePlatform (cores = [CORE_ID]) {
  const state = new Map();
  const kv = new Map();
  const failing = new Set();
  return {
    failNextWrite (prefix) { failing.add(prefix); },
    async setAccessState (k, v, exp) {
      for (const prefix of failing) {
        if (k.startsWith(prefix)) {
          failing.delete(prefix);
          throw new Error('platform database did not answer');
        }
      }
      state.set(k, { value: v, expiresAt: exp });
    },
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
      if (e == null || Date.now() > e.expiresAt) return null;
      return e;
    },
    async setPlatformKv (k, v) { kv.set(k, v); },
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvKeys (p) { return [...kv.keys()].filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return [...kv.entries()].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
    async getAllCoreInfos () { return cores.map((id) => ({ id })); },
  };
}

function fakeRes () {
  return {
    statusCode: 200,
    headers: {},
    raw: '',
    body: null,
    setHeader (k, v) { this.headers[k.toLowerCase()] = v; },
    end (b) {
      this.raw = b ?? '';
      this.body = String(this.headers['content-type'] ?? '').includes('json') && b ? JSON.parse(b) : null;
    },
  };
}

const basic = (id, secret) => 'Basic ' + Buffer.from(id + ':' + secret).toString('base64');

async function seedRefresh (platform, token, extra = {}) {
  const now = Date.now();
  await storage.setRefresh(platform, CORE_ID, token, {
    clientId: 'myapp',
    userId: USER_ID,
    scope: ['pryv:read'],
    issuedAt: now,
    lastUsedAt: now,
    expiresAt: now + 3600_000,
    absoluteExpiresAt: now + 7200_000,
    accessId: 'acc-old',
    ...extra,
  });
}

function refreshDeps (platform, calls, overrides = {}) {
  let n = 0;
  return {
    config: fakeConfig(),
    platform,
    resolveUsername: async (userId) => (userId === USER_ID ? 'alice' : null),
    mintRefreshedAccess: async () => { n++; return { accessId: 'acc-new-' + n, accessToken: 'tok-new-' + n, apiEndpoint: 'https://tok@alice.example.com/' }; },
    revokeChain: async (p) => { calls.chains.push(p); },
    revokeAccessLocal: async (p) => { calls.revoked.push(p.accessId); return true; },
    ...overrides,
  };
}

describe('[OGFR] OAuth2: grant refusals and failures leave the client recoverable', () => {
  describe('[OGFR-DPOP] refresh of a DPoP-bound chain', () => {
    it('[RTDP1] no proof, or a proof by another key: refused before the consume; the keyed refresh then works, no chain collapse', async () => {
      const platform = fakePlatform();
      const calls = { chains: [], revoked: [] };
      await seedRefresh(platform, 'RT-BOUND', { jkt: 'JKT-A' });
      const deps = refreshDeps(platform, calls);
      for (const jkt of [null, 'JKT-B']) {
        const refused = await handleRefreshToken(deps, { refresh_token: 'RT-BOUND', client_id: 'myapp' }, jkt);
        assert.equal(refused.ok, false);
        assert.equal(refused.error, 'invalid_dpop_proof');
        assert.ok(await storage.getRefresh(platform, CORE_ID, 'RT-BOUND') != null, 'still live after proof ' + jkt);
        assert.equal(await storage.getRefreshConsumed(platform, CORE_ID, 'RT-BOUND'), null, 'no consumed marker');
      }
      const ok = await handleRefreshToken(deps, { refresh_token: 'RT-BOUND', client_id: 'myapp' }, 'JKT-A');
      assert.equal(ok.ok, true, JSON.stringify(ok));
      assert.equal(ok.body.token_type, 'DPoP');
      assert.deepEqual(calls.chains, []);
      // An unbound chain presented with a proof: refused, left live.
      await seedRefresh(platform, 'RT-UNBOUND');
      const unbound = await handleRefreshToken(deps, { refresh_token: 'RT-UNBOUND', client_id: 'myapp' }, 'JKT-A');
      assert.equal(unbound.error, 'invalid_dpop_proof');
      assert.ok(await storage.getRefresh(platform, CORE_ID, 'RT-UNBOUND') != null);
    });

    it('[RTDP2] a binding that differs only on the consumed row (peek/consume interleaving): refused, the row goes back', async () => {
      const platform = fakePlatform();
      const calls = { chains: [], revoked: [] };
      await seedRefresh(platform, 'RT-RACE', { jkt: 'JKT-A' });
      // The non-consuming read sees no binding once: the check after the consume decides.
      const read = platform.getAccessState;
      let stripped = false;
      platform.getAccessState = async (k) => {
        const e = await read.call(platform, k);
        if (!stripped && e != null && k.startsWith('oauth-rt/')) {
          stripped = true;
          const value = { ...e.value };
          delete value.jkt;
          return { ...e, value };
        }
        return e;
      };
      const deps = refreshDeps(platform, calls);
      const refused = await handleRefreshToken(deps, { refresh_token: 'RT-RACE', client_id: 'myapp' }, null);
      assert.equal(refused.error, 'invalid_dpop_proof');
      assert.ok(await storage.getRefresh(platform, CORE_ID, 'RT-RACE') != null, 'restored');
      const ok = await handleRefreshToken(deps, { refresh_token: 'RT-RACE', client_id: 'myapp' }, 'JKT-A');
      assert.equal(ok.ok, true, JSON.stringify(ok));
      assert.deepEqual(calls.chains, []);
    });
  });

  describe('[OGFR-FAIL] a server failure after the consume', () => {
    it('[RTSF1] refresh: the new refresh row cannot be written: 500, the new access removed, the old token restored and usable', async () => {
      const platform = fakePlatform();
      const calls = { chains: [], revoked: [] };
      await seedRefresh(platform, 'RT-FAIL');
      const deps = refreshDeps(platform, calls);
      platform.failNextWrite('oauth-rt/');
      const failed = await handleRefreshToken(deps, { refresh_token: 'RT-FAIL', client_id: 'myapp' }, null);
      assert.equal(failed.ok, false);
      assert.equal(failed.status, 500);
      assert.equal(failed.error, 'server_error');
      assert.deepEqual(calls.revoked, ['acc-new-1'], 'the unanswered access is removed');
      assert.ok(await storage.getRefresh(platform, CORE_ID, 'RT-FAIL') != null, 'restored');
      const retry = await handleRefreshToken(deps, { refresh_token: 'RT-FAIL', client_id: 'myapp' }, null);
      assert.equal(retry.ok, true, JSON.stringify(retry));
      assert.deepEqual(calls.chains, [], 'the retry is not a reuse');
    });

    it('[ACTH1] authorization code: a throw after the code is consumed still removes the access minted at consent', async () => {
      const platform = fakePlatform();
      await storage.setCode(platform, 'CODE-FAIL', {
        clientId: 'myapp',
        redirectUri: 'https://app.example/cb',
        codeChallenge: CODE_CHALLENGE,
        codeChallengeMethod: 'S256',
        userId: USER_ID,
        scope: ['pryv:read'],
        expiresAt: Date.now() + 60_000,
        accessId: 'acc-consent',
        coreId: CORE_ID,
      });
      const revoked = [];
      platform.failNextWrite('oauth-rt/');
      await assert.rejects(handleAuthorizationCode({
        config: fakeConfig(),
        platform,
        resolveUsername: async (userId) => (userId === USER_ID ? 'alice' : null),
        resolveAccess: async () => ({ accessToken: 'tok-consent', apiEndpoint: 'https://tok-consent@alice.example.com/' }),
        revokeAccessLocal: async (p) => { revoked.push(p.accessId); return true; },
      }, {
        code: 'CODE-FAIL',
        code_verifier: CODE_VERIFIER,
        client_id: 'myapp',
        redirect_uri: 'https://app.example/cb',
      }), /did not answer/);
      assert.deepEqual(revoked, ['acc-consent']);
    });
  });

  describe('[OGFR-CC] client_credentials tokens', () => {
    let appSecret, rsSecret;
    before(async () => {
      appSecret = await mintSecret();
      rsSecret = await mintSecret();
    });

    async function seeded () {
      const platform = fakePlatform([CORE_ID, 'core-b']);
      await storage.setClient(platform, {
        clientId: 'myapp',
        redirectUris: ['https://app.example/cb'],
        scope: ['pryv:read'],
        grantTypes: ['client_credentials'],
        clientSecretHash: appSecret.hash,
        accountUserId: 'u-app',
        updatedAt: 1,
      });
      await storage.setClient(platform, {
        clientId: 'resource-srv',
        redirectUris: ['https://rs.example/cb'],
        scope: ['pryv:read'],
        grantTypes: ['authorization_code'],
        clientSecretHash: rsSecret.hash,
        canIntrospect: true,
        updatedAt: 1,
      });
      return platform;
    }

    async function clientToken (platform) {
      const out = await handleClientCredentials({
        config: fakeConfig(),
        platform,
        mintClientAccess: async () => ({ accessId: 'acc-cc', accessToken: 'tok-cc', apiEndpoint: 'https://tok-cc@app.example.com/' }),
        resolveAccountUserId: async () => null,
        resolveUsername: async (userId) => (userId === 'u-app' ? 'app' : null),
      }, { basic: { client_id: 'myapp', client_secret: appSecret.plaintext } });
      assert.equal(out.ok, true, JSON.stringify(out));
      return out.body.access_token;
    }

    it('[CCIX1] the token is indexed: a resource server introspects it active, the client revokes it (its session deleted)', async () => {
      const platform = await seeded();
      const token = await clientToken(platform);
      const index = await storage.getSessionIndex(platform, token);
      assert.equal(index?.accessId, 'acc-cc');
      assert.equal(index.clientId, 'myapp');
      assert.equal(index.coreId, CORE_ID);

      const intro = fakeRes();
      await handleIntrospect({
        config: fakeConfig(),
        platform,
        introspectAccess: async (p) => (p.accessId === 'acc-cc' ? { permissions: [], created: 1000, expires: 9999999999, subject: null, apiBase: 'https://app.example.com/' } : null),
      })({ headers: { authorization: basic('resource-srv', rsSecret.plaintext) }, body: { token } }, intro);
      assert.equal(intro.statusCode, 200, intro.raw);
      assert.equal(intro.body.active, true, intro.raw);
      assert.equal(intro.body.client_id, 'myapp');

      const sessions = [];
      const rev = fakeRes();
      await handleRevoke({
        config: fakeConfig(),
        platform,
        revokeSession: async (p) => { sessions.push(p); return true; },
      })({ headers: { authorization: basic('myapp', appSecret.plaintext) }, body: { token } }, rev);
      assert.equal(rev.statusCode, 200);
      assert.deepEqual(sessions, [{ userId: 'u-app', accessId: 'acc-cc', clientId: 'myapp' }]);
    });

    it('[RVWC1] a token living on another core, with no core URL lookup wired: 421 without a URL, nothing revoked', async () => {
      const platform = await seeded();
      await storage.setSessionIndex(platform, 'tok-on-b', { userId: 'u-app', accessId: 'acc-b', clientId: 'myapp', coreId: 'core-b', expiresAt: Date.now() + 1e6 });
      const now = Date.now();
      await storage.setRefresh(platform, 'core-b', 'rt-on-b', {
        clientId: 'myapp', userId: 'u-app', scope: [], issuedAt: now, lastUsedAt: now, expiresAt: now + 1e6, absoluteExpiresAt: now + 2e6,
      });
      for (const [token, hint] of [['tok-on-b', undefined], ['rt-on-b', 'refresh_token']]) {
        const sessions = [];
        const res = fakeRes();
        await handleRevoke({
          config: fakeConfig(),
          platform,
          revokeSession: async (p) => { sessions.push(p); return true; },
        })({ headers: { authorization: basic('myapp', appSecret.plaintext) }, body: { token, ...(hint != null ? { token_type_hint: hint } : {}) } }, res);
        assert.equal(res.statusCode, 421, token);
        assert.deepEqual(res.body, { error: 'wrong_core' }, token);
        assert.deepEqual(sessions, [], token);
      }
      assert.ok(await storage.getRefresh(platform, 'core-b', 'rt-on-b') != null);
    });
  });

  describe('[OGFR-TOMB] an unreadable client revoke tombstone', () => {
    beforeEach(() => revokedClientsCache._resetForTests());

    it('[CRTB1] fails closed: every artefact of the client is void, the per-core cache agrees, the prune keeps it', async () => {
      const platform = fakePlatform();
      const values = ['not json', '{}', JSON.stringify({ revokedAt: 'soon' }), 'null', JSON.stringify({ revokedAt: 0 })];
      for (let i = 0; i < values.length; i++) await platform.setPlatformKv('oauth-client-revoked/bad' + i, values[i]);
      await platform.setPlatformKv('oauth-client-revoked/old', JSON.stringify({ revokedAt: 1000 }));
      for (let i = 0; i < values.length; i++) {
        const epoch = await storage.getRevokedAt(platform, 'bad' + i);
        assert.equal(epoch, storage.UNREADABLE_REVOKE_EPOCH, values[i]);
        assert.equal(storage.issuedBeforeClientRevoke(Date.now() + 3600_000, epoch), true, values[i]);
        assert.equal(await revokedClientsCache.getRevokedAt(platform, 'bad' + i, 30), storage.UNREADABLE_REVOKE_EPOCH, values[i]);
      }
      const listed = await storage.listRevokedClients(platform);
      assert.ok(listed.filter((e) => e.clientId.startsWith('bad')).every((e) => e.revokedAt === storage.UNREADABLE_REVOKE_EPOCH));
      assert.equal(await storage.pruneRevokedClients(platform, 3000, 10000), 1, 'only the aged readable one');
      assert.deepEqual((await storage.listRevokedClientIds(platform)).sort(), values.map((_, i) => 'bad' + i));
    });
  });
});
