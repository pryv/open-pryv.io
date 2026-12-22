/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [OAXU] token exchange of a shared access at the oauth2 component level: the
 * token route with an in-memory platform store and a toy grammar; the
 * account, access, permission meet and session glue are injected. Also the
 * registry rules of `canExchangeAccess` / `accessExchangeTTL`.
 */

import assert from 'node:assert/strict';
import * as extension from '../src/extension.ts';
import * as scopeGrammar from '../src/scopeGrammar.ts';
import { handleToken } from '../src/routes/token.ts';
import { TOKEN_EXCHANGE, ACCESS_TOKEN_TYPE } from '../src/grants/token_exchange.ts';
import { ACCESS_SUBJECT_TOKEN_TYPE, heldPermissions, requestedPermissions, withForbiddenFeatures } from '../src/grants/access_exchange.ts';
import { persistClient, changedVettedFields, narrowedGrantFields, VETTED_FIELDS } from '../src/clientRegistry.ts';
import { mintSecret } from '../src/clientSecret.ts';
import { getClient, setClient, getSessionIndex, setSessionIndex } from '../src/storage.ts';
import { MAX_ACCESS_EXCHANGE_TTL } from '../src/clientLifetimes.ts';

const ISSUER = 'https://core.example.com';
const CORE_ID = 'core-a';
const AUD = 'https://rs.example.com/rs';
const OTHER_AUD = 'https://other-rs.example.com/api';
const USER_ID = 'u-0001';

function toyExtension () {
  return {
    apiVersion: 1,
    name: 'toy-access-exchange',
    scopeGrammar: {
      parse (scopeString) {
        const tokens = scopeString.split(/\s+/).filter((t) => t !== '');
        return { ok: true, tokens, offer: { permissions: tokens.filter((t) => t.startsWith('read/')).map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
      },
      echo ({ permissions, requestedTokens }) {
        return requestedTokens.filter((t) => permissions.some((p) => 'read/' + p.streamId === t && p.level === 'read'));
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
    async setAccessStateIfAbsent (k, v, exp) { if (state.has(k)) return false; state.set(k, { value: v, expiresAt: exp }); return true; },
    async getAccessState (k) {
      const e = state.get(k);
      if (e == null) return null;
      if (Date.now() > e.expiresAt) { state.delete(k); return null; }
      return e;
    },
    async deleteAccessState (k) { state.delete(k); },
    async consumeAccessState (k) { const e = state.get(k); state.delete(k); return e ?? null; },
    async setPlatformKv (k, v) { kv.set(k, v); },
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvKeys (p) { return [...kv.keys()].filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return [...kv.entries()].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
    async getAllCoreInfos () { return [{ id: CORE_ID }]; },
    _kv: kv,
  };
}

/**
 * `live` whose node-local reads (a read mode given) answer from a snapshot
 * taken at creation, as a lagging replica: a `localHit` miss falls through to
 * the live store. Writes go to `live`.
 */
function lagging (live) {
  const kv = new Map(live._kv);
  return Object.assign(Object.create(live), {
    async getPlatformKv (k, read) {
      if (read == null) return await live.getPlatformKv(k);
      if (kv.has(k)) return kv.get(k);
      return read === 'localHit' ? await live.getPlatformKv(k) : null;
    },
  });
}

function fakeRes () {
  return {
    statusCode: 200,
    headers: {},
    raw: '',
    setHeader (k, v) { this.headers[k.toLowerCase()] = v; },
    end (b) {
      this.raw = b ?? '';
      this.body = b ? JSON.parse(b) : null;
    },
  };
}

const basic = (id, secret) => 'Basic ' + Buffer.from(id + ':' + secret).toString('base64');

const BASE = {
  kind: 'registry',
  redirectUris: ['https://app.example.com/redirect'],
  scope: ['read/a', 'read/b', 'read/c'],
  grantTypes: ['authorization_code'],
  allowedAudiences: [AUD],
  subjectType: 'public',
  tokenEndpointAuthMethod: 'client_secret_basic',
};

let secret;

async function seeded () {
  const platform = fakePlatform();
  const confidential = { ...BASE, clientSecretHash: secret.hash, tokenResponseExtras: { caller_extra: 'yes' } };
  await persistClient(platform, { ...confidential, clientId: 'ax-one', canExchangeAccess: true });
  await persistClient(platform, { ...confidential, clientId: 'no-role', canExchange: true });
  return platform;
}

function sharedAccess (overrides = {}) {
  return {
    username: 'alice',
    accessId: 'shared-1',
    type: 'shared',
    alias: null,
    expires: null,
    permissions: [{ streamId: 'a', level: 'contribute' }, { streamId: 'b', level: 'read' }],
    markers: [],
    formerUsernames: [],
    apiBase: 'https://alice.example.com/',
    version: 'v1',
    ...overrides,
  };
}

/** The glue of the shared-access exchange, recording its calls. */
function glue ({ access = sharedAccess(), remote = false } = {}) {
  const calls = { resolve: [], read: [], meet: [], issue: [] };
  let n = 0;
  return {
    calls,
    resolveSubjectAccount: async (name) => {
      calls.resolve.push(name);
      if (remote) return { kind: 'remote', coreId: 'core-b' };
      return name === 'alice' ? { kind: 'local', userId: USER_ID, isCanonical: true } : null;
    },
    readSubjectAccess: async (p) => {
      calls.read.push(p);
      return p.token === 'shared-token' ? access : null;
    },
    meetWithSubject: async (p) => {
      calls.meet.push(p);
      const permissions = p.requested.filter((r) => p.held.some((h) => h.streamId === r.streamId && h.level !== 'none'));
      return { permissions, hasReach: permissions.length > 0 };
    },
    issueAccessSession: async (p) => {
      calls.issue.push(p);
      n++;
      return { accessId: 'ax-session-' + n, accessToken: 'ax-token-' + n, expires: Math.floor(p.expiresAt / 1000), reused: false };
    },
  };
}

/** Run `body` while recording the audit rows (the debug channel the audit helper writes first). */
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

describe('[OAXU] OAuth2: token exchange of a shared access', () => {
  before(async () => { secret = await mintSecret(); });
  beforeEach(() => {
    extension.setExtension(toyExtension());
    scopeGrammar._resetForTests();
  });
  afterEach(() => extension._resetForTests());

  async function exchange (platform, {
    auth = basic('ax-one', secret.plaintext),
    body = {},
    g = glue(),
    sessionGlue = null,
    coreUrlFor = async (id) => 'https://' + id + '.example.com',
    config = fakeConfig(),
  } = {}) {
    const res = fakeRes();
    await handleToken({
      config,
      platform,
      resolveUsername: async () => 'alice',
      ...(g != null
        ? {
            accessExchange: {
              resolveSubjectAccount: g.resolveSubjectAccount,
              readSubjectAccess: g.readSubjectAccess,
              meetWithSubject: g.meetWithSubject,
              issueAccessSession: g.issueAccessSession,
            },
          }
        : {}),
      ...(sessionGlue ?? {}),
      ...(coreUrlFor != null ? { coreUrlFor } : {}),
    })({
      headers: auth != null ? { authorization: auth } : {},
      body: {
        grant_type: TOKEN_EXCHANGE,
        subject_token: 'shared-token',
        subject_token_type: ACCESS_SUBJECT_TOKEN_TYPE,
        subject_account: 'alice',
        resource: AUD,
        scope: 'read/a read/c',
        ...body,
      },
    }, res);
    return res;
  }

  it('[OAXU1] an unauthenticated caller gets 401 and no audit row; an authenticated one gets a read-only session for the resource', async () => {
    const platform = await seeded();
    const g = glue();
    const rows = await auditRows(async () => {
      for (const auth of [basic('ax-one', 'wrong'), basic('nobody', 'x'), null]) {
        const res = await exchange(platform, { auth, g });
        assert.equal(res.statusCode, 401, res.raw);
        assert.deepEqual(res.body, { error: 'invalid_client', error_description: 'client authentication failed' });
      }
    });
    assert.deepEqual(rows, []);
    assert.deepEqual([g.calls.resolve.length, g.calls.read.length, g.calls.issue.length], [0, 0, 0]);

    let res;
    const okRows = await auditRows(async () => { res = await exchange(platform, { g }); });
    assert.equal(res.statusCode, 200, res.raw);
    assert.equal(res.headers['cache-control'], 'no-store');
    const b = res.body;
    assert.equal(b.access_token, 'ax-token-1');
    assert.equal(b.issued_token_type, ACCESS_TOKEN_TYPE);
    assert.equal(b.token_type, 'Bearer');
    assert.equal(b.scope, 'read/a');
    assert.equal(b.api_base, 'https://alice.example.com/');
    assert.equal(b.caller_extra, 'yes');
    assert.equal(b.refresh_token, undefined);
    assert.equal(b.id_token, undefined);
    assert.equal(b.apiEndpoint, undefined);
    // The meet: the access capped at read, the scope at read.
    assert.deepEqual(g.calls.meet[0].held, [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }]);
    assert.deepEqual(g.calls.meet[0].requested, [{ streamId: 'a', level: 'read' }, { streamId: 'c', level: 'read' }]);
    // The session: the three features forbidden, the resource as audience.
    const issued = g.calls.issue[0];
    assert.equal(issued.audience, AUD);
    assert.equal(issued.subjectAccessId, 'shared-1');
    // The access's version the permissions were computed from goes with them.
    assert.equal(issued.subjectVersion, 'v1');
    assert.equal(issued.clientId, 'ax-one');
    assert.deepEqual(issued.permissions, [
      { streamId: 'a', level: 'read' },
      { feature: 'webhooks', setting: 'forbidden' },
      { feature: 'secretSharing', setting: 'forbidden' },
      { feature: 'accessCreation', setting: 'forbidden' },
    ]);
    const index = await getSessionIndex(platform, 'ax-token-1');
    assert.deepEqual({ ...index, expiresAt: typeof index.expiresAt }, {
      userId: USER_ID,
      accessId: 'ax-session-1',
      clientId: 'ax-one',
      coreId: CORE_ID,
      expiresAt: 'number',
      dataGrantAccessId: 'shared-1',
      coreTokens: [],
      grammarTokens: ['read/a', 'read/c'],
      audience: AUD,
    });
    assert.deepEqual(okRows, [{
      event: 'oauth.token.access_exchanged',
      payload: { clientId: 'ax-one', userId: USER_ID, subjectAccessId: 'shared-1', accessId: 'ax-session-1', audience: AUD, grantedScope: ['read/a'], reused: false },
    }]);
    assert.ok(!JSON.stringify(okRows).includes('shared-token') && !JSON.stringify(okRows).includes('alice'), 'no token nor account name in the audit rows');
  });

  it('[OAXU2] a caller without the role, suspended or under review: unauthorized_client, audited, no lookup', async () => {
    const platform = await seeded();
    const g = glue();
    let res;
    const rows = await auditRows(async () => { res = await exchange(platform, { auth: basic('no-role', secret.plaintext), g }); });
    assert.equal(res.statusCode, 400, res.raw);
    assert.deepEqual(res.body, { error: 'unauthorized_client', error_description: 'client is not registered for access exchange' });
    assert.deepEqual(rows, [{ event: 'oauth.token.access_exchange_refused', payload: { clientId: 'no-role', reason: 'not-entitled' } }]);
    const row = await getClient(platform, 'ax-one');
    for (const [status, text] of [['suspended', 'this client is suspended'], ['review', 'this client is under review']]) {
      await setClient(platform, { ...row, status });
      res = await exchange(platform, { g });
      assert.equal(res.statusCode, 400, res.raw);
      assert.deepEqual(res.body, { error: 'unauthorized_client', error_description: text });
    }
    assert.equal(g.calls.resolve.length, 0);
  });

  it('[OAXU3] request shape: subject_account, resource and scope required; actor token, audience and subject_token_resource refused; no core token in scope', async () => {
    const platform = await seeded();
    const g = glue();
    for (const [body, error, description] of [
      [{ subject_account: undefined }, 'invalid_request', 'subject_account is required'],
      [{ subject_account: 'not a name' }, 'invalid_request', 'subject_account is not an account name'],
      [{ resource: undefined }, 'invalid_request', 'resource is required'],
      [{ resource: [AUD, AUD] }, 'invalid_target', 'one resource per request'],
      [{ scope: undefined }, 'invalid_scope', 'scope is required'],
      [{ scope: '  ' }, 'invalid_scope', 'scope is required'],
      [{ scope: 'read/a offline_access' }, 'invalid_scope', 'offline_access is not available on this exchange'],
      [{ scope: 'openid read/a' }, 'invalid_scope', 'openid is not available on this exchange'],
      [{ actor_token: 'x', actor_token_type: ACCESS_TOKEN_TYPE }, 'invalid_request', 'actor tokens are not supported'],
      [{ audience: AUD }, 'invalid_request', 'audience is not supported on this exchange: name the target with resource'],
      [{ subject_token_resource: AUD }, 'invalid_request', 'subject_token_resource is not supported on this exchange'],
      [{ subject_token: '' }, 'invalid_request', 'subject_token is required'],
      [{ requested_token_type: 'urn:ietf:params:oauth:token-type:jwt' }, 'invalid_request', 'requested_token_type must be ' + ACCESS_TOKEN_TYPE],
    ]) {
      const res = await exchange(platform, { body, g });
      assert.equal(res.statusCode, 400, JSON.stringify(body) + ': ' + res.raw);
      assert.deepEqual(res.body, { error, error_description: description }, JSON.stringify(body));
    }
    assert.equal(g.calls.resolve.length, 0);
    // The account name in any letter case; the requested type spelt out.
    const ok = await exchange(platform, { body: { subject_account: 'ALICE', requested_token_type: ACCESS_TOKEN_TYPE }, g });
    assert.equal(ok.statusCode, 200, ok.raw);
    assert.deepEqual(g.calls.resolve, ['alice']);
  });

  it('[OAXU4] a resource outside the caller\'s list: invalid_target, before any account lookup; the same resource spelt with another case is accepted', async () => {
    const platform = await seeded();
    const g = glue();
    let res;
    const rows = await auditRows(async () => { res = await exchange(platform, { body: { resource: OTHER_AUD }, g }); });
    assert.equal(res.statusCode, 400, res.raw);
    assert.deepEqual(res.body, { error: 'invalid_target', error_description: 'the requested resource is not one this client is registered for' });
    assert.equal(rows[0].payload.reason, 'foreign-audience');
    assert.equal(g.calls.resolve.length, 0);
    res = await exchange(platform, { body: { resource: 'HTTPS://RS.example.com/rs/' }, g });
    assert.equal(res.statusCode, 200, res.raw);
    assert.equal(g.calls.issue[0].audience, AUD);
  });

  it('[OAXU5] an account served by another core: 421 wrong_core with its URL (none when it has no usable one); without the lookup: invalid_grant', async () => {
    const platform = await seeded();
    const g = glue({ remote: true });
    let res = await exchange(platform, { g });
    assert.equal(res.statusCode, 421, res.raw);
    assert.deepEqual(res.body, { error: 'wrong_core', coreUrl: 'https://core-b.example.com' });
    res = await exchange(platform, { g, coreUrlFor: async () => null });
    assert.deepEqual([res.statusCode, res.body], [421, { error: 'wrong_core' }]);
    res = await exchange(platform, { g, coreUrlFor: null });
    assert.equal(res.statusCode, 400, res.raw);
    assert.deepEqual(res.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
    assert.equal(g.calls.read.length, 0);
    // An unknown account: the same answer as an unknown token.
    const local = glue();
    res = await exchange(platform, { g: local, body: { subject_account: 'nobody' } });
    assert.deepEqual(res.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
    res = await exchange(platform, { g: local, body: { subject_token: 'unknown-token' } });
    assert.deepEqual(res.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
  });

  it('[OAXU6] the session-token subject type still takes today\'s path: no dep of this branch is called; each branch answers 500 without its own glue', async () => {
    const platform = await seeded();
    await persistClient(platform, { ...BASE, clientId: 'rs-both', clientSecretHash: secret.hash, canExchange: true, canExchangeAccess: true });
    await setSessionIndex(platform, 'subject-token', {
      userId: USER_ID,
      accessId: 'session-1',
      clientId: 'rs-both',
      coreId: CORE_ID,
      expiresAt: Date.now() + 3600e3,
      dataGrantAccessId: 'grant-1',
      coreTokens: [],
      grammarTokens: ['read/a'],
      audience: AUD,
    });
    const g = glue();
    let reads = 0;
    const sessionGlue = {
      readSubjectSession: async () => {
        reads++;
        const now = Date.now() / 1000;
        return { username: 'alice', created: now - 10, expires: now + 1800, permissions: [{ streamId: 'a', level: 'read' }], subject: USER_ID, aliased: false, apiBase: 'https://alice.example.com/' };
      },
      issueDerivedSession: async (p) => ({ accessId: 'derived-1', accessToken: 'derived-token-1', expires: Math.floor(p.expiresAt / 1000), reused: false }),
    };
    const auth = basic('rs-both', secret.plaintext);
    const res = await exchange(platform, {
      auth, g, sessionGlue, body: { subject_token: 'subject-token', subject_token_type: ACCESS_TOKEN_TYPE, subject_account: undefined, resource: undefined, scope: undefined },
    });
    assert.equal(res.statusCode, 200, res.raw);
    assert.equal(res.body.access_token, 'derived-token-1');
    assert.equal(reads, 1);
    assert.deepEqual([g.calls.resolve.length, g.calls.read.length, g.calls.meet.length, g.calls.issue.length], [0, 0, 0, 0]);
    // Without the session glue: today's type 500, this one works.
    const noSession = await exchange(platform, { auth, g, body: { subject_token: 'subject-token', subject_token_type: ACCESS_TOKEN_TYPE } });
    assert.deepEqual([noSession.statusCode, noSession.body.error_description], [500, 'token exchange is not wired on this deployment']);
    assert.equal((await exchange(platform, { auth, g })).statusCode, 200);
    // Without this branch's glue: 500 for this type only.
    const noAccess = await exchange(platform, { auth, g: null, sessionGlue });
    assert.deepEqual([noAccess.statusCode, noAccess.body.error_description], [500, 'access exchange is not wired on this deployment']);
  });

  it('[OAXU8] a caller ever revoked is decided on its row at the leader: role or audience lost there, refused, nothing minted; a per-user resource names an aliased access\'s alias only', async () => {
    const live = await seeded();
    const platform = lagging(live);
    const row = await getClient(live, 'ax-one');
    await live.setPlatformKv('oauth-client-revoked/ax-one', JSON.stringify({ revokedAt: Date.now() - 60e3 }));
    // This core's copy still holds the role and the audience; the leader does not.
    await setClient(live, { ...row, canExchangeAccess: undefined, updatedAt: Date.now() });
    const g = glue();
    let res = await exchange(platform, { g });
    assert.deepEqual([res.statusCode, res.body.error], [400, 'unauthorized_client'], res.raw);
    await setClient(live, { ...row, allowedAudiences: [OTHER_AUD], updatedAt: Date.now() });
    res = await exchange(platform, { g });
    assert.deepEqual([res.statusCode, res.body.error], [400, 'invalid_target'], res.raw);
    assert.equal(g.calls.issue.length, 0);
    // Back as it was at the leader: minted.
    await setClient(live, { ...row, updatedAt: Date.now() });
    assert.equal((await exchange(platform, { g })).statusCode, 200);

    // Per-user resource: an aliased access is named by its alias only.
    const perUser = fakePlatform();
    await persistClient(perUser, { ...BASE, clientId: 'ax-user', clientSecretHash: secret.hash, canExchangeAccess: true, allowedAudiences: ['https://{username}.example.com/api'] });
    const aliased = glue({ access: sharedAccess({ alias: 'r-abcd1234', apiBase: 'https://r-abcd1234.example.com/' }) });
    const at = (label) => ({ resource: 'https://' + label + '.example.com/api', subject_account: 'alice' });
    const auth = basic('ax-user', secret.plaintext);
    for (const label of ['alice', 'former-alice']) {
      res = await exchange(perUser, { auth, g: aliased, body: at(label) });
      assert.deepEqual(res.body, { error: 'invalid_grant', error_description: 'subject token is not active' }, label);
    }
    res = await exchange(perUser, { auth, g: aliased, body: at('r-abcd1234') });
    assert.equal(res.statusCode, 200, res.raw);
    // A plain access: the username and a former username.
    const plain = glue({ access: sharedAccess({ formerUsernames: ['former-alice'] }) });
    for (const label of ['alice', 'former-alice']) assert.equal((await exchange(perUser, { auth, g: plain, body: at(label) })).statusCode, 200, label);
    res = await exchange(perUser, { auth, g: plain, body: at('r-abcd1234') });
    assert.deepEqual(res.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
  });

  it('[OAXU7] registry: the role needs a confidential registry client with an audience list; the lifetime needs the role and stays within 90 days; both are vetted', async () => {
    const platform = fakePlatform();
    const ok = { ...BASE, clientId: 'reg-ok', clientSecretHash: secret.hash, canExchangeAccess: true, accessExchangeTTL: 30 * 24 * 3600 };
    await persistClient(platform, ok);
    await persistClient(platform, { ...ok, clientId: 'reg-max', accessExchangeTTL: MAX_ACCESS_EXCHANGE_TTL });
    assert.equal(MAX_ACCESS_EXCHANGE_TTL, 90 * 24 * 3600);
    for (const [row, message] of [
      [{ ...BASE, clientId: 'reg-pub', tokenEndpointAuthMethod: 'none', canExchangeAccess: true }, /access exchange needs a confidential client/],
      [{ ...ok, clientId: 'reg-any', allowedAudiences: [], anyAudience: true }, /access exchange needs an audience list/],
      [{ ...ok, clientId: 'reg-flag', canExchangeAccess: 'yes' }, /canExchangeAccess must be true or false/],
      [{ ...ok, clientId: 'reg-ttl', canExchangeAccess: undefined }, /accessExchangeTTL goes with canExchangeAccess only/],
      [{ ...ok, clientId: 'reg-long', accessExchangeTTL: MAX_ACCESS_EXCHANGE_TTL + 1 }, /accessExchangeTTL must be a positive integer/],
      [{ ...ok, clientId: 'reg-zero', accessExchangeTTL: 0 }, /accessExchangeTTL must be a positive integer/],
      [{ ...ok, clientId: 'reg-frac', accessExchangeTTL: 1.5 }, /accessExchangeTTL must be a positive integer/],
      [{ clientId: 'app-acct', redirectUris: ['https://x.example.com/r'], scope: ['pryv:read'], grantTypes: ['authorization_code'], canExchangeAccess: true },
        /access exchange is available to registry clients only/],
    ]) {
      await assert.rejects(() => persistClient(platform, row), message, row.clientId);
    }
    assert.ok(VETTED_FIELDS.includes('canExchangeAccess') && VETTED_FIELDS.includes('accessExchangeTTL'));
    const stored = await getClient(platform, 'reg-ok');
    assert.deepEqual(changedVettedFields(stored, { ...stored, canExchangeAccess: undefined, accessExchangeTTL: undefined }), ['canExchangeAccess', 'accessExchangeTTL']);
    assert.deepEqual(changedVettedFields(stored, { ...stored, accessExchangeTTL: 3600 }), ['accessExchangeTTL']);
    assert.deepEqual(narrowedGrantFields(stored, { ...stored, canExchangeAccess: undefined }), ['canExchangeAccess']);
    // The permission rules the branch applies (pure helpers).
    assert.deepEqual(heldPermissions([
      { streamId: 'a', level: 'manage' }, { streamId: 'b', level: 'contribute' }, { streamId: 'c', level: 'read' },
      { streamId: 'd', level: 'create-only' }, { streamId: 'e', level: 'none' }, { feature: 'selfRevoke', setting: 'forbidden' },
      { feature: 'forcedStreams', streams: ['c', 7] },
    ]), [
      { streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }, { streamId: 'c', level: 'read' },
      { streamId: 'd', level: 'none' }, { streamId: 'e', level: 'none' }, { feature: 'selfRevoke', setting: 'forbidden' },
      { feature: 'forcedStreams', streams: ['c'] },
    ]);
    // A level that cannot read (a write-only scope token) asks for no reach.
    assert.deepEqual(requestedPermissions([
      { streamId: 'a', level: 'manage' }, { streamId: 'b', level: 'none' }, { streamId: 'c', level: 'create-only' },
      { feature: 'webhooks', setting: 'allowed' }, { feature: 'selfAudit', setting: 'forbidden' },
    ]), [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'none' }, { streamId: 'c', level: 'none' }, { feature: 'selfAudit', setting: 'forbidden' }]);
    assert.deepEqual(withForbiddenFeatures([{ streamId: 'a', level: 'read' }, { feature: 'webhooks', setting: 'allowed' }]), [
      { streamId: 'a', level: 'read' },
      { feature: 'webhooks', setting: 'forbidden' },
      { feature: 'secretSharing', setting: 'forbidden' },
      { feature: 'accessCreation', setting: 'forbidden' },
    ]);
  });
});
