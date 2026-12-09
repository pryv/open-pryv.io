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
 * The managed data of erased accounts.
 * [MGD] the erasure step: kept under a retention record (the default),
 * purged (`managedStorage.onUserDelete: erase`), nothing left for an account
 * without any; the account's platform accesses go with it; the erasure
 * ledger says what became of it; an interrupted erasure completes it.
 * [MGN] the /system routes of the retained data: list, lookup (id, keyed
 * name hash), streams and events, purge; permissions and second factor;
 * live ids, store off; the platform trail.
 * [MGW] the retention pass (`managedStorage.retentionDays`).
 * [MGO] the orphan pass: managed data of no account, record nor erasure in
 * progress adopted into retention, then handled by the routes above.
 * [MGK] the integrity check covers the managed events, retained ones by
 * their id (`bin/integrity-check.js --user`, `--retained`).
 * Runs only on a core where the managed store is mounted (`managedStorage.active`).
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const sinon = require('sinon');
const { getMall } = require('mall');
const { withInjectedConfig, childStorageEngineEnv } = require('test-helpers');
const { getStorageLayer } = require('storage');
const { Deletion } = require('business/src/auth/deletion.ts');
const { getErasuresLocal } = require('business/src/auth/erasures.ts');
const ledger = require('business/src/erasureLedger/index.ts');
const { setPolicySourceForTests } = require('business/src/accesses/managedStorePolicy.ts');
const { createAccountAutoDeletionSweep, purgeExpiredManagedData, RETENTION_EXPIRED_ACT, adoptOrphanManagedData, ORPHAN_ADOPTED_ACT } = require('api-server/src/methods/helpers/autoDeletionSweep.ts');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fileURLToPath } = require('node:url');
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');

const M = (id) => ':_managed:' + id;
const MIN = 60 * 1000;
const DAY = 24 * 60 * 60;
const STALE_MS = 16 * 60 * 1000;
const RETAINED = '/system/admin/managed-storage/retained';

describe('[MGD] [MGN] [MGW] [MGK] managed store: the data of erased accounts', function () {
  this.timeout(120000);

  let adminKey, config, db, coreId, mounted, store, storageLayer, platform, key;
  const fixtureSets = [];
  const roleUserIds = [];
  const retainedIds = new Set();
  const adoptedIds = new Set();

  before(async function () {
    await initTests();
    await initCore();
    const mall = await getMall();
    mounted = mall.storesById.has('_managed');
    if (!mounted) return this.skip();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.managedStorage.listRetained')) await require('api-server/src/methods/systemManagedStorage.ts').default(app.systemAPI);
    if (!app.api.has('auth.delete')) await require('api-server/src/methods/auth/delete.ts').default(app.api);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    store = require('storages').managedStore;
    platform = await require('platform').getPlatform();
    coreId = platform.coreId;
    storageLayer = await getStorageLayer();
    key = ledger.ledgerKey(config);
    setPolicySourceForTests({ active: true, permissions: [] });
  });

  after(async () => {
    if (!mounted) return;
    setPolicySourceForTests(null);
    for (const userId of roleUserIds) await roles.revokeRole(db, userId, { now: Date.now(), force: true }).catch(() => {});
    for (const id of retainedIds) {
      await store.purgeUser(id).catch(() => {});
      await platform.deletePlatformKv(ledger.LEDGER_PREFIX + ledger.userIdHash(key, id)).catch(() => {});
      await (await getErasuresLocal()).delete(id).catch(() => {});
    }
    for (const id of adoptedIds) await store.purgeUser(id).catch(() => {});
    for (const fixtures of fixtureSets) await fixtures.clean();
  });

  afterEach(() => sinon.restore());

  // ------------------------------------------------------------ helpers

  /** A new account with a personal token and one local stream. */
  async function account (prefix = 'mgd') {
    const fixtures = getNewFixture();
    fixtureSets.push(fixtures);
    const username = uniqueName(prefix, 22);
    const personal = cuid();
    const user = await fixtures.user(username);
    await user.access({ token: personal, type: 'personal' });
    await user.session(personal);
    await user.stream({ id: 'diary-' + cuid().slice(-8).toLowerCase(), name: 'Diary' });
    retainedIds.add(user.attrs.id);
    return { username, personal, user, id: user.attrs.id };
  }

  function api (who, method, p, token) {
    return coreRequest[method]('/' + who.username + '/' + p).set('Authorization', token);
  }

  /** An account with a root, a service access, a stream tree and three events (one trashed). */
  async function enabledAccount (prefix) {
    const who = await account(prefix);
    const res = await coreRequest.post('/system/admin/managed-storage/accounts/' + who.username + '/root').set('Authorization', adminKey);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    who.root = res.body.access;
    const batch = await coreRequest.post('/' + who.username + '/').set('Authorization', who.root.token).send([
      { method: 'streams.create', params: { id: M('usage'), name: 'Usage', parentId: M('') } },
      { method: 'streams.create', params: { id: M('usage-llm'), name: 'LLM', parentId: M('usage') } },
      { method: 'streams.create', params: { id: M('budget'), name: 'Budget', parentId: M('') } },
      { method: 'events.create', params: { streamIds: [M('usage-llm')], type: 'count/generic', content: 1532, time: 1000 } },
      { method: 'events.create', params: { streamIds: [M('budget')], type: 'money/chf', content: 20, time: 2000 } },
      { method: 'events.create', params: { streamIds: [M('usage')], type: 'count/generic', content: 9, time: 3000, trashed: true } }
    ]);
    assert.equal(batch.status, 200, JSON.stringify(batch.body));
    for (const r of batch.body.results) assert.ok(r.error == null, JSON.stringify(r));
    who.eventIds = batch.body.results.slice(3).map((r) => r.event.id);
    const child = await api(who, 'post', 'accesses', who.root.token).send({ name: 'svc', type: 'shared', permissions: [{ streamId: M('usage'), level: 'contribute' }] });
    assert.equal(child.status, 201, JSON.stringify(child.body));
    who.child = child.body.access;
    return who;
  }

  async function exists (who) {
    const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    return (await usersRepository.getUserIdForUsername(who.username)) === who.id;
  }

  async function ledgerRow (who) {
    return await ledger.readErasureRecord(platform, key, who.id);
  }

  async function eraseWithAdminKey (who) {
    const res = await coreRequest.delete('/users/' + who.username).set('Authorization', adminKey);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }

  /** A session of an account holding `role` at `scope`, its second factor `mfaAgo` ms old. */
  async function session (role = 'owner', scope = 'platform', mfaAgo = 0) {
    const userId = 'mgn' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
    roleUserIds.push(userId);
    await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt: Date.now() - mfaAgo, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }

  /** The audit records (done and refused) of the methods whose id starts with `prefix`. */
  async function recording (prefix, fn) {
    const audit = require('audit').default;
    const valid = audit.validApiCall;
    const error = audit.errorApiCall;
    const records = [];
    audit.validApiCall = async function (context, result) {
      if (String(context.methodId).startsWith(prefix) && audit.filter.isAudited(context.methodId)) records.push({ methodId: context.methodId, outcome: 'valid', record: context.auditIntegrityPayload, accessId: context.access?.id });
      return await valid.call(this, context, result);
    };
    audit.errorApiCall = async function (context, err) {
      if (String(context.methodId).startsWith(prefix) && audit.filter.isAudited(context.methodId)) records.push({ methodId: context.methodId, outcome: 'error', record: context.auditIntegrityPayload });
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

  /** A sweep pass that only completes the unfinished erasures of `who`. */
  async function completionPass (who) {
    const logger = { info () {}, warn () {}, error () {} };
    const sweep = await createAccountAutoDeletionSweep(config, {
      listAccounts: async () => [],
      listPendingErasures: async () => (await (await getErasuresLocal()).listAll()).filter((r) => r.userId === who.id),
      logger
    });
    return await sweep.runPass();
  }

  // ------------------------------------------------------------ [MGD] the erasure step

  describe('[MGD] at account erasure', function () {
    it('[MGD7] auth.delete (admin key): the data is retained under a record (id, keyed name hash, core, erasure time); the platform tokens die; the ledger says `retained`', async () => {
      const who = await enabledAccount('mgd');
      const before = Date.now() / 1000;
      await eraseWithAdminKey(who);
      assert.equal(await exists(who), false);
      const record = await store.getRetained(who.id);
      assert.ok(record != null, 'a retention record');
      assert.equal(record.userId, who.id);
      assert.ok(record.deletedAt >= before - 1 && record.deletedAt <= Date.now() / 1000, 'deletedAt in seconds: ' + record.deletedAt);
      assert.equal(record.coreId, coreId);
      assert.equal(record.usernameHash, ledger.usernameHash(key, who.username));
      assert.equal(record.usernameHashKeyId, key.keyId);
      // (the test fixtures give an account its username as id: the id is left out of this check)
      const { userId: _id, ...rest } = record;
      assert.deepEqual(Object.keys(rest).sort(), ['coreId', 'deletedAt', 'retainedAt', 'usernameHash', 'usernameHashKeyId']);
      assert.ok(!JSON.stringify(rest).includes(who.username), 'no username in clear: ' + JSON.stringify(record));
      assert.deepEqual(await store.countUserData(who.id), { streams: 3, events: 3 });
      for (const token of [who.root.token, who.child.token, who.personal]) {
        const res = await api(who, 'get', 'events', token).query({ streams: JSON.stringify([M('usage')]) });
        assert.ok(res.status >= 400, 'a token of the erased account answered ' + res.status);
      }
      const row = await ledgerRow(who);
      assert.equal(row.managedData, 'retained');
      assert.equal(row.v, 1, 'row version unchanged');
    });

    it('[MGD8] auth.delete by the holder, and the auto-deletion erasure: retained the same way', async () => {
      const holder = await enabledAccount('mgd');
      await withInjectedConfig({ 'user-account': { delete: ['adminToken', 'personalToken'] } }, async () => {
        const res = await coreRequest.delete('/users/' + holder.username).set('Authorization', holder.personal);
        assert.equal(res.status, 200, JSON.stringify(res.body));
      });
      assert.ok(await store.getRetained(holder.id) != null);
      assert.equal((await ledgerRow(holder)).managedData, 'retained');
      const swept = await enabledAccount('mgd');
      assert.equal(await new Deletion(null, storageLayer, config).eraseAccount({ id: swept.id, username: swept.username }, { trigger: 'date' }), true);
      assert.ok(await store.getRetained(swept.id) != null);
      assert.deepEqual(await store.countUserData(swept.id), { streams: 3, events: 3 });
      const row = await ledgerRow(swept);
      assert.equal(row.trigger, 'date');
      assert.equal(row.managedData, 'retained');
    });

    it('[MGD9] `managedStorage.onUserDelete: erase`: nothing left, the ledger says `erased`', async () => {
      const who = await enabledAccount('mgd');
      await withInjectedConfig({ managedStorage: { onUserDelete: 'erase' } }, async () => {
        await eraseWithAdminKey(who);
      });
      assert.equal(await store.getRetained(who.id), null);
      assert.deepEqual(await store.countUserData(who.id), { streams: 0, events: 0 });
      assert.deepEqual(await store.exportUserStreams(who.id), [], 'no deletion record either');
      assert.equal((await ledgerRow(who)).managedData, 'erased');
    });

    it('[MGD10] an account without managed data leaves nothing; the ledger says `none`', async () => {
      const who = await account('mgd');
      await eraseWithAdminKey(who);
      assert.equal(await store.getRetained(who.id), null);
      assert.deepEqual(await store.countUserData(who.id), { streams: 0, events: 0 });
      assert.equal((await ledgerRow(who)).managedData, 'none');
    });

    it('[MGD11] an erasure stopped at this step is completed by the sweep: the data retained, the ledger says so', async () => {
      const who = await enabledAccount('mgd');
      const original = store.retainUser;
      let refused = 0;
      sinon.stub(store, 'retainUser').callsFake(async function (...args) {
        if (refused++ === 0) throw new Error('injected managed storage failure');
        return await original.apply(this, args);
      });
      await assert.rejects(new Deletion(null, storageLayer, config).eraseAccount({ id: who.id, username: who.username }, { trigger: 'inactivity' }));
      assert.equal(await exists(who), false, 'the account is gone all the same');
      assert.equal(await store.getRetained(who.id), null, 'no record yet');
      const erasures = await getErasuresLocal();
      const pending = await erasures.get(who.id);
      assert.match(String(pending.lastError), /^retainManagedData: /);
      assert.ok(!pending.doneSteps.includes('retainManagedData'));
      for (const step of ['deleteUser', 'deleteAuditData']) assert.ok(pending.doneSteps.includes(step), 'done before the step: ' + step);
      await erasures.put({ ...pending, updatedAt: pending.updatedAt - STALE_MS });
      const result = await completionPass(who);
      assert.equal(result.completed, 1);
      const record = await store.getRetained(who.id);
      assert.ok(record != null, 'retained by the completed erasure');
      assert.ok(Math.abs(record.deletedAt - pending.startedAt / 1000) < 0.01, 'deletedAt is the erasure start');
      assert.equal((await ledgerRow(who)).managedData, 'retained');
      assert.equal(await erasures.get(who.id), null);
    });

    it('[MGD12] a managed store failing on a resumed erasure fails the step (not done), even with an "erased user" error; the next resume completes it', async () => {
      const who = await enabledAccount('mgd');
      const original = store.retainUser;
      let failWith = new Error('injected managed storage failure');
      sinon.stub(store, 'retainUser').callsFake(async function (...args) {
        if (failWith != null) throw failWith;
        return await original.apply(this, args);
      });
      await assert.rejects(new Deletion(null, storageLayer, config).eraseAccount({ id: who.id, username: who.username }, { trigger: 'inactivity' }));
      const erasures = await getErasuresLocal();
      let pending = await erasures.get(who.id);
      await erasures.put({ ...pending, updatedAt: pending.updatedAt - STALE_MS });
      // On the resume the account's own files are gone: an error that reads as
      // such must not count the managed data step as done.
      failWith = Object.assign(new Error('user directory erased: injected'), { name: 'ErasedUserError' });
      let result = await completionPass(who);
      assert.equal(result.completed, 0);
      pending = await erasures.get(who.id);
      assert.ok(pending != null, 'the erasure is still unfinished');
      assert.ok(pending.attempts >= 2, 'resumed: ' + pending.attempts);
      assert.ok(!pending.doneSteps.includes('retainManagedData'), 'not counted as done');
      assert.match(String(pending.lastError), /^retainManagedData: /);
      assert.equal(await store.getRetained(who.id), null);
      assert.equal(await ledgerRow(who), null, 'no proof without the outcome');
      failWith = null;
      await erasures.put({ ...pending, updatedAt: pending.updatedAt - STALE_MS });
      result = await completionPass(who);
      assert.equal(result.completed, 1);
      assert.ok(await store.getRetained(who.id) != null);
      assert.equal((await ledgerRow(who)).managedData, 'retained');
    });
  });

  // ------------------------------------------------------------ [MGN] retained routes

  describe('[MGN] the /system routes of retained data', function () {
    let erased, other, live;

    before(async function () {
      if (!mounted) return this.skip();
      erased = await enabledAccount('mgn');
      await eraseWithAdminKey(erased);
      other = await enabledAccount('mgn');
      await eraseWithAdminKey(other);
      // An account restored over data retained under its id: alive, with a record.
      live = await enabledAccount('mgn');
      await store.retainUser(live.id, { deletedAt: Date.now() / 1000 - 100 * DAY, coreId });
    });

    it('[MGN1] the route table lists them with their permissions, none break-glass, each id audited in the platform trail', () => {
      const { SYSTEM_ROUTES } = require('api-server/src/routes/system-permissions.ts');
      const { ALL_METHODS_MAP, WITHOUT_USER_METHODS, AUDITED_METHODS } = require('audit/src/ApiMethods.ts');
      const { ADMIN_ACT_METHODS } = require('audit/src/AuditFilter.ts');
      const ours = SYSTEM_ROUTES.filter((e) => e.path.startsWith(RETAINED));
      assert.deepEqual(ours.map((e) => e.method + ' ' + e.path + ' ' + e.rule.permission + ' ' + e.methodId).sort(), [
        'DELETE /system/admin/managed-storage/retained/:userId managedStorage:delete system.managedStorage.deleteRetained',
        'GET /system/admin/managed-storage/retained managedStorage:read system.managedStorage.listRetained',
        'GET /system/admin/managed-storage/retained/:userId/events managedStorage:read system.managedStorage.getRetainedEvents',
        'GET /system/admin/managed-storage/retained/:userId/streams managedStorage:read system.managedStorage.getRetainedStreams',
        'POST /system/admin/managed-storage/retained/lookup managedStorage:read system.managedStorage.lookupRetained'
      ]);
      for (const id of [...ours.map((e) => e.methodId), RETENTION_EXPIRED_ACT]) {
        assert.equal(ALL_METHODS_MAP[id], true, id);
        assert.ok(AUDITED_METHODS.includes(id), id + ' audited');
        assert.ok(WITHOUT_USER_METHODS.includes(id), id);
        assert.ok(ADMIN_ACT_METHODS.includes(id), id + ' in the platform trail');
      }
      for (const e of ours) assert.notEqual(e.rule.breakGlass, true, e.path);
    });

    it('[MGN2] list: the erased accounts (oldest first) with their counts, never a live id; paged', async () => {
      const res = await coreRequest.get(RETAINED).set('Authorization', adminKey).query({ limit: 1000 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.headers['cache-control'], 'no-store');
      const ids = res.body.retained.map((r) => r.userId);
      assert.ok(ids.includes(erased.id) && ids.includes(other.id), 'both erased accounts listed');
      assert.ok(!ids.includes(live.id), 'a live id is never retained data');
      assert.equal(res.body.total, ids.length);
      const view = res.body.retained.find((r) => r.userId === erased.id);
      assert.deepEqual(Object.keys(view).sort(), ['coreId', 'deletedAt', 'deletedAtSource', 'events', 'origin', 'retainedAt', 'streams', 'userId', 'usernameHash', 'usernameHashKeyId']);
      assert.equal(view.origin, null, 'written by the erasure');
      assert.equal(view.deletedAtSource, null);
      assert.equal(view.streams, 3);
      assert.equal(view.events, 3);
      assert.equal(view.usernameHash, ledger.usernameHash(key, erased.username));
      const deletedAts = res.body.retained.map((r) => r.deletedAt);
      assert.deepEqual(deletedAts, [...deletedAts].sort((a, b) => a - b));
      const page = await coreRequest.get(RETAINED).set('Authorization', adminKey).query({ limit: 1, skip: ids.indexOf(other.id) });
      assert.deepEqual(page.body.retained.map((r) => r.userId), [other.id]);
      for (const query of [{ limit: 0 }, { limit: 'x' }, { skip: -1 }, { foo: 1 }]) {
        assert.equal((await coreRequest.get(RETAINED).set('Authorization', adminKey).query(query)).status, 400, JSON.stringify(query));
      }
    });

    it('[MGN3] lookup by user id or by username (keyed hash, any case); unknown, live or malformed: 404', async () => {
      let res = await coreRequest.post(RETAINED + '/lookup').set('Authorization', adminKey).send({ userId: erased.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.retained.map((r) => r.userId), [erased.id]);
      res = await coreRequest.post(RETAINED + '/lookup').set('Authorization', adminKey).send({ username: erased.username.toUpperCase() });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.retained.map((r) => r.userId), [erased.id]);
      for (const body of [{ userId: live.id }, { userId: 'nobody' + cuid() }, { userId: '../x' }, { username: live.username }, { username: 'nobody' + cuid().toLowerCase() }]) {
        res = await coreRequest.post(RETAINED + '/lookup').set('Authorization', adminKey).send(body);
        assert.equal(res.status, 404, JSON.stringify(body));
      }
      for (const body of [{}, { userId: erased.id, username: erased.username }, { userId: erased.id, extra: 1 }]) {
        res = await coreRequest.post(RETAINED + '/lookup').set('Authorization', adminKey).send(body);
        assert.equal(res.status, 400, JSON.stringify(body));
      }
    });

    it('[MGN4] streams and events, ids as the API shows them; filters by stream (descendants), type, time; any other store refused', async () => {
      let res = await coreRequest.get(RETAINED + '/' + erased.id + '/streams').set('Authorization', adminKey);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.headers['cache-control'], 'no-store');
      const roots = res.body.streams.map((s) => s.id).sort();
      assert.deepEqual(roots, [M('budget'), M('usage')]);
      const usage = res.body.streams.find((s) => s.id === M('usage'));
      assert.equal(usage.parentId, M(''));
      assert.deepEqual(usage.children.map((c) => [c.id, c.parentId]), [[M('usage-llm'), M('usage')]]);
      const events = (query) => coreRequest.get(RETAINED + '/' + erased.id + '/events').set('Authorization', adminKey).query(query);
      res = await events({});
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.events.map((e) => e.id).sort(), [...erased.eventIds].sort(), 'every event, the trashed one included');
      assert.ok(res.body.events.every((e) => e.streamIds.every((s) => s.startsWith(M('')))));
      res = await events({ streams: JSON.stringify([M('usage')]) });
      assert.deepEqual(res.body.events.map((e) => e.content).sort(), [1532, 9]);
      res = await events({ streams: JSON.stringify([':local::_managed:usage-llm']) });
      assert.deepEqual(res.body.events.map((e) => e.content), [1532], 'alias spellings resolve');
      res = await events({ streams: M('') });
      assert.equal(res.body.events.length, 3, 'the store root is the whole store');
      res = await events({ types: JSON.stringify(['money/chf']) });
      assert.deepEqual(res.body.events.map((e) => e.content), [20]);
      res = await events({ fromTime: 1500, toTime: 2500 });
      assert.deepEqual(res.body.events.map((e) => e.content), [20]);
      res = await events({ sortAscending: 'true', limit: 2 });
      assert.deepEqual(res.body.events.map((e) => e.content), [1532, 20]);
      res = await events({ sortAscending: 'true', limit: 1, skip: 2 });
      assert.deepEqual(res.body.events.map((e) => e.content), [9]);
      res = await events({ streams: JSON.stringify([M('nothing')]) });
      assert.deepEqual(res.body.events, [], 'an unknown stream is no event, never all');
      for (const query of [{ streams: JSON.stringify(['diary']) }, { streams: JSON.stringify([':_audit:x']) }, { limit: 0 }, { fromTime: 'soon' }, { sortAscending: 'maybe' }, { other: 1 }]) {
        assert.equal((await events(query)).status, 400, JSON.stringify(query));
      }
      for (const id of [live.id, 'nobody' + cuid(), '..']) {
        assert.equal((await coreRequest.get(RETAINED + '/' + encodeURIComponent(id) + '/streams').set('Authorization', adminKey)).status, 404, id);
        assert.equal((await coreRequest.get(RETAINED + '/' + encodeURIComponent(id) + '/events').set('Authorization', adminKey)).status, 404, id);
      }
    });

    it('[MGN5] administrator sessions: reads with `managedStorage:read`, the purge needs `managedStorage:delete` and a recent second factor', async () => {
      const support = await session('support');
      const stale = await session('owner', 'platform', 60 * MIN);
      assert.equal((await coreRequest.get(RETAINED).set('Authorization', support)).status, 404);
      assert.equal((await coreRequest.delete(RETAINED + '/' + other.id).set('Authorization', support)).status, 404);
      assert.equal((await coreRequest.get(RETAINED).set('Authorization', stale)).status, 200);
      assert.equal((await coreRequest.get(RETAINED + '/' + other.id + '/events').set('Authorization', stale)).status, 200);
      const refused = await coreRequest.delete(RETAINED + '/' + other.id).set('Authorization', stale);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error.data?.stepUp, true);
      assert.ok(await store.getRetained(other.id) != null, 'nothing purged');
    });

    it('[MGN6] purge: data and record go, once; never a live id; recorded in the platform trail without content', async () => {
      const owner = await session('owner', 'core:' + coreId);
      let records = await recording('system.managedStorage.', async () => {
        const res = await coreRequest.delete(RETAINED + '/' + other.id).set('Authorization', owner);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual(res.body.retainedDeletion, { userId: other.id });
        assert.equal((await coreRequest.delete(RETAINED + '/' + other.id).set('Authorization', owner)).status, 404);
      });
      assert.equal(await store.getRetained(other.id), null);
      assert.deepEqual(await store.countUserData(other.id), { streams: 0, events: 0 });
      assert.deepEqual(records.map((r) => r.methodId + ' ' + r.outcome), ['system.managedStorage.deleteRetained valid', 'system.managedStorage.deleteRetained error']);
      assert.equal(records[0].record.target.userId, other.id);
      const { deletedAt, ...counts } = records[0].record.result;
      assert.equal(typeof deletedAt, 'number');
      assert.deepEqual(counts, { streams: 3, events: 3 });
      // a live id: refused, its data untouched
      assert.equal((await coreRequest.delete(RETAINED + '/' + live.id).set('Authorization', adminKey)).status, 404);
      assert.ok(await store.getRetained(live.id) != null);
      assert.deepEqual(await store.countUserData(live.id), { streams: 3, events: 3 });
      // the reads are recorded too, never with event content
      records = await recording('system.managedStorage.', async () => {
        assert.equal((await coreRequest.get(RETAINED + '/' + erased.id + '/events').set('Authorization', adminKey)).status, 200);
      });
      assert.deepEqual(records.map((r) => r.methodId + ' ' + r.outcome), ['system.managedStorage.getRetainedEvents valid']);
      assert.equal(records[0].record.target.userId, erased.id);
      assert.equal(records[0].record.target.usernameHash, ledger.usernameHash(key, erased.username));
      assert.ok(!JSON.stringify(records[0].record).includes('1532'), 'no content in the record');
    });

    it('[MGN7] refused (404) while the store is off, and to the admin key in break-glass scope', async () => {
      const cfg = require('@pryv/boiler').getConfigUnsafe(true);
      await withInjectedConfig({ auth: { adminAccessKeyScope: 'break-glass' } }, async () => {
        assert.equal((await coreRequest.get(RETAINED).set('Authorization', adminKey)).status, 404);
      });
      cfg.set('managedStorage:active', false);
      try {
        for (const [method, p, body] of [['get', RETAINED], ['post', RETAINED + '/lookup', { userId: erased.id }], ['get', RETAINED + '/' + erased.id + '/streams'],
          ['get', RETAINED + '/' + erased.id + '/events'], ['delete', RETAINED + '/' + erased.id]]) {
          const res = await coreRequest[method](p).set('Authorization', adminKey).send(body);
          assert.equal(res.status, 404, method + ' ' + p);
        }
      } finally {
        cfg.set('managedStorage:active', true);
      }
      assert.ok(await store.getRetained(erased.id) != null);
    });

    it('[MGN8] SQLite: one unreadable retention record stops neither the listing, the retention pass nor a backup of the retained data', async function () {
      if (typeof store.getRoot !== 'function') return this.skip();
      const fs = require('node:fs');
      const broken = 'mgn8' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
      adoptedIds.add(broken);
      await store.retainUser(broken, { deletedAt: 1 });
      fs.writeFileSync(path.join(store.getRoot(), broken, 'retained.json'), '{"userId":"' + broken + '","deleted');
      const res = await coreRequest.get(RETAINED).query({ limit: 1000 }).set('Authorization', adminKey);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.retained.some((v) => v.userId === erased.id), 'the others are listed');
      assert.ok(!res.body.retained.some((v) => v.userId === broken));
      await withInjectedConfig({ managedStorage: { retentionDays: 36500 } }, async () => {
        assert.equal(typeof await purgeExpiredManagedData(config, Date.now() / 1000), 'number');
      });
      const { BackupOrchestrator } = require('business/src/backup/BackupOrchestrator.ts');
      const orch = Object.create(BackupOrchestrator.prototype);
      orch.logger = { info () {}, warn () {}, error () {} };
      orch.managedStore = store;
      const written = [];
      await orch._backupManagedRetained({
        writeManagedRetainedRecords: async (records) => { written.push(...records.map((r) => r.userId)); },
        writeManagedRetainedData: async () => {}
      }, {});
      assert.ok(written.includes(erased.id) && !written.includes(broken), JSON.stringify(written));
      // read by its id, it still fails (never taken for "no record")
      await assert.rejects(store.getRetained(broken), /unreadable retention record/);
    });

    it('[MGN9] lookup by username on a core whose erasure-ledger key cannot be built: refused (invalid-operation), by id still answered', async () => {
      await withInjectedConfig({ accountErasure: { ledger: { hmacKey: 'not-a-key' } } }, async () => {
        const res = await coreRequest.post(RETAINED + '/lookup').set('Authorization', adminKey).send({ username: erased.username });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'invalid-operation');
        assert.match(res.body.error.message, /userId/);
      });
      const res = await coreRequest.post(RETAINED + '/lookup').set('Authorization', adminKey).send({ userId: erased.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });
  });

  // ------------------------------------------------------------ [MGW] the retention pass

  describe('[MGW] the retention pass', function () {
    it('[MGW3] purges the retained data older than `managedStorage.retentionDays`, keeps the rest and live ids; each purge in the platform trail', async () => {
      const old = await enabledAccount('mgw');
      await eraseWithAdminKey(old);
      const recent = await enabledAccount('mgw');
      await eraseWithAdminKey(recent);
      const live = await enabledAccount('mgw');
      const now = Date.now() / 1000;
      // the old erasure, 40 days ago; a live id with an old record
      await store.retainUser(old.id, { ...(await store.getRetained(old.id)), deletedAt: now - 40 * DAY });
      await store.retainUser(live.id, { deletedAt: now - 50 * DAY, coreId });
      assert.equal(await purgeExpiredManagedData(config, now), 0, 'no period: nothing purged');
      let purged;
      const records = await recording(RETENTION_EXPIRED_ACT, async () => {
        await withInjectedConfig({ managedStorage: { retentionDays: 30 } }, async () => {
          purged = await purgeExpiredManagedData(config, now);
        });
      });
      assert.ok(purged >= 1, 'purged: ' + purged);
      assert.equal(await store.getRetained(old.id), null);
      assert.deepEqual(await store.countUserData(old.id), { streams: 0, events: 0 });
      assert.ok(await store.getRetained(recent.id) != null, 'inside the period: kept');
      assert.ok(await store.getRetained(live.id) != null, 'a live id: skipped');
      assert.deepEqual(await store.countUserData(live.id), { streams: 3, events: 3 });
      const mine = records.filter((r) => r.record.target?.userId === old.id);
      assert.equal(mine.length, 1, JSON.stringify(records));
      assert.equal(mine[0].outcome, 'valid');
      assert.deepEqual(mine[0].record.subject, { via: 'system' });
      assert.equal(mine[0].accessId, 'system');
      assert.deepEqual({ streams: mine[0].record.result.streams, events: mine[0].record.result.events }, { streams: 3, events: 3 });
    });
  });

  // ------------------------------------------------------------ [MGO] the orphan pass

  describe('[MGO] the orphan pass', function () {
    /**
     * One orphan pass with a state of the test's own. The pass walks the whole
     * store: data other suites left behind (test accounts removed without an
     * erasure) is adopted too, and purged after the suite.
     */
    async function orphanPass (state) {
      const result = await adoptOrphanManagedData(config, { state });
      for (const a of result.adopted) adoptedIds.add(a.userId);
      return result;
    }

    it('[MGO8] an account erased while the step did nothing: its data adopted on the second pass (ledger date and name hash), then listed, read and purged through the retained routes; one platform-trail record', async () => {
      const who = await enabledAccount('mgo');
      sinon.stub(Deletion.prototype, 'retainManagedData').callsFake(function (_context, _params, _result, next) { next(); });
      assert.equal(await new Deletion(null, storageLayer, config).eraseAccount({ id: who.id, username: who.username }, { trigger: 'date' }), true);
      sinon.restore();
      assert.equal(await exists(who), false);
      assert.equal(await store.getRetained(who.id), null, 'no record: an orphan');
      assert.deepEqual(await store.countUserData(who.id), { streams: 3, events: 3 });
      const row = await ledgerRow(who);
      assert.ok(row != null, 'the erasure is in the ledger');
      assert.equal(row.managedData, undefined, 'the ledger says nothing of the managed data');

      const state = { candidates: new Set() };
      const first = await orphanPass(state);
      assert.ok(first.firstSightings.includes(who.id), 'a candidate');
      assert.equal(await store.getRetained(who.id), null, 'not adopted on the first sighting');
      assert.equal((await coreRequest.post(RETAINED + '/lookup').set('Authorization', adminKey).send({ userId: who.id })).status, 404);

      let second;
      const records = await recording(ORPHAN_ADOPTED_ACT, async () => { second = await orphanPass(state); });
      const adoption = second.adopted.find((a) => a.userId === who.id);
      assert.ok(adoption != null, 'adopted: ' + JSON.stringify(second));
      assert.equal(adoption.deletedAtSource, 'ledger');
      assert.ok(Math.abs(adoption.deletedAt - row.startedAt / 1000) < 0.01, 'deletedAt is the erasure start');
      assert.deepEqual([adoption.streams, adoption.events], [3, 3]);
      const record = await store.getRetained(who.id);
      assert.equal(record.origin, 'orphan');
      assert.equal(record.deletedAtSource, 'ledger');
      assert.equal(record.usernameHash, ledger.usernameHash(key, who.username));
      assert.equal(record.usernameHashKeyId, key.keyId);
      assert.equal(record.coreId, row.coreId);
      // (the test fixtures give an account its username as id: the id is left out of this check)
      const { userId: _id, ...rest } = record;
      assert.ok(!JSON.stringify(rest).includes(who.username), 'no username in clear');
      const mine = records.filter((r) => r.record.target?.userId === who.id);
      assert.equal(mine.length, 1, JSON.stringify(records));
      assert.equal(mine[0].outcome, 'valid');
      assert.equal(mine[0].accessId, 'system');
      assert.deepEqual(mine[0].record.subject, { via: 'system' });
      assert.deepEqual(mine[0].record.result, { streams: 3, events: 3, deletedAtSource: 'ledger' });

      // From then on: ordinary retained data.
      let res = await coreRequest.get(RETAINED).set('Authorization', adminKey).query({ limit: 1000 });
      const view = res.body.retained.find((r) => r.userId === who.id);
      assert.deepEqual([view.origin, view.deletedAtSource, view.streams, view.events], ['orphan', 'ledger', 3, 3]);
      res = await coreRequest.post(RETAINED + '/lookup').set('Authorization', adminKey).send({ username: who.username });
      assert.deepEqual(res.body.retained.map((r) => r.userId), [who.id], 'found by its name too');
      res = await coreRequest.get(RETAINED + '/' + who.id + '/events').set('Authorization', adminKey);
      assert.deepEqual(res.body.events.map((e) => e.id).sort(), [...who.eventIds].sort());
      res = await coreRequest.delete(RETAINED + '/' + who.id).set('Authorization', adminKey);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(await store.getRetained(who.id), null);
      assert.deepEqual(await store.countUserData(who.id), { streams: 0, events: 0 });
    });

    it('[MGO9] no ledger record: dated at the adoption, no name hash; an id with an erasure in progress or an account is left alone; deletion records only: cleaned', async () => {
      const now = Date.now() / 1000;
      const stream = (id) => ({ id, name: id, parentId: null, created: now, createdBy: 'test', modified: now, modifiedBy: 'test', deleted: null });
      const orphan = 'mgo' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-16);
      const erasing = 'mgo' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-16);
      const deletedOnly = 'mgo' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-16);
      for (const id of [orphan, erasing, deletedOnly]) retainedIds.add(id);
      const live = await enabledAccount('mgo');
      await store.importUserStreams(orphan, [stream('o-a'), stream('o-b')]);
      await store.importUserStreams(erasing, [stream('e-a')]);
      await store.importUserStreams(deletedOnly, [{ ...stream('d-a'), deleted: now }]);
      const erasures = await getErasuresLocal();
      await erasures.put({ userId: erasing, username: erasing, trigger: 'admin', startedAt: Date.now(), updatedAt: Date.now(), doneSteps: [], seriesNamespaces: null, attempts: 1, lastError: null });

      const state = { candidates: new Set() };
      const before = Date.now() / 1000;
      const first = await orphanPass(state);
      assert.ok(first.firstSightings.includes(orphan) && first.firstSightings.includes(deletedOnly));
      for (const id of [erasing, live.id]) assert.ok(!first.firstSightings.includes(id), id + ' is no candidate');
      const second = await orphanPass(state);
      const adoption = second.adopted.find((a) => a.userId === orphan);
      assert.ok(adoption != null, JSON.stringify(second));
      assert.equal(adoption.deletedAtSource, 'adoption');
      assert.ok(adoption.deletedAt >= before - 1, 'dated at the adoption');
      const record = await store.getRetained(orphan);
      assert.deepEqual([record.origin, record.deletedAtSource, record.usernameHash, record.usernameHashKeyId, record.coreId], ['orphan', 'adoption', null, null, coreId]);
      assert.ok(second.cleaned.includes(deletedOnly));
      assert.deepEqual(await store.exportUserStreams(deletedOnly), [], 'deletion records removed');
      assert.equal(await store.getRetained(deletedOnly), null);
      for (const id of [erasing, live.id]) {
        assert.equal(await store.getRetained(id), null, id + ' left alone');
        assert.ok(!second.adopted.some((a) => a.userId === id));
      }
      assert.deepEqual(await store.countUserData(erasing), { streams: 1, events: 0 });
      assert.deepEqual(await store.countUserData(live.id), { streams: 3, events: 3 });
    });
  });

  // ------------------------------------------------------------ [MGK] integrity

  describe('[MGK] the integrity check', function () {
    it('[MGK1] covers the managed events of an account (its managed part checks retained data too); a changed one is reported', async function () {
      const IntegrityCheck = require('business/src/integrity/IntegrityCheck.ts').default;
      const checker = await new IntegrityCheck().init();
      if (!checker.integrity.events.isActive) return this.skip();
      const who = await enabledAccount('mgk');
      let report = await checker.checkUser(who.id);
      assert.equal(report.managedEvents.status, 'checked');
      assert.equal(report.managedEvents.checked, 3);
      assert.deepEqual(report.managedEvents.errors, []);
      assert.equal(report.ok, true, JSON.stringify(report));
      // a managed event changed in storage
      const rows = [];
      for await (const e of store.exportUserEvents(who.id)) rows.push(e);
      const streams = await store.exportUserStreams(who.id);
      const changed = rows.find((e) => e.content === 1532);
      changed.content = 1;
      await store.purgeUser(who.id);
      await store.importUserStreams(who.id, streams);
      await store.importUserEvents(who.id, rows);
      report = await checker.checkUser(who.id);
      assert.equal(report.ok, false);
      assert.deepEqual(report.managedEvents.errors.map((e) => [e.eventId, e.error]), [[':_managed:' + changed.id, 'integrity mismatch']]);
      // retained data, checked by its id once the account is gone (the account's own storage is gone: the managed part only)
      await eraseWithAdminKey(who);
      const retained = { status: 'inactive', checked: 0, errors: [] };
      await checker._checkUserManagedEvents(store, who.id, retained);
      assert.equal(retained.checked, 3);
      assert.equal(retained.errors.length, 1);
    });

    /** `bin/integrity-check.js` on this core's storage (the test configuration, the managed store active). */
    function runCli (args) {
      const res = spawnSync('node', [path.join(REPO_ROOT, 'bin/integrity-check.js'), ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, ...childStorageEngineEnv(), managedStorage__active: 'true' }
      });
      return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', out: (res.stdout ?? '') + (res.stderr ?? '') };
    }

    it('[MGK2] a retained id is checked on its managed data only (`checkRetained`, the CLI `--user <id>` and `--retained`); a changed retained event is reported; an id with neither account nor record goes the account way', async function () {
      this.timeout(240000);
      const IntegrityCheck = require('business/src/integrity/IntegrityCheck.ts').default;
      const checker = await new IntegrityCheck().init();
      if (!checker.integrity.events.isActive) return this.skip();
      const who = await enabledAccount('mgk');
      await eraseWithAdminKey(who);
      const none = await account('mgk');
      await eraseWithAdminKey(none);
      assert.equal(await store.getRetained(none.id), null);

      assert.equal(await checker.isRetainedId(who.id), true);
      assert.equal(await checker.isRetainedId(none.id), false);
      const report = await checker.checkRetained(who.id);
      assert.deepEqual({ ...report, managedEvents: { ...report.managedEvents } }, {
        userId: who.id, retained: true, ok: true, verified: true, managedEvents: { status: 'checked', checked: 3, errors: [] }
      });
      for (const id of [none.id, 'nobody' + cuid()]) {
        await assert.rejects(checker.checkRetained(id), (err) => err.id === 'unknown-resource', id);
      }

      let res = runCli(['--user', who.id]);
      assert.equal(res.status, 0, res.out);
      assert.match(res.stdout, /Checking integrity for retained id/);
      assert.match(res.stdout, /retained managed-events=3/);
      assert.match(res.stdout, /1 retained id\(s\), 3 retained managed events checked/);
      res = runCli(['--retained', '--json']);
      const listed = JSON.parse(res.stdout).find((r) => r.userId === who.id);
      assert.ok(listed != null, res.out);
      assert.deepEqual([listed.retained, listed.ok, listed.managedEvents.checked], [true, true, 3]);

      // a retained event changed in storage
      const record = await store.getRetained(who.id);
      const streams = await store.exportUserStreams(who.id);
      const rows = [];
      for await (const e of store.exportUserEvents(who.id)) rows.push(e);
      const changed = rows.find((e) => e.content === 1532);
      changed.content = 2;
      await store.purgeUser(who.id);
      await store.importUserStreams(who.id, streams);
      await store.importUserEvents(who.id, rows);
      const { userId: _u, retainedAt: _r, ...fields } = record;
      await store.retainUser(who.id, fields);
      res = runCli(['--user', who.id]);
      assert.equal(res.status, 1, res.out);
      assert.match(res.stdout, new RegExp('Managed event :_managed:' + changed.id + ': integrity mismatch'));
      res = runCli(['--retained']);
      assert.equal(res.status, 1, res.out);
      assert.match(res.stdout, /Retained id: \S+: FAILED/);

      // neither an account nor a record: the account check, as before
      res = runCli(['--user', none.id]);
      assert.match(res.stdout, /Checking integrity for user:/, res.out);
      assert.doesNotMatch(res.out, /retained/);
    });
  });
});
