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
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The managed store's platform accesses and its administration routes.
 * [MGR] the root access: minted by the /system route (idempotent), reaching
 * the managed store only, deleted with its children (the data stays).
 * [MGC] the root's children: created with the standard accesses.create,
 * stamped with their lineage, held to the managed store, no webhook, shared
 * secret nor alias.
 * [MGV] invisible and untouchable for every other access of the account (the
 * holder's included), no change signal, the marker never taken from a body,
 * `platform:` names reserved.
 * [MGS] the /system routes: route table, audit lists, permissions and
 * second factor, refusals (unknown account, store off), the platform trail,
 * service.info, bin/admin.js.
 * [MGI] the platform's use case end to end (an AI service accounting usage
 * against a budget the account holder reads).
 * [MGA] the calls of the platform accesses are in the account holder's
 * audit trail (method, access id), never with the managed content.
 * Runs only on a core where the managed store is mounted (`managedStorage.active`).
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, notifications */

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { getMall } = require('mall');
const { childStorageEngineEnv } = require('test-helpers');
const { setPolicySourceForTests } = require('business/src/accesses/managedStorePolicy.ts');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');

const M = (id) => ':_managed:' + id;
const MIN = 60 * 1000;
const ADMIN_CLI = path.resolve(__dirname, '../../../bin/admin.js');

describe('[MGR] [MGC] [MGV] [MGS] [MGI] managed store: platform accesses and their administration', function () {
  this.timeout(60000);

  let adminKey, config, db, coreId, mounted;
  const fixtureSets = [];
  const roleUserIds = [];

  before(async function () {
    await initTests();
    await initCore();
    const mall = await getMall();
    mounted = mall.storesById.has('_managed');
    if (!mounted) return this.skip();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.managedStorage.createRoot')) await require('api-server/src/methods/systemManagedStorage.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.getAccess')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.platformConfig.set')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = (await require('platform').getPlatform()).coreId;
    setPolicySourceForTests({ active: true, permissions: [] });
  });

  after(async () => {
    if (!mounted) return;
    setPolicySourceForTests(null);
    for (const userId of roleUserIds) await roles.revokeRole(db, userId, { now: Date.now(), force: true }).catch(() => {});
    for (const fixtures of fixtureSets) await fixtures.clean();
  });

  // ------------------------------------------------------------ helpers

  /** A new account with a personal token and one local stream. */
  async function account (prefix = 'mg') {
    const fixtures = getNewFixture();
    fixtureSets.push(fixtures);
    const username = uniqueName(prefix, 22);
    const personal = cuid();
    const user = await fixtures.user(username);
    await user.access({ token: personal, type: 'personal' });
    await user.session(personal);
    const diaryId = 'diary-' + cuid().slice(-8).toLowerCase();
    await user.stream({ id: diaryId, name: 'Diary ' + diaryId });
    return { username, personal, user, diaryId, id: user.attrs.id };
  }

  function api (who, method, p, token) {
    return coreRequest[method]('/' + who.username + '/' + p).set('Authorization', token);
  }

  const accountPath = (username) => '/system/admin/managed-storage/accounts/' + username;
  const rootPath = (username) => accountPath(username) + '/root';

  async function mint (who, auth = adminKey) {
    const res = await coreRequest.post(rootPath(who.username)).set('Authorization', auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.access;
  }

  /** An account with a root and two managed streams (`usage`, `budget`). */
  async function enabledAccount (prefix) {
    const who = await account(prefix);
    who.root = await mint(who);
    for (const id of ['usage', 'budget']) {
      const res = await api(who, 'post', 'streams', who.root.token).send({ id: M(id), name: id, parentId: M('') });
      assert.equal(res.status, 201, JSON.stringify(res.body));
    }
    return who;
  }

  async function createChild (who, body) {
    return await api(who, 'post', 'accesses', who.root.token).send(Object.assign({ type: 'shared' }, body));
  }

  async function storedAccess (who, id) {
    const { getStorageLayer } = require('storage');
    const storageLayer = await getStorageLayer();
    return await new Promise((resolve, reject) => storageLayer.accesses.findOne({ id: who.id, username: who.username }, { id }, null, (err, a) => err ? reject(err) : resolve(a)));
  }

  /** A session of an account holding `role` at `scope`, its second factor `mfaAgo` ms old. */
  async function session (role = 'owner', scope = 'platform', mfaAgo = 0) {
    const userId = 'mgs' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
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
      if (String(context.methodId).startsWith(prefix) && audit.filter.isAudited(context.methodId)) records.push({ methodId: context.methodId, outcome: 'valid', record: context.auditIntegrityPayload });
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

  // ------------------------------------------------------------ [MGR] the root

  describe('[MGR] the root access', function () {
    it('[MGR1] minted on the account: `platform:root`, manage on the store root, marker root; the same root answered again', async () => {
      const who = await account('mgr');
      const res = await coreRequest.post(rootPath(who.username)).set('Authorization', adminKey);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.deepEqual(Object.keys(res.body).filter((k) => k !== 'meta').sort(), ['access', 'userId']);
      assert.equal(res.body.userId, who.id);
      const { id, token, apiEndpoint } = res.body.access;
      assert.deepEqual(Object.keys(res.body.access).sort(), ['apiEndpoint', 'id', 'token']);
      assert.ok(apiEndpoint.includes(token), apiEndpoint);
      const row = await storedAccess(who, id);
      assert.equal(row.type, 'app');
      assert.equal(row.name, 'platform:root');
      assert.deepEqual(row.permissions, [{ streamId: M(''), level: 'manage' }]);
      assert.deepEqual(row.clientData, { managedStorage: { role: 'root' } });
      assert.equal(row.expires ?? null, null);
      // idempotent: the same access, the same token
      const again = await coreRequest.post(rootPath(who.username.toUpperCase())).set('Authorization', adminKey);
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.deepEqual(again.body.access, res.body.access);
      // concurrent calls: one root
      const both = await Promise.all([coreRequest.post(rootPath(who.username)).set('Authorization', adminKey), coreRequest.post(rootPath(who.username)).set('Authorization', adminKey)]);
      for (const r of both) assert.equal(r.body.access.id, id);
    });

    it('[MGR2] reaches the managed store only: never the account\'s streams nor events', async () => {
      const who = await account('mgr');
      const root = await mint(who);
      const event = await api(who, 'post', 'events', who.personal).send({ streamIds: [who.diaryId], type: 'note/txt', content: 'mine' });
      assert.equal(event.status, 201);
      let res = await api(who, 'post', 'streams', root.token).send({ id: M('usage'), name: 'Usage', parentId: M('') });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      res = await api(who, 'post', 'events', root.token).send({ streamIds: [M('usage')], type: 'count/generic', content: 3 });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal((await api(who, 'get', 'events', root.token).query({ streams: JSON.stringify([who.diaryId]) })).status, 403);
      assert.equal((await api(who, 'get', 'events/' + event.body.event.id, root.token)).status, 403);
      res = await api(who, 'get', 'events', root.token);
      assert.equal(res.status, 200);
      assert.ok(!res.body.events.some((e) => e.id === event.body.event.id));
      assert.equal((await api(who, 'post', 'streams', root.token).send({ id: 'mgr-local', name: 'Local' })).status, 403);
      assert.equal((await api(who, 'post', 'events', root.token).send({ streamIds: [who.diaryId], type: 'note/txt', content: 'x' })).status, 403);
      res = await api(who, 'get', 'streams', root.token);
      assert.equal(res.status, 200);
      assert.ok(!JSON.stringify(res.body.streams).includes(who.diaryId));
    });

    it('[MGR3] DELETE: the root and its children go, their tokens stop working; the data stays', async () => {
      const who = await enabledAccount('mgr');
      const write = await api(who, 'post', 'events', who.root.token).send({ streamIds: [M('usage')], type: 'count/generic', content: 7 });
      assert.equal(write.status, 201);
      const children = [];
      for (const name of ['svc-a', 'svc-b']) {
        const res = await createChild(who, { name, permissions: [{ streamId: M('usage'), level: 'contribute' }] });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        children.push(res.body.access);
      }
      const res = await coreRequest.delete(rootPath(who.username)).set('Authorization', adminKey);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.userId, who.id);
      assert.equal(res.body.accessDeletion.id, who.root.id);
      assert.deepEqual(res.body.relatedDeletions.map((r) => r.id).sort(), children.map((c) => c.id).sort());
      for (const token of [who.root.token, ...children.map((c) => c.token)]) {
        const r = await api(who, 'get', 'events', token).query({ streams: JSON.stringify([M('usage')]) });
        assert.ok(r.status === 401 || r.status === 403, 'deleted token answered ' + r.status);
      }
      // a new root: the data is still there
      const again = await mint(who);
      assert.notEqual(again.id, who.root.id);
      const events = await api(who, 'get', 'events', again.token).query({ streams: JSON.stringify([M('usage')]) });
      assert.deepEqual(events.body.events.map((e) => e.id), [write.body.event.id]);
    });

    it('[MGR4] DELETE without a root, or for an unknown account: 404', async () => {
      const who = await account('mgr');
      let res = await coreRequest.delete(rootPath(who.username)).set('Authorization', adminKey);
      assert.equal(res.status, 404, JSON.stringify(res.body));
      res = await coreRequest.delete(rootPath('mgr-nobody-' + cuid().slice(-6).toLowerCase())).set('Authorization', adminKey);
      assert.equal(res.status, 404);
      res = await coreRequest.post(rootPath('mgr-nobody-' + cuid().slice(-6).toLowerCase())).set('Authorization', adminKey);
      assert.equal(res.status, 404);
    });

    it('[MGR5] the store holds no namespace: an in-store id starting with a colon is refused', async () => {
      const who = await account('mgr');
      const root = await mint(who);
      for (const id of [M(':_cmc:apps:x'), M(':_managed:x'), ':local::_managed::_cmc:y']) {
        const res = await api(who, 'post', 'streams', root.token).send({ id, name: 'n-' + cuid().slice(-6), parentId: M('') });
        assert.equal(res.status, 400, id + ' ' + JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'invalid-item-id', id);
      }
    });
  });

  // ------------------------------------------------------------ [MGC] children

  describe('[MGC] the root\'s children', function () {
    it('[MGC1] created with accesses.create: lineage stamped by the server, name prefixed, webhooks and shared secrets forbidden', async () => {
      const who = await enabledAccount('mgc');
      const res = await createChild(who, { name: 'ai-engine', expireAfter: 3600, permissions: [{ streamId: M('usage'), level: 'contribute' }, { streamId: M('budget'), level: 'read' }] });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const child = res.body.access;
      assert.equal(child.name, 'platform:ai-engine');
      assert.deepEqual(child.clientData, { managedStorage: { role: 'child', rootId: who.root.id } });
      const features = child.permissions.filter((p) => p.feature != null).map((p) => p.feature + ':' + p.setting).sort();
      assert.deepEqual(features, ['secretSharing:forbidden', 'webhooks:forbidden']);
      // the child writes where it may, nowhere else
      assert.equal((await api(who, 'post', 'events', child.token).send({ streamIds: [M('usage')], type: 'count/generic', content: 1 })).status, 201);
      assert.equal((await api(who, 'post', 'events', child.token).send({ streamIds: [M('budget')], type: 'count/generic', content: 1 })).status, 403);
      assert.equal((await api(who, 'get', 'events', child.token).query({ streams: JSON.stringify([who.diaryId]) })).status, 403);
      // an existing prefix is not doubled; given in another letter case, it is written in lower case
      const prefixed = await createChild(who, { name: 'platform:billing', permissions: [{ streamId: M('budget'), level: 'read' }] });
      assert.equal(prefixed.status, 201, JSON.stringify(prefixed.body));
      assert.equal(prefixed.body.access.name, 'platform:billing');
      const cased = await createChild(who, { name: 'Platform:Reports', permissions: [{ streamId: M('budget'), level: 'read' }] });
      assert.equal(cased.status, 201, JSON.stringify(cased.body));
      assert.equal(cased.body.access.name, 'platform:Reports');
    });

    it('[MGC2] refused: permissions outside the store (any spelling), an app access, `randomAlias`, a marker in the body', async () => {
      const who = await enabledAccount('mgc');
      for (const permissions of [
        [{ streamId: who.diaryId, level: 'read' }],
        [{ streamId: M('usage'), level: 'read' }, { streamId: ':local:' + who.diaryId, level: 'read' }],
        [{ streamId: '*', level: 'read' }],
        [{ streamId: ':_audit:', level: 'read' }]
      ]) {
        const res = await createChild(who, { name: 'x-' + cuid().slice(-6), permissions });
        assert.equal(res.status, 400, JSON.stringify(permissions) + ' ' + JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'invalid-operation');
      }
      let res = await createChild(who, { name: 'x-alias', randomAlias: true, permissions: [{ streamId: M('usage'), level: 'read' }] });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      res = await createChild(who, { type: 'app', name: 'x-app', permissions: [{ streamId: M('usage'), level: 'read' }] });
      assert.equal(res.status, 403, JSON.stringify(res.body));
      for (const clientData of [{ managedStorage: { role: 'child', rootId: 'other' } }, { managedStorage: null }, { managedStorage: { role: 'root' }, x: 1 }]) {
        res = await createChild(who, { name: 'x-marker', clientData, permissions: [{ streamId: M('usage'), level: 'read' }] });
        assert.equal(res.status, 403, JSON.stringify(clientData) + ' ' + JSON.stringify(res.body));
      }
    });

    it('[MGC3] the root lists, updates and deletes its children; the marker and the prefix stay, the store bound holds', async () => {
      const who = await enabledAccount('mgc');
      const created = await createChild(who, { name: 'subs', clientData: { app: 'billing' }, permissions: [{ streamId: M('budget'), level: 'contribute' }] });
      assert.equal(created.status, 201);
      const child = created.body.access;
      const list = await api(who, 'get', 'accesses', who.root.token);
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.accesses.map((a) => a.id), [child.id]);
      let res = await api(who, 'put', 'accesses/' + child.id, who.root.token).send({ name: 'subscriptions', permissions: [{ streamId: M('budget'), level: 'read' }] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.access.name, 'platform:subscriptions');
      res = await api(who, 'put', 'accesses/' + res.body.access.id, who.root.token).send({ clientData: null });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.access.clientData, { managedStorage: { role: 'child', rootId: who.root.id } });
      const current = res.body.access.id;
      res = await api(who, 'put', 'accesses/' + current, who.root.token).send({ clientData: { managedStorage: null } });
      assert.equal(res.status, 403);
      res = await api(who, 'put', 'accesses/' + current, who.root.token).send({ permissions: [{ streamId: who.diaryId, level: 'read' }] });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.deepEqual(res.body.error.data?.streamIds, [who.diaryId], JSON.stringify(res.body));
      res = await api(who, 'delete', 'accesses/' + current, who.root.token);
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });

    it('[MGC4] a platform access creates no webhook and no shared secret', async () => {
      const who = await enabledAccount('mgc');
      let res = await api(who, 'post', 'webhooks', who.root.token).send({ url: 'https://example.com/hook' });
      assert.equal(res.status, 403, JSON.stringify(res.body));
      res = await api(who, 'post', 'shared-secrets', who.root.token).send({ content: 'x', type: 'password' });
      assert.equal(res.status, 403, JSON.stringify(res.body));
    });
  });

  // ------------------------------------------------------------ [MGV] hiding

  describe('[MGV] invisible and untouchable for the account', function () {
    it('[MGV1] accesses.get (and its deletions) lists no platform access, for the holder nor for an app', async () => {
      const who = await enabledAccount('mgv');
      const kept = await createChild(who, { name: 'kept', permissions: [{ streamId: M('usage'), level: 'read' }] });
      const gone = await createChild(who, { name: 'gone', permissions: [{ streamId: M('usage'), level: 'read' }] });
      assert.equal((await api(who, 'delete', 'accesses/' + gone.body.access.id, who.root.token)).status, 200);
      const appToken = cuid();
      await who.user.access({ token: appToken, type: 'app', name: 'mgv-app', permissions: [{ streamId: who.diaryId, level: 'read' }] });
      const platformIds = [who.root.id, kept.body.access.id, gone.body.access.id];
      for (const token of [who.personal, appToken]) {
        const res = await api(who, 'get', 'accesses', token).query({ includeDeletions: true, includeExpired: true });
        assert.equal(res.status, 200);
        const seen = res.body.accesses.map((a) => a.id).concat((res.body.accessDeletions ?? []).map((a) => a.id));
        for (const id of platformIds) assert.ok(!seen.includes(id), 'listed ' + id);
        assert.ok(!JSON.stringify(res.body).includes('platform:'));
      }
      // the personal token still sees its own accesses
      const res = await api(who, 'get', 'accesses', who.personal);
      assert.ok(res.body.accesses.some((a) => a.name === 'mgv-app'));
    });

    it('[MGV2] accesses.getOne / update / delete of a platform access by the holder: unknown resource', async () => {
      const who = await enabledAccount('mgv');
      const child = (await createChild(who, { name: 'svc', permissions: [{ streamId: M('usage'), level: 'read' }] })).body.access;
      for (const id of [who.root.id, child.id]) {
        for (const [method, body] of [['get'], ['put', { name: 'mine' }], ['put', { permissions: [{ streamId: M('usage'), level: 'manage' }] }], ['delete']]) {
          const req = api(who, method, 'accesses/' + id, who.personal);
          const res = body != null ? await req.send(body) : await req;
          assert.equal(res.status, 404, method + ' ' + id + ' ' + JSON.stringify(res.body));
          assert.equal(res.body.error.id, 'unknown-resource');
        }
      }
      // still there
      assert.equal((await api(who, 'get', 'events', child.token).query({ streams: JSON.stringify([M('usage')]) })).status, 200);
    });

    it('[MGV3] the marker is never taken from a body, `platform:` names are the platform\'s', async () => {
      const who = await account('mgv');
      const perms = [{ streamId: who.diaryId, level: 'read' }];
      for (const clientData of [{ managedStorage: { role: 'root' } }, { managedStorage: { role: 'child', rootId: 'x' } }, { managedStorage: null }, { managedStorage: {} }]) {
        for (const type of ['app', 'shared']) {
          const res = await api(who, 'post', 'accesses', who.personal).send({ type, name: 'f-' + cuid().slice(-6), permissions: perms, clientData });
          assert.equal(res.status, 403, type + ' ' + JSON.stringify(clientData) + ' ' + JSON.stringify(res.body));
        }
      }
      for (const name of ['platform:root', 'Platform:x', 'PLATFORM:svc']) {
        const res = await api(who, 'post', 'accesses', who.personal).send({ type: 'app', name, permissions: perms });
        assert.equal(res.status, 403, name + ' ' + JSON.stringify(res.body));
      }
      const app = await api(who, 'post', 'accesses', who.personal).send({ type: 'app', name: 'mgv-own', permissions: perms });
      assert.equal(app.status, 201, JSON.stringify(app.body));
      let res = await api(who, 'put', 'accesses/' + app.body.access.id, who.personal).send({ clientData: { managedStorage: { role: 'root' } } });
      assert.equal(res.status, 403, JSON.stringify(res.body));
      res = await api(who, 'put', 'accesses/' + app.body.access.id, who.personal).send({ name: 'platform:root' });
      assert.equal(res.status, 403, JSON.stringify(res.body));
      // an app of the holder creates no marked access either
      const shared = await api(who, 'post', 'accesses', app.body.access.token).send({ type: 'shared', name: 'f-shared', permissions: perms, clientData: { managedStorage: { role: 'child', rootId: app.body.access.id } } });
      assert.equal(shared.status, 403, JSON.stringify(shared.body));
    });

    it('[MGV4] a child marker on an access its root did not create is no platform access (listed, capped by the policy)', async () => {
      const who = await enabledAccount('mgv');
      const token = cuid();
      // written storage-direct, as a forged row would be
      const forged = await who.user.access({ token, type: 'shared', name: 'forged', createdBy: 'system', permissions: [{ streamId: M('usage'), level: 'manage' }], clientData: { managedStorage: { role: 'child', rootId: who.root.id } } });
      const list = await api(who, 'get', 'accesses', who.personal);
      assert.ok(list.body.accesses.some((a) => a.id === forged.attrs.id), 'listed to the holder');
      // the policy gives nothing: the forged grant reaches nothing (the stream is withheld: as absent)
      assert.equal((await api(who, 'get', 'events', token).query({ streams: JSON.stringify([M('usage')]) })).status, 400);
    });

    it('[MGV5] accesses.checkApp never matches a platform access', async () => {
      const who = await enabledAccount('mgv');
      const res = await api(who, 'post', 'accesses/check-app', who.personal).send({
        requestingAppId: 'platform:root',
        requestedPermissions: [{ streamId: who.diaryId, level: 'read', defaultName: 'Diary' }]
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.matchingAccess, undefined);
      assert.equal(res.body.mismatchingAccess, undefined);
    });

    it('[MGV6] no accessesChanged signal for a platform access created, updated or deleted', async () => {
      const who = await enabledAccount('mgv');
      // Own notifier for this test (other suites replace the shared one).
      const { pubsub } = require('messages');
      const seen = [];
      pubsub.setTestNotifier({ emit: (...args) => seen.push(args) });
      const changes = () => seen.filter((m) => m[0] === 'test-accesses-changed' && m[1] === who.username).length;
      try {
        const child = (await createChild(who, { name: 'svc', permissions: [{ streamId: M('usage'), level: 'read' }] })).body.access;
        const updated = await api(who, 'put', 'accesses/' + child.id, who.root.token).send({ name: 'svc2' });
        assert.equal(updated.status, 200);
        assert.equal((await api(who, 'delete', 'accesses/' + updated.body.access.id, who.root.token)).status, 200);
        assert.equal((await coreRequest.delete(rootPath(who.username)).set('Authorization', adminKey)).status, 200);
        assert.equal(changes(), 0);
        // an access of the holder still signals
        assert.equal((await api(who, 'post', 'accesses', who.personal).send({ type: 'app', name: 'mgv-signal', permissions: [{ streamId: who.diaryId, level: 'read' }] })).status, 201);
        assert.equal(changes(), 1);
      } finally {
        pubsub.setTestNotifier({ emit: (...args) => globalThis.testMsgs.push(args) });
        notifications.reset();
      }
    });

    it('[MGV8] AccessLogic: no other access of the account may update or delete a platform access (the plugins\' checks too)', async () => {
      const AccessLogic = require('business/src/accesses/AccessLogic.ts').default;
      const who = await enabledAccount('mgv');
      const child = (await createChild(who, { name: 'svc', permissions: [{ streamId: M('usage'), level: 'read' }] })).body.access;
      const rootRow = await storedAccess(who, who.root.id);
      const childRow = await storedAccess(who, child.id);
      const personal = new AccessLogic(who.id, { id: 'p-' + cuid(), type: 'personal', token: who.personal });
      for (const row of [rootRow, childRow]) {
        assert.equal(await personal.canUpdateAccess(row), false, 'update ' + row.name);
        assert.equal(await personal.canDeleteAccess(row), false, 'delete ' + row.name);
      }
      const root = new AccessLogic(who.id, rootRow);
      await root.loadPermissions();
      assert.equal(await root.canUpdateAccess(childRow), true);
      assert.equal(await root.canDeleteAccess(childRow), true);
    });

    it('[MGV7] the administrators still see a platform access (GET /system/accesses/:accessId)', async () => {
      const who = await enabledAccount('mgv');
      const res = await coreRequest.get('/system/accesses/' + who.root.id).set('Authorization', adminKey);
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });
  });

  // ------------------------------------------------------------ [MGS] system routes

  describe('[MGS] the /system routes', function () {
    it('[MGS1] the route table lists them with their permissions, none break-glass, each id in the audit lists and the platform trail', () => {
      const { SYSTEM_ROUTES } = require('api-server/src/routes/system-permissions.ts');
      const { ALL_METHODS_MAP, WITHOUT_USER_METHODS, AUDITED_METHODS } = require('audit/src/ApiMethods.ts');
      const { ADMIN_ACT_METHODS } = require('audit/src/AuditFilter.ts');
      const { STEP_UP_PERMISSIONS, PLATFORM_ONLY_WRITES, isPermission } = require('business/src/admin/permissions.ts');
      const ours = SYSTEM_ROUTES.filter((e) => e.path.startsWith('/system/admin/managed-storage/accounts/'));
      assert.deepEqual(ours.map((e) => e.method + ' ' + e.path + ' ' + e.rule.permission + ' ' + e.methodId).sort(), [
        'DELETE /system/admin/managed-storage/accounts/:username/root managedStorage:write system.managedStorage.deleteRoot',
        'GET /system/admin/managed-storage/accounts/:username managedStorage:read system.managedStorage.getAccount',
        'POST /system/admin/managed-storage/accounts/:username/root managedStorage:write system.managedStorage.createRoot'
      ]);
      for (const e of ours) {
        assert.notEqual(e.rule.breakGlass, true, e.path);
        assert.equal(ALL_METHODS_MAP[e.methodId], true, e.methodId);
        assert.ok(AUDITED_METHODS.includes(e.methodId), e.methodId + ' audited');
        assert.ok(WITHOUT_USER_METHODS.includes(e.methodId), e.methodId);
        assert.ok(ADMIN_ACT_METHODS.includes(e.methodId), e.methodId + ' in the platform trail');
      }
      for (const p of ['managedStorage:read', 'managedStorage:write', 'managedStorage:delete']) {
        assert.ok(isPermission(p), p);
        assert.ok(!PLATFORM_ONLY_WRITES.has(p), p + ' is given by a core-scoped grant too');
      }
      assert.ok(STEP_UP_PERMISSIONS.has('managedStorage:write'));
      assert.ok(STEP_UP_PERMISSIONS.has('managedStorage:delete'));
      assert.ok(!STEP_UP_PERMISSIONS.has('managedStorage:read'));
      for (const id of ['admin.cli.managedStorage.rootCreated', 'admin.cli.managedStorage.rootDeleted']) {
        assert.ok(ADMIN_ACT_METHODS.includes(id), id);
      }
      // the owner holds them; no other role does
      assert.ok(roles.ROLE_PERMISSIONS.owner.includes('managedStorage:write'));
      for (const role of roles.ROLES.filter((r) => r !== 'owner')) {
        assert.ok(!roles.ROLE_PERMISSIONS[role].some((p) => p.startsWith('managedStorage:')), role);
      }
    });

    it('[MGS2] GET account: enabled and counts; 404 for an unknown account', async () => {
      const who = await account('mgs');
      let res = await coreRequest.get(accountPath(who.username)).set('Authorization', adminKey);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual({ ...res.body, meta: undefined }, { enabled: false, userId: who.id, streams: 0, events: 0, meta: undefined });
      const root = await mint(who);
      await api(who, 'post', 'streams', root.token).send({ id: M('usage'), name: 'u', parentId: M('') });
      await api(who, 'post', 'streams', root.token).send({ id: M('usage-llm'), name: 'l', parentId: M('usage') });
      for (let i = 0; i < 3; i++) await api(who, 'post', 'events', root.token).send({ streamIds: [M('usage-llm')], type: 'count/generic', content: i });
      res = await coreRequest.get(accountPath(who.username)).set('Authorization', adminKey);
      assert.equal(res.status, 200);
      assert.equal(res.body.enabled, true);
      assert.equal(res.body.streams, 2);
      assert.equal(res.body.events, 3);
      // an account not in this core's index (unknown, or of another core): as DELETE /system/users/:username
      res = await coreRequest.get(accountPath('mgs-nobody-' + cuid().slice(-6).toLowerCase())).set('Authorization', adminKey);
      assert.equal(res.status, 404);
      assert.equal(res.body.error.id, 'unknown-resource');
    });

    it('[MGS3] administrator sessions: managedStorage permissions, a recent second factor for the writes', async () => {
      const who = await account('mgs');
      const owner = await session('owner');
      const stale = await session('owner', 'platform', 60 * MIN);
      const support = await session('support');
      const coreOwner = await session('owner', 'core:' + coreId);
      // a role without the permission: refused as the gate refuses (404)
      assert.equal((await coreRequest.get(accountPath(who.username)).set('Authorization', support)).status, 404);
      assert.equal((await coreRequest.post(rootPath(who.username)).set('Authorization', support)).status, 404);
      // reads need no second factor
      assert.equal((await coreRequest.get(accountPath(who.username)).set('Authorization', stale)).status, 200);
      // writes do
      const refused = await coreRequest.post(rootPath(who.username)).set('Authorization', stale);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error.data?.stepUp, true);
      assert.equal((await coreRequest.delete(rootPath(who.username)).set('Authorization', stale)).status, 403);
      // a grant scoped to this core gives them (the data is per core)
      const minted = await coreRequest.post(rootPath(who.username)).set('Authorization', coreOwner);
      assert.equal(minted.status, 200, JSON.stringify(minted.body));
      const again = await coreRequest.post(rootPath(who.username)).set('Authorization', owner);
      assert.equal(again.body.access.id, minted.body.access.id);
      assert.equal((await coreRequest.delete(rootPath(who.username)).set('Authorization', owner)).status, 200);
    });

    it('[MGS4] refused (404) to the admin key in break-glass scope and while the store is off', async () => {
      const who = await account('mgs');
      const cfg = require('@pryv/boiler').getConfigUnsafe(true);
      const { withInjectedConfig } = require('test-helpers');
      await withInjectedConfig({ auth: { adminAccessKeyScope: 'break-glass' } }, async () => {
        assert.equal((await coreRequest.post(rootPath(who.username)).set('Authorization', adminKey)).status, 404);
      });
      cfg.set('managedStorage:active', false);
      try {
        for (const [method, p] of [['get', accountPath(who.username)], ['post', rootPath(who.username)], ['delete', rootPath(who.username)]]) {
          const res = await coreRequest[method](p).set('Authorization', adminKey);
          assert.equal(res.status, 404, method + ' ' + p);
        }
        const info = await coreRequest.get('/' + who.username + '/service/info');
        assert.equal(info.body.features?.managedStorage, undefined);
      } finally {
        cfg.set('managedStorage:active', true);
      }
      const info = await coreRequest.get('/' + who.username + '/service/info');
      assert.equal(info.body.features.managedStorage, true);
    });

    it('[MGS5] each call is in the platform trail with the account (id and keyed name hash), never the token', async () => {
      const who = await account('mgs');
      let token;
      const records = await recording('system.managedStorage.', async () => {
        assert.equal((await coreRequest.get(accountPath(who.username)).set('Authorization', adminKey)).status, 200);
        token = (await mint(who)).token;
        assert.equal((await coreRequest.delete(rootPath(who.username)).set('Authorization', adminKey)).status, 200);
        assert.equal((await coreRequest.delete(rootPath(who.username)).set('Authorization', adminKey)).status, 404);
      });
      assert.deepEqual(records.map((r) => r.methodId + ' ' + r.outcome), [
        'system.managedStorage.getAccount valid',
        'system.managedStorage.createRoot valid',
        'system.managedStorage.deleteRoot valid',
        'system.managedStorage.deleteRoot error'
      ]);
      for (const r of records) {
        assert.equal(r.record.target.userId, who.id, JSON.stringify(r.record));
        assert.equal(r.record.target.username, undefined, 'no username in clear: ' + JSON.stringify(r.record));
        assert.equal(typeof r.record.target.usernameHash, 'string', JSON.stringify(r.record));
        assert.ok(!JSON.stringify(r.record).includes(token), 'no token');
      }
      assert.deepEqual(records[1].record.diff, { created: true });
    });

    it('[MGS6] bin/admin.js managed-storage: status, root create (printed), root delete', async () => {
      const who = await account('mgs');
      const env = { ...process.env, ...childStorageEngineEnv(), managedStorage__active: 'true' };
      const run = (args) => {
        const res = spawnSync('node', [ADMIN_CLI, ...args], { cwd: path.resolve(__dirname, '../../../'), env, encoding: 'utf8', timeout: 90000 });
        return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
      };
      let r = run(['managed-storage', 'status', who.username]);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /enabled\s+no/);
      r = run(['managed-storage', 'root', 'create', who.username]);
      assert.equal(r.status, 0, r.out);
      const endpoint = /apiEndpoint\s+(\S+)/.exec(r.out)?.[1];
      assert.ok(endpoint != null, r.out);
      const minted = await mint(who);
      assert.equal(minted.apiEndpoint, endpoint, 'the API answers the same root');
      // the existing root printed again: that print is recorded too
      r = run(['managed-storage', 'root', 'create', who.username]);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /, existing/);
      const storage = require('storages').auditStorage;
      if (config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
        const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
        const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
        const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.managedStorage.rootCreated'] }]] }] }))
          .filter((e) => e.content?.record?.target?.userId === who.id);
        assert.deepEqual(records.map((e) => e.content.record.diff?.created).sort(), ['false', 'true'], JSON.stringify(records.map((e) => e.content.record)));
        for (const e of records) assert.ok(!JSON.stringify(e).includes(minted.token), 'no token in the trail');
      }
      r = run(['managed-storage', 'status', who.username]);
      assert.match(r.out, /enabled\s+yes/);
      r = run(['managed-storage', 'root', 'delete', who.username]);
      assert.equal(r.status, 0, r.out);
      assert.equal((await coreRequest.get(accountPath(who.username)).set('Authorization', adminKey)).body.enabled, false);
      r = run(['managed-storage', 'root', 'delete', who.username]);
      assert.equal(r.status, 1, r.out);
      r = run(['managed-storage', 'status', 'mgs-nobody-' + cuid().slice(-6).toLowerCase()]);
      assert.equal(r.status, 1, r.out);
      r = run(['managed-storage', 'root', 'rotate', who.username]);
      assert.equal(r.status, 2, r.out);
    });

    it('[MGS7] an access named `platform:root` made before the name was reserved: the mint is refused naming it, the CLI shows it', async () => {
      const who = await account('mgs');
      const blocker = await who.user.access({ token: cuid(), type: 'app', name: 'platform:root', permissions: [{ streamId: who.diaryId, level: 'read' }] });
      await who.user.access({ token: cuid(), type: 'shared', name: 'PLATFORM:old-share', permissions: [{ streamId: who.diaryId, level: 'read' }] });
      const res = await coreRequest.post(rootPath(who.username)).set('Authorization', adminKey);
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'invalid-operation');
      assert.equal(res.body.error.data?.accessId, blocker.attrs.id);
      assert.match(res.body.error.message, /platform:root/);
      const accounts = require('api-server/src/methods/helpers/managedStorageAccounts.ts');
      const holders = await accounts.reservedNameHolders({ id: who.id, username: who.username });
      assert.equal(holders.length, 2, JSON.stringify(holders));
      assert.deepEqual(holders.filter((h) => h.blocksRoot).map((h) => h.id), [blocker.attrs.id]);
      const env = { ...process.env, ...childStorageEngineEnv(), managedStorage__active: 'true' };
      const run = (args) => {
        const r = spawnSync('node', [ADMIN_CLI, ...args], { cwd: path.resolve(__dirname, '../../../'), env, encoding: 'utf8', timeout: 90000 });
        return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
      };
      let r = run(['managed-storage', 'status', who.username]);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /reserved\s+2 access\(es\).*blocks its creation/);
      r = run(['managed-storage', 'root', 'create', who.username]);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, new RegExp(blocker.attrs.id));
      // once the holder deletes it, the root is minted
      assert.equal((await api(who, 'delete', 'accesses/' + blocker.attrs.id, who.personal)).status, 200);
      await mint(who);
    });

    it('[MGS10] bin/admin.js managed-storage status and root create --json: stdout is one JSON object and nothing else; existing on the second call; a refusal prints nothing there', async () => {
      const who = await account('mgsj');
      const env = { ...process.env, ...childStorageEngineEnv(), managedStorage__active: 'true' };
      const run = (args) => {
        const r = spawnSync('node', [ADMIN_CLI, ...args], { cwd: path.resolve(__dirname, '../../../'), env, encoding: 'utf8', timeout: 90000 });
        return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
      };
      /** The whole stdout: one JSON object and its newline. */
      const onlyJson = (r) => {
        assert.equal(r.status, 0, r.stderr);
        assert.ok(r.stdout.endsWith('}\n') && r.stdout.indexOf('\n') === r.stdout.length - 1, 'one line: ' + JSON.stringify(r.stdout));
        return JSON.parse(r.stdout);
      };
      const blocker = await who.user.access({ token: cuid(), type: 'shared', name: 'PLATFORM:old-share', permissions: [{ streamId: who.diaryId, level: 'read' }] });
      let s = onlyJson(run(['managed-storage', 'status', who.username, '--json']));
      assert.deepEqual(s, { username: who.username, accountId: who.id, enabled: false, streams: s.streams, events: s.events, reserved: [{ id: blocker.attrs.id, name: 'PLATFORM:old-share', blocksRoot: false }] });
      assert.equal(typeof s.streams, 'number');
      assert.equal(typeof s.events, 'number');
      const first = onlyJson(run(['managed-storage', 'root', 'create', who.username, '--json']));
      assert.deepEqual(Object.keys(first).sort(), ['accessId', 'accountId', 'apiEndpoint', 'existing', 'username']);
      assert.equal(first.username, who.username);
      assert.equal(first.accountId, who.id);
      assert.equal(first.existing, false);
      const minted = await mint(who);
      assert.equal(minted.apiEndpoint, first.apiEndpoint, 'the API answers the same root');
      assert.equal(minted.id, first.accessId);
      const second = onlyJson(run(['managed-storage', 'root', 'create', who.username, '--json']));
      assert.equal(second.existing, true);
      assert.equal(second.apiEndpoint, first.apiEndpoint);
      s = onlyJson(run(['managed-storage', 'status', who.username, '--json']));
      assert.equal(s.enabled, true);
      // Without --json: the text form, unchanged.
      const text = run(['managed-storage', 'root', 'create', who.username]);
      assert.equal(text.status, 0, text.stderr);
      assert.match(text.stdout, /MANAGED STORE ROOT ACCESS of .*, existing/);
      assert.throws(() => JSON.parse(text.stdout));
      // Refusals: nothing on stdout, the exit codes as without --json.
      for (const [args, status] of [
        [['managed-storage', 'status', 'mgsj-nobody-' + cuid().slice(-6).toLowerCase(), '--json'], 1],
        [['managed-storage', 'root', 'create', 'mgsj-nobody-' + cuid().slice(-6).toLowerCase(), '--json'], 1],
        [['managed-storage', 'root', 'delete', who.username, '--json'], 2]
      ]) {
        const r = run(args);
        assert.equal(r.status, status, args.join(' ') + ': ' + r.stderr);
        assert.equal(r.stdout, '', args.join(' ') + ': ' + JSON.stringify(r.stdout));
      }
    });

    it('[MGS8] bin/admin.js root create on a production-like configuration: `service.api` derived from `dnsLess.publicUrl` or from `core.url` and `dns.domain`, and refused before minting without it', async () => {
      const fs = require('node:fs');
      const os = require('node:os');
      const who = await account('mgs');
      // A service information without `api` (production cores derive it from the public URL)
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mgs8-'));
      const serviceInfo = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../test/service-info.json'), 'utf8'));
      delete serviceInfo.api;
      const serviceInfoFile = path.join(dir, 'service-info.json');
      fs.writeFileSync(serviceInfoFile, JSON.stringify(serviceInfo));
      const run = (extraEnv, args) => {
        const env = { ...process.env, ...childStorageEngineEnv(), managedStorage__active: 'true', serviceInfoUrl: 'file://' + serviceInfoFile, ...extraEnv };
        const res = spawnSync('node', [ADMIN_CLI, ...args], { cwd: path.resolve(__dirname, '../../../'), env, encoding: 'utf8', timeout: 90000 });
        return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
      };
      try {
        // no `service.api` at all: refused, nothing created
        let r = run({ dnsLess__isActive: 'false' }, ['managed-storage', 'root', 'create', who.username]);
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, /service\.api.*Nothing was created/s);
        assert.doesNotMatch(r.out, /reading 'replace'/);
        assert.equal((await coreRequest.get(accountPath(who.username)).set('Authorization', adminKey)).body.enabled, false, 'no root minted');
        // dnsLess with a public URL: the endpoint is the public URL's
        const dnsLess = { dnsLess__isActive: 'true', dnsLess__publicUrl: 'https://mgs8.example.org/' };
        r = run(dnsLess, ['managed-storage', 'root', 'create', who.username]);
        assert.equal(r.status, 0, r.out);
        const endpoint = /apiEndpoint\s+(\S+)/.exec(r.out)?.[1];
        const minted = await mint(who);
        assert.equal(endpoint, 'https://' + minted.token + '@mgs8.example.org/' + who.username + '/', r.out);
        r = run(dnsLess, ['managed-storage', 'root', 'create', who.username]);
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /, existing/);
        assert.equal(/apiEndpoint\s+(\S+)/.exec(r.out)?.[1], endpoint);
        // multi-core (`core.url` and `dns.domain`): the per-user subdomain under the domain
        r = run({ dnsLess__isActive: 'false', core__url: 'https://mgs8-core.mgs8.example.org', dns__domain: 'mgs8.example.org' }, ['managed-storage', 'root', 'create', who.username]);
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /, existing/);
        assert.equal(/apiEndpoint\s+(\S+)/.exec(r.out)?.[1], 'https://' + minted.token + '@' + who.username + '.mgs8.example.org/', r.out);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('[MGS9] the root route on a core without `service.api`: refused (`invalid-operation`) before anything is created', async () => {
      const who = await account('mgs');
      const serviceApi = config.get('service:api');
      config.set('service:api', '');
      let res;
      try {
        res = await coreRequest.post(rootPath(who.username)).set('Authorization', adminKey);
      } finally {
        config.set('service:api', serviceApi);
      }
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'invalid-operation');
      assert.match(res.body.error.message, /service\.api.*Nothing was created/s);
      assert.equal((await coreRequest.get(accountPath(who.username)).set('Authorization', adminKey)).body.enabled, false, 'no root minted');
    });
  });

  // ------------------------------------------------------------ [MGI] the use case

  describe('[MGI] an AI service accounting its usage against a budget', function () {
    const POLICY_KEY = 'managedStorage.userAccess.permissions';

    after(async () => {
      await coreRequest.delete('/system/admin/platform-config/' + POLICY_KEY).set('Authorization', adminKey);
      setPolicySourceForTests({ active: true, permissions: [] });
    });

    it('[MGI1] policy, root, streams, service accesses, usage and budget, the holder reads usage and nothing more', async () => {
      const alice = await account('mgi');
      // 0. the platform policy: the holder reads usage and budget
      const policy = [{ streamId: M('ai-usage'), level: 'read' }, { streamId: M('ai-budget'), level: 'read' }];
      const put = await coreRequest.put('/system/admin/platform-config/' + POLICY_KEY).set('Authorization', adminKey).send({ value: policy });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      setPolicySourceForTests(null);
      if (JSON.stringify(config.get('managedStorage:userAccess:permissions')) !== JSON.stringify(policy)) {
        // this core does not take the platform store's values: the policy goes in directly
        setPolicySourceForTests({ active: true, permissions: policy });
      }
      // 1. the platform flags the account
      const root = await mint(alice);
      // 2. the accounting streams, one batch call
      const batch = await coreRequest.post('/' + alice.username + '/').set('Authorization', root.token).send([
        { method: 'streams.create', params: { id: M('ai-usage'), name: 'AI usage', parentId: M('') } },
        { method: 'streams.create', params: { id: M('ai-usage-llm'), name: 'LLM calls', parentId: M('ai-usage') } },
        { method: 'streams.create', params: { id: M('ai-budget'), name: 'AI budget', parentId: M('') } }
      ]);
      assert.equal(batch.status, 200, JSON.stringify(batch.body));
      for (const r of batch.body.results) assert.ok(r.stream != null, JSON.stringify(r));
      // 3. the service accesses
      const ai = await api(alice, 'post', 'accesses', root.token).send({
        name: 'ai-engine',
        type: 'shared',
        expireAfter: 31536000,
        permissions: [{ streamId: M('ai-usage'), level: 'contribute' }, { streamId: M('ai-budget'), level: 'read' }]
      });
      assert.equal(ai.status, 201, JSON.stringify(ai.body));
      assert.deepEqual(ai.body.access.clientData, { managedStorage: { role: 'child', rootId: root.id } });
      const subs = await api(alice, 'post', 'accesses', root.token).send({
        name: 'subscriptions', type: 'shared', permissions: [{ streamId: M('ai-budget'), level: 'contribute' }]
      });
      assert.equal(subs.status, 201, JSON.stringify(subs.body));
      // 4. the budget set, a use recorded; the AI service reads both
      const budget = await api(alice, 'post', 'events', subs.body.access.token).send({ streamIds: [M('ai-budget')], type: 'count/generic', content: 20 });
      assert.equal(budget.status, 201, JSON.stringify(budget.body));
      const use = await api(alice, 'post', 'events', ai.body.access.token).send({ streamIds: [M('ai-usage-llm')], type: 'count/generic', content: 1532, clientData: { model: 'x' } });
      assert.equal(use.status, 201, JSON.stringify(use.body));
      let res = await api(alice, 'get', 'events', ai.body.access.token).query({ streams: JSON.stringify([M('ai-budget')]), limit: 1 });
      assert.deepEqual(res.body.events.map((e) => e.content), [20]);
      res = await api(alice, 'get', 'events', ai.body.access.token).query({ streams: JSON.stringify([M('ai-usage')]) });
      assert.deepEqual(res.body.events.map((e) => e.id), [use.body.event.id]);
      assert.equal((await api(alice, 'post', 'events', ai.body.access.token).send({ streamIds: [M('ai-budget')], type: 'count/generic', content: 1e6 })).status, 403);
      // 5. the holder's app reads its consumption, cannot raise its budget, sees none of the platform accesses
      const app = await api(alice, 'post', 'accesses', alice.personal).send({ type: 'app', name: 'hds-app', permissions: [{ streamId: M('ai-usage'), level: 'read' }] });
      assert.equal(app.status, 201, JSON.stringify(app.body));
      res = await api(alice, 'get', 'events', app.body.access.token).query({ streams: JSON.stringify([M('ai-usage')]) });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.events.map((e) => e.id), [use.body.event.id]);
      // the holder reads the budget (403 to a write); its app holds nothing there (withheld: as absent)
      for (const [token, status] of [[alice.personal, 403], [app.body.access.token, 400]]) {
        res = await api(alice, 'post', 'events', token).send({ streamIds: [M('ai-budget')], type: 'count/generic', content: 100000 });
        assert.equal(res.status, status, JSON.stringify(res.body));
      }
      assert.equal((await api(alice, 'post', 'accesses', alice.personal).send({ type: 'app', name: 'hds-greedy', permissions: [{ streamId: M('ai-budget'), level: 'contribute' }] })).status, 403);
      res = await api(alice, 'get', 'accesses', alice.personal);
      assert.deepEqual(res.body.accesses.filter((a) => a.type !== 'personal').map((a) => a.name), ['hds-app']);
    });
  });

  // ------------------------------------------------------------ [MGA] the holder's audit trail

  describe('[MGA] the calls of platform accesses in the account holder\'s audit trail', function () {
    /** The holder's audit rows of `accessId` since `since` (seconds), waiting for the asynchronous writes. */
    async function auditRows (who, accessId, since, action) {
      for (let i = 0; i < 40; i++) {
        const res = await api(who, 'get', 'events', who.personal).query({ streams: JSON.stringify([':_audit:access-' + accessId]), fromTime: since, limit: 100 });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const rows = res.body.events.filter((e) => e.content?.action === action);
        if (rows.length > 0) return res.body.events;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return [];
    }

    it('[MGQT] the account quotas neither count nor refuse the platform: its accesses and its managed events', async () => {
      const who = await enabledAccount('mgq');
      const { withInjectedConfig } = require('test-helpers');
      await withInjectedConfig({ limits: { account: { maxEvents: 1, maxAccesses: 1 } } }, async () => {
        const own = (body) => api(who, 'post', 'accesses', who.personal).send({ type: 'shared', name: cuid(), permissions: [{ streamId: who.diaryId, level: 'read' }], ...body });
        // the root access does not use the holder's quota of one
        assert.equal((await own()).status, 201);
        assert.equal((await own()).body.error?.id, 'quota-exceeded');
        await api(who, 'post', 'events', who.personal).send({ streamIds: [who.diaryId], type: 'note/txt', content: 'mine' });
        const refused = await api(who, 'post', 'events', who.personal).send({ streamIds: [who.diaryId], type: 'note/txt', content: 'mine' });
        assert.equal(refused.body.error?.id, 'quota-exceeded', JSON.stringify(refused.body));
        const child = await createChild(who, { name: 'svc', permissions: [{ streamId: M('usage'), level: 'contribute' }] });
        assert.equal(child.status, 201, JSON.stringify(child.body));
        const write = await api(who, 'post', 'events', child.body.access.token).send({ streamIds: [M('usage')], type: 'count/generic', content: 1 });
        assert.equal(write.status, 201, JSON.stringify(write.body));
        // nor does the figure shown to the holder reveal them
        const account = await api(who, 'get', 'account', who.personal);
        assert.deepEqual(account.body.account.quotas.accesses, { limit: 1, used: 1 });
      });
    });

    it('[MGA1] a call made with the root and one made with a child are in the holder\'s `:_audit:` (method and access id), never the managed content', async function () {
      const audit = require('audit').default;
      if (config.get('audit:active') !== true || !audit.filter.isAudited('events.create')) return this.skip();
      const who = await enabledAccount('mga');
      const child = await createChild(who, { name: 'svc', permissions: [{ streamId: M('usage'), level: 'contribute' }] });
      assert.equal(child.status, 201, JSON.stringify(child.body));
      const since = Date.now() / 1000 - 1;
      let res = await api(who, 'post', 'events', who.root.token).send({ streamIds: [M('budget')], type: 'count/generic', content: 424242 });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      res = await api(who, 'post', 'events', child.body.access.token).send({ streamIds: [M('usage')], type: 'count/generic', content: 535353, description: 'secret-note' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      for (const accessId of [who.root.id, child.body.access.id]) {
        const rows = await auditRows(who, accessId, since, 'events.create');
        const created = rows.filter((e) => e.content?.action === 'events.create');
        assert.equal(created.length, 1, accessId + ': ' + JSON.stringify(rows));
        assert.ok(created[0].streamIds.includes(':_audit:access-' + accessId), JSON.stringify(created[0]));
        assert.ok(created[0].streamIds.includes(':_audit:action-events.create'), JSON.stringify(created[0]));
        const text = JSON.stringify(rows);
        for (const content of ['424242', '535353', 'secret-note']) assert.ok(!text.includes(content), 'no managed content in the trail: ' + content);
      }
    });
  });
});
