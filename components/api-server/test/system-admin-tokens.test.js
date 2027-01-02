/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const { uniqueName } = require('test-helpers/src/uniqueName.ts');

/**
 * [SATK] script tokens over HTTP (`Authorization: AdminToken ...`): the mint
 * by a platform owner's session with a recent second factor, for itself or
 * for another role holder; the two reads a token reaches (the account list,
 * an account's managed-store status); the list and the revocation (session,
 * admin key under break-glass, bin/admin.js); every refusal of the mint; a
 * valid token refused (404) on every other route of the /system table and
 * outside /system; the ways a token ends (revoked, expired, holder's role
 * revoked or re-granted, sessions revoked, this core's policy, its cap); the
 * platform trail (the use under `admin-token` with the token id, the
 * refusals with their reason, never the secret); the break-glass scope
 * changes nothing for a token.
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const timestamp = require('unix-timestamp');
const { withInjectedConfig, injectTestConfigSnapshot, childStorageEngineEnv } = require('test-helpers');
const setup = require('business/src/admin/setupState.ts');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { KEYS } = require('business/src/admin/store.ts');
const { TOKEN_PERMISSIONS } = require('business/src/admin/permissions.ts');
const { MAX_LIVE_TOKENS } = require('business/src/admin/tokens.ts');
const { SYSTEM_ROUTES } = require('api-server/src/routes/system-permissions.ts');
const apiMethods = require('audit/src/ApiMethods.ts');
const { setTokenRefusalWindowForTests } = require('api-server/src/routes/tokenRefusalBudget.ts');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const PASSWORD = 'satk-password-123';
const MIN = 60 * 1000;
const DAY = 24 * 3600 * 1000;
const CLI = path.resolve(__dirname, '../../../bin/admin.js');
const TOKEN_ROUTE_KEYS = ['GET /system/admin/managed-storage/accounts/:username', 'GET /system/admin/users'];

describe('[SATK] script tokens', function () {
  this.timeout(120000);

  let db, adminKey, coreId, restoreConfig, usersRepository, auditStorage, trailKept, PLATFORM_TRAIL_USER_ID, managedMounted;
  const usedUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    restoreConfig = injectTestConfigSnapshot({ services: { mfa: { active: false } }, admin: { scriptTokens: { accept: true } } });
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.roles.set')) await require('api-server/src/methods/systemAdminRoles.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.managedStorage.getAccount')) await require('api-server/src/methods/systemManagedStorage.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.adminTokens.create')) await require('api-server/src/methods/systemAdminTokens.ts').default(app.systemAPI);
    if (!app.api.has('auth.delete')) await require('api-server/src/methods/auth/delete.ts').default(app.api);
    const config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    auditStorage = require('storages').auditStorage;
    trailKept = config.get('audit:active') === true && auditStorage?.acceptsPlatformTrail?.() === true;
    PLATFORM_TRAIL_USER_ID = require('storages/interfaces/auditStorage/AuditStorage.ts').PLATFORM_TRAIL_USER_ID;
    managedMounted = (await require('mall').getMall()).storesById.has('_managed');
    await resetAdmin();
  });

  async function resetAdmin () {
    await db.deletePlatformKv(KEYS.setupState);
    for (const prefix of [KEYS.rolePrefix, KEYS.adminTokenPrefix]) {
      for (const { key } of await db.listPlatformKvEntries(prefix)) await db.deletePlatformKv(key);
    }
    await setup.recordLegacyReady(db, { coreId, now: Date.now() });
  }

  afterEach(resetAdmin);

  after(async () => {
    restoreConfig?.();
    await db.deletePlatformKv(KEYS.setupState);
    for (const prefix of [KEYS.rolePrefix, KEYS.adminTokenPrefix]) {
      for (const { key } of await db.listPlatformKvEntries(prefix)) await db.deletePlatformKv(key);
    }
    for (const id of usedUsers) {
      try { await usersRepository.deleteOne(id); } catch (_e) { /* best-effort */ }
    }
  });

  // ------------------------------------------------------------ helpers

  async function freshUser (prefix = 'satk') {
    const username = uniqueName(prefix, 20);
    const fu = await getNewFixture().user(username, { password: PASSWORD });
    usedUsers.push(fu.attrs.id);
    return { username, userId: fu.attrs.id };
  }

  async function grant (userId, role, scope = 'platform', now = Date.now()) {
    await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now });
  }

  /** A session of `userId`; `mfaAt` decides the step-up. */
  async function sessionOf (userId, mfaAt = Date.now()) {
    const now = Date.now();
    return (await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: now + 1, ttlMs: 60 * MIN })).token;
  }

  /** A platform owner (an account of this core) and its fresh session. */
  async function owner () {
    const user = await freshUser('satkown');
    await grant(user.userId, 'owner');
    return { ...user, session: await sessionOf(user.userId) };
  }

  const asSession = (token) => ({ authorization: 'AdminSession ' + token });
  const asToken = (token) => ({ authorization: 'AdminToken ' + token });
  const asKey = () => ({ authorization: adminKey });

  const mintReq = (auth, body) => coreRequest.post('/system/admin/tokens').set(auth).send(body);
  async function mint (session, body = {}) {
    const res = await mintReq(asSession(session), { name: 'satk job', permissions: ['users:read'], ...body });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }
  const users = (token, headers = {}) => coreRequest.get('/system/admin/users').set(asToken(token)).set(headers);
  const keyOf = (secret) => KEYS.adminTokenPrefix + crypto.createHash('sha256').update(secret).digest('hex');
  const examplePath = (p) => p.replace(/:[A-Za-z]+/g, 'x');

  /** Records of `methodId` in a trail since `since` (seconds), waiting for the ones written after the answer. */
  async function trail (userId, methodId, since, atLeast = 1) {
    const deadline = Date.now() + 8000;
    for (;;) {
      const store = await auditStorage.forUser(userId);
      const rows = (await store.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + methodId] }]] }] }))
        .filter((e) => e.time >= since);
      if (rows.length >= atLeast || Date.now() > deadline) return rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  const secondsNow = () => timestamp.now() - 0.001;

  function runCli (args) {
    const res = spawnSync('node', [CLI, ...args], {
      cwd: path.resolve(__dirname, '../../../'),
      env: { ...process.env, ...childStorageEngineEnv() },
      encoding: 'utf8',
      timeout: 90000
    });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  }

  // ------------------------------------------------------------ tests

  it('[SATK1] an owner with a recent second factor mints for itself and for an auditor of this core; each token lists this core\'s accounts; the list shows them active', async () => {
    const own = await owner();
    const minted = await mint(own.session, { name: 'satk nightly', permissions: ['users:read', 'managedStorage:read'], expiresInDays: 7 });
    assert.match(minted.secret, /^pryv-adm-[A-Za-z0-9_-]{43}$/);
    const t = minted.token;
    assert.deepEqual(Object.keys(t).sort(), ['createdAt', 'createdBy', 'createdOn', 'expiresAt', 'holder', 'id', 'name', 'permissions', 'revokedAt', 'revokedBy']);
    assert.equal(t.holder, own.userId);
    assert.equal(t.createdBy, own.userId);
    assert.equal(t.createdOn, coreId);
    assert.equal(t.id.length, 16);
    assert.equal(t.expiresAt - t.createdAt, 7 * DAY);
    assert.deepEqual(t.permissions, ['users:read', 'managedStorage:read']);
    const res = await mintReq(asSession(own.session), { name: 'satk headers', permissions: ['users:read'] });
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body.token.expiresAt - res.body.token.createdAt, 90 * DAY, 'the default lifetime');
    // The row holds no secret.
    const raw = await db.getPlatformKv(keyOf(minted.secret));
    assert.ok(raw != null && !raw.includes(minted.secret.slice(9)));

    const listed = await users(minted.secret);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const byKey = await coreRequest.get('/system/admin/users').set(asKey());
    assert.deepEqual({ total: listed.body.total, users: listed.body.users }, { total: byKey.body.total, users: byKey.body.users }, 'what the admin key lists');

    // A service identity: an account holding auditor at this core.
    const service = await freshUser('satksvc');
    await grant(service.userId, 'auditor', 'core:' + coreId);
    const forService = await mint(own.session, { name: 'satk mailer', holderUserId: service.userId });
    assert.equal(forService.token.holder, service.userId);
    assert.equal(forService.token.createdBy, own.userId);
    assert.equal((await users(forService.secret)).status, 200);

    const list = await coreRequest.get('/system/admin/tokens').set(asSession(own.session));
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.tokens.map((x) => [x.name, x.state]).sort(), [['satk headers', 'active'], ['satk mailer', 'active'], ['satk nightly', 'active']]);
    assert.ok(!JSON.stringify(list.body).includes(minted.secret.slice(9)), 'no secret in the list');
    // `here`: whether this core takes each token now (the row's state is the platform's).
    const nightly = list.body.tokens.find((x) => x.name === 'satk nightly');
    assert.deepEqual(nightly.here, { usable: true, reason: null, permissions: ['users:read', 'managedStorage:read'] });
    await withInjectedConfig({ admin: { scriptTokens: { accept: false, maxTtlDays: 30 } } }, async () => {
      const off = await coreRequest.get('/system/admin/tokens').set(asSession(own.session));
      assert.deepEqual(off.body.tokens.map((x) => [x.name, x.state, x.here.reason]).sort(),
        [['satk headers', 'active', 'core-policy'], ['satk mailer', 'active', 'core-policy'], ['satk nightly', 'active', 'core-policy']]);
    });
    await withInjectedConfig({ admin: { scriptTokens: { maxTtlDays: 30 } } }, async () => {
      const capped = await coreRequest.get('/system/admin/tokens').set(asSession(own.session));
      assert.deepEqual(capped.body.tokens.map((x) => [x.name, x.here.reason]).sort(),
        [['satk headers', 'ttl-cap'], ['satk mailer', 'ttl-cap'], ['satk nightly', null]]);
    });
    // An auditor lists them too, with the admin key under break-glass.
    assert.equal((await coreRequest.get('/system/admin/tokens').set(asSession(await sessionOf(service.userId)))).status, 200);
    await withInjectedConfig({ auth: { adminAccessKeyScope: 'break-glass' } }, async () => {
      assert.equal((await coreRequest.get('/system/admin/tokens').set(asKey())).status, 200);
    });
  });

  it('[SATK2] the managed store status of an account: an owner-held token reads it; the root is never a token\'s', async function () {
    if (!managedMounted) return this.skip();
    const own = await owner();
    const who = await freshUser('satkms');
    const minted = await mint(own.session, { permissions: ['managedStorage:read'] });
    const res = await coreRequest.get('/system/admin/managed-storage/accounts/' + who.username).set(asToken(minted.secret));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.enabled, false);
    for (const method of ['post', 'delete']) {
      assert.equal((await coreRequest[method]('/system/admin/managed-storage/accounts/' + who.username + '/root').set(asToken(minted.secret))).status, 404, method);
    }
    assert.equal((await coreRequest.get('/system/admin/managed-storage/accounts/' + who.username).set(asKey())).body.enabled, false, 'no root was minted');
    // Its own listed permission only: the account list is not on it.
    assert.equal((await users(minted.secret)).status, 404);
    // An auditor holds no managedStorage:read: its token reads nothing there.
    const aud = await freshUser('satkaud');
    await grant(aud.userId, 'auditor');
    const audToken = await mint(own.session, { permissions: ['managedStorage:read'], holderUserId: aud.userId });
    assert.equal((await coreRequest.get('/system/admin/managed-storage/accounts/' + who.username).set(asToken(audToken.secret))).status, 404);
  });

  it('[SATK3] the mint refused: no recent second factor (403), the admin key, a setup session, a non-owner, an owner scoped to a core (404); parameters (400)', async () => {
    const own = await owner();
    const stale = await sessionOf(own.userId, Date.now() - 10 * MIN);
    const since = secondsNow();
    const noStepUp = await mintReq(asSession(stale), { name: 'x', permissions: ['users:read'] });
    assert.equal(noStepUp.status, 403, JSON.stringify(noStepUp.body));
    assert.equal(noStepUp.body.error.data.stepUp, true);
    if (trailKept) {
      const [rec] = await trail(PLATFORM_TRAIL_USER_ID, 'system.adminTokens.create', since);
      assert.ok(rec != null, 'the refusal is recorded');
    }
    for (const scope of ['full', 'break-glass']) {
      await withInjectedConfig({ auth: { adminAccessKeyScope: scope } }, async () => {
        assert.equal((await mintReq(asKey(), { name: 'x', permissions: ['users:read'] })).status, 404, scope);
      });
    }
    const aud = await freshUser('satkaud');
    await grant(aud.userId, 'auditor');
    assert.equal((await mintReq(asSession(await sessionOf(aud.userId)), { name: 'x', permissions: ['users:read'] })).status, 404, 'an auditor');
    const scoped = await freshUser('satkscp');
    await grant(scoped.userId, 'owner', 'core:' + coreId);
    assert.equal((await mintReq(asSession(await sessionOf(scoped.userId)), { name: 'x', permissions: ['users:read'] })).status, 404, 'an owner scoped to this core');

    const bad = async (body, id, label) => {
      const res = await mintReq(asSession(own.session), body);
      assert.equal(res.status, 400, label + ': ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, id, label);
      return res.body.error;
    };
    const outside = await bad({ name: 'x', permissions: ['users:write'] }, 'invalid-parameters-format', 'outside the allow-list');
    assert.deepEqual(outside.data.allowed, [...TOKEN_PERMISSIONS]);
    assert.match(outside.message, /users:read, managedStorage:read/);
    await bad({ name: 'x', permissions: ['roles:grant'] }, 'invalid-parameters-format', 'a step-up permission');
    await bad({ name: 'x', permissions: [] }, 'invalid-parameters-format', 'none');
    await bad({ name: 'x', permissions: ['users:read', 'users:read'] }, 'invalid-parameters-format', 'twice');
    await bad({ name: 'a/b', permissions: ['users:read'] }, 'invalid-parameters-format', 'name');
    await bad({ name: 'x'.repeat(65), permissions: ['users:read'] }, 'invalid-parameters-format', 'long name');
    await bad({ name: 'x', permissions: ['users:read'], expiresInDays: 91 }, 'invalid-parameters-format', 'over the cap');
    await bad({ name: 'x', permissions: ['users:read'], expiresInDays: 0 }, 'invalid-parameters-format', 'zero days');
    await bad({ name: 'x', permissions: ['users:read'], expiresInDays: 1.5 }, 'invalid-parameters-format', 'part of a day');
    await bad({ name: 'x', permissions: ['users:read'], scope: 'platform' }, 'invalid-parameters-format', 'unknown parameter');
    const nobody = await bad({ name: 'x', permissions: ['users:read'], holderUserId: 'satk-no-role-' + cuid().slice(-6) }, 'invalid-operation', 'holder without a role');
    assert.equal(nobody.data.id, 'holder-without-role');
    await withInjectedConfig({ admin: { scriptTokens: { accept: false } } }, async () => {
      const off = await bad({ name: 'x', permissions: ['users:read'] }, 'invalid-operation', 'accept false');
      assert.equal(off.data.id, 'script-tokens-off');
    });
    await withInjectedConfig({ admin: { scriptTokens: { maxTtlDays: 366 } } }, async () => {
      assert.equal((await mintReq(asSession(own.session), { name: 'x', permissions: ['users:read'], expiresInDays: 366 })).status, 201, 'this core\'s cap');
    });
    assert.equal((await coreRequest.get('/system/admin/tokens').set(asKey())).body.tokens.length, 1, 'nothing else written');
  });

  it('[SATK4] a setup session never mints; past the live-token ceiling the mint is refused', async () => {
    const own = await owner();
    await db.deletePlatformKv(KEYS.setupState);
    await setup.claimFreshPending(db, { coreId, now: Date.now() });
    const setupSession = await sessions.createSetupSession(db, { coreId, now: Date.now() });
    assert.equal((await mintReq({ authorization: 'SetupSession ' + setupSession.token }, { name: 'x', permissions: ['users:read'] })).status, 404);
    await resetAdmin();
    await grant(own.userId, 'owner');
    // Rows of live tokens up to the ceiling (written as the mint writes them).
    const now = Date.now();
    for (let i = 0; i < MAX_LIVE_TOKENS; i++) {
      const row = { v: 1, name: 'satk fill ' + i, holder: own.userId, permissions: ['users:read'], createdAt: now, expiresAt: now + DAY, createdBy: own.userId, createdOn: coreId };
      await db.setPlatformKv(KEYS.adminTokenPrefix + crypto.randomBytes(32).toString('hex'), JSON.stringify(row));
    }
    const res = await mintReq(asSession(await sessionOf(own.userId)), { name: 'x', permissions: ['users:read'] });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.error.data.id, 'token-limit-reached');
  });

  it('[SATK5] a valid token gets 404 on every other route of the /system table, the refusals recorded once (the bound); and outside /system', async () => {
    const own = await owner();
    const target = await freshUser('satktgt');
    const minted = await mint(own.session, { permissions: [...TOKEN_PERMISSIONS] });
    const others = SYSTEM_ROUTES.filter((e) => !TOKEN_ROUTE_KEYS.includes(e.method + ' ' + e.path));
    assert.ok(others.length > 100, 'routes: ' + others.length);
    const since = secondsNow();
    for (const e of others) {
      let req = coreRequest[e.method.toLowerCase()](examplePath(e.path)).set(asToken(minted.secret));
      if (e.method !== 'GET' && e.method !== 'DELETE') req = req.set('content-type', 'application/json').send({});
      const res = await req;
      assert.equal(res.status, 404, e.method + ' ' + e.path + ': ' + res.status + ' ' + JSON.stringify(res.body).slice(0, 200));
    }
    if (trailKept) {
      // More than a hundred refusals of one token for one reason within the minute: one record.
      const recs = await trail(PLATFORM_TRAIL_USER_ID, 'admin.token.refused', since, 2);
      assert.equal(recs.length, 1, 'one record for the pair (token, route)');
      const r = recs[0];
      assert.equal(r.content.record.target.tokenId, minted.token.id);
      assert.equal(r.content.record.target.methodId, others[0].methodId ?? undefined, 'the first refused route');
      assert.equal(r.content.record.result.reason, 'route');
      assert.equal(r.content.record.result.suppressed, undefined);
      assert.equal(r.content.record.subject.via, 'admin-token');
      assert.equal(r.content.record.subject.userId, own.userId);
    }
    // Outside /system the header is no credential at all.
    assert.equal((await coreRequest.get('/reg/admin/servers').set(asToken(minted.secret))).status, 404, '/reg/admin');
    const del = await coreRequest.delete('/users/' + target.username).set(asToken(minted.secret));
    // The deletion route answers a refused credential as an unknown resource.
    assert.equal(del.status, 404, 'account deletion: ' + JSON.stringify(del.body));
    assert.equal(del.body.error?.id, 'unknown-resource');
    const call = await coreRequest.get('/' + target.username + '/events').set(asToken(minted.secret));
    assert.ok([401, 403].includes(call.status), 'a user API call: ' + call.status + ' ' + JSON.stringify(call.body));
    assert.ok(await usersRepository.getUserById(target.userId), 'the account is still there');
  });

  it('[SATK6] the ways a token ends or is refused at use: each 404, recorded with its reason', async () => {
    // Every refusal recorded here (no bound): the bound has its own test, [SATK11].
    setTokenRefusalWindowForTests(0);
    try {
      await endsAndRefusals();
    } finally {
      setTokenRefusalWindowForTests(null);
    }
  });

  async function endsAndRefusals () {
    const own = await owner();
    const since = secondsNow();
    const reasons = [];
    const refused = async (res, reason, label) => {
      assert.equal(res.status, 404, label + ': ' + JSON.stringify(res.body));
      reasons.push(reason);
    };
    // Its holder's grant covers another core.
    const other = await freshUser('satkoth');
    await grant(other.userId, 'auditor', 'core:satk-another-core');
    await refused(await users((await mint(own.session, { holderUserId: other.userId })).secret), 'permission', 'a grant of another core');
    // The holder's role revoked, then granted again: the token stays dead.
    const svc = await freshUser('satksvc');
    await grant(svc.userId, 'auditor');
    const t1 = await mint(own.session, { holderUserId: svc.userId });
    assert.equal((await users(t1.secret)).status, 200);
    await roles.revokeRole(db, svc.userId, { now: Date.now(), force: true });
    await refused(await users(t1.secret), 'holder', 'role row deleted');
    await grant(svc.userId, 'auditor');
    await refused(await users(t1.secret), 'holder', 'granted again');
    // `sessions revoke` of the holder.
    const t2 = await mint(own.session, { holderUserId: svc.userId });
    assert.equal((await users(t2.secret)).status, 200);
    await roles.revokeSessionsOf(db, svc.userId, Date.now());
    await refused(await users(t2.secret), 'holder', 'sessions revoked');
    // A token minted for it within the clock tolerance would be refused too: the mint says so.
    const tooSoon = await mintReq(asSession(own.session), { name: 'satk soon', permissions: ['users:read'], holderUserId: svc.userId });
    assert.equal(tooSoon.status, 400, JSON.stringify(tooSoon.body));
    assert.equal(tooSoon.body.error.data.id, 'holder-recently-revoked');
    // An expiring grant that expired.
    const exp = await freshUser('satkexp');
    await roles.grantRole(db, exp.userId, { role: 'auditor', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now(), expiresAt: Date.now() + 3000 });
    const t3 = await mint(own.session, { holderUserId: exp.userId });
    await new Promise((resolve) => setTimeout(resolve, 3100));
    await refused(await users(t3.secret), 'holder', 'grant expired');
    // Expired, revoked, over this core's cap.
    const t4 = await mint(own.session, { expiresInDays: 30 });
    const row = JSON.parse(await db.getPlatformKv(keyOf(t4.secret)));
    await db.setPlatformKv(keyOf(t4.secret), JSON.stringify({ ...row, createdAt: Date.now() - 31 * DAY, expiresAt: Date.now() - DAY }));
    await refused(await users(t4.secret), 'expired', 'expired');
    const t5 = await mint(own.session, { expiresInDays: 30 });
    assert.equal((await coreRequest.delete('/system/admin/tokens/' + t5.token.id).set(asSession(own.session))).status, 200);
    await refused(await users(t5.secret), 'revoked', 'revoked');
    const t6 = await mint(own.session, { expiresInDays: 30 });
    await withInjectedConfig({ admin: { scriptTokens: { maxTtlDays: 10 } } }, async () => {
      await refused(await users(t6.secret), 'ttl-cap', 'over this core\'s cap');
    });
    assert.equal((await users(t6.secret)).status, 200, 'under the default cap');
    // This core's policy.
    await withInjectedConfig({ admin: { scriptTokens: { accept: false } } }, async () => {
      await refused(await users(t6.secret), 'core-policy', 'accept false');
    });
    await withInjectedConfig({ admin: { localPolicy: { acceptReplicatedGrants: false } } }, async () => {
      await refused(await users(t6.secret), 'permission', 'replicated grants refused');
    });
    await withInjectedConfig({ admin: { localPolicy: { acceptReplicatedGrants: false, localGrants: [{ userId: own.userId, role: 'support' }] } } }, async () => {
      assert.equal((await users(t6.secret)).status, 200, 'a local grant gives it back');
    });
    await withInjectedConfig({ admin: { localPolicy: { requireLocalScope: ['users:read'] } } }, async () => {
      await refused(await users(t6.secret), 'permission', 'requireLocalScope');
    });
    // A browser: refused, no CORS header.
    const fromBrowser = await users(t6.secret, { origin: 'https://evil.example.net' });
    await refused(fromBrowser, 'origin', 'with an Origin');
    assert.equal(fromBrowser.headers['access-control-allow-origin'], undefined);
    // Setup pending.
    await db.deletePlatformKv(KEYS.setupState);
    await setup.claimFreshPending(db, { coreId, now: Date.now() });
    await refused(await users(t6.secret), 'setup-pending', 'setup pending');
    await db.deletePlatformKv(KEYS.setupState);
    await setup.recordLegacyReady(db, { coreId, now: Date.now() });
    assert.equal((await users(t6.secret)).status, 200, 'setup ready again');
    // Not a token: never recorded.
    const unknownSince = secondsNow();
    assert.equal((await coreRequest.get('/system/admin/users').set('authorization', t6.secret)).status, 404, 'raw, without the scheme');
    assert.equal((await coreRequest.get('/system/admin/users').set(asSession(t6.secret))).status, 404, 'as AdminSession');
    assert.equal((await coreRequest.get('/system/admin/users').set(asToken(own.session))).status, 404, 'a session token as AdminToken');
    assert.equal((await coreRequest.get('/system/admin/users').set(asToken('pryv-adm-' + 'Z'.repeat(43)))).status, 404, 'an unknown token');
    if (trailKept) {
      const recs = await trail(PLATFORM_TRAIL_USER_ID, 'admin.token.refused', since, reasons.length);
      assert.deepEqual(recs.filter((r) => r.time < unknownSince).map((r) => r.content.record.result.reason).sort(), [...reasons].sort());
      assert.equal(recs.filter((r) => r.time >= unknownSince).length, 0, 'nothing recorded for what names no token');
    }
  }

  it('[SATK11] the refusal records are bounded per token and reason: one per window, the next with `suppressed`; also on a core that takes no token', async () => {
    const own = await owner();
    const minted = await mint(own.session, { permissions: ['users:read'] });
    setTokenRefusalWindowForTests(1500);
    try {
      const since = secondsNow();
      for (let i = 0; i < 6; i++) assert.equal((await coreRequest.get('/system/admin/roles').set(asToken(minted.secret))).status, 404);
      // Another reason of the same token has its own window.
      await withInjectedConfig({ admin: { scriptTokens: { accept: false } } }, async () => {
        for (let i = 0; i < 3; i++) assert.equal((await users(minted.secret)).status, 404, 'accept false');
      });
      await new Promise((resolve) => setTimeout(resolve, 1600));
      assert.equal((await coreRequest.get('/system/admin/roles').set(asToken(minted.secret))).status, 404);
      if (trailKept) {
        const recs = await trail(PLATFORM_TRAIL_USER_ID, 'admin.token.refused', since, 3);
        const byReason = recs.map((r) => [r.content.record.result.reason, r.content.record.result.suppressed ?? 0]).sort();
        assert.deepEqual(byReason, [['core-policy', 0], ['route', 0], ['route', 5]], JSON.stringify(recs.map((r) => r.content.record.result)));
      }
    } finally {
      setTokenRefusalWindowForTests(null);
    }
  });

  it('[SATK7] revoke: by a session with a recent second factor (idempotent), by the admin key under break-glass, by bin/admin.js; unknown ids', async () => {
    const own = await owner();
    const a = await mint(own.session, { name: 'satk a' });
    const del = (id, auth) => coreRequest.delete('/system/admin/tokens/' + id).set(auth);
    const stale = await sessionOf(own.userId, Date.now() - 10 * MIN);
    assert.equal((await del(a.token.id, asSession(stale))).status, 403, 'a step-up act');
    const first = await del(a.token.id, asSession(own.session));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.token.revokedBy, own.userId);
    const again = await del(a.token.id, asSession(own.session));
    assert.equal(again.status, 200, 'idempotent');
    assert.equal(again.body.token.revokedAt, first.body.token.revokedAt);
    assert.equal((await users(a.secret)).status, 404);
    assert.equal((await del('0123456789abcdef', asSession(own.session))).status, 404, 'unknown');
    assert.equal((await del('not-an-id', asSession(own.session))).status, 404, 'malformed');
    const b = await mint(own.session, { name: 'satk b' });
    await withInjectedConfig({ auth: { adminAccessKeyScope: 'break-glass' } }, async () => {
      const byKey = await del(b.token.id, asKey());
      assert.equal(byKey.status, 200, JSON.stringify(byKey.body));
      assert.equal(byKey.body.token.revokedBy, 'admin-key');
    });
    assert.equal((await users(b.secret)).status, 404);
    // An auditor lists, does not revoke.
    const aud = await freshUser('satkaud');
    await grant(aud.userId, 'auditor');
    const c = await mint(own.session, { name: 'satk c' });
    assert.equal((await del(c.token.id, asSession(await sessionOf(aud.userId)))).status, 404);
    // The shell tool.
    const list = runCli(['tokens', 'list', '--json']);
    assert.equal(list.status, 0, list.stderr);
    const listed = JSON.parse(list.stdout).tokens;
    assert.deepEqual(listed.map((t) => [t.name, t.state]).sort(), [['satk a', 'revoked'], ['satk b', 'revoked'], ['satk c', 'active']]);
    assert.ok(!list.stdout.includes(c.secret.slice(9)));
    const text = runCli(['tokens', 'list']);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, new RegExp(c.token.id + '\\tactive\\t"satk c"'));
    const since = secondsNow();
    const revoked = runCli(['tokens', 'revoke', c.token.id]);
    assert.equal(revoked.status, 0, revoked.stderr);
    assert.match(revoked.stdout, /Revoked/);
    assert.equal((await users(c.secret)).status, 404);
    assert.equal(runCli(['tokens', 'revoke', c.token.id]).status, 0, 'already revoked');
    assert.equal(runCli(['tokens', 'revoke', 'fedcba9876543210']).status, 1, 'unknown');
    assert.equal(runCli(['tokens', 'revoke', 'xyz']).status, 2, 'malformed');
    assert.equal(runCli(['tokens', 'rotate', c.token.id]).status, 2, 'no such command');
    if (trailKept) {
      const [rec] = await trail(PLATFORM_TRAIL_USER_ID, 'admin.cli.token.revoked', since);
      assert.ok(rec != null, 'the shell revocation is recorded');
      assert.equal(rec.content.record.subject.via, 'cli');
      assert.equal(rec.content.record.diff.tokenId, c.token.id);
      assert.equal(rec.content.record.target.userId, own.userId);
    }
  });

  it('[SATK8] the platform trail: the use under admin-token with its id, name and grant, the mint and its holder\'s trail, never the secret in a record nor a log line', async function () {
    if (!trailKept) return this.skip();
    const loggerClass = Object.getPrototypeOf(require('@pryv/boiler').getLogger('satk8'));
    const realLog = loggerClass.log;
    const logged = [];
    loggerClass.log = function (...args) {
      logged.push(args);
      return realLog.apply(this, args);
    };
    let minted, own;
    const since = secondsNow();
    try {
      own = await owner();
      minted = await mint(own.session, { name: 'satk audited' });
      assert.equal((await users(minted.secret)).status, 200);
      assert.equal((await coreRequest.get('/system/admin/roles').set(asToken(minted.secret))).status, 404);
      await withInjectedConfig({ audit: { active: false } }, async () => {
        assert.equal((await users(minted.secret)).status, 200, 'answered with the audit off');
      });
    } finally {
      loggerClass.log = realLog;
    }
    const [use] = await trail(PLATFORM_TRAIL_USER_ID, 'system.listUsers', since);
    assert.ok(use != null);
    assert.ok(use.streamIds.includes('access-admin-token'), JSON.stringify(use.streamIds));
    assert.deepEqual(use.content.record.subject, { via: 'admin-token', userId: own.userId, tokenId: minted.token.id, tokenName: 'satk audited', role: 'owner', scope: 'platform' });
    const [created] = await trail(PLATFORM_TRAIL_USER_ID, 'system.adminTokens.create', since);
    assert.ok(created != null);
    assert.equal(created.content.record.target.tokenId, minted.token.id);
    assert.equal(created.content.record.target.userId, own.userId);
    assert.deepEqual(created.content.record.diff.permissions, ['users:read']);
    const [refusal] = await trail(PLATFORM_TRAIL_USER_ID, 'admin.token.refused', since);
    assert.deepEqual(refusal.content.record.target, { tokenId: minted.token.id, methodId: 'system.roles.list' });
    assert.deepEqual(refusal.content.record.result, { status: 404, reason: 'route' });
    const [holderCreated] = await trail(own.userId, 'admin.token.created', since);
    assert.ok(holderCreated != null, 'the holder\'s own trail');
    const acts = await trail(own.userId, 'admin.act', since);
    assert.ok(acts.some((e) => e.content.record.methodId === 'system.listUsers' && e.content.record.tokenId === minted.token.id), 'the use in the holder\'s trail');
    const secretPart = minted.secret.slice(9);
    const hash = crypto.createHash('sha256').update(minted.secret).digest('hex');
    const store = await auditStorage.forUser(PLATFORM_TRAIL_USER_ID);
    const all = JSON.stringify(await store.getEvents({ query: [] })) + JSON.stringify(await (await auditStorage.forUser(own.userId)).getEvents({ query: [] }));
    assert.ok(!all.includes(secretPart), 'no secret in a record');
    assert.ok(!all.includes(hash), 'no full hash in a record');
    const text = require('node:util').inspect(logged, { depth: 10 });
    assert.ok(logged.length > 0);
    assert.ok(!text.includes(secretPart), 'no secret in a log line');
  });

  it('[SATK9] the admin key scope changes nothing for a token', async () => {
    const own = await owner();
    const minted = await mint(own.session, { permissions: ['users:read'] });
    for (const scope of ['full', 'break-glass']) {
      await withInjectedConfig({ auth: { adminAccessKeyScope: scope } }, async () => {
        assert.equal((await users(minted.secret)).status, 200, scope);
        assert.equal((await coreRequest.get('/system/admin/roles').set(asToken(minted.secret))).status, 404, scope);
        assert.equal((await coreRequest.get('/system/admin/cores').set(asToken(minted.secret))).status, 404, scope);
      });
    }
  });

  it('[SATK10] the table: exactly these two routes accept a token, each needs an allow-listed permission and is audited; the token routes\' ids are declared', () => {
    const withToken = SYSTEM_ROUTES.filter((e) => e.rule.auth === 'admin' && (e.rule.accepts ?? []).includes('token'));
    assert.deepEqual(withToken.map((e) => e.method + ' ' + e.path).sort(), TOKEN_ROUTE_KEYS);
    for (const e of withToken) {
      assert.ok(TOKEN_PERMISSIONS.includes(e.rule.permission), e.path);
      assert.ok(e.rule.breakGlass !== true, e.path);
      assert.ok(apiMethods.AUDITED_METHODS.includes(e.methodId), e.methodId + ' is audited');
    }
    const tokenArea = SYSTEM_ROUTES.filter((e) => e.path.startsWith('/system/admin/tokens'));
    assert.deepEqual(tokenArea.map((e) => [e.method, e.rule.permission, e.rule.breakGlass === true, [...(e.rule.accepts ?? ['key', 'session'])]]), [
      ['POST', 'adminTokens:write', false, ['session']],
      ['GET', 'adminTokens:read', true, ['key', 'session']],
      ['DELETE', 'adminTokens:write', true, ['key', 'session']]
    ]);
    for (const id of ['system.adminTokens.create', 'system.adminTokens.delete', 'admin.token.refused', 'admin.cli.token.revoked']) {
      assert.ok(apiMethods.WITHOUT_USER_METHODS.includes(id), id);
    }
    assert.ok(!apiMethods.AUDITED_METHODS.includes('system.adminTokens.list'), 'the list is a read, not recorded');
    for (const id of ['admin.token.created', 'admin.token.revoked']) assert.ok(apiMethods.WITH_USER_METHODS.includes(id), id);
  });
});
