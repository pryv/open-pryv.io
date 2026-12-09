/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');

/**
 * [ADDG] administrator routes and account delegation.
 *
 * A delegate token of an account opens nothing on the administrator routes: no
 * administrator session, no renewal or step-up of one, no claimed role, no
 * first administrator. It answers the same 404 as a wrong token, with or
 * without a second factor required, whether the account holds a grant or not.
 *
 * No administration while delegated: an account that has a delegate (a
 * pending, active or stale relationship) is refused on these routes with its
 * own sign-in too (400 `account-has-delegate`: detach first), and is granted
 * no role; an account holding a role asks for no delegate. Once its
 * delegates are detached, its own sign-in works again.
 */

const { injectTestConfigSnapshot, withInjectedConfig } = require('test-helpers');
const setup = require('business/src/admin/setupState.ts');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { KEYS } = require('business/src/admin/store.ts');

/* global initTests, initCore, coreRequest, getNewFixture, assert */

const PASSWORD = 'addg-password-123';
const APP_ID = 'pryv-test-no-cors';
const MIN = 60 * 1000;
const MFA_ON = { services: { mfa: { active: true } } };

describe('[ADDG] administrator routes and account delegation', function () {
  this.timeout(60000);

  let db, coreId, usersRepository, restoreConfig, adminKey;
  let admin, delegate, delegateToken;
  const usedUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    restoreConfig = injectTestConfigSnapshot({ services: { mfa: { active: false } } });
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.roles.set')) await require('api-server/src/methods/systemAdminRoles.ts').default(app.systemAPI);
    await require('api-server/src/methods/delegations.ts').default(app.api);
    const config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    await resetAdmin();

    admin = await freshUser();
    delegate = await freshUser();
    // The administrator account makes `delegate` its delegate, which takes a token for it.
    await attach(admin, delegate);
    const issued = await coreRequest.post('/' + delegate.username + '/delegations/controlled/' + admin.username + '/token')
      .set('authorization', delegate.token).send({});
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    delegateToken = issued.body.token;
    const info = await coreRequest.get('/' + admin.username + '/access-info').set('authorization', delegateToken);
    assert.equal(info.status, 200, JSON.stringify(info.body));
    assert.equal(info.body.type, 'personal', 'the delegate token is personal');
    assert.equal(info.body.user.username, admin.username);
  });

  async function resetAdmin () {
    await db.deletePlatformKv(KEYS.setupState);
    for (const { key } of await db.listPlatformKvEntries(KEYS.rolePrefix)) await db.deletePlatformKv(key);
    for (let i = 0; i < 20; i++) await db.releaseWindowedCounter(KEYS.setupAttemptsPrefix + coreId);
    await setup.recordLegacyReady(db, { coreId, now: Date.now() });
  }

  afterEach(resetAdmin);

  after(async () => {
    restoreConfig?.();
    await db.deletePlatformKv(KEYS.setupState);
    for (const { key } of await db.listPlatformKvEntries(KEYS.rolePrefix)) await db.deletePlatformKv(key);
    for (const id of usedUsers) {
      try { await usersRepository.deleteOne(id); } catch (_e) { /* best-effort */ }
    }
  });

  async function freshUser () {
    const username = uniqueName('addg', 20);
    const fu = await getNewFixture().user(username, { password: PASSWORD });
    usedUsers.push(fu.attrs.id);
    const login = await coreRequest.post('/' + username + '/auth/login').send({ username, password: PASSWORD, appId: APP_ID });
    assert.equal(login.status, 200, 'login: ' + JSON.stringify(login.body));
    return { username, userId: fu.attrs.id, token: login.body.token };
  }

  /** `account` asks `by` to be its delegate (pending until accepted). */
  async function requestDelegate (account, by) {
    return await coreRequest.post('/' + account.username + '/delegations/attach-request')
      .set('authorization', account.token).send({ delegateUsername: by.username });
  }

  async function attach (account, by) {
    const asked = await requestDelegate(account, by);
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const accepted = await coreRequest.post('/' + by.username + '/delegations/controlled/' + account.username + '/accept')
      .set('authorization', by.token).send({});
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  }

  const asSession = (token) => ({ authorization: 'AdminSession ' + token });
  const grantOwner = (user = admin) => roles.grantRole(db, user.userId, { role: 'owner', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() });
  const openSession = (token, user = admin) => coreRequest.post('/system/admin/session').set('authorization', token).send({ username: user.username });
  const mintCode = () => roles.mintClaimCode(db, { role: 'owner', scope: 'platform', mintedBy: 'admin-key', now: Date.now() });
  const claim = (token, code, user = admin) => coreRequest.post('/system/admin/roles/claim').set('authorization', token).send({ username: user.username, code: code.display });

  async function setupSession () {
    await db.deletePlatformKv(KEYS.setupState);
    assert.equal(await setup.claimFreshPending(db, { coreId, now: Date.now() }), true);
    const code = await setup.mintSetupCode(db, { coreId, ttlMs: 60 * MIN, now: Date.now() });
    const opened = await coreRequest.post('/system/setup/session').send({ code: code.display });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    return opened.body.setupSession.token;
  }
  const firstAdmin = (setupToken, token, user = admin) => coreRequest.post('/system/setup/first-admin')
    .set('authorization', 'SetupSession ' + setupToken).send({ username: user.username, personalToken: token });

  /** Refused as a wrong token is: same status, same error. */
  function assertLikeWrongToken (res, wrong, label) {
    assert.equal(res.status, 404, label + ': ' + JSON.stringify(res.body));
    assert.deepEqual(res.body.error, wrong.body.error, label + ': the answer of a wrong token');
  }

  function assertDetachFirst (res, label) {
    assert.equal(res.status, 400, label + ': ' + JSON.stringify(res.body));
    assert.equal(res.body.error.id, 'invalid-operation');
    assert.equal(res.body.error.data?.id, 'account-has-delegate', label);
    assert.match(res.body.error.message, /[Dd]etach its delegates/);
  }

  // ---------------------- delegate token: the uniform 404 ---------------------- //

  it('[ADDG1] POST /system/admin/session: the delegate token of an owner answers what a wrong token does; the owner\'s own sign-in is told to detach its delegates first', async () => {
    await grantOwner();
    const wrong = await openSession('wrong-token');
    assertLikeWrongToken(await openSession(delegateToken), wrong, 'delegate token');
    assertDetachFirst(await openSession(admin.token), 'own sign-in');
  });

  it('[ADDG2] renewal and step-up of the owner\'s session: the delegate token answers 404 and the session does not move; the own sign-in is told to detach first', async () => {
    await grantOwner();
    const { token } = await sessions.createAdminSession(db, { userId: admin.userId, homeCore: coreId, mfaAt: Date.now() - 10 * MIN, now: Date.now(), ttlMs: 60 * MIN });
    const before = (await coreRequest.get('/system/admin/session').set(asSession(token))).body.adminSession;
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const route of ['renew', 'step-up']) {
      const refused = await coreRequest.post('/system/admin/session/' + route).set(asSession(token)).send({ personalToken: delegateToken });
      assert.equal(refused.status, 404, route + ': ' + JSON.stringify(refused.body));
      assertDetachFirst(await coreRequest.post('/system/admin/session/' + route).set(asSession(token)).send({ personalToken: admin.token }), route + ', own sign-in');
    }
    const after = (await coreRequest.get('/system/admin/session').set(asSession(token))).body.adminSession;
    assert.deepEqual([after.expiresAt, after.mfaAt], [before.expiresAt, before.mfaAt], 'neither renewed nor stepped up');
  });

  it('[ADDG3] POST /system/admin/roles/claim: the delegate token claims nothing (404); the own sign-in is told to detach first; the code stays unused', async () => {
    const code = await mintCode();
    const wrong = await claim('wrong-token', code);
    assertLikeWrongToken(await claim(delegateToken, code), wrong, 'delegate token');
    assertDetachFirst(await claim(admin.token, code), 'own sign-in');
    assert.equal(await roles.readRoleRow(db, admin.userId), null, 'no grant written');
    const other = await freshUser();
    assert.equal((await claim(other.token, code, other)).status, 200, 'the code is still valid');
  });

  it('[ADDG4] POST /system/setup/first-admin: the delegate token makes no first administrator (404); the own sign-in is told to detach first', async () => {
    const setupToken = await setupSession();
    const wrong = await firstAdmin(setupToken, 'wrong-token');
    assertLikeWrongToken(await firstAdmin(setupToken, delegateToken), wrong, 'delegate token');
    assertDetachFirst(await firstAdmin(setupToken, admin.token), 'own sign-in');
    assert.equal(await roles.readRoleRow(db, admin.userId), null, 'no grant written');
  });

  it('[ADDG5] the delegate token of an account WITHOUT a grant: 404 like a wrong token, and no refused request counted for the account', async () => {
    const kv = require('messages/src/cluster_kv.ts').clientFor();
    const counted = async () => (await kv.get('admin-session-refusals/' + admin.userId))?.count ?? 0;
    const before = await counted();
    const wrong = await openSession('wrong-token');
    for (let i = 0; i < 3; i++) assertLikeWrongToken(await openSession(delegateToken), wrong, 'delegate token ' + i);
    assert.equal(await counted(), before, 'nothing counted');
  });

  it('[ADDG6] with the second factor required: the delegate token answers 404 like a wrong token (never 403 mfaRequired) on session, claim and first administrator', async () => {
    await withInjectedConfig(MFA_ON, async () => {
      await grantOwner();
      const wrong = await openSession('wrong-token');
      assertLikeWrongToken(await openSession(delegateToken), wrong, 'session');
      const code = await mintCode();
      assertLikeWrongToken(await claim(delegateToken, code), await claim('wrong-token', code), 'claim');
      const setupToken = await setupSession();
      assertLikeWrongToken(await firstAdmin(setupToken, delegateToken), await firstAdmin(setupToken, 'wrong-token'), 'first administrator');
    });
  });

  // ---------------------- no administration while delegated ---------------------- //

  it('[ADDG7] a role grant to an account with a delegate is refused (400 account-has-delegate), with the admin key or an owner session; nothing written', async () => {
    const owner = await freshUser();
    await grantOwner(owner);
    const ownerSession = (await sessions.createAdminSession(db, { userId: owner.userId, homeCore: coreId, mfaAt: Date.now(), now: Date.now(), ttlMs: 60 * MIN })).token;
    for (const auth of [{ authorization: adminKey }, asSession(ownerSession)]) {
      const res = await coreRequest.put('/system/admin/roles/' + admin.userId).set(auth).send({ role: 'viewer', scope: 'platform' });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.data?.id, 'account-has-delegate');
    }
    assert.equal(await roles.readRoleRow(db, admin.userId), null);
  });

  it('[ADDG8] a pending delegation request counts: its account is refused on the administrator routes and for a grant until it cancels it', async () => {
    const pending = await freshUser();
    const asked = await requestDelegate(pending, delegate);
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    await grantOwner(pending);
    assertDetachFirst(await openSession(pending.token, pending), 'session');
    await roles.revokeRole(db, pending.userId, { now: Date.now(), force: true });
    const res = await coreRequest.put('/system/admin/roles/' + pending.userId).set('authorization', adminKey).send({ role: 'viewer', scope: 'platform' });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.error.data?.id, 'account-has-delegate');
    const cancelled = await coreRequest.delete('/' + pending.username + '/delegations/delegates/' + delegate.username).set('authorization', pending.token);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal((await coreRequest.put('/system/admin/roles/' + pending.userId).set('authorization', adminKey).send({ role: 'viewer', scope: 'platform' })).status, 200, 'granted once cancelled');
  });

  it('[ADDG9] an account holding an administrator role asks for no delegate (400 account-holds-admin-role); without the role it can', async () => {
    const holder = await freshUser();
    await roles.grantRole(db, holder.userId, { role: 'support', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() });
    const refused = await requestDelegate(holder, delegate);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data?.id, 'account-holds-admin-role');
    const list = await coreRequest.get('/' + holder.username + '/delegations/delegates').set('authorization', holder.token);
    assert.deepEqual(list.body.delegates ?? [], [], 'no relationship recorded');
    await roles.revokeRole(db, holder.userId, { now: Date.now(), force: true });
    assert.equal((await requestDelegate(holder, delegate)).status, 201);
  });

  // Last: detaches the delegate.
  it('[ADDG10] once the account detached its delegate, its own sign-in opens the session, claims and becomes first administrator; a grant goes through', async () => {
    const detached = await coreRequest.delete('/' + admin.username + '/delegations/delegates/' + delegate.username).set('authorization', admin.token);
    assert.equal(detached.status, 200, JSON.stringify(detached.body));
    const code = await mintCode();
    const claimed = await claim(admin.token, code);
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
    const opened = await openSession(admin.token);
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    assert.equal(opened.body.adminSession.userId, admin.userId);
    await resetAdmin();
    const setupToken = await setupSession();
    assert.equal((await firstAdmin(setupToken, admin.token)).status, 200);
    await resetAdmin();
    assert.equal((await coreRequest.put('/system/admin/roles/' + admin.userId).set('authorization', adminKey).send({ role: 'viewer', scope: 'platform' })).status, 200);
  });
});
