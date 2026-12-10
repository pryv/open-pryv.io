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
 * [ADER] account erasure by an administrator session
 * (`POST /system/admin/users/erase`, permission `users:erase`): the owner
 * with a recent second factor erases through the same erasure as
 * `DELETE /users/:username` (account gone, erasure ledger row, every
 * statement in the maintenance scope); every refusal (no recent second
 * factor, another role, another core's account, lockdown, break-glass, an
 * unknown account, a deletion guard, `user-account.delete`) leaves the account
 * in place; the platform trail records each call, done or refused, by account
 * id and keyed name hash, never the name. The existing deletion routes are
 * unchanged. Also: the second factor fails closed, an administrator's account
 * needs `roles:grant`, `userId` binds the erasure to the account a dry run
 * showed, concurrent calls, a step failing midway, and the deletion guards run
 * strict and fail closed on this route only.
 */

const { AsyncLocalStorage } = require('node:async_hooks');
const sinon = require('sinon');
const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { KEYS } = require('business/src/admin/store.ts');
const ledger = require('business/src/erasureLedger/index.ts');
const { getErasuresLocal } = require('business/src/auth/erasures.ts');
const { setDeletionGuard, setDeletionTeardownStep, runDeletionGuards } = require('business/src/auth/deletionTeardown.ts');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const MIN = 60 * 1000;
const ERASE = '/system/admin/users/erase';

describe('[ADER] account erasure by an administrator session', function () {
  this.timeout(120000);

  let db, adminKey, coreId, platform, config, usersRepository, key;
  const fixtureSets = [];
  const erased = [];

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.users.erase')) await require('api-server/src/methods/systemAdminErasure.ts').default(app.systemAPI);
    if (!app.api.has('auth.delete')) await require('api-server/src/methods/auth/delete.ts').default(app.api);
    if (!app.api.has('delegations.requestAttach')) await require('api-server/src/methods/delegations.ts').default(app.api);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    platform = require('platform').platform;
    coreId = platform.coreId;
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    key = ledger.ledgerKey(config);
    await reset();
  });

  async function reset () {
    await db.deletePlatformKv(KEYS.setupState);
    for (const { key: k } of await db.listPlatformKvEntries(KEYS.rolePrefix)) await db.deletePlatformKv(k);
  }

  afterEach(async () => {
    sinon.restore();
    await reset();
  });

  after(async () => {
    await reset();
    for (const u of erased) {
      await platform.deletePlatformKv(ledger.LEDGER_PREFIX + ledger.userIdHash(key, u.id));
      await (await getErasuresLocal()).delete(u.id);
    }
    for (const fixtures of fixtureSets) await fixtures.clean();
  });

  /** An account of this core with one stream holding one event. */
  async function account () {
    const fixtures = getNewFixture();
    fixtureSets.push(fixtures);
    const username = uniqueName('ader', 20);
    const user = await fixtures.user(username);
    const stream = await user.stream({ id: 'ader-' + cuid().slice(-10), name: 'ADER' });
    await stream.event({ type: 'note/txt', content: 'to erase' });
    const u = { id: user.attrs.id, username };
    erased.push(u);
    return u;
  }

  /** A session of an account (`userId`, default a fresh id) holding `role` at `scope`, its second factor `mfaAgo` ms old. */
  async function session (role = 'owner', scope = 'platform', { mfaAgo = 0, userId } = {}) {
    const id = userId ?? 'ader' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
    await roles.grantRole(db, id, { role, scope, grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token } = await sessions.createAdminSession(db, { userId: id, homeCore: coreId, mfaAt: Date.now() - mfaAgo, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }

  /** A record as text without its target's account id (a test fixture's account id is its name). */
  const withoutUserId = (record) => JSON.stringify({ ...record, target: { ...record.target, userId: undefined } });

  const erase = (authorization, body) => coreRequest.post(ERASE).set('authorization', authorization).send(body);
  const exists = async (u) => (await usersRepository.getUserIdForUsername(u.username)) === u.id;

  /** Collects the audit records (done and refused) of `system.users.erase`. */
  async function recording (fn) {
    const audit = require('audit').default;
    const valid = audit.validApiCall;
    const error = audit.errorApiCall;
    const records = [];
    const keep = (context, outcome) => {
      if (context.methodId === 'system.users.erase' && audit.filter.isAudited(context.methodId)) {
        records.push({ outcome, record: JSON.parse(JSON.stringify(context.auditIntegrityPayload)), access: context.access?.id });
      }
    };
    audit.validApiCall = async function (context, result) {
      keep(context, 'valid');
      return await valid.call(this, context, result);
    };
    audit.errorApiCall = async function (context, err) {
      keep(context, 'error');
      return await error.call(this, context, err);
    };
    try {
      await fn();
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      audit.validApiCall = valid;
      audit.errorApiCall = error;
    }
    return records;
  }

  it('[ADER1] one route, users:erase, not break-glass; the permission is the owner\'s only, not a platform-only write; the method id is recorded without a user', () => {
    const { SYSTEM_ROUTES } = require('api-server/src/routes/system-permissions.ts');
    const { ALL_METHODS_MAP, WITHOUT_USER_METHODS, AUDITED_METHODS } = require('audit/src/ApiMethods.ts');
    const { ADMIN_ACT_METHODS } = require('audit/src/AuditFilter.ts');
    const { PERMISSIONS, OWNER_ONLY_PERMISSIONS, PLATFORM_ONLY_WRITES, STEP_UP_PERMISSIONS } = require('business/src/admin/permissions.ts');
    const ours = SYSTEM_ROUTES.filter((e) => e.rule.permission === 'users:erase');
    assert.deepEqual(ours.map((e) => [e.method, e.path, e.methodId]), [['POST', ERASE, 'system.users.erase']]);
    assert.notEqual(ours[0].rule.breakGlass, true);
    assert.equal(ours[0].rule.accepts, undefined, 'the admin key and a session');
    assert.equal(ALL_METHODS_MAP['system.users.erase'], true);
    assert.ok(AUDITED_METHODS.includes('system.users.erase'), 'a dry run is recorded too');
    assert.ok(WITHOUT_USER_METHODS.includes('system.users.erase'));
    assert.ok(ADMIN_ACT_METHODS.includes('system.users.erase'), 'kept in the platform trail by default');
    assert.ok(PERMISSIONS.includes('users:erase'));
    assert.ok(OWNER_ONLY_PERMISSIONS.has('users:erase'));
    assert.equal(PLATFORM_ONLY_WRITES.has('users:erase'), false);
    // The second factor is checked by the method (a refusal is recorded), not by the gate.
    assert.equal(STEP_UP_PERMISSIONS.has('users:erase'), false);
    for (const role of roles.ROLES) assert.equal(roles.ROLE_PERMISSIONS[role].includes('users:erase'), role === 'owner', role);
  });

  it('[ADER2] an owner with a recent second factor erases the account: gone, a ledger row (trigger admin), recorded by id and keyed name hash', async function () {
    const u = await account();
    const auth = await session();
    let res;
    const records = await recording(async () => {
      res = await erase(auth, { username: u.username });
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(res.body.erasure, { userId: u.id, username: u.username, dryRun: false, roleGrants: [] });
    assert.deepEqual(res.body.userDeletion, { username: u.username });
    assert.equal(await exists(u), false, 'the account is gone');
    assert.equal(await usersRepository.getUserByUsername(u.username), null);
    assert.equal(await (await getErasuresLocal()).get(u.id), null, 'no erasure left in progress');
    const row = await ledger.readErasureRecord(platform, key, u.id);
    assert.ok(row != null, 'a ledger row');
    assert.equal(row.trigger, 'admin');
    assert.equal(row.coreId, coreId);
    assert.ok(row.stepsCompleted.includes('runTeardownSteps'), 'the relationship teardown ran: ' + row.stepsCompleted.join(','));
    // The same account again: unknown.
    assert.equal((await erase(auth, { username: u.username })).status, 404);
    if (config.get('audit:active') !== true) return;
    const done = records.filter((r) => r.outcome === 'valid');
    assert.equal(done.length, 1, JSON.stringify(records));
    const r = done[0];
    assert.equal(r.access, 'admin-session');
    assert.deepEqual([r.record.subject.via, r.record.subject.role, r.record.subject.scope], ['session', 'owner', 'platform']);
    assert.equal(r.record.target.userId, u.id);
    assert.equal(r.record.target.usernameHash, ledger.usernameHash(key, u.username));
    assert.equal(r.record.target.username, undefined);
    assert.deepEqual(r.record.diff, { dryRun: false });
    assert.ok(!withoutUserId(r.record).includes(u.username), 'no username in clear');
  });

  it('[ADER3] without a recent second factor: 403 stepUp, the account stays, the refusal is recorded', async function () {
    const u = await account();
    const old = await session('owner', 'platform', { mfaAgo: 60 * MIN });
    let res;
    const records = await recording(async () => {
      res = await erase(old, { username: u.username });
    });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.error.data.stepUp, true);
    assert.equal(await exists(u), true);
    // A dry run needs it too.
    assert.equal((await erase(old, { username: u.username, dryRun: true })).status, 403);
    if (config.get('audit:active') !== true) return;
    const refused = records.filter((r) => r.outcome === 'error');
    assert.equal(refused.length, 1, JSON.stringify(records));
    assert.equal(refused[0].record.subject.via, 'session');
    assert.equal(refused[0].record.target.usernameHash, ledger.usernameHash(key, u.username));
    assert.equal(refused[0].record.target.userId, u.id, 'the account id, once looked up');
    assert.ok(!withoutUserId(refused[0].record).includes(u.username), 'no username in clear');
  });

  it('[ADER4] other roles get 404 (support, operator, auditor, viewer, app-reviewer, an owner of another core); an owner scoped to this core holds it (dry run)', async () => {
    const u = await account();
    for (const role of ['support', 'operator', 'auditor', 'viewer', 'app-reviewer']) {
      const res = await erase(await session(role), { username: u.username });
      assert.equal(res.status, 404, role + ': ' + JSON.stringify(res.body));
    }
    assert.equal((await erase(await session('owner', 'core:ader-other-core'), { username: u.username })).status, 404, 'an owner of another core');
    // support's registry-only delete is still its own.
    const support = await session('support');
    const regOnly = await coreRequest.delete('/system/users/' + u.username).query({ onlyReg: 'true', dryRun: 'true' }).set('authorization', support);
    assert.equal(regOnly.status, 200, JSON.stringify(regOnly.body));
    const scoped = await erase(await session('owner', 'core:' + coreId), { username: u.username, dryRun: true });
    assert.equal(scoped.status, 200, JSON.stringify(scoped.body));
    assert.deepEqual(scoped.body.erasure, { userId: u.id, username: u.username, dryRun: true, roleGrants: [] });
    assert.equal(scoped.body.userDeletion, undefined);
    assert.equal(await exists(u), true, 'a dry run erases nothing');
    assert.equal(await (await getErasuresLocal()).get(u.id), null, 'nor records an erasure');
    assert.equal(await ledger.readErasureRecord(platform, key, u.id), null);
    // A core withholds it from replicated grants with its local policy.
    await withInjectedConfig({ admin: { localPolicy: { requireLocalScope: ['users:erase'] } } }, async () => {
      assert.equal((await erase(await session(), { username: u.username, dryRun: true })).status, 404);
    });
  });

  it('[ADER5] an account of another core: 400 invalid-operation with its home core\'s URL; nothing erased', async () => {
    const u = await account();
    const auth = await session();
    Object.defineProperty(platform, 'isSingleCore', { value: false, configurable: true });
    platform.getUserCore = async () => 'ader-core-other';
    // This test core knows no other core's url: give that core one.
    platform.coreIdToUrl = (id) => id === 'ader-core-other' ? 'https://ader-core-other.example.invalid/' : Object.getPrototypeOf(platform).coreIdToUrl.call(platform, id);
    try {
      const res = await erase(auth, { username: u.username });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'invalid-operation');
      assert.equal(res.body.error.data.homeCoreUrl, 'https://ader-core-other.example.invalid/');
    } finally {
      delete platform.isSingleCore;
      delete platform.getUserCore;
      delete platform.coreIdToUrl;
    }
    assert.equal(await exists(u), true);
    // Its own core (routing to this core) goes on.
    Object.defineProperty(platform, 'isSingleCore', { value: false, configurable: true });
    platform.getUserCore = async () => coreId;
    try {
      assert.equal((await erase(auth, { username: u.username, dryRun: true })).status, 200);
    } finally {
      delete platform.isSingleCore;
      delete platform.getUserCore;
    }
  });

  it('[ADER22] an account of another core with no usable url: 503 api-unavailable without a home core url; nothing erased', async () => {
    const u = await account();
    const auth = await session();
    const own = platform.coreIdToUrl(platform.coreId);
    Object.defineProperty(platform, 'isSingleCore', { value: false, configurable: true });
    platform.getUserCore = async () => 'ader-core-other';
    try {
      for (const url of ['', 'null/', own, own.replace(/\/$/, '').toUpperCase()]) {
        platform.coreIdToUrl = (id) => id === 'ader-core-other' ? url : Object.getPrototypeOf(platform).coreIdToUrl.call(platform, id);
        const res = await erase(auth, { username: u.username });
        assert.equal(res.status, 503, JSON.stringify(url) + ': ' + JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'api-unavailable');
        assert.equal(res.body.error.data?.homeCoreUrl, undefined);
      }
    } finally {
      delete platform.isSingleCore;
      delete platform.getUserCore;
      delete platform.coreIdToUrl;
    }
    assert.equal(await exists(u), true);
  });

  it('[ADER6] lockdown of `users` refuses it (session and key); break-glass refuses the key, not a session; the key in full scope erases', async () => {
    const u = await account();
    const auth = await session();
    await withInjectedConfig({ admin: { lockdown: { capabilities: { users: 'readonly' } } } }, async () => {
      const locked = await erase(auth, { username: u.username });
      assert.equal(locked.status, 403, JSON.stringify(locked.body));
      assert.deepEqual([locked.body.error.id, locked.body.error.data.capability], ['admin-lockdown-capability', 'users']);
      assert.equal((await erase(adminKey, { username: u.username })).status, 403, 'the admin key too');
    });
    assert.equal(await exists(u), true);
    await withInjectedConfig({ auth: { adminAccessKeyScope: 'break-glass' } }, async () => {
      assert.equal((await erase(adminKey, { username: u.username })).status, 404, 'not a break-glass route');
      assert.equal((await erase(auth, { username: u.username, dryRun: true })).status, 200, 'a session still');
    });
    assert.equal(await exists(u), true);
    const byKey = await erase(adminKey, { username: u.username });
    assert.equal(byKey.status, 200, JSON.stringify(byKey.body));
    assert.equal(await exists(u), false);
    assert.equal((await ledger.readErasureRecord(platform, key, u.id))?.trigger, 'admin');
  });

  it('[ADER7] refused requests: unknown account (404), bad parameters (400), no credential (404); `user-account.delete` without adminToken (403)', async () => {
    const u = await account();
    const auth = await session();
    const unknown = await erase(auth, { username: 'adernobodyhere' });
    assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
    assert.equal(unknown.body.error.id, 'unknown-resource');
    for (const body of [{}, { username: '' }, { username: 3 }, { username: 'x'.repeat(101) }, { username: u.username, dryRun: 'yes' }, { username: u.username, force: true },
      { username: u.username, userId: 3 }, { username: u.username, userId: '' }]) {
      const res = await erase(auth, body);
      assert.equal(res.status, 400, JSON.stringify(body) + ': ' + JSON.stringify(res.body));
    }
    assert.equal((await coreRequest.post(ERASE).send({ username: u.username })).status, 404);
    await withInjectedConfig({ 'user-account': { delete: ['personalToken'] } }, async () => {
      const off = await erase(auth, { username: u.username });
      assert.equal(off.status, 403, JSON.stringify(off.body));
      assert.equal(off.body.error.id, 'forbidden');
      assert.equal(off.body.error.data.setting, 'user-account.delete');
    });
    assert.equal(await exists(u), true);
  });

  it('[ADER8] a deletion guard refuses it, whoever the subject: the last owner\'s own account', async () => {
    const u = await account();
    const auth = await session('owner', 'platform', { userId: u.id });
    for (const authorization of [auth, adminKey]) {
      const res = await erase(authorization, { username: u.username });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'invalid-operation');
      assert.equal(res.body.error.data.id, 'last-owner');
      assert.equal(res.body.error.data.guard, 'admin-last-owner');
    }
    assert.equal((await erase(auth, { username: u.username, dryRun: true })).status, 400, 'a dry run says so');
    assert.equal(await exists(u), true);
    assert.notEqual(await roles.readRoleRow(db, u.id), null, 'its role row stays');
  });

  it('[ADER9] the existing routes are unchanged: DELETE /system/users/:username refuses a full delete, DELETE /users/:username erases with the admin key', async () => {
    const u = await account();
    const full = await coreRequest.delete('/system/users/' + u.username).set('authorization', adminKey);
    assert.equal(full.status, 400, JSON.stringify(full.body));
    assert.equal(full.body.error.id, 'invalid-operation');
    assert.match(full.body.error.message, /Pass \?onlyReg=true/);
    const del = await coreRequest.delete('/users/' + u.username).set('authorization', adminKey);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.deepEqual(del.body.userDeletion, { username: u.username });
    assert.equal(await exists(u), false);
    assert.equal((await ledger.readErasureRecord(platform, key, u.id))?.trigger, 'admin');
  });

  it('[ADER10] every delete statement of the erasure is issued in the maintenance scope', async function () {
    const { DatabasePG } = require('storages/engines/postgresql/src/DatabasePG.ts');
    const { databasePG, isInMaintenance } = require('storages');
    if (databasePG == null) return this.skip(); // PostgreSQL only
    const u = await account();
    const auth = await session();
    // Only the statements of this call are counted: work left running by
    // earlier tests of the same process issues statements meanwhile.
    const ofThisErasure = new AsyncLocalStorage();
    const systemAPI = globalThis.app.systemAPI;
    const originalCall = systemAPI.call;
    sinon.stub(systemAPI, 'call').callsFake(function (context, params, callback) {
      const call = () => originalCall.call(this, context, params, callback);
      const ours = context?.methodId === 'system.users.erase' && params?.username === u.username;
      return ours ? ofThisErasure.run(true, call) : call();
    });
    const writes = [];
    const originalQuery = DatabasePG.prototype.query;
    sinon.stub(DatabasePG.prototype, 'query').callsFake(function (text, params) {
      if (ofThisErasure.getStore() === true && /^\s*(DELETE|DROP)\b/i.test(text)) writes.push(isInMaintenance());
      return originalQuery.call(this, text, params);
    });
    const res = await erase(auth, { username: u.username });
    sinon.restore();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(writes.length > 0, 'the route erased through DatabasePG.query');
    assert.ok(writes.every((v) => v === true), writes.filter((v) => !v).length + ' of ' + writes.length + ' deletes issued outside the scope');
    assert.equal(isInMaintenance(), false, 'the scope does not leak');
  });

  // ------------------------------------------------------ second factor, subjects

  it('[ADER11] the second-factor check fails closed: only the admin key skips it; a call without a subject is refused', async () => {
    const { stepUpMissing } = require('api-server/src/methods/systemAdminErasure.ts');
    const now = Date.now();
    const fresh = { kind: 'session', session: { mfaAt: now } };
    assert.equal(stepUpMissing({ kind: 'key' }, 5 * MIN, now), false);
    assert.equal(stepUpMissing(undefined, 5 * MIN, now), true);
    assert.equal(stepUpMissing({ kind: 'setup' }, 5 * MIN, now), true);
    assert.equal(stepUpMissing({ kind: 'peer' }, 5 * MIN, now), true);
    assert.equal(stepUpMissing({ kind: 'session' }, 5 * MIN, now), true, 'a session without its row');
    assert.equal(stepUpMissing(fresh, 5 * MIN, now), false);
    assert.equal(stepUpMissing({ kind: 'session', session: { mfaAt: now - 10 * MIN } }, 5 * MIN, now), true);
    // An in-process call of the method without a subject.
    const u = await account();
    const context = { methodId: 'system.users.erase', source: { name: 'http', ip: '127.0.0.1' }, tracing: { startSpan () {}, finishSpan () {}, logForSpan () {}, setError () {}, tagSpan () {} } };
    const err = await Promise.race([
      new Promise((resolve) => globalThis.app.systemAPI.call(context, { username: u.username }, (e) => resolve(e))),
      new Promise((resolve) => setTimeout(() => resolve(new Error('no answer')), 10000))
    ]);
    assert.ok(err != null, 'refused');
    assert.equal(err.id, 'forbidden');
    assert.equal(err.data?.stepUp, true);
    assert.equal(await exists(u), true);
  });

  it('[ADER12] a peer credential and a setup session answer 404', async () => {
    const u = await account();
    const peer = await erase('CorePeer v1;from=ader;to=x;ts=1;bh=' + 'a'.repeat(64) + ';sig=' + 'b'.repeat(64), { username: u.username });
    assert.equal(peer.status, 404, JSON.stringify(peer.body));
    const setup = require('business/src/admin/setupState.ts');
    assert.equal(await setup.claimFreshPending(db, { coreId, now: Date.now() }), true);
    const { token } = await sessions.createSetupSession(db, { coreId, now: Date.now() });
    // The setup session is valid: it reaches a route that accepts it.
    assert.equal((await coreRequest.get('/system/admin/portal/context').set('authorization', 'SetupSession ' + token)).status, 200);
    assert.equal((await erase('SetupSession ' + token, { username: u.username })).status, 404);
    assert.equal(await exists(u), true);
  });

  // --------------------------------------------------- administrators' accounts

  it('[ADER13] an administrator\'s account: refused to an owner scoped to a core; a platform owner erases it, its role row and session go, the record names the revoked grant', async function () {
    const u = await account();
    await roles.grantRole(db, u.id, { role: 'support', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token: itsToken } = await sessions.createAdminSession(db, { userId: u.id, homeCore: coreId, mfaAt: Date.now(), now: Date.now(), ttlMs: 60 * MIN });
    assert.equal((await coreRequest.get('/system/admin/session').set('authorization', 'AdminSession ' + itsToken)).status, 200, 'its session works');
    const refusedTo = async (authorization) => {
      for (const dryRun of [true, false]) {
        const res = await erase(authorization, { username: u.username, dryRun });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.error.data.id, 'administrator-account');
      }
    };
    await refusedTo(await session('owner', 'core:' + coreId));
    // A local owner grant of this core: users:erase, never roles:grant.
    const localId = 'aderlocal' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-8);
    const local = await session('viewer', 'platform', { userId: localId });
    await withInjectedConfig({ admin: { localPolicy: { localGrants: [{ userId: localId, role: 'owner' }] } } }, async () => {
      assert.equal((await erase(local, { username: 'adernobodyhere', dryRun: true })).status, 404, 'it holds users:erase here');
      await refusedTo(local);
    });
    const owner = await session();
    const dry = await erase(owner, { username: u.username, dryRun: true });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.deepEqual(dry.body.erasure.roleGrants, [{ role: 'support', scope: 'platform' }]);
    let res;
    const records = await recording(async () => {
      res = await erase(owner, { username: u.username, userId: dry.body.erasure.userId });
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(await exists(u), false);
    assert.equal(await roles.readRoleRow(db, u.id), null, 'its role row is gone');
    assert.equal((await coreRequest.get('/system/admin/session').set('authorization', 'AdminSession ' + itsToken)).status, 404, 'its session ended');
    if (config.get('audit:active') !== true) return;
    const done = records.find((r) => r.outcome === 'valid');
    assert.deepEqual(done.record.result.rolesRevoked, [{ role: 'support', scope: 'platform' }]);
  });

  it('[ADER14] the admin key erases an administrator\'s account; an owner erases its own account while another owner remains', async () => {
    const admin = await account();
    await roles.grantRole(db, admin.id, { role: 'operator', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const byKey = await erase(adminKey, { username: admin.username });
    assert.equal(byKey.status, 200, JSON.stringify(byKey.body));
    assert.equal(await roles.readRoleRow(db, admin.id), null);
    const self = await account();
    await roles.grantRole(db, 'ader-other-owner', { role: 'owner', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const own = await session('owner', 'platform', { userId: self.id });
    const res = await erase(own, { username: self.username });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.erasure.roleGrants, [{ role: 'owner', scope: 'platform' }]);
    assert.equal(await exists(self), false);
    assert.equal(await roles.readRoleRow(db, self.id), null);
  });

  // ----------------------------------------------------------- the account bound

  it('[ADER15] `userId` binds the erasure to the account a dry run showed; a dry run sees an erasure in progress', async () => {
    const u = await account();
    const auth = await session();
    const changed = await erase(auth, { username: u.username, userId: 'ader-another-account' });
    assert.equal(changed.status, 400, JSON.stringify(changed.body));
    assert.equal(changed.body.error.data.id, 'account-changed');
    assert.equal(await exists(u), true);
    const store = await getErasuresLocal();
    const now = Date.now();
    await store.insertIfAbsent({ userId: u.id, username: u.username, trigger: 'admin', startedAt: now, updatedAt: now, doneSteps: [], seriesNamespaces: null, attempts: 1, lastError: null });
    try {
      const dry = await erase(auth, { username: u.username, dryRun: true });
      assert.equal(dry.status, 400, JSON.stringify(dry.body));
      assert.match(dry.body.error.message, /already in progress/);
      assert.equal((await erase(auth, { username: u.username })).status, 400, 'the real run too');
    } finally {
      await store.delete(u.id);
    }
    assert.equal((await erase(auth, { username: u.username, dryRun: true })).status, 200);
  });

  it('[ADER16] two calls at once: one erases, the other is refused; one ledger row', async () => {
    const u = await account();
    const auth = await session();
    setDeletionTeardownStep('ader-slow', async () => { await new Promise((resolve) => setTimeout(resolve, 800)); });
    let results;
    try {
      results = await Promise.all([erase(auth, { username: u.username }), erase(auth, { username: u.username })]);
    } finally {
      setDeletionTeardownStep('ader-slow', async () => {});
    }
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 400], JSON.stringify(results.map((r) => r.body)));
    assert.equal(results.find((r) => r.status === 400).body.error.id, 'invalid-operation');
    assert.equal(await exists(u), false);
    const rows = (await ledger.lookupErasureRecords(platform, key, { userId: u.id }));
    assert.equal(rows.length, 1);
  });

  it('[ADER17] a step failing midway: 500, the erasure is recorded as unfinished, the refusal is recorded; it completes later', async () => {
    const u = await account();
    const auth = await session();
    const { getEventFiles } = require('storage/src/eventFiles/getEventFiles.ts');
    const eventFiles = await getEventFiles();
    sinon.stub(eventFiles, 'removeAllForUser').rejects(new Error('ader injected failure'));
    let res;
    const records = await recording(async () => {
      res = await erase(auth, { username: u.username });
    });
    sinon.restore();
    assert.equal(res.status, 500, JSON.stringify(res.body));
    const store = await getErasuresLocal();
    const record = await store.get(u.id);
    assert.ok(record != null, 'the unfinished erasure is recorded');
    assert.match(String(record.lastError), /^deleteAttachments: /);
    if (config.get('audit:active') === true) assert.deepEqual(records.map((r) => r.outcome), ['error']);
    assert.equal((await erase(auth, { username: u.username })).status, 400, 'already in progress');
    await store.delete(u.id);
    assert.equal((await erase(auth, { username: u.username })).status, 200);
    assert.equal(await exists(u), false);
  });

  // --------------------------------------------------------------- the guards

  it('[ADER18] a guard that fails refuses (unavailable, its name, no error text), for a session and the key', async () => {
    const u = await account();
    const auth = await session();
    setDeletionGuard('ader-broken', async (account) => {
      if (account.id === u.id) throw new Error('ader secret internal detail');
      return null;
    });
    try {
      for (const authorization of [auth, adminKey]) {
        for (const dryRun of [true, false]) {
          const res = await erase(authorization, { username: u.username, dryRun });
          assert.equal(res.status, 400, JSON.stringify(res.body));
          assert.deepEqual([res.body.error.data.guard, res.body.error.data.unavailable], ['ader-broken', true]);
          assert.ok(!JSON.stringify(res.body).includes('ader secret internal detail'), 'no error text in the answer');
        }
      }
    } finally {
      setDeletionGuard('ader-broken', async () => null);
    }
    assert.equal(await exists(u), true);
  });

  /** An account with a personal token, and the account it creates as delegate (no email). */
  async function parentWithKid () {
    const fixtures = getNewFixture();
    fixtureSets.push(fixtures);
    const username = uniqueName('aderp', 20);
    const token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    const kid = uniqueName('aderk', 20);
    const res = await coreRequest.post('/' + username + '/delegations/controlled').set('Authorization', token).send({ username: kid });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { parent: { id: user.attrs.id, username }, kid };
  }

  async function removeWithKey (username) {
    const res = await coreRequest.delete('/users/' + username).set('authorization', adminKey);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }

  it('[ADER19] the delegation guard refuses the erasure of a delegate whose controlled account has no email, for a session and the key', async () => {
    const { parent, kid } = await parentWithKid();
    const auth = await session();
    for (const authorization of [auth, adminKey]) {
      const res = await erase(authorization, { username: parent.username });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.deepEqual(res.body.error.data.controlledAccountsWithoutEmail, [kid]);
      assert.equal(res.body.error.data.guard, 'delegation');
    }
    assert.equal(await exists(parent), true);
    await removeWithKey(parent.username);
    await removeWithKey(kid);
  });

  it('[ADER20] strict guards: a controlled account on a core that does not answer holds this erasure; other deletion paths keep the lenient check', async () => {
    const { parent, kid } = await parentWithKid();
    const auth = await session();
    // The controlled account now lives on another core, whose endpoint does not answer.
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const store = require('delegation/src/store.ts');
    const mall = await buildMallForCmc();
    const [mirror] = await store.listMirrorsStored(mall, parent.id);
    assert.ok(mirror != null, 'the relationship record');
    await mall.events.updateWithMerge(parent.id, mirror.id, (stored) => ({ ...stored, content: { ...stored.content, controlApiEndpoint: 'https://adertoken@127.0.0.1:9/' + kid + '/' } }), undefined, { skipVersioning: true });
    const original = { isSingleCore: Object.getOwnPropertyDescriptor(platform, 'isSingleCore') };
    const realCoreIdToUrl = platform.coreIdToUrl.bind(platform);
    const realGetUserCore = platform.getUserCore.bind(platform);
    Object.defineProperty(platform, 'isSingleCore', { value: false, configurable: true });
    platform.getUserCore = async (name) => name === kid ? 'ader-far-core' : (await realGetUserCore(name)) ?? coreId;
    platform.coreIdToUrl = (id) => id === 'ader-far-core' ? 'https://ader-far-core.example.invalid/' : realCoreIdToUrl(id);
    const logger = { warn () {}, info () {}, error () {} };
    try {
      const lenient = await runDeletionGuards(parent, logger);
      assert.deepEqual(lenient, [], 'DELETE /users/:username: not held, as before');
      const sweep = await runDeletionGuards(parent, logger, { failClosed: true });
      assert.deepEqual(sweep, [], 'the sweep: not held, as before');
      const strict = await runDeletionGuards(parent, logger, { failClosed: true, strict: true });
      assert.equal(strict.length, 1, JSON.stringify(strict));
      assert.equal(strict[0].data.unavailable, true);
      assert.equal(strict[0].data.guard, 'delegation');
      assert.equal(strict[0].data.uncheckedRelationships.length, 1);
      for (const dryRun of [true, false]) {
        const res = await erase(auth, { username: parent.username, dryRun });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.deepEqual([res.body.error.data.guard, res.body.error.data.unavailable], ['delegation', true]);
        assert.ok(!JSON.stringify(res.body).includes('127.0.0.1'), 'nothing of the peer in the answer');
      }
    } finally {
      if (original.isSingleCore != null) Object.defineProperty(platform, 'isSingleCore', original.isSingleCore);
      else delete platform.isSingleCore;
      delete platform.getUserCore;
      delete platform.coreIdToUrl;
    }
    assert.equal(await exists(parent), true);
    await removeWithKey(parent.username);
    await removeWithKey(kid);
  });

  // ------------------------------------------------------------------- records

  it('[ADER21] the stored platform trail: done, unknown account and guard refusal recorded, no account name anywhere; the key and a dry run recorded as such', async function () {
    const audit = require('audit').default;
    const auditStorage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || auditStorage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const since = Date.now() / 1000 - 1;
    const done = await account();
    const owner = await account();
    // The only owner of the platform: erasing its own account is refused by the last-owner guard.
    const lastOwner = await session('owner', 'platform', { userId: owner.id });
    const unknownName = 'adernobody' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-8);
    const records = await recording(async () => {
      assert.equal((await erase(lastOwner, { username: unknownName })).status, 404);
      assert.equal((await erase(lastOwner, { username: owner.username })).status, 400);
      assert.equal((await erase(adminKey, { username: done.username, dryRun: true })).status, 200);
      assert.equal((await erase(adminKey, { username: done.username })).status, 200);
    });
    const keyRecords = records.filter((r) => r.access === 'admin');
    assert.deepEqual(keyRecords.map((r) => [r.outcome, r.record.subject.via, r.record.diff.dryRun]), [['valid', 'admin-key', true], ['valid', 'admin-key', false]]);
    const trail = await auditStorage.forUser(audit.CONSTANTS.PLATFORM_TRAIL_USER_ID);
    const events = (await trail.getEvents({ query: [] })).filter((e) => e.content?.action === 'system.users.erase' && e.time >= since);
    assert.ok(events.length >= 4, events.length + ' records');
    const text = (e) => JSON.stringify(e).split('"userId":"' + done.id + '"').join('').split('"userId":"' + owner.id + '"').join('');
    for (const e of events) {
      for (const name of [unknownName, done.username, owner.username]) assert.ok(!text(e).includes(name), 'a record holds ' + name + ': ' + JSON.stringify(e));
    }
    assert.ok(events.some((e) => e.content.record?.target?.usernameHash === ledger.usernameHash(key, unknownName)), 'the unknown name by its hash');
    assert.ok(events.some((e) => e.content.record?.target?.userId === owner.id), 'the guard refusal');
    assert.ok(events.some((e) => e.content.record?.target?.userId === done.id), 'the done erasure');
  });
});
