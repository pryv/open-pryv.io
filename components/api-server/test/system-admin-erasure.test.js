/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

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
 * unchanged.
 */

const sinon = require('sinon');
const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { KEYS } = require('business/src/admin/store.ts');
const ledger = require('business/src/erasureLedger/index.ts');
const { getErasuresLocal } = require('business/src/auth/erasures.ts');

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
    const username = ('ader' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '')).slice(0, 20);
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
    assert.deepEqual(res.body.erasure, { userId: u.id, dryRun: false });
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
    assert.deepEqual(scoped.body.erasure, { userId: u.id, dryRun: true });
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
    try {
      const res = await erase(auth, { username: u.username });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'invalid-operation');
      assert.equal(res.body.error.data.homeCoreUrl, platform.coreIdToUrl('ader-core-other'));
    } finally {
      delete platform.isSingleCore;
      delete platform.getUserCore;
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
    for (const body of [{}, { username: '' }, { username: 3 }, { username: 'x'.repeat(101) }, { username: u.username, dryRun: 'yes' }, { username: u.username, force: true }]) {
      const res = await erase(auth, body);
      assert.equal(res.status, 400, JSON.stringify(body) + ': ' + JSON.stringify(res.body));
    }
    assert.equal((await coreRequest.post(ERASE).send({ username: u.username })).status, 404);
    await withInjectedConfig({ 'user-account': { delete: ['personalToken'] } }, async () => {
      const off = await erase(auth, { username: u.username });
      assert.equal(off.status, 403, JSON.stringify(off.body));
      assert.equal(off.body.error.id, 'forbidden');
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
    const writes = [];
    const originalQuery = DatabasePG.prototype.query;
    sinon.stub(DatabasePG.prototype, 'query').callsFake(function (text, params) {
      if (/^\s*(DELETE|DROP)\b/i.test(text)) writes.push(isInMaintenance());
      return originalQuery.call(this, text, params);
    });
    const res = await erase(auth, { username: u.username });
    sinon.restore();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(writes.length > 0, 'the route erased through DatabasePG.query');
    assert.ok(writes.every((v) => v === true), writes.filter((v) => !v).length + ' of ' + writes.length + ' deletes issued outside the scope');
    assert.equal(isInMaintenance(), false, 'the scope does not leak');
  });
});
