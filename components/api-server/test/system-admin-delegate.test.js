/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ADDG] a delegate token of an administrator account opens nothing on the
 * administrator routes: no administrator session, no renewal or step-up of
 * one, no claimed role, no first administrator. Only a sign-in of the account
 * itself does. The delegate token is personal (owner-equivalent on the
 * account's data), but the account's own credentials and second factor never
 * stood behind it.
 */

const { injectTestConfigSnapshot } = require('test-helpers');
const setup = require('business/src/admin/setupState.ts');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { KEYS } = require('business/src/admin/store.ts');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const PASSWORD = 'addg-password-123';
const APP_ID = 'pryv-test-no-cors';
const MIN = 60 * 1000;

describe('[ADDG] administrator routes refuse a delegate token', function () {
  this.timeout(60000);

  let db, coreId, usersRepository, restoreConfig;
  let admin, delegate, delegateToken;
  const usedUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    restoreConfig = injectTestConfigSnapshot({ services: { mfa: { active: false } } });
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    await require('api-server/src/methods/delegations.ts').default(app.api);
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    await resetAdmin();

    admin = await freshUser();
    delegate = await freshUser();
    // The administrator account makes `delegate` its delegate, which takes a token for it.
    const asked = await coreRequest.post('/' + admin.username + '/delegations/attach-request')
      .set('authorization', admin.token).send({ delegateUsername: delegate.username });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const accepted = await coreRequest.post('/' + delegate.username + '/delegations/controlled/' + admin.username + '/accept')
      .set('authorization', delegate.token).send({});
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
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
    const username = ('addg' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '')).slice(0, 20);
    const fu = await getNewFixture().user(username, { password: PASSWORD });
    usedUsers.push(fu.attrs.id);
    const login = await coreRequest.post('/' + username + '/auth/login').send({ username, password: PASSWORD, appId: APP_ID });
    assert.equal(login.status, 200, 'login: ' + JSON.stringify(login.body));
    return { username, userId: fu.attrs.id, token: login.body.token };
  }

  const asSession = (token) => ({ authorization: 'AdminSession ' + token });
  const grantOwner = () => roles.grantRole(db, admin.userId, { role: 'owner', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() });
  const openSession = (token) => coreRequest.post('/system/admin/session').set('authorization', token).send({ username: admin.username });

  it('[ADDG1] POST /system/admin/session: the delegate token of an owner answers 404; the owner\'s own sign-in opens the session', async () => {
    await grantOwner();
    const refused = await openSession(delegateToken);
    assert.equal(refused.status, 404, JSON.stringify(refused.body));
    assert.equal(refused.body.adminSession, undefined);
    const own = await openSession(admin.token);
    assert.equal(own.status, 201, JSON.stringify(own.body));
    assert.equal(own.body.adminSession.userId, admin.userId);
  });

  it('[ADDG2] renewal and step-up of the owner\'s session: the delegate token answers 404; the owner\'s own sign-in renews and steps up', async () => {
    await grantOwner();
    const { token } = await sessions.createAdminSession(db, { userId: admin.userId, homeCore: coreId, mfaAt: Date.now() - 10 * MIN, now: Date.now(), ttlMs: 60 * MIN });
    for (const route of ['renew', 'step-up']) {
      const refused = await coreRequest.post('/system/admin/session/' + route).set(asSession(token)).send({ personalToken: delegateToken });
      assert.equal(refused.status, 404, route + ': ' + JSON.stringify(refused.body));
    }
    const renewed = await coreRequest.post('/system/admin/session/renew').set(asSession(token)).send({ personalToken: admin.token });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    const up = await coreRequest.post('/system/admin/session/step-up').set(asSession(token)).send({ personalToken: admin.token });
    assert.equal(up.status, 200, JSON.stringify(up.body));
  });

  it('[ADDG3] POST /system/admin/roles/claim: the delegate token cannot claim a role for the account (404, the code stays valid); the account\'s own sign-in claims it', async () => {
    const code = await roles.mintClaimCode(db, { role: 'owner', scope: 'platform', mintedBy: 'admin-key', now: Date.now() });
    const claim = (token) => coreRequest.post('/system/admin/roles/claim').set('authorization', token).send({ username: admin.username, code: code.display });
    const refused = await claim(delegateToken);
    assert.equal(refused.status, 404, JSON.stringify(refused.body));
    assert.equal(await roles.readRoleRow(db, admin.userId), null, 'no grant written');
    const own = await claim(admin.token);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual(own.body.role.grants.map((g) => [g.role, g.via]), [['owner', 'claim-code']]);
  });

  it('[ADDG4] POST /system/setup/first-admin: the delegate token does not make the account the first administrator (404); its own sign-in does', async () => {
    await db.deletePlatformKv(KEYS.setupState);
    assert.equal(await setup.claimFreshPending(db, { coreId, now: Date.now() }), true);
    const code = await setup.mintSetupCode(db, { coreId, ttlMs: 60 * MIN, now: Date.now() });
    const opened = await coreRequest.post('/system/setup/session').send({ code: code.display });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const setupToken = opened.body.setupSession.token;
    const firstAdmin = (token) => coreRequest.post('/system/setup/first-admin').set('authorization', 'SetupSession ' + setupToken)
      .send({ username: admin.username, personalToken: token });
    const refused = await firstAdmin(delegateToken);
    assert.equal(refused.status, 404, JSON.stringify(refused.body));
    assert.equal(await roles.readRoleRow(db, admin.userId), null, 'no grant written');
    const own = await firstAdmin(admin.token);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual(own.body.role.grants.map((g) => [g.role, g.via]), [['owner', 'setup']]);
  });
});
