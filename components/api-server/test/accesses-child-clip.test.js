/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, injectTestConfigSnapshot, withInjectedConfig */

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const timestamp = require('unix-timestamp');
const { getConfig } = require('@pryv/boiler');
const storage = require('storage');
const http = require('node:http');
const net = require('node:net');
const { fromCallback, encryption } = require('utils');
const { getMall } = require('mall');
const cache = require('cache').default;
const synchro = require('cache/src/synchro.ts');
const { childStorageEngineEnv, pollUntil } = require('test-helpers');
const { setPolicySourceForTests } = require('business/src/accesses/managedStorePolicy.ts');
const { WEBHOOKS_FORBIDDEN_MESSAGE, ACCESS_CREATION_FORBIDDEN_MESSAGE } = require('business/src/accesses/AccessLogic.ts');
const WebhooksRepository = require('business/src/webhooks/repository.ts').default;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');

/**
 * [CCUT] With `accesses.childClip: enforce`, a shared access created by an app
 * access is held, at each call, to what that app access holds now: stream
 * levels, `none` / `create-only` entries, forced streams, and it stops working
 * once that app access has expired or was deleted. Shared accesses "created
 * before" are planted storage-direct (they bypass the creation rules), and a
 * managing access "narrowed storage-direct" is rewritten in storage with its
 * cached copy dropped.
 */
describe('[CCUT] accesses: a shared access is limited to its managing access at use time', function () {
  this.timeout(60_000);
  let username, fixtureUser, user, accessStorage, personalToken, personalId, restoreConfig;

  before(async function () {
    await initTests();
    await initCore();
    await getConfig();
    restoreConfig = injectTestConfigSnapshot({ accesses: { childClip: 'enforce' } });
    username = cuid();
    user = { id: username, username };
    accessStorage = (await storage.getStorageLayer()).accesses;
    fixtureUser = await getNewFixture().user(username);
    personalToken = cuid();
    personalId = cuid();
    await fixtureUser.access({ id: personalId, type: 'personal', token: personalToken });
    await fixtureUser.session(personalToken);
  });

  after(function () {
    if (restoreConfig != null) restoreConfig();
  });

  // A, A/B, A/B/C, Z and F, with one event in each of A, A/B, A/B/C and Z.
  async function tree () {
    const t = { A: 'a' + cuid(), B: 'b' + cuid(), C: 'c' + cuid(), Z: 'z' + cuid(), F: 'f' + cuid() };
    const a = await fixtureUser.stream({ id: t.A, name: t.A });
    const b = await a.stream({ id: t.B, name: t.B });
    await b.stream({ id: t.C, name: t.C });
    await fixtureUser.stream({ id: t.Z, name: t.Z });
    await fixtureUser.stream({ id: t.F, name: t.F });
    t.evA = cuid(); t.evB = cuid(); t.evC = cuid(); t.evZ = cuid();
    await fixtureUser.event({ id: t.evA, type: 'note/txt', content: 'in A', streamIds: [t.A] });
    await fixtureUser.event({ id: t.evB, type: 'note/txt', content: 'in B', streamIds: [t.B] });
    await fixtureUser.event({ id: t.evC, type: 'note/txt', content: 'in C', streamIds: [t.C] });
    await fixtureUser.event({ id: t.evZ, type: 'note/txt', content: 'in Z', streamIds: [t.Z] });
    return t;
  }

  async function plant (attrs) {
    const id = attrs.id ?? cuid();
    const token = cuid();
    await fixtureUser.access({ name: attrs.type + ' ' + id, ...attrs, id, token });
    return { id, token };
  }
  const appAccess = (permissions, extra = {}) => plant({ type: 'app', permissions, ...extra });
  const legacyChild = (managerId, permissions, extra = {}) => plant({ type: 'shared', permissions, createdBy: managerId, modifiedBy: managerId, ...extra });

  /** Rewrites an access's permissions storage-direct and drops its cached copy (only that one). */
  async function narrowDirect (access, permissions) {
    // `modified` makes the engine recompute the row's integrity.
    await fromCallback((cb) => accessStorage.updateOne(user, { id: access.id }, { permissions, modified: timestamp.now() }, cb));
    cache.unsetAccessLogic(user.id, access);
  }

  function api (method, p, token) {
    return coreRequest[method]('/' + username + '/' + p).set('Authorization', token);
  }
  async function eventsOf (token, streams, extra = {}) {
    const query = { limit: 1000, ...extra };
    if (streams != null) query.streams = JSON.stringify(streams);
    return await api('get', 'events', token).query(query);
  }
  async function listedEventIds (token, streams) {
    const res = await eventsOf(token, streams);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events.map((e) => e.id);
  }
  function assertForbidden (res, what) {
    assert.strictEqual(res.status, 403, what + ': ' + JSON.stringify(res.body));
    assert.strictEqual(res.body.error.id, 'forbidden', what);
  }
  function assertExpired (res, what) {
    assertForbidden(res, what);
    assert.strictEqual(res.body.error.message, 'Access has expired.', what);
  }
  const getOne = (token, eventId) => api('get', 'events/' + eventId, token);
  const createIn = (token, streamId) => api('post', 'events', token).send({ type: 'note/txt', content: 'x', streamIds: [streamId] });
  /** The local streams listed to `token` (top level), and every id of the answer. */
  async function listedStreams (token) {
    const res = await api('get', 'streams', token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const all = [];
    const walk = (streams) => { for (const s of streams) { all.push(s.id); walk(s.children ?? []); } };
    walk(res.body.streams);
    return { top: res.body.streams.map((s) => s.id).filter((id) => !id.startsWith(':')), all };
  }

  describe('streams and events', function () {
    it('[CCU01] a `none` entry of the managing access holds for a shared access created before carve-outs were carried', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      const listed = await listedEventIds(child.token);
      assert.ok(listed.includes(t.evA), 'A is readable');
      assert.ok(!listed.includes(t.evB) && !listed.includes(t.evC), 'nothing of A/B');
      assertForbidden(await getOne(app.token, t.evB), 'the managing access itself');
      assertForbidden(await getOne(child.token, t.evB), 'getOne in A/B');
      assertForbidden(await getOne(child.token, t.evC), 'getOne in A/B/C');
      assert.strictEqual((await getOne(child.token, t.evA)).status, 200);
      const streams = await listedStreams(child.token);
      assert.ok(streams.all.includes(t.A));
      assert.ok(!streams.all.includes(t.B) && !streams.all.includes(t.C), 'A/B is not listed: ' + streams.all);
    });

    it('[CCU02] a managing access narrowed storage-direct from contribute to read: the shared access reads, writes no more', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'contribute' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'contribute' }]);
      assert.strictEqual((await createIn(child.token, t.A)).status, 201, 'fixture: writes before');
      await narrowDirect(app, [{ streamId: t.A, level: 'read' }]);
      assertForbidden(await createIn(child.token, t.A), 'events.create in A');
      assert.ok((await listedEventIds(child.token, [t.A])).includes(t.evA), 'still reads A');
    });

    it('[CCU03] `create-only` above `read` leaves nothing: refused on A, an empty `*` read, no write', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'create-only' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      assertForbidden(await eventsOf(child.token, [t.A]), 'events.get on A');
      assert.deepStrictEqual(await listedEventIds(child.token), []);
      assertForbidden(await createIn(child.token, t.A), 'events.create in A');
    });

    it('[CCU04] `create-only` under `contribute`: creates, reads nothing', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'contribute' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'create-only' }]);
      assert.strictEqual((await createIn(child.token, t.A)).status, 201);
      assertForbidden(await eventsOf(child.token, [t.A]), 'events.get on A');
    });

    it('[CCU05] a managing access narrowed from `*` to A: a `*` read gives A only, Z is refused, the listing holds A once', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: '*', level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: '*', level: 'read' }]);
      assert.ok((await listedEventIds(child.token)).includes(t.evZ), 'fixture: reads Z before');
      await narrowDirect(app, [{ streamId: t.A, level: 'read' }]);
      const listed = await listedEventIds(child.token);
      for (const id of [t.evA, t.evB, t.evC]) assert.ok(listed.includes(id), 'the subtree of A');
      assert.ok(!listed.includes(t.evZ), 'nothing of Z');
      assertForbidden(await eventsOf(child.token, [t.Z]), 'events.get on Z');
      const streams = await listedStreams(child.token);
      assert.deepStrictEqual(streams.top, [t.A]);
      assert.strictEqual(streams.all.filter((id) => id === t.A).length, 1, 'once');
    });

    it('[CCU06] a stream moved under a shared stream after the shared access was created: its managing access\'s `none` there holds', async function () {
      const t = await tree();
      const X = 'x' + cuid();
      await fixtureUser.stream({ id: X, name: X });
      const evX = cuid();
      await fixtureUser.event({ id: evX, type: 'note/txt', content: 'in X', streamIds: [X] });
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: X, level: 'none' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      const moved = await api('put', 'streams/' + X, personalToken).send({ parentId: t.A });
      assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));
      assert.ok(!(await listedEventIds(child.token, [t.A])).includes(evX));
      assertForbidden(await getOne(child.token, evX), 'getOne in X');
    });

    it('[CCU07] a managing access that lost A: refused on A, nothing through `*`, nothing listed', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      await narrowDirect(app, [{ streamId: t.Z, level: 'read' }]);
      assertForbidden(await eventsOf(child.token, [t.A]), 'events.get on A');
      assert.deepStrictEqual(await listedEventIds(child.token), []);
      assert.deepStrictEqual((await listedStreams(child.token)).top, []);
    });

    it('[CCU08] a managing access widened later: the shared access gains nothing', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      await narrowDirect(app, [{ streamId: t.A, level: 'read' }, { streamId: t.Z, level: 'read' }]);
      assertForbidden(await eventsOf(child.token, [t.Z]), 'events.get on Z');
      assert.ok(!(await listedEventIds(child.token)).includes(t.evZ));
    });

    it('[CCU09] the forced streams of the managing access hold for a shared access created without them', async function () {
      const t = await tree();
      const evF = cuid();
      const evAF = cuid();
      await fixtureUser.event({ id: evF, type: 'note/txt', content: 'in F', streamIds: [t.F] });
      await fixtureUser.event({ id: evAF, type: 'note/txt', content: 'in A and F', streamIds: [t.A, t.F] });
      const app = await appAccess([{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: [t.F] }]);
      const child = await legacyChild(app.id, [{ streamId: '*', level: 'read' }]);
      const listed = await listedEventIds(child.token);
      assert.ok(listed.includes(evF) && listed.includes(evAF), 'the events in F');
      for (const id of [t.evA, t.evB, t.evZ]) assert.ok(!listed.includes(id), 'nothing outside F');
      assertForbidden(await getOne(child.token, t.evA), 'getOne outside F');
      assert.strictEqual((await getOne(child.token, evAF)).status, 200);
    });

    it('[CCU11] deletion records: none for a shared access whose managing access does not read the whole store', async function () {
      const t = await tree();
      const since = timestamp.now() - 1;
      const gone = cuid();
      await fixtureUser.event({ id: gone, type: 'note/txt', content: 'gone', streamIds: [t.Z] });
      for (let i = 0; i < 2; i++) assert.strictEqual((await api('delete', 'events/' + gone, personalToken)).status, 200);
      const whole = await appAccess([{ streamId: '*', level: 'read' }]);
      const control = await legacyChild(whole.id, [{ streamId: '*', level: 'read' }]);
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: '*', level: 'read' }]);
      const deletionsOf = async (token) => {
        const res = await eventsOf(token, null, { includeDeletions: true, modifiedSince: since });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        return (res.body.eventDeletions ?? []).map((d) => d.id);
      };
      assert.ok((await deletionsOf(control.token)).includes(gone), 'control: a managing access reading the whole store');
      assert.deepStrictEqual(await deletionsOf(child.token), []);
    });

    it('[CCU12] managed store: the managing access\'s level there (below the user policy) holds', async function () {
      const mall = await getMall();
      if (!mall.storesById.has('_managed')) return this.skip();
      const M = (id) => ':_managed:' + id;
      const rootToken = cuid();
      await fixtureUser.access({ token: rootToken, type: 'app', name: 'platform:root ' + cuid(), permissions: [{ streamId: M(''), level: 'manage' }], clientData: { managedStorage: { role: 'root' } } });
      const sid = 'ccu12-' + cuid();
      setPolicySourceForTests({ active: true, permissions: [{ streamId: M(''), level: 'contribute' }] });
      try {
        const created = await api('post', 'streams', rootToken).send({ id: M(sid), name: sid, parentId: M('') });
        assert.strictEqual(created.status, 201, JSON.stringify(created.body));
        const app = await appAccess([{ streamId: M(''), level: 'read' }]);
        const child = await legacyChild(app.id, [{ streamId: M(''), level: 'contribute' }]);
        const res = await createIn(child.token, M(sid));
        assertForbidden(res, 'events.create in the managed store');
        assert.strictEqual((await eventsOf(child.token, [M(sid)])).status, 200, 'still reads there');
      } finally {
        setPolicySourceForTests(null);
      }
    });

    it('[CCU12B] managed store: a platform child access is held to its platform root, narrowed then without the grant', async function () {
      const mall = await getMall();
      if (!mall.storesById.has('_managed')) return this.skip();
      const M = (id) => ':_managed:' + id;
      const root = await plant({ type: 'app', name: 'platform:root ' + cuid(), permissions: [{ streamId: M(''), level: 'manage' }], clientData: { managedStorage: { role: 'root' } } });
      const sid = 'ccu12b-' + cuid();
      const created = await api('post', 'streams', root.token).send({ id: M(sid), name: sid, parentId: M('') });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const made = await api('post', 'accesses', root.token).send({ type: 'shared', name: 'ccu12b', permissions: [{ streamId: M(sid), level: 'contribute' }] });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      const child = made.body.access;
      assert.deepStrictEqual(child.clientData, { managedStorage: { role: 'child', rootId: root.id } }, 'fixture: a platform child');
      assert.strictEqual((await createIn(child.token, M(sid))).status, 201, 'fixture: writes before');
      await narrowDirect(root, [{ streamId: M(''), level: 'read' }]);
      assertForbidden(await createIn(child.token, M(sid)), 'events.create once the root reads only');
      assert.strictEqual((await eventsOf(child.token, [M(sid)])).status, 200, 'still reads there');
      await narrowDirect(root, [{ streamId: M('other-' + cuid()), level: 'read' }]);
      assertForbidden(await eventsOf(child.token, [M(sid)]), 'events.get once the root lost the grant');
    });

    it('[CCU13] the shared access still reads its own audit trail; the managing access\'s is refused', async function () {
      const config = await getConfig();
      if (!config.get('audit:active')) return this.skip();
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      await listedEventIds(app.token);
      await listedEventIds(child.token);
      assert.strictEqual((await eventsOf(child.token, [':_audit:access-' + child.id])).status, 200);
      assertForbidden(await eventsOf(child.token, [':_audit:access-' + app.id]), 'the managing access\'s audit trail');
    });

    it('[CCU13B] the shared access still reads its own shared-secret substream, which its managing access does not reach', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: '*', level: 'read' }]);
      const created = await api('post', 'shared-secrets', child.token)
        .send({ ttl: 300, title: 'ccu13b', onConsumed: { message: 'Already used.' }, secret: { apiEndpoint: 'https://token@user.pryv.me/' } });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const ns = ':_shared-secrets:' + child.id;
      const listed = await eventsOf(child.token, [ns]);
      assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
      assert.ok(listed.body.events.some((e) => e.id === created.body.sharedSecret.id), 'its own pending secret');
      assert.strictEqual((await getOne(child.token, created.body.sharedSecret.id)).status, 200);
      assertForbidden(await getOne(child.token, t.evZ), 'control: the clip holds outside A');
    });

    it('[CCU10] the attachment of an event the managing access hides: refused with the token and with a read token', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      const upload = async (streamId) => {
        const res = await api('post', 'events', personalToken)
          .field('event', JSON.stringify({ streamIds: [streamId], type: 'file/attached' }))
          .attach('file', Buffer.from('ccu10 ' + streamId), { filename: 'f.txt', contentType: 'text/plain' });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        return { eventId: res.body.event.id, fileId: res.body.event.attachments[0].id };
      };
      const secret = (await getConfig()).get('auth:filesReadTokenSecret');
      const byToken = (f) => api('get', 'events/' + f.eventId + '/' + f.fileId, child.token).buffer(true);
      const byReadToken = (f) => coreRequest.get('/' + username + '/events/' + f.eventId + '/' + f.fileId)
        .query({ readToken: encryption.fileReadToken(f.fileId, child.id, child.token, secret) }).buffer(true);
      const inA = await upload(t.A);
      const inB = await upload(t.B);
      assert.strictEqual((await byToken(inA)).status, 200, 'control: an attachment in A');
      assert.strictEqual((await byReadToken(inA)).status, 200, 'control: by read token');
      assertForbidden(await byToken(inB), 'attachment in A/B, token');
      assertForbidden(await byReadToken(inB), 'attachment in A/B, read token');
    });
  });

  describe('features', function () {
    const webhookOf = (token) => api('post', 'webhooks', token).send({ url: 'https://ccu-' + cuid().slice(-8) + '.example/hook' });

    it('[CCU14] `webhooks: forbidden` given to the managing access: no webhook created, and an existing one is not delivered', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      const hook = await webhookOf(child.token);
      assert.strictEqual(hook.status, 201, JSON.stringify(hook.body));
      const storageLayer = await storage.getStorageLayer();
      const repo = new WebhooksRepository(storageLayer.webhooks, storageLayer.events, storageLayer.accesses);
      assert.strictEqual(await repo.accessIsUsable(user, child.id), true, 'control: usable before');
      await narrowDirect(app, [{ streamId: t.A, level: 'read' }, { feature: 'webhooks', setting: 'forbidden' }]);
      const refused = await webhookOf(child.token);
      assertForbidden(refused, 'webhooks.create');
      assert.strictEqual(refused.body.error.message, WEBHOOKS_FORBIDDEN_MESSAGE);
      await withInjectedConfig({ accesses: { childClip: 'off' } }, async () => {
        assert.strictEqual(await repo.accessIsUsable(user, child.id), true, 'off: its own entries only');
      });
      // A fire attempt: the webhook goes inactive, no call is made.
      const webhook = await repo.getById(user, hook.body.webhook.id);
      let called = false;
      webhook.makeCall = async () => { called = true; return { status: 200 }; };
      await webhook.send('eventsChanged');
      assert.strictEqual(called, false, 'not delivered');
      assert.strictEqual(webhook.state, 'inactive');
      assert.strictEqual((await repo.getById(user, hook.body.webhook.id)).state, 'inactive');
      // The delivery-time view of the access is limited too.
      const logic = await repo.accessLogicOf(user, child.id);
      assert.strictEqual(logic.isClipped(), true);
      assert.strictEqual(await logic.canGetEventsOnStream(t.Z, 'local'), false);
    });

    it('[CCU15] `secretSharing: forbidden` given to the managing access: no shared secret created', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      const body = { ttl: 300, title: 'ccu15', onConsumed: { message: 'Already used.' }, secret: { apiEndpoint: 'https://token@user.pryv.me/' } };
      assert.strictEqual((await api('post', 'shared-secrets', child.token).send(body)).status, 201, 'fixture: allowed before');
      await narrowDirect(app, [{ streamId: t.A, level: 'read' }, { feature: 'secretSharing', setting: 'forbidden' }]);
      const refused = await api('post', 'shared-secrets', child.token).send(body);
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error.data?.id, 'shared-secret-forbidden');
    });

    it('[CCU16] `accessCreation: forbidden` given to the managing access: no webhook created, with the access-creation answer', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      await narrowDirect(app, [{ streamId: t.A, level: 'read' }, { feature: 'accessCreation', setting: 'forbidden' }]);
      const refused = await webhookOf(child.token);
      assertForbidden(refused, 'webhooks.create');
      assert.strictEqual(refused.body.error.message, ACCESS_CREATION_FORBIDDEN_MESSAGE);
    });

    it('[CCU17] `selfRevoke` and `selfAudit` forbidden on the managing access stay its own: the shared access reads its trail and deletes itself', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { feature: 'selfRevoke', setting: 'forbidden' }, { feature: 'selfAudit', setting: 'forbidden' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      await listedEventIds(child.token);
      if ((await getConfig()).get('audit:active')) {
        assert.strictEqual((await eventsOf(child.token, [':_audit:access-' + child.id])).status, 200, 'its own audit trail');
      }
      const deleted = await api('delete', 'accesses/' + child.id, child.token);
      assert.strictEqual(deleted.status, 200, JSON.stringify(deleted.body));
      assert.strictEqual(deleted.body.accessDeletion?.id, child.id);
    });
  });

  describe('validity and resolution', function () {
    it('[CCU19] a managing access expired: refused whatever its own later expiry; with the setting off, it works', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }], { expires: timestamp.now() - 10 });
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }], { expires: timestamp.now() + 3600 });
      assertExpired(await eventsOf(child.token, [t.A]), 'enforce');
      await withInjectedConfig({ accesses: { childClip: 'off' } }, async () => {
        assert.strictEqual((await eventsOf(child.token, [t.A])).status, 200, 'off: today\'s behaviour');
      });
    });

    it('[CCU20] a managing access deleted: refused when it was an app access; a deleted personal creator limits nothing', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      assert.strictEqual((await eventsOf(child.token, [t.A])).status, 200, 'fixture: works before');
      await fromCallback((cb) => accessStorage.delete(user, { id: app.id }, cb));
      cache.unsetAccessLogic(user.id, app);
      assertExpired(await eventsOf(child.token, [t.A]), 'creator deleted, an app access');

      const pat = await plant({ type: 'personal' });
      const ofPat = await legacyChild(pat.id, [{ streamId: t.A, level: 'read' }]);
      await fromCallback((cb) => accessStorage.delete(user, { id: pat.id }, cb));
      cache.unsetAccessLogic(user.id, pat);
      assert.strictEqual((await eventsOf(ofPat.token, [t.A])).status, 200);
      assert.strictEqual((await getOne(ofPat.token, t.evB)).status, 200, 'not limited');
    });

    it('[CCU21] a creator with no row and no deletion record: works unlimited, and the audit tool lists it', async function () {
      const t = await tree();
      const child = await legacyChild(cuid(), [{ streamId: t.A, level: 'read' }]);
      assert.strictEqual((await eventsOf(child.token, [t.A])).status, 200);
      assert.strictEqual((await getOne(child.token, t.evB)).status, 200);
      const out = execFileSync(process.execPath, ['bin/access-scope-audit.js', '--user', username], {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test', ...childStorageEngineEnv() },
        encoding: 'utf8'
      });
      assert.ok(out.includes('access ' + child.id + ' (shared, created by '), out);
      assert.match(out, /no longer managed \(creator absent/);
    });

    it('[CCU22] created under a caller id (`<appId> <callerId>`): limited like any other', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
      const child = await legacyChild(app.id + ' caller-' + cuid(), [{ streamId: t.A, level: 'read' }]);
      assertForbidden(await getOne(child.token, t.evB), 'getOne in A/B');
      assert.strictEqual((await getOne(child.token, t.evA)).status, 200);
    });

    it('[CCU23] created by a personal access: not limited, also once it is deleted; created by a platform-minted grant: limited by it', async function () {
      const t = await tree();
      const created = await api('post', 'accesses', personalToken).send({ name: 'by owner ' + cuid(), type: 'shared', permissions: [{ streamId: t.A, level: 'read' }] });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const byOwner = created.body.access;
      assert.strictEqual((await getOne(byOwner.token, t.evB)).status, 200);
      const pat = await plant({ type: 'personal' });
      const ofPat = await legacyChild(pat.id, [{ streamId: t.A, level: 'read' }]);
      await fromCallback((cb) => accessStorage.delete(user, { id: pat.id }, cb));
      cache.unsetAccessLogic(user.id, pat);
      assert.strictEqual((await getOne(ofPat.token, t.evB)).status, 200);

      const grant = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }], { createdBy: 'system', modifiedBy: 'system' });
      const ofGrant = await legacyChild(grant.id, [{ streamId: t.A, level: 'read' }]);
      assertForbidden(await getOne(ofGrant.token, t.evB), 'getOne in A/B');
      assert.strictEqual((await getOne(ofGrant.token, t.evA)).status, 200);
    });

    it('[CCU24] created through an OAuth session (stamped with the grant): limited by the grant once the session is retired and gone', async function () {
      const t = await tree();
      const grant = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }], { createdBy: 'system', modifiedBy: 'system' });
      const oauth = { dataGrantId: grant.id };
      const session = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }],
        { createdBy: 'system', modifiedBy: 'system', clientData: { oauth } });
      const child = await legacyChild(session.id, [{ streamId: t.A, level: 'read' }], { clientData: { oauth } });
      // Retired: the session expired.
      await fromCallback((cb) => accessStorage.updateOne(user, { id: session.id }, { expires: timestamp.now() - 10, modified: timestamp.now() }, cb));
      cache.unsetAccessLogic(user.id, session);
      assert.strictEqual((await getOne(child.token, t.evA)).status, 200, 'session retired: works');
      assertForbidden(await getOne(child.token, t.evB), 'session retired: the grant\'s `none`');
      // Gone: no row and no deletion record left of the session.
      await fromCallback((cb) => accessStorage.removeOne(user, { id: session.id }, cb));
      cache.unsetAccessLogic(user.id, session);
      cache.unsetAccessLogic(user.id, child);
      assert.strictEqual((await getOne(child.token, t.evA)).status, 200, 'session gone: works');
      assertForbidden(await getOne(child.token, t.evB), 'session gone: the grant\'s `none`');
      await narrowDirect(grant, [{ streamId: t.Z, level: 'read' }]);
      assertForbidden(await eventsOf(child.token, [t.A]), 'the grant narrowed: A');
      assertForbidden(await getOne(child.token, t.evA), 'the grant narrowed: getOne in A');
    });
  });

  describe('cache and stored permissions', function () {
    it('[CCU26] both cached, the managing access narrowed: the very next request of the shared access is refused', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'contribute' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'contribute' }]);
      // Requests of each: both cached, the shared access's levels on A and A/B computed.
      assert.strictEqual((await api('get', 'access-info', app.token)).status, 200);
      assert.strictEqual((await createIn(child.token, t.A)).status, 201);
      assert.strictEqual((await getOne(child.token, t.evB)).status, 200);
      // Only the managing access's cached copy is dropped, as its own update does.
      await narrowDirect(app, [{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
      assertForbidden(await createIn(child.token, t.A), 'the next write');
      assertForbidden(await getOne(child.token, t.evB), 'the next read');
    });

    it('[CCU27] another worker narrows the managing access: a broadcast missed holds until the max age, not past it; a broadcast received holds at once', async function () {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const pair = async () => {
        const t = await tree();
        const app = await appAccess([{ streamId: t.A, level: 'contribute' }]);
        const child = await legacyChild(app.id, [{ streamId: t.A, level: 'contribute' }]);
        // Requests of each: both cached in this process.
        assert.strictEqual((await api('get', 'access-info', app.token)).status, 200);
        assert.strictEqual((await createIn(child.token, t.A)).status, 201);
        return { t, app, child };
      };
      // Another worker's write: the row changes, this process is not told.
      const narrowElsewhere = (app, A) => fromCallback((cb) =>
        accessStorage.updateOne(user, { id: app.id }, { permissions: [{ streamId: A, level: 'read' }], modified: timestamp.now() }, cb));

      const restore = injectTestConfigSnapshot({ caching: { accessMaxAgeSeconds: 2 } });
      await cache.loadConfiguration();
      try {
        const missed = await pair();
        await narrowElsewhere(missed.app, missed.t.A);
        assert.strictEqual((await createIn(missed.child.token, missed.t.A)).status, 201, 'before the max age: the copy this process holds');
        await sleep(2500);
        assertForbidden(await createIn(missed.child.token, missed.t.A), 'after the max age');
      } finally {
        restore();
        await cache.loadConfiguration();
      }

      const told = await pair();
      const following = await pollUntil(async () => synchro.isFollowing(user.id), (v) => v === true, { timeoutMs: 3000 });
      if (!following) return this.skip(); // no cache synchronisation in this run
      const raw = await connectRawTcp((await getConfig()).get('tcpBroker:port'));
      try {
        await narrowElsewhere(told.app, told.t.A);
        // What the other worker's `unsetAccessLogic` publishes.
        raw.write(JSON.stringify({
          t: 'pub',
          scope: 'cache.' + user.id,
          event: user.id,
          payload: { action: synchro.MESSAGES.UNSET_ACCESS_LOGIC, accessId: told.app.id, accessToken: told.app.token }
        }) + '\n');
        const gone = await pollUntil(async () => cache.getAccessLogicForId(user.id, told.app.id), (v) => v == null, { timeoutMs: 3000 });
        assert.strictEqual(gone, null, 'the broadcast reached this process');
        assertForbidden(await createIn(told.child.token, told.t.A), 'after the broadcast');
      } finally {
        raw.destroy();
      }
    });

    it('[CCU29] socket.io: the managing access narrowed, the shared access\'s scope on A is pruned at the re-validation and told nothing more', async function () {
      const ioClient = require('socket.io-client');
      const setupSocketIO = require('../src/socket-io/index.ts').default;
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      const server = http.createServer(global.app.expressApp);
      const setup = await setupSocketIO(server, global.app.api, global.app.getCustomAuthFunction('test'));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const conn = ioClient.connect(`http://127.0.0.1:${server.address().port}/${username}?auth=${child.token}`,
        { forceNew: true, transports: ['websocket'], reconnection: false });
      const emit = (name, arg) => new Promise((resolve, reject) => conn.emit(name, arg, (e, r) => (e ? reject(new Error(JSON.stringify(e))) : resolve(r))));
      try {
        const err = await new Promise((resolve) => { conn.once('connect', () => resolve(undefined)); conn.once('connect_error', (e) => resolve(e)); });
        assert.strictEqual(err, undefined, 'connected: ' + err?.message);
        const keys = [];
        conn.on('notificationsChanged', (payload) => keys.push(...(payload?.keys ?? [])));
        const ack = await emit('subscribe', { key: 'on-a', kind: 'events', query: { streams: [t.A] } });
        assert.deepStrictEqual(ack.keys, ['on-a']);
        assert.strictEqual((await createIn(personalToken, t.A)).status, 201);
        await pollUntil(async () => keys.length, (n) => n > 0, { timeoutMs: 5000 });
        assert.ok(keys.includes('on-a'), 'control: told of a write in A');
        await narrowDirect(app, [{ streamId: t.Z, level: 'read' }]);
        setup.manager.revalidateConnections();
        const scopes = await pollUntil(async () => (await emit('getSubscriptions', {})).scopes, (s) => Object.keys(s ?? {}).length === 0, { timeoutMs: 10000 });
        assert.deepStrictEqual(scopes, {}, 'the scope on A is pruned');
        keys.length = 0;
        assert.strictEqual((await createIn(personalToken, t.A)).status, 201);
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.deepStrictEqual(keys, [], 'told nothing more');
      } finally {
        conn.disconnect();
        server.closeAllConnections();
        await new Promise((resolve) => setup.io.close(() => resolve()));
      }
    });

    it('[CCU31] setting off: the planted shared access reads A/B as before, and no managing access is read for one with an expiry', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }], { expires: timestamp.now() + 3600 });
      const reads = [];
      const findOne = accessStorage.findOne;
      const findDeletionRecords = accessStorage.findDeletionRecords;
      accessStorage.findOne = function (u, query, ...rest) { if (query?.id === app.id) reads.push('findOne'); return findOne.call(this, u, query, ...rest); };
      accessStorage.findDeletionRecords = function (u, query, ...rest) { if (query?.id === app.id) reads.push('deletion'); return findDeletionRecords.call(this, u, query, ...rest); };
      try {
        cache.unsetAccessLogic(user.id, app);
        await withInjectedConfig({ accesses: { childClip: 'off' } }, async () => {
          assert.strictEqual((await getOne(child.token, t.evB)).status, 200, 'off: reads A/B');
          assert.ok((await listedEventIds(child.token)).includes(t.evB));
        });
        assert.deepStrictEqual(reads, [], 'off: no read of the managing access');
        cache.unsetAccessLogic(user.id, app);
        cache.unsetAccessLogic(user.id, child);
        assertForbidden(await getOne(child.token, t.evB), 'enforce');
        assert.ok(reads.length > 0, 'control: enforce reads it');
      } finally {
        accessStorage.findOne = findOne;
        accessStorage.findDeletionRecords = findDeletionRecords;
      }
    });

    it('[CCU33] a storage failure reading the managing access (live row, then deletion record) fails the request, never serves it unlimited', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      const goneId = cuid();
      const ofGone = await legacyChild(goneId, [{ streamId: t.A, level: 'read' }]);
      const findOne = accessStorage.findOne;
      const findDeletionRecords = accessStorage.findDeletionRecords;
      accessStorage.findOne = function (u, query, opts, cb) { if (query?.id === app.id) return cb(new Error('ccu33 findOne')); return findOne.call(this, u, query, opts, cb); };
      accessStorage.findDeletionRecords = function (u, query, opts, cb) { if (query?.id === goneId) return cb(new Error('ccu33 deletion records')); return findDeletionRecords.call(this, u, query, opts, cb); };
      try {
        for (const [what, access] of [['live row', child], ['deletion record', ofGone]]) {
          cache.unsetAccessLogic(user.id, app);
          cache.unsetAccessLogic(user.id, access);
          const res = await getOne(access.token, t.evB);
          assert.notStrictEqual(res.status, 200, what + ': ' + JSON.stringify(res.body));
          assert.ok(res.status >= 500, what + ': ' + res.status + ' ' + JSON.stringify(res.body));
        }
      } finally {
        accessStorage.findOne = findOne;
        accessStorage.findDeletionRecords = findDeletionRecords;
      }
      cache.unsetAccessLogic(user.id, child);
      cache.unsetAccessLogic(user.id, ofGone);
      assertForbidden(await getOne(child.token, t.evB), 'control: storage back, limited');
      assert.strictEqual((await getOne(ofGone.token, t.evB)).status, 200, 'control: storage back, creator absent');
    });

    it('[CCU35] listing: an own entry listed before an own entry that holds it is listed once, inside it', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }]);
      const child = await legacyChild(app.id, [{ streamId: t.B, level: 'read' }, { streamId: t.A, level: 'read' }]);
      const streams = await listedStreams(child.token);
      assert.deepStrictEqual(streams.top, [t.A]);
      assert.strictEqual(streams.all.filter((id) => id === t.B).length, 1, 'A/B once: ' + streams.all);
    });

    it('[CCU36] switched off while the shared access is cached and limited: the same cached access serves its own permissions, limited again once back on', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      assertForbidden(await getOne(child.token, t.evB), 'enforce: limited');
      const cached = cache.getAccessLogicForId(user.id, child.id);
      await withInjectedConfig({ accesses: { childClip: 'off' } }, async () => {
        assert.strictEqual((await getOne(child.token, t.evB)).status, 200, 'off: its own permissions');
        if (cached != null) assert.strictEqual(cache.getAccessLogicForId(user.id, child.id), cached, 'the same cached object');
      });
      assertForbidden(await getOne(child.token, t.evB), 'enforce again: limited');
    });

    it('[CCU32] accesses.get by the managing access and access-info by the shared access return the stored permissions', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
      const child = await legacyChild(app.id, [{ streamId: t.A, level: 'read' }]);
      const streamEntries = (permissions) => permissions.filter((p) => p.streamId === t.A || p.streamId === t.B);
      const listed = await api('get', 'accesses', app.token);
      assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
      const row = listed.body.accesses.find((a) => a.id === child.id);
      assert.ok(row != null, 'listed to its managing access');
      assert.deepStrictEqual(streamEntries(row.permissions), [{ streamId: t.A, level: 'read' }]);
      const info = await api('get', 'access-info', child.token);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      assert.deepStrictEqual(streamEntries(info.body.permissions), [{ streamId: t.A, level: 'read' }]);
    });
  });
});

/** A raw connection to the pub/sub broker, as another worker holds one. */
function connectRawTcp (port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      socket.removeListener('error', reject);
    });
    socket.once('error', reject);
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.length > 0 && JSON.parse(line).t === 'welcome') resolve(socket);
      }
    });
  });
}
