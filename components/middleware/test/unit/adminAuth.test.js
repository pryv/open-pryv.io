/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const adminAuthMod = require('../../src/adminAuth.ts');
const adminAuth = adminAuthMod.default;
const { parseAdminAuthorization, allowedPortalOrigins, isPortalCorsRequest } = adminAuthMod;
const { createAdminSession, createSetupSession } = require('business/src/admin/sessions.ts');
const { grantRole, revokeRole } = require('business/src/admin/roles.ts');
const { PERMISSIONS } = require('business/src/admin/permissions.ts');
const { claimFreshPending, markReady } = require('business/src/admin/setupState.ts');
const { isAdminKeyInFullScope } = require('../../src/isAdminKey.ts');
const { signPeerCall } = require('business/src/auth/peerSignature.ts');

/**
 * [ADAU] the /system gate: admin key with its scope, administrator and setup
 * sessions, permissions and step-up, the origin rule and its CORS headers.
 * Over an in-memory platform store (the routes are covered in api-server).
 */

const KEY = 'the-admin-key-for-tests';
const MIN = 60 * 1000;

function memoryStore () {
  const kv = new Map();
  const states = new Map();
  return {
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async setPlatformKv (k, v) { kv.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { if (kv.has(k)) return false; kv.set(k, v); return true; },
    async replacePlatformKvIfValue (k, expected, next) { if (kv.get(k) !== expected) return false; if (next == null) kv.delete(k); else kv.set(k, next); return true; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvEntries (prefix) { return [...kv].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); },
    async setAccessState (k, value, expiresAt) { states.set(k, JSON.parse(JSON.stringify({ value, expiresAt }))); },
    async getAccessState (k) { const e = states.get(k); return e != null && e.expiresAt > Date.now() ? e : null; },
    async deleteAccessState (k) { states.delete(k); },
    async consumeAccessState (k) { const e = states.get(k); states.delete(k); return e != null && e.expiresAt > Date.now() ? e : null; },
    async bumpWindowedCounter () { return null; }
  };
}

function configOf (values) {
  const all = Object.assign({
    'auth:adminAccessKey': KEY,
    'core:url': 'https://core-a.example.org',
    'dns:domain': 'example.org',
    hostedSites: { admin: { proxy: 'https://pages.example.net/portal/' } },
    'portal:site': 'admin'
  }, values);
  return { get: (k) => all[k] };
}

const RULES = {
  'GET /system/admin/users': { auth: 'admin', permission: 'users:read' },
  'GET /system/admin/roles': { auth: 'admin', permission: 'roles:read', breakGlass: true },
  'POST /system/admin/claim-codes': { auth: 'admin', permission: 'claimCodes:mint', breakGlass: true, accepts: ['key', 'session', 'setup'] },
  'POST /system/ext-id/holds': { auth: 'admin', permission: 'extId:read', breakGlass: true, accepts: ['peer', 'key'] },
  'POST /system/delegation/invite': { auth: 'admin', permission: 'delegation:write', breakGlass: true, accepts: ['peer', 'key'] },
  'POST /system/setup/finish': { auth: 'admin', permission: 'setup:write', accepts: ['key', 'setup'] },
  'GET /system/setup/status': { auth: 'public' },
  'POST /system/admin/session': { auth: 'personal' },
  'GET /system/admin/session': { auth: 'admin', permission: null, accepts: ['session'] },
  'GET /system/admin/audit': { auth: 'admin', permission: 'audit:read' },
  'PUT /system/admin/platform-config': { auth: 'admin', permission: 'config:write' }
};

const HOSTINGS = {
  regions: {
    europe: { zones: { ch: { hostings: { 'ch-gva': {}, 'ch-zrh': {} } }, de: { hostings: { 'de-fra': {} } } } },
    america: { zones: { us: { hostings: { 'us-east': {} } } } }
  }
};

function run (gate, { method = 'GET', path, headers = {}, body, query = '' }) {
  const req = { method, path, url: path + query, originalUrl: path + query, headers, body, protocol: 'https', context: {} };
  const set = {};
  const res = { header (k, v) { set[k.toLowerCase()] = v; return res; }, vary () { return res; } };
  return new Promise((resolve) => {
    gate(req, res, (err) => resolve({ err, req, headers: set }));
  });
}

describe('[ADAU] /system gate', function () {
  let db, config, gate;

  function makeGate (values = {}) {
    config = configOf(values);
    gate = adminAuth({ rule: (m, p) => RULES[m + ' ' + p] ?? null, config, store: () => db });
  }

  async function ownerSession (mfaAt = Date.now()) {
    const now = Date.now();
    await grantRole(db, 'admin-1', { role: 'owner', scope: 'platform', grantedBy: 'setup', via: 'setup', now });
    return (await createAdminSession(db, { userId: 'admin-1', homeCore: 'core-b', mfaAt, now, ttlMs: 60 * MIN })).token;
  }

  beforeEach(() => {
    db = memoryStore();
    makeGate();
  });

  it('[ADAU1] parses the session schemes, case-insensitively; anything else is another credential', () => {
    assert.deepEqual(parseAdminAuthorization('AdminSession abc'), { kind: 'session', token: 'abc' });
    assert.deepEqual(parseAdminAuthorization('setupsession xyz'), { kind: 'setup', token: 'xyz' });
    assert.equal(parseAdminAuthorization('AdminSession').kind, 'other');
    assert.equal(parseAdminAuthorization(KEY).kind, 'other');
    assert.equal(parseAdminAuthorization(undefined).kind, 'other');
  });

  it('[ADAU2] admin key, scope full: every admin route; unknown paths go on to the routes', async () => {
    const ok = await run(gate, { path: '/system/admin/users', headers: { authorization: KEY } });
    assert.equal(ok.err, undefined);
    assert.equal(ok.req.adminSubject.kind, 'key');
    assert.equal(ok.req.context.adminSubject.kind, 'key');
    const unknown = await run(gate, { path: '/system/nothing-here', headers: { authorization: KEY } });
    assert.equal(unknown.err, undefined, 'answered 404 by the routes, as before');
    const wrong = await run(gate, { path: '/system/admin/users', headers: { authorization: KEY + 'x' } });
    assert.equal(wrong.err.id, 'unknown-resource');
  });

  it('[ADAU3] admin key, scope break-glass: refused on a normal route, accepted on the break-glass ones', async () => {
    makeGate({ 'auth:adminAccessKeyScope': 'break-glass' });
    assert.equal((await run(gate, { path: '/system/admin/users', headers: { authorization: KEY } })).err.id, 'unknown-resource');
    assert.equal((await run(gate, { method: 'POST', path: '/system/admin/claim-codes', headers: { authorization: KEY } })).err, undefined);
    assert.equal((await run(gate, { path: '/system/admin/roles', headers: { authorization: KEY } })).err, undefined);
    assert.equal((await run(gate, { method: 'POST', path: '/system/ext-id/holds', headers: { authorization: KEY } })).err, undefined);
    // A path the table does not know: refused by the gate (no route served behind its back).
    assert.equal((await run(gate, { path: '/system/nothing-here', headers: { authorization: KEY } })).err.id, 'unknown-resource');
  });

  it('[ADAU11] the admin key outside /system: refused under break-glass, as before under full', () => {
    const full = configOf({});
    const glass = configOf({ 'auth:adminAccessKeyScope': 'break-glass' });
    assert.equal(isAdminKeyInFullScope(KEY, full), true);
    assert.equal(isAdminKeyInFullScope(KEY + 'x', full), false);
    assert.equal(isAdminKeyInFullScope(KEY, glass), false);
  });

  it('[ADAU12] own origin: the request\'s host under https and http (a TLS proxy the core does not trust)', async () => {
    for (const origin of ['https://setup.example.net', 'http://setup.example.net']) {
      const r = await run(gate, { path: '/system/setup/status', headers: { origin, host: 'setup.example.net' } });
      assert.equal(r.err, undefined, origin);
    }
    assert.equal((await run(gate, { path: '/system/setup/status', headers: { origin: 'https://other.example.net', host: 'setup.example.net' } })).err.id, 'unknown-resource');
  });

  it('[ADAU4] admin session: accepted with the permission (from any core), refused without, refused when unknown, on a key-only route, or while setup is pending', async () => {
    const token = await ownerSession();
    const ok = await run(gate, { path: '/system/admin/users', headers: { authorization: 'AdminSession ' + token } });
    assert.equal(ok.err, undefined);
    assert.equal(ok.req.adminSubject.kind, 'session');
    assert.equal(ok.req.adminSubject.userId, 'admin-1');
    assert.ok(ok.req.adminSubject.permissions.has('users:read'));
    assert.equal((await run(gate, { path: '/system/admin/users', headers: { authorization: 'AdminSession ' + 'A'.repeat(43) } })).err.id, 'unknown-resource');
    assert.equal((await run(gate, { method: 'POST', path: '/system/ext-id/holds', headers: { authorization: 'AdminSession ' + token } })).err.id, 'unknown-resource');
    await claimFreshPending(db, { coreId: 'core-a', now: Date.now() });
    assert.equal((await run(gate, { path: '/system/admin/users', headers: { authorization: 'AdminSession ' + token } })).err.id, 'unknown-resource');
    await markReady(db, { by: 'admin-key', now: Date.now() });
    assert.equal((await run(gate, { path: '/system/admin/users', headers: { authorization: 'AdminSession ' + token } })).err, undefined);
  });

  it('[ADAU5] a step-up permission needs a recent second factor (403 step-up), the key does not', async () => {
    const stale = await ownerSession(Date.now() - 6 * MIN);
    const refused = await run(gate, { method: 'POST', path: '/system/admin/claim-codes', headers: { authorization: 'AdminSession ' + stale } });
    assert.equal(refused.err.id, 'forbidden');
    assert.equal(refused.err.data.stepUp, true);
    const fresh = await ownerSession(Date.now());
    assert.equal((await run(gate, { method: 'POST', path: '/system/admin/claim-codes', headers: { authorization: 'AdminSession ' + fresh } })).err, undefined);
    assert.equal((await run(gate, { method: 'POST', path: '/system/admin/claim-codes', headers: { authorization: KEY } })).err, undefined);
  });

  it('[ADAU6] setup session: only while pending, only on the routes that accept one', async () => {
    await claimFreshPending(db, { coreId: 'core-a', now: Date.now() });
    const { token } = await createSetupSession(db, { coreId: 'core-a', now: Date.now() });
    const ok = await run(gate, { method: 'POST', path: '/system/setup/finish', headers: { authorization: 'SetupSession ' + token } });
    assert.equal(ok.err, undefined);
    assert.equal(ok.req.adminSubject.kind, 'setup');
    assert.equal((await run(gate, { path: '/system/admin/users', headers: { authorization: 'SetupSession ' + token } })).err.id, 'unknown-resource');
    await markReady(db, { by: 'setup', now: Date.now() });
    assert.equal((await run(gate, { method: 'POST', path: '/system/setup/finish', headers: { authorization: 'SetupSession ' + token } })).err.id, 'unknown-resource');
  });

  it('[ADAU7] origin rule: a session call from a foreign origin is refused; from the portal, the own or a listed origin it is accepted with CORS for that origin only', async () => {
    makeGate({ 'portal:cors:allowedOrigins': ['https://ops.example.com'] });
    const token = await ownerSession();
    const auth = { authorization: 'AdminSession ' + token };
    const foreign = await run(gate, { path: '/system/admin/users', headers: { ...auth, origin: 'https://evil.example.net' } });
    assert.equal(foreign.err.id, 'unknown-resource');
    assert.equal(foreign.headers['access-control-allow-origin'], undefined);
    for (const origin of ['https://admin.example.org', 'https://core-a.example.org', 'https://ops.example.com']) {
      const r = await run(gate, { path: '/system/admin/users', headers: { ...auth, origin } });
      assert.equal(r.err, undefined, origin);
      assert.equal(r.headers['access-control-allow-origin'], origin);
    }
    // The request's own origin (the built-in setup page on the bare address).
    const own = await run(gate, { path: '/system/setup/status', headers: { origin: 'https://10.0.0.5:3000', host: '10.0.0.5:3000' } });
    assert.equal(own.err, undefined);
    assert.equal((await run(gate, { path: '/system/setup/status', headers: { origin: 'null' } })).err.id, 'unknown-resource');
    // Public and personal routes follow the rule too; no Origin: as before.
    assert.equal((await run(gate, { method: 'POST', path: '/system/admin/session', headers: { origin: 'https://evil.example.net' } })).err.id, 'unknown-resource');
    assert.equal((await run(gate, { method: 'POST', path: '/system/admin/session', headers: {} })).err, undefined);
  });

  it('[ADAU8] origin rule: an admin-key call keeps the API-wide behaviour whatever its Origin', async () => {
    const r = await run(gate, { path: '/system/admin/users', headers: { authorization: KEY, origin: 'https://evil.example.net' } });
    assert.equal(r.err, undefined);
    assert.equal(r.headers['access-control-allow-origin'], undefined, 'left to the API-wide CORS');
    assert.equal(isPortalCorsRequest(config, { method: 'GET', path: '/system/admin/users', headers: { authorization: KEY, origin: 'https://evil.example.net' } }), false);
  });

  it('[ADAU9] the CORS branch: /system calls with an Origin, not a preflight, not the admin key', () => {
    const req = (o) => Object.assign({ method: 'GET', path: '/system/admin/users', headers: { origin: 'https://admin.example.org', authorization: 'AdminSession x' } }, o);
    assert.equal(isPortalCorsRequest(config, req()), true);
    assert.equal(isPortalCorsRequest(config, req({ method: 'OPTIONS' })), false);
    assert.equal(isPortalCorsRequest(config, req({ headers: { authorization: 'AdminSession x' } })), false);
    assert.equal(isPortalCorsRequest(config, req({ path: '/someone/events' })), false);
    assert.equal(isPortalCorsRequest(config, req({ path: '/systemuser/events' })), false);
  });

  it('[ADAU10] portal origins follow the topology', () => {
    const dns = allowedPortalOrigins(configOf({}));
    assert.ok(dns.has('https://admin.example.org'));
    assert.ok(dns.has('https://core-a.example.org'));
    const dnsLess = allowedPortalOrigins(configOf({ 'dnsLess:isActive': true, 'dnsLess:publicUrl': 'http://192.0.2.7:3000/', 'core:url': null, 'dns:domain': null }));
    assert.deepEqual([...dnsLess].sort(), ['http://192.0.2.7:3000']);
  });

  describe('scopes and the local policy', function () {
    /** A session of `userId` holding `grants` ([role, scope, expiresAt?]). */
    async function sessionWith (userId, grants) {
      const now = Date.now();
      for (const [role, scope, expiresAt] of grants) {
        await grantRole(db, userId, { role, scope, grantedBy: 'admin-key', via: 'admin-key', now, expiresAt });
      }
      return 'AdminSession ' + (await createAdminSession(db, { userId, homeCore: 'core-a', mfaAt: now, now: now + 1, ttlMs: 60 * MIN })).token;
    }
    /** The gate of core `coreId` on hosting `hosting`, with `policy` as its admin.localPolicy. */
    function coreGate (coreId, hosting, policy) {
      return adminAuth({
        rule: (m, p) => RULES[m + ' ' + p] ?? null,
        config: configOf({ 'core:id': coreId, 'core:hosting': hosting, hostings: HOSTINGS, 'admin:localPolicy': policy }),
        store: () => db
      });
    }
    const users = (g, authorization) => run(g, { path: '/system/admin/users', headers: { authorization } });
    const audit = (g, authorization) => run(g, { path: '/system/admin/audit', headers: { authorization } });

    it('[ADAU13] a support grant scoped core:B works on core B and answers 404 on core A; on A its session still resolves', async () => {
      const auth = await sessionWith('sup-1', [['support', 'core:core-b']]);
      const onB = await users(coreGate('core-b', 'ch-zrh'), auth);
      assert.equal(onB.err, undefined);
      // Sending invitations is a platform-wide act: a core-scoped grant does not carry it.
      assert.deepEqual(onB.req.adminSubject.denied, [{ permission: 'invitations:write', reason: 'scope' }]);
      const gateA = coreGate('core-a', 'ch-gva');
      const onA = await users(gateA, auth);
      assert.equal(onA.err.id, 'unknown-resource');
      assert.equal(onA.req.adminSubject, undefined);
      // Its own session on its home core A: no permission here, the reasons listed.
      const own = await run(gateA, { path: '/system/admin/session', headers: { authorization: auth } });
      assert.equal(own.err, undefined);
      assert.equal(own.req.adminSubject.permissions.size, 0);
      assert.ok(own.req.adminSubject.denied.length > 0);
      assert.ok(own.req.adminSubject.denied.every((d) => d.reason === 'scope'));
    });

    it('[ADAU14] a zone grant works on every core of the zone, not elsewhere', async () => {
      const auth = await sessionWith('sup-2', [['support', 'zone:ch']]);
      assert.equal((await users(coreGate('core-gva', 'ch-gva'), auth)).err, undefined);
      assert.equal((await users(coreGate('core-zrh', 'ch-zrh'), auth)).err, undefined);
      assert.equal((await users(coreGate('core-fra', 'de-fra'), auth)).err.id, 'unknown-resource');
      assert.equal((await users(coreGate('core-us', 'us-east'), auth)).err.id, 'unknown-resource');
    });

    it('[ADAU15] an operator scoped region:<r> is refused a platform configuration write, accepted at platform', async () => {
      const regional = await sessionWith('op-1', [['operator', 'region:europe']]);
      const g = coreGate('core-gva', 'ch-gva');
      assert.equal((await run(g, { method: 'PUT', path: '/system/admin/platform-config', headers: { authorization: regional } })).err.id, 'unknown-resource');
      assert.equal((await users(g, regional)).err, undefined, 'its core-local reads still work');
      const platformWide = await sessionWith('op-2', [['operator', 'platform']]);
      assert.equal((await run(g, { method: 'PUT', path: '/system/admin/platform-config', headers: { authorization: platformWide } })).err, undefined);
    });

    it('[ADAU16] a platform owner is refused a requireLocalScope permission, accepted once the core lists it in localGrants', async () => {
      const auth = await sessionWith('own-1', [['owner', 'platform']]);
      const strict = coreGate('core-gva', 'ch-gva', { requireLocalScope: ['audit:read'] });
      const refused = await audit(strict, auth);
      assert.equal(refused.err.id, 'unknown-resource');
      const other = await users(strict, auth);
      assert.equal(other.err, undefined, 'its other permissions stay');
      assert.deepEqual(other.req.adminSubject.denied, [{ permission: 'audit:read', reason: 'local-policy' }]);
      const listed = coreGate('core-gva', 'ch-gva', { requireLocalScope: ['audit:read'], localGrants: [{ userId: 'own-1', role: 'owner' }] });
      assert.equal((await audit(listed, auth)).err, undefined);
      // Another core without that policy: accepted as before.
      assert.equal((await audit(coreGate('core-fra', 'de-fra'), auth)).err, undefined);
    });

    it('[ADAU17] a replicated grant scoped core:<that core> does not give a requireLocalScope permission', async () => {
      const auth = await sessionWith('aud-1', [['auditor', 'core:core-gva']]);
      const strict = coreGate('core-gva', 'ch-gva', { requireLocalScope: ['audit:read'] });
      assert.equal((await audit(strict, auth)).err.id, 'unknown-resource');
      assert.equal((await audit(coreGate('core-gva', 'ch-gva'), auth)).err, undefined, 'without the policy it does');
    });

    it('[ADAU18] acceptReplicatedGrants false: only localGrants count on that core, whatever the platform store says', async () => {
      const auth = await sessionWith('own-2', [['owner', 'platform']]);
      const closed = coreGate('core-gva', 'ch-gva', { acceptReplicatedGrants: false });
      assert.equal((await users(closed, auth)).err.id, 'unknown-resource');
      const own = await run(closed, { path: '/system/admin/session', headers: { authorization: auth } });
      assert.equal(own.err, undefined, 'a local policy never blocks the session itself');
      assert.equal(own.req.adminSubject.permissions.size, 0);
      const withLocal = coreGate('core-gva', 'ch-gva', { acceptReplicatedGrants: false, localGrants: [{ userId: 'own-2', role: 'support' }] });
      assert.equal((await users(withLocal, auth)).err, undefined);
      assert.equal((await audit(withLocal, auth)).err.id, 'unknown-resource', 'support holds no audit:read');
    });

    it('[ADAU19] a local grant gives nothing to an account without an active grant in the platform store', async () => {
      const now = Date.now();
      const noRow = 'AdminSession ' + (await createAdminSession(db, { userId: 'loc-1', homeCore: 'core-a', mfaAt: now, now, ttlMs: 60 * MIN })).token;
      const g = coreGate('core-gva', 'ch-gva', { localGrants: [{ userId: 'loc-1', role: 'owner' }, { userId: 'loc-2', role: 'owner' }] });
      assert.equal((await users(g, noRow)).err.id, 'unknown-resource');
      assert.equal((await run(g, { path: '/system/admin/session', headers: { authorization: noRow } })).err.id, 'unknown-resource', 'no session');
      const expired = await sessionWith('loc-2', [['viewer', 'platform', now + 50]]);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal((await users(g, expired)).err.id, 'unknown-resource', 'the only grant expired');
    });

    it('[ADAU20] the admin key and the setup session keep every permission under a strict policy', async () => {
      const strict = coreGate('core-gva', 'ch-gva', { acceptReplicatedGrants: false, requireLocalScope: ['audit:read', 'users:read'] });
      const key = await audit(strict, KEY);
      assert.equal(key.err, undefined);
      assert.equal(key.req.adminSubject.permissions.size, PERMISSIONS.length);
      assert.deepEqual(key.req.adminSubject.denied, []);
      await claimFreshPending(db, { coreId: 'core-a', now: Date.now() });
      const { token } = await createSetupSession(db, { coreId: 'core-a', now: Date.now() });
      const setup = await run(strict, { method: 'POST', path: '/system/setup/finish', headers: { authorization: 'SetupSession ' + token } });
      assert.equal(setup.err, undefined);
      assert.deepEqual(setup.req.adminSubject.denied, []);
    });

    it('[ADAU21] revoking a grant is effective on the next request', async () => {
      const auth = await sessionWith('sup-3', [['support', 'region:europe'], ['viewer', 'platform']]);
      const g = coreGate('core-gva', 'ch-gva');
      assert.equal((await users(g, auth)).err, undefined);
      await revokeRole(db, 'sup-3', { role: 'support', now: Date.now() });
      assert.equal((await users(g, auth)).err.id, 'unknown-resource');
      await revokeRole(db, 'sup-3', { now: Date.now() });
      assert.equal((await run(g, { path: '/system/admin/session', headers: { authorization: auth } })).err.id, 'unknown-resource', 'no grant left: the session ends');
    });

    it('[ADAU22] an invalid local policy fails closed (an error, no subject)', async () => {
      const auth = await sessionWith('own-3', [['owner', 'platform']]);
      const r = await users(coreGate('core-gva', 'ch-gva', { acceptReplicatedGrants: 'maybe' }), auth);
      assert.ok(r.err instanceof Error);
      assert.notEqual(r.err.id, 'unknown-resource', 'not a silent 404: the operator sees the error');
      assert.equal(r.req.adminSubject, undefined);
    });
  });
});

describe('[PRAU] /system gate: signed core-to-core calls', function () {
  const PEER_KEY = 'peer-key-for-tests-0123456789-abcdef';
  const HOLDS = '/system/ext-id/holds';
  const BODY = { username: 'alice', namespace: 'ehr', blindedValue: 'x' };
  let refusals;

  function peerGate (values = {}, peerHosts) {
    refusals = [];
    return adminAuth({
      rule: (m, p) => RULES[m + ' ' + p] ?? null,
      config: configOf(Object.assign({ 'cluster:peerKey': PEER_KEY }, values)),
      store: () => memoryStore(),
      onRefused: (_req, reason) => refusals.push(reason),
      peerHosts
    });
  }
  function signedFor (path, body = BODY, over = {}) {
    return signPeerCall(Object.assign({ key: PEER_KEY, from: 'core-b', to: 'core-a.example.org', method: 'POST', path, body: JSON.stringify(body) }, over));
  }
  function call (g, path, authorization, body = BODY, headers = {}) {
    return run(g, { method: 'POST', path, body, headers: Object.assign({ authorization }, headers) });
  }

  it('[PRAU1] a signed call is admitted on a route that accepts peer, holding that route\'s permission only', async () => {
    const ok = await call(peerGate(), HOLDS, signedFor(HOLDS));
    assert.equal(ok.err, undefined, refusals.join());
    assert.equal(ok.req.adminSubject.kind, 'peer');
    assert.equal(ok.req.adminSubject.peerFrom, 'core-b');
    assert.deepEqual([...ok.req.adminSubject.permissions], ['extId:read']);
    assert.deepEqual(ok.req.adminSubject.denied, []);
    assert.equal(ok.req.context.adminSubject.kind, 'peer');
    // Another configured host of this core (the platform's mapping) is a destination too.
    const mapped = await call(peerGate({}, () => ['core-a.platform.example']), HOLDS, signedFor(HOLDS, BODY, { to: 'core-a.platform.example' }));
    assert.equal(mapped.err, undefined, refusals.join());
    // Its other routes: the invite, signed for it.
    const invite = await call(peerGate(), '/system/delegation/invite', signedFor('/system/delegation/invite', { relId: 'r1' }), { relId: 'r1' });
    assert.equal(invite.err, undefined, refusals.join());
    assert.deepEqual([...invite.req.adminSubject.permissions], ['delegation:write']);
  });

  it('[PRAU2] refused (404) on a route that does not accept peer, on an unknown path, with another key, time, destination or body', async () => {
    const g = peerGate();
    const r1 = await run(g, { path: '/system/admin/users', headers: { authorization: signPeerCall({ key: PEER_KEY, from: 'core-b', to: 'core-a.example.org', method: 'GET', path: '/system/admin/users', body: '{}' }) } });
    assert.equal(r1.err.id, 'unknown-resource');
    assert.deepEqual(refusals, ['peer credential not accepted on this route']);
    assert.equal((await call(g, '/system/nothing-here', signedFor('/system/nothing-here'))).err.id, 'unknown-resource');
    const cases = [
      [signedFor(HOLDS, BODY, { key: 'another-peer-key-0123456789-abcdef' }), BODY, 'bad signature'],
      [signedFor(HOLDS, BODY, { ts: Date.now() - 120_000 }), BODY, 'expired'],
      [signedFor(HOLDS, BODY, { to: 'core-x.example.org' }), BODY, 'other destination'],
      [signedFor(HOLDS), { ...BODY, username: 'mallory' }, 'body mismatch'],
      [signedFor('/system/delegation/invite'), BODY, 'bad signature']
    ];
    for (const [authorization, body, reason] of cases) {
      refusals.length = 0;
      const r = await call(g, HOLDS, authorization, body);
      assert.equal(r.err.id, 'unknown-resource', reason);
      assert.equal(r.req.adminSubject, undefined);
      assert.deepEqual(refusals, ['peer credential: ' + reason]);
    }
    // The request's Host is never a destination.
    refusals.length = 0;
    const byHost = await call(g, HOLDS, signedFor(HOLDS, BODY, { to: 'evil.example.net' }), BODY, { host: 'evil.example.net' });
    assert.equal(byHost.err.id, 'unknown-resource');
    assert.deepEqual(refusals, ['peer credential: other destination']);
    // A browser cannot send one: refused with an Origin, even an allowed one.
    refusals.length = 0;
    const withOrigin = await call(g, HOLDS, signedFor(HOLDS), BODY, { origin: 'https://core-a.example.org' });
    assert.equal(withOrigin.err.id, 'unknown-resource');
    assert.equal(withOrigin.headers['access-control-allow-origin'], undefined);
    assert.deepEqual(refusals, ['peer credential: the request carries an Origin header']);
  });

  it('[PRAU3] refused when cluster.peerKey is not set on the receiver, whatever the mode', async () => {
    for (const values of [{ 'cluster:peerKey': '' }, { 'cluster:peerKey': null, 'cluster:peerAuth': 'signed' }]) {
      const g = peerGate(values);
      const r = await call(g, HOLDS, signedFor(HOLDS));
      assert.equal(r.err.id, 'unknown-resource');
      assert.deepEqual(refusals, ['peer credential: no key configured']);
    }
  });

  it('[PRAU4] signed-only: the admin key is refused on the core-to-core routes, still accepted elsewhere per its scope', async () => {
    const g = peerGate({ 'cluster:peerAuth': 'signed-only' });
    for (const path of [HOLDS, '/system/delegation/invite']) {
      refusals.length = 0;
      const r = await call(g, path, KEY);
      assert.equal(r.err.id, 'unknown-resource', path);
      assert.deepEqual(refusals, ['admin key refused on a core-to-core route (cluster.peerAuth: signed-only)']);
    }
    assert.equal((await run(g, { path: '/system/admin/users', headers: { authorization: KEY } })).err, undefined, 'full scope');
    const glass = peerGate({ 'cluster:peerAuth': 'signed-only', 'auth:adminAccessKeyScope': 'break-glass' });
    assert.equal((await run(glass, { path: '/system/admin/roles', headers: { authorization: KEY } })).err, undefined, 'break-glass route');
    assert.equal((await run(glass, { path: '/system/admin/users', headers: { authorization: KEY } })).err.id, 'unknown-resource');
    assert.equal((await call(g, HOLDS, signedFor(HOLDS))).err, undefined, 'the signed call still is');
  });

  it('[PRAU5] adminKey and signed: the admin key is still accepted on the core-to-core routes, with and without break-glass', async () => {
    for (const mode of [undefined, 'adminKey', 'signed']) {
      for (const scope of [undefined, 'break-glass']) {
        const g = peerGate({ 'cluster:peerAuth': mode, 'auth:adminAccessKeyScope': scope });
        const r = await call(g, HOLDS, KEY);
        assert.equal(r.err, undefined, mode + ' ' + scope + ': ' + refusals.join());
        assert.equal(r.req.adminSubject.kind, 'key');
      }
    }
    // Without a key configured, the admin key still works (nothing changed).
    const off = peerGate({ 'cluster:peerKey': '' });
    assert.equal((await call(off, '/system/delegation/invite', KEY)).err, undefined);
    assert.equal(parseAdminAuthorization(signedFor(HOLDS)).kind, 'peer');
  });

  it('[PRAU7] a signed call with a query string is refused (the query is not signed); the admin key is not concerned', async () => {
    const g = peerGate();
    for (const query of ['?force=true', '?']) {
      refusals.length = 0;
      const r = await run(g, { method: 'POST', path: HOLDS, query, body: BODY, headers: { authorization: signedFor(HOLDS) } });
      assert.equal(r.err.id, 'unknown-resource', query);
      assert.equal(r.req.adminSubject, undefined);
      assert.deepEqual(refusals, ['peer credential: the request carries a query string']);
    }
    assert.equal((await call(g, HOLDS, signedFor(HOLDS))).err, undefined, 'without one: admitted');
    assert.equal((await run(g, { method: 'POST', path: HOLDS, query: '?x=1', body: BODY, headers: { authorization: KEY } })).err, undefined);
  });

  it('[PRAU8] dnsLess.publicUrl is a destination on a single core only (on a multi-core platform it may be shared by every core)', async () => {
    const dnsLess = { 'dnsLess:isActive': true, 'dnsLess:publicUrl': 'https://shared.example.org/' };
    const toShared = signedFor(HOLDS, BODY, { to: 'shared.example.org' });
    for (const single of [undefined, true]) {
      const r = await call(peerGate({ ...dnsLess, 'core:isSingleCore': single }), HOLDS, toShared);
      assert.equal(r.err, undefined, String(single) + ': ' + refusals.join());
    }
    const multi = peerGate({ ...dnsLess, 'core:isSingleCore': false });
    const refused = await call(multi, HOLDS, toShared);
    assert.equal(refused.err.id, 'unknown-resource');
    assert.deepEqual(refusals, ['peer credential: other destination']);
    assert.equal((await call(multi, HOLDS, signedFor(HOLDS))).err, undefined, 'core.url still is a destination');
  });
});

/**
 * [ADTG] script tokens at the gate: the scheme, the admitted subject, each
 * refusal of a known token reaching `onTokenRefused` with its reason (and a
 * 404), an unknown value never reaching it, no CORS header.
 */
describe('[ADTG] script tokens at the /system gate', function () {
  const { mintToken } = require('business/src/admin/tokens.ts');
  const TOKEN_RULES = {
    'GET /system/admin/users': { auth: 'admin', permission: 'users:read', accepts: ['key', 'session', 'token'] },
    'GET /system/admin/managed-storage/accounts/x': { auth: 'admin', permission: 'managedStorage:read', accepts: ['key', 'session', 'token'] },
    'GET /system/admin/roles': { auth: 'admin', permission: 'roles:read', breakGlass: true },
    'POST /system/admin/claim-codes': { auth: 'admin', permission: 'claimCodes:mint', breakGlass: true, accepts: ['key', 'session', 'setup', 'token'] },
    'GET /system/admin/session': { auth: 'admin', permission: null, accepts: ['session', 'token'] },
    'GET /system/setup/status': { auth: 'public' }
  };
  let db, refusals, logged;

  function tokenGate (values = {}) {
    const config = configOf(Object.assign({ 'admin:scriptTokens:accept': true }, values));
    return adminAuth({
      rule: (m, p) => TOKEN_RULES[m + ' ' + p] ?? null,
      config,
      store: () => db,
      onRefused: (_req, reason) => logged.push(reason),
      onTokenRefused: (_req, info) => { refusals.push(info); }
    });
  }

  async function mint (holder = 'adtg-holder', { role = 'auditor', scope = 'platform', permissions = ['users:read', 'managedStorage:read'], now = Date.now(), days = 30 } = {}) {
    await grantRole(db, holder, { role, scope, grantedBy: 'test', via: 'grant', now: now - 1000 });
    return await mintToken(db, { name: 'adtg job', holder, permissions, now, expiresAt: now + days * 24 * 3600 * 1000, createdBy: 'adtg-owner', createdOn: 'core-a' });
  }

  const get = (g, path, authorization, headers = {}) => run(g, { path, headers: Object.assign({ authorization }, headers) });

  beforeEach(() => {
    db = memoryStore();
    refusals = [];
    logged = [];
  });

  it('[ADTG1] the AdminToken scheme, case-insensitively; a raw value is another credential', () => {
    assert.deepEqual(parseAdminAuthorization('AdminToken pryv-adm-abc'), { kind: 'token', token: 'pryv-adm-abc' });
    assert.deepEqual(parseAdminAuthorization('admintoken   pryv-adm-abc  '), { kind: 'token', token: 'pryv-adm-abc' });
    assert.equal(parseAdminAuthorization('AdminToken').kind, 'other');
    assert.equal(parseAdminAuthorization('pryv-adm-abc').kind, 'other');
    assert.equal(parseAdminAuthorization('Bearer pryv-adm-abc').kind, 'other');
  });

  it('[ADTG2] admitted on a route that accepts token, holding the listed permissions its holder has here; no session, no bearer kept', async () => {
    const { token, view } = await mint();
    const ok = await get(tokenGate(), '/system/admin/users', 'AdminToken ' + token);
    assert.equal(ok.err, undefined, logged.join());
    const s = ok.req.adminSubject;
    assert.equal(s.kind, 'token');
    assert.equal(s.userId, 'adtg-holder');
    assert.equal(s.tokenId, view.id);
    assert.equal(s.tokenName, 'adtg job');
    assert.deepEqual([...s.permissions], ['users:read'], 'an auditor holds no managedStorage:read');
    assert.equal(s.session, undefined);
    assert.equal(s.token, undefined);
    assert.ok(!JSON.stringify(s).includes(token.slice(9)), 'no bearer in the subject');
    assert.equal(ok.req.context.adminSubject, s);
    assert.deepEqual(refusals, []);
  });

  it('[ADTG3] every refusal of a known token: 404, onTokenRefused with its reason; an unknown value never reaches it', async () => {
    const { token } = await mint();
    const auth = 'AdminToken ' + token;
    const cases = [
      ['route (no token on it)', tokenGate(), '/system/admin/roles', {}, 'route'],
      ['route (not in the table)', tokenGate(), '/system/nothing-here', {}, 'route'],
      ['route (no permission)', tokenGate(), '/system/admin/session', {}, 'route'],
      ['permission (not held here)', tokenGate(), '/system/admin/managed-storage/accounts/x', {}, 'permission'],
      ['core-policy', tokenGate({ 'admin:scriptTokens:accept': false }), '/system/admin/users', {}, 'core-policy'],
      ['core-policy (absent)', tokenGate({ 'admin:scriptTokens:accept': undefined }), '/system/admin/users', {}, 'core-policy'],
      ['ttl-cap', tokenGate({ 'admin:scriptTokens:maxTtlDays': 10 }), '/system/admin/users', {}, 'ttl-cap'],
      ['origin', tokenGate(), '/system/admin/users', { origin: 'https://core-a.example.org' }, 'origin']
    ];
    for (const [label, g, path, headers, reason] of cases) {
      refusals.length = 0;
      const r = await get(g, path, auth, headers);
      assert.equal(r.err?.id, 'unknown-resource', label);
      assert.equal(r.req.adminSubject, undefined, label);
      assert.equal(refusals.length, 1, label);
      assert.equal(refusals[0].reason, reason, label);
      assert.equal(refusals[0].holder, 'adtg-holder', label);
      assert.equal(refusals[0].tokenId.length, 16, label);
      assert.equal(r.headers['access-control-allow-origin'], undefined, label + ': no CORS header');
    }
    // A step-up permission on a route that (wrongly) lists token: refused too.
    const owner = await mint('adtg-owner-holder', { role: 'owner' });
    refusals.length = 0;
    const stepUp = await run(tokenGate(), { method: 'POST', path: '/system/admin/claim-codes', headers: { authorization: 'AdminToken ' + owner.token } });
    assert.equal(stepUp.err?.id, 'unknown-resource');
    assert.equal(refusals[0].reason, 'permission');
    // Setup pending.
    await claimFreshPending(db, { coreId: 'core-a', now: Date.now() });
    refusals.length = 0;
    assert.equal((await get(tokenGate(), '/system/admin/users', auth)).err?.id, 'unknown-resource');
    assert.equal(refusals[0].reason, 'setup-pending');
    // Unknown values: logged, never recorded.
    refusals.length = 0;
    logged.length = 0;
    for (const value of ['pryv-adm-' + 'A'.repeat(43), 'pryv-adm-short', token.slice(9)]) {
      assert.equal((await get(tokenGate(), '/system/admin/users', 'AdminToken ' + value)).err?.id, 'unknown-resource', value);
    }
    assert.deepEqual(refusals, []);
    assert.deepEqual(logged, ['unknown script token', 'unknown script token', 'unknown script token']);
  });

  it('[ADTG4] expired, revoked, holder without grant: refused with the reason; a token is no admin session, nor a session a token', async () => {
    const now = Date.now();
    const { token, view } = await mint('adtg-holder', { now: now - 40 * 24 * 3600 * 1000, days: 30 });
    const expired = await get(tokenGate(), '/system/admin/users', 'AdminToken ' + token);
    assert.equal(expired.err?.id, 'unknown-resource');
    assert.equal(refusals.pop().reason, 'expired');
    const fresh = await mint('adtg-holder');
    await require('business/src/admin/tokens.ts').revokeToken(db, fresh.view.id, { now, by: 'adtg-owner' });
    assert.equal((await get(tokenGate(), '/system/admin/users', 'AdminToken ' + fresh.token)).err?.id, 'unknown-resource');
    assert.equal(refusals.pop().reason, 'revoked');
    const other = await mint('adtg-other');
    await revokeRole(db, 'adtg-other', { now: Date.now(), force: true });
    assert.equal((await get(tokenGate(), '/system/admin/users', 'AdminToken ' + other.token)).err?.id, 'unknown-resource');
    assert.equal(refusals.pop().reason, 'holder');
    // Sent as a session, it is none; a session token sent as AdminToken is no token.
    const live = await mint('adtg-live');
    assert.equal((await get(tokenGate(), '/system/admin/users', 'AdminSession ' + live.token)).err?.id, 'unknown-resource');
    const session = await createAdminSession(db, { userId: 'adtg-live', homeCore: 'core-a', mfaAt: Date.now(), now: Date.now(), ttlMs: 60 * MIN });
    assert.equal((await get(tokenGate(), '/system/admin/users', 'AdminToken ' + session.token)).err?.id, 'unknown-resource');
    assert.equal((await get(tokenGate(), '/system/admin/users', live.token)).err?.id, 'unknown-resource', 'raw, without the scheme');
    assert.deepEqual(refusals, [], 'none of these names a token');
    assert.ok(view.id);
  });
});
