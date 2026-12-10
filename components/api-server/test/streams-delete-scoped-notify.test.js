/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, app */

/**
 * [SDSN] streams.delete tells the scoped listeners (socket.io subscriptions,
 * scoped webhooks) of the events it moves to the parent, detaches or
 * deletes: one scoped signal per event up to a cap, then one bulk signal
 * matched at stream level; a scope on a deleted stream is told once its
 * events went elsewhere; a scope elsewhere, or bound to an access that reads
 * none of these streams, is told nothing. Series events send their series
 * message; the account's `storageUsed.attachedFiles` loses the deleted files.
 * [EUPS] events.update tells a scope the updated event leaves.
 * [EDSU] events.delete / events.deleteAttachment never take storageUsed.attachedFiles below 0.
 * Pattern C, in-process socket.io as [CISN].
 */

const http = require('node:http');
const ioClient = require('socket.io-client');
const setupSocketIO = require('../src/socket-io/index.ts').default;
const { pollUntil } = require('test-helpers');
const { pubsub } = require('messages');
const { streamDeleteNotifyLimits } = require('../src/methods/helpers/streamDeleteNotifications.ts');

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

describe('[SDSN] streams.delete: scoped notifications of the events it moves or deletes', function () {
  this.timeout(120_000);
  let fixtures, server, socketServer, port;
  let alice;
  const conns = [];
  const defaultCap = streamDeleteNotifyLimits.maxScopedEventSignals;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    const username = 'sdsn' + cuid.slug().toLowerCase();
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    alice = { id: u.attrs.id, username, token, base: '/' + username, eventsPath: '/' + username + '/events', streamsPath: '/' + username + '/streams' };
    server = http.createServer(app.expressApp);
    socketServer = (await setupSocketIO(server, app.api, app.getCustomAuthFunction('test'))).io;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  afterEach(function () {
    streamDeleteNotifyLimits.maxScopedEventSignals = defaultCap;
    for (const conn of conns.splice(0)) conn.disconnect();
  });

  after(async function () {
    if (server != null) {
      server.closeAllConnections();
      await new Promise((resolve) => socketServer.close(() => resolve()));
    }
    if (fixtures != null) await fixtures.clean();
  });

  async function stream (id, parentId) {
    const res = await coreRequest.post(alice.streamsPath).set('Authorization', alice.token).send({ id, name: id, parentId });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
  }

  /** A fresh tree: `p` with child `c`, and the unrelated `o` and `u`. */
  async function tree (label) {
    const ids = { p: label + '-p', c: label + '-c', o: label + '-o', u: label + '-u' };
    await stream(ids.p);
    await stream(ids.c, ids.p);
    await stream(ids.o);
    await stream(ids.u);
    return ids;
  }

  async function post (streamIds, type = 'note/txt') {
    // A series event's content is the server's.
    const body = type.startsWith('series:') ? { streamIds, type } : { streamIds, type, content: 'x' };
    const res = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send(body);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  async function appToken (permissions) {
    const res = await coreRequest.post(alice.base + '/accesses').set('Authorization', alice.token)
      .send({ name: 'sdsn-' + cuid(), type: 'app', permissions });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.access.token;
  }

  /** An open socket.io connection subscribed on `scope`; the keys it received. */
  async function connect (scope, token = alice.token) {
    const conn = ioClient.connect(`http://127.0.0.1:${port}/${alice.username}?auth=${token}`,
      { forceNew: true, transports: ['websocket'], reconnection: false });
    conns.push(conn);
    const seen = { keys: [], conn };
    conn.on('notificationsChanged', (payload) => seen.keys.push(...(payload?.keys ?? [])));
    const err = await new Promise((resolve) => {
      conn.once('connect', () => resolve(undefined));
      conn.once('connect_error', (e) => resolve(e));
    });
    assert.strictEqual(err, undefined, 'connected: ' + err?.message);
    const ack = await new Promise((resolve, reject) => conn.emit('subscribe', scope, (e, r) => (e ? reject(new Error(JSON.stringify(e))) : resolve(r))));
    assert.deepStrictEqual(ack.keys, [scope.key]);
    return seen;
  }

  /** The scopes a connection holds now, as it lists them. */
  async function subscriptions (seen) {
    const res = await new Promise((resolve, reject) => seen.conn.emit('getSubscriptions', {}, (e, r) => (e ? reject(new Error(JSON.stringify(e))) : resolve(r))));
    return res.scopes;
  }

  /** A stored scoped webhook of alice's, listening, its sends recorded instead of made. */
  async function listeningWebhook (token, scopes) {
    const res = await coreRequest.post(alice.base + '/webhooks').set('Authorization', token)
      .send({ url: 'https://sdsn.example/hook-' + cuid(), scopes });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const storage = await require('storage').getStorageLayer();
    const repo = new (require('business').webhooks.Repository)(storage.webhooks, storage.events, storage.accesses);
    const hook = await repo.getById({ id: alice.id, username: alice.username }, res.body.webhook.id);
    const sent = [];
    hook.send = async (key) => { sent.push(key); };
    hook.startListenting(alice.username);
    return { sent, stop: () => hook.stop() };
  }

  /** The events signals of alice's account from now on. */
  function listen () {
    const list = [];
    const off = pubsub.scopedNotifications.onAndGetRemovable(alice.username, (payload) => { if (payload?.kind === 'events') list.push(payload); });
    return {
      list,
      off,
      perEvent: (ids) => list.filter((s) => s.bulk !== true && ids.includes(s.event?.id)),
      bulk: () => list.filter((s) => s.bulk === true)
    };
  }

  /** Trash `id`, let the scopes be prepared again, then delete it for good. */
  async function deleteStream (id, mergeEventsWithParent) {
    const trash = await coreRequest.delete(alice.streamsPath + '/' + id).set('Authorization', alice.token);
    assert.strictEqual(trash.status, 200, JSON.stringify(trash.body));
    await sleep(300);
    const res = await coreRequest.delete(alice.streamsPath + '/' + id).query({ mergeEventsWithParent }).set('Authorization', alice.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  it('[SDSN1] merge: each moved event is signalled with the parent in its streams; a scope on the parent is told, one on the deleted stream once (bulk), one elsewhere and one of an app that reads neither nothing', async function () {
    const ids = await tree('sdsn1');
    const events = [await post([ids.c]), await post([ids.c]), await post([ids.c])];
    const onParent = await connect({ key: 'parent', kind: 'events', query: { streams: [ids.p] } });
    const onDeleted = await connect({ key: 'deleted', kind: 'events', query: { streams: [ids.c], state: 'all' } });
    const onOther = await connect({ key: 'other', kind: 'events', query: { streams: [ids.o] } });
    const app = await appToken([{ streamId: ids.u, level: 'read' }]);
    const appOwn = await connect({ key: 'app-own', kind: 'events', query: { streams: [ids.u] } }, app);
    const appStar = await connect({ key: 'app-star', kind: 'events', query: { streams: ['*'] } }, app);
    const signals = listen();
    try {
      await deleteStream(ids.c, true);
      await pollUntil(async () => onDeleted.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await pollUntil(async () => onParent.keys.length, (n) => n >= 3, { timeoutMs: 10_000 });
      await sleep(500); // a stray key would land by now
    } finally {
      signals.off();
    }
    const perEvent = signals.perEvent(events.map((e) => e.id));
    assert.strictEqual(perEvent.length, 3, 'one signal per moved event: ' + JSON.stringify(perEvent));
    for (const s of perEvent) {
      assert.strictEqual(s.changeType, 'change');
      assert.ok(s.event.streamIds.includes(ids.p) && !s.event.streamIds.includes(ids.c), JSON.stringify(s.event.streamIds));
      assert.strictEqual(s.event.type, 'note/txt', 'the event as stored');
    }
    const bulk = signals.bulk();
    assert.strictEqual(bulk.length, 1, JSON.stringify(bulk));
    assert.deepStrictEqual(bulk[0].event, { streamIds: [ids.c] }, 'names the deleted stream only, no id, type nor content');
    assert.deepStrictEqual(onParent.keys, ['parent', 'parent', 'parent']);
    assert.deepStrictEqual(onDeleted.keys, ['deleted'], 'told once, by the bulk signal');
    assert.deepStrictEqual(onOther.keys, []);
    assert.deepStrictEqual(appOwn.keys, []);
    assert.deepStrictEqual(appStar.keys, [], 'an access reading none of these streams is told nothing');
  });

  it('[SDSN2] no merge: a deleted event is signalled with its former streams, a detached one with the streams it keeps; their scopes are told, a scope elsewhere and an app reading neither nothing', async function () {
    const ids = await tree('sdsn2');
    const gone = await post([ids.c]);
    const kept = await post([ids.c, ids.o]);
    const onDeleted = await connect({ key: 'deleted', kind: 'events', query: { streams: [ids.c], state: 'all' } });
    const onOther = await connect({ key: 'other', kind: 'events', query: { streams: [ids.o] } });
    const onUnrelated = await connect({ key: 'unrelated', kind: 'events', query: { streams: [ids.u] } });
    const app = await appToken([{ streamId: ids.u, level: 'read' }]);
    const appStar = await connect({ key: 'app-star', kind: 'events', query: { streams: ['*'] } }, app);
    const signals = listen();
    try {
      const body = await deleteStream(ids.c, false);
      assert.deepStrictEqual(body.updatedEvents.map((u) => u.action).sort(), ['deleted', 'updatedStreamIds']);
      await pollUntil(async () => onOther.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await pollUntil(async () => onDeleted.keys.length, (n) => n >= 2, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      signals.off();
    }
    const forGone = signals.perEvent([gone.id]);
    const forKept = signals.perEvent([kept.id]);
    assert.strictEqual(forGone.length, 1, JSON.stringify(forGone));
    assert.deepStrictEqual([forGone[0].changeType, forGone[0].event.streamIds], ['delete', [ids.c]]);
    assert.strictEqual(forKept.length, 1, JSON.stringify(forKept));
    assert.deepStrictEqual([forKept[0].changeType, forKept[0].event.streamIds], ['change', [ids.o]]);
    const bulk = signals.bulk();
    assert.strictEqual(bulk.length, 1, 'an event left the deleted stream alive: ' + JSON.stringify(bulk));
    assert.deepStrictEqual(bulk[0].event.streamIds, [ids.c]);
    assert.deepStrictEqual(onDeleted.keys, ['deleted', 'deleted'], 'the deletion, then the bulk signal for the detached event');
    assert.deepStrictEqual(onOther.keys, ['other']);
    assert.deepStrictEqual(onUnrelated.keys, []);
    assert.deepStrictEqual(appStar.keys, []);
  });

  it('[SDSN3] merge above the cap: exactly the capped per-event signals, then one bulk naming the deleted and the parent streams; a type-conditioned scope on the parent is told by the bulk; a scoped webhook gets its key once', async function () {
    const ids = await tree('sdsn3');
    const cap = 3;
    const events = [];
    for (let i = 0; i < cap + 5; i++) events.push(await post([ids.c]));
    const onParentOtherType = await connect({ key: 'mass', kind: 'events', query: { streams: [ids.p], types: ['mass/kg'] } });
    const onOther = await connect({ key: 'other', kind: 'events', query: { streams: [ids.o] } });
    const app = await appToken([{ streamId: ids.u, level: 'read' }]);
    const appStar = await connect({ key: 'app-star', kind: 'events', query: { streams: ['*'] } }, app);
    const hookApp = await appToken([{ streamId: ids.p, level: 'read' }]);
    const hook = await listeningWebhook(hookApp, { mass: { kind: 'events', query: { streams: [ids.p], types: ['mass/kg'] } } });
    const otherHook = await listeningWebhook(app, { star: { kind: 'events', query: { streams: ['*'] } } });
    // Matched on the permission-filtered stream set: a forbidden subtree is
    // pruned from the scope's streams, a readable parent of a forbidden child stays.
    const starNoneOnParent = await connect({ key: 'star-none', kind: 'events', query: { streams: ['*'] } },
      await appToken([{ streamId: '*', level: 'read' }, { streamId: ids.p, level: 'none' }]));
    const parentNoneOnChild = await connect({ key: 'parent-none', kind: 'events', query: { streams: [ids.p], types: ['mass/kg'] } },
      await appToken([{ streamId: ids.p, level: 'read' }, { streamId: ids.c, level: 'none' }]));
    streamDeleteNotifyLimits.maxScopedEventSignals = cap;
    const signals = listen();
    try {
      await deleteStream(ids.c, true);
      await pollUntil(async () => onParentOtherType.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await pollUntil(async () => hook.sent.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      signals.off();
      hook.stop();
      otherHook.stop();
    }
    const perEvent = signals.perEvent(events.map((e) => e.id));
    assert.strictEqual(perEvent.length, cap, 'exactly the cap: ' + perEvent.length);
    const bulk = signals.bulk();
    assert.strictEqual(bulk.length, 1, JSON.stringify(bulk));
    assert.deepStrictEqual(bulk[0].event.streamIds.slice().sort(), [ids.c, ids.p].sort());
    assert.deepStrictEqual(onParentOtherType.keys, ['mass'], 'the bulk signal ignores the type condition, once');
    assert.deepStrictEqual(hook.sent, ['mass']);
    assert.deepStrictEqual(onOther.keys, []);
    assert.deepStrictEqual(appStar.keys, []);
    assert.deepStrictEqual(otherHook.sent, []);
    assert.deepStrictEqual(starNoneOnParent.keys, [], 'level none on the parent: neither stream is in its scope');
    assert.deepStrictEqual(parentNoneOnChild.keys, ['parent-none'], 'reads the parent, not the child: told once, by the bulk');
    // The events did move (the deletion is unchanged).
    const read = await coreRequest.get(alice.eventsPath).set('Authorization', alice.token).query({ streams: [ids.p], limit: 100 });
    assert.strictEqual(read.body.events.length, cap + 5);
  });

  it('[SDSN4] no merge above the cap: the capped delete signals, then one bulk naming the deleted stream; a scope on it is told by both, an unrelated one nothing', async function () {
    const ids = await tree('sdsn4');
    const cap = 2;
    const events = [];
    for (let i = 0; i < cap + 3; i++) events.push(await post([ids.c]));
    const onDeleted = await connect({ key: 'deleted', kind: 'events', query: { streams: [ids.c], state: 'all' } });
    const onUnrelated = await connect({ key: 'unrelated', kind: 'events', query: { streams: [ids.u] } });
    streamDeleteNotifyLimits.maxScopedEventSignals = cap;
    const signals = listen();
    try {
      await deleteStream(ids.c, false);
      await pollUntil(async () => onDeleted.keys.length, (n) => n >= cap + 1, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      signals.off();
    }
    const perEvent = signals.perEvent(events.map((e) => e.id));
    assert.strictEqual(perEvent.length, cap);
    assert.ok(perEvent.every((s) => s.changeType === 'delete'));
    const bulk = signals.bulk();
    assert.strictEqual(bulk.length, 1, JSON.stringify(bulk));
    assert.deepStrictEqual(bulk[0].event.streamIds, [ids.c]);
    assert.strictEqual(onDeleted.keys.length, cap + 1, JSON.stringify(onDeleted.keys));
    assert.deepStrictEqual(onUnrelated.keys, []);
  });

  it('[SDSN5] no merge below the cap, every event deleted: no bulk signal', async function () {
    const ids = await tree('sdsn5');
    const events = [await post([ids.c]), await post([ids.c])];
    const signals = listen();
    try {
      await deleteStream(ids.c, false);
      await sleep(500);
    } finally {
      signals.off();
    }
    assert.strictEqual(signals.perEvent(events.map((e) => e.id)).length, 2);
    assert.strictEqual(signals.bulk().length, 0);
    assert.strictEqual(defaultCap, 100, 'the cap');
  });

  it('[SDSN6] series events: a deleted one sends the series delete message, a moved one the series update message', async function () {
    const ids = await tree('sdsn6');
    const deleted = await post([ids.c], 'series:mass/kg');
    const detached = await post([ids.c, ids.o], 'series:mass/kg');
    const plain = await post([ids.c]);
    const merged = await tree('sdsn6m');
    const moved = await post([merged.c], 'series:mass/kg');
    const seen = [];
    const offs = [pubsub.SERIES_DELETE_EVENTID_USERNAME, pubsub.SERIES_UPDATE_EVENTID_USERNAME].map((subject) =>
      pubsub.series.onAndGetRemovable(subject, (payload) => { if (payload?.username === alice.username) seen.push([subject, payload.event.id]); }));
    try {
      await deleteStream(ids.c, false);
      await deleteStream(merged.c, true);
      await sleep(300);
    } finally {
      for (const off of offs) off();
    }
    assert.deepStrictEqual(seen.filter(([, id]) => id === deleted.id), [[pubsub.SERIES_DELETE_EVENTID_USERNAME, deleted.id]]);
    assert.deepStrictEqual(seen.filter(([, id]) => id === detached.id), [[pubsub.SERIES_UPDATE_EVENTID_USERNAME, detached.id]]);
    assert.deepStrictEqual(seen.filter(([, id]) => id === moved.id), [[pubsub.SERIES_UPDATE_EVENTID_USERNAME, moved.id]]);
    assert.deepStrictEqual(seen.filter(([, id]) => id === plain.id), [], 'not for a plain event');
  });

  it('[SDSN7] the account\'s storageUsed.attachedFiles loses the files of the events deleted with the stream', async function () {
    const ids = await tree('sdsn7');
    const created = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
      .field('event', JSON.stringify({ streamIds: [ids.c], type: 'file/attached' }))
      .attach('file', Buffer.from('sdsn7 attachment bytes'), { filename: 'sdsn7.txt', contentType: 'text/plain' });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const size = created.body.event.attachments[0].size;
    assert.ok(size > 0);
    const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    const user = await usersRepository.getUserById(alice.id);
    await usersRepository.updateOne(user, { attachedFiles: 100_000, dbDocuments: 10 }, 'system');
    await deleteStream(ids.c, false);
    await pollUntil(async () => (await usersRepository.getStorageUsedByUserId(alice.id)).attachedFiles, (n) => n !== 100_000, { timeoutMs: 5_000 }).catch(() => null);
    assert.strictEqual((await usersRepository.getStorageUsedByUserId(alice.id)).attachedFiles, 100_000 - size);
  });

  it('[SDSN8] an app reading one stream, its scope adding an `all` entry on a stream it may not read, is not told by the bulk signal naming that stream', async function () {
    const ids = await tree('sdsn8');
    await post([ids.c]);
    await post([ids.c]);
    const app = await appToken([{ streamId: ids.u, level: 'read' }]);
    // Accepted: only the `any` part of a stream query is permission-checked.
    const allOnChild = await connect({ key: 'all-c', kind: 'events', query: { streams: [{ any: [ids.u], all: [ids.c] }], state: 'all' } }, app);
    const allOnParent = await connect({ key: 'all-p', kind: 'events', query: { streams: [{ any: [ids.u], all: [ids.p] }], state: 'all' } }, app);
    const onDeleted = await connect({ key: 'deleted', kind: 'events', query: { streams: [ids.c], state: 'all' } });
    const signals = listen();
    try {
      const trash = await coreRequest.delete(alice.streamsPath + '/' + ids.c).set('Authorization', alice.token);
      assert.strictEqual(trash.status, 200, JSON.stringify(trash.body));
      await sleep(300);
      // Both scopes are still held when the bulk signal goes (not vacuous).
      assert.deepStrictEqual(Object.keys(await subscriptions(allOnChild)), ['all-c']);
      assert.deepStrictEqual(Object.keys(await subscriptions(allOnParent)), ['all-p']);
      const res = await coreRequest.delete(alice.streamsPath + '/' + ids.c).query({ mergeEventsWithParent: true }).set('Authorization', alice.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      await pollUntil(async () => onDeleted.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      signals.off();
    }
    assert.strictEqual(signals.bulk().length, 1, 'the bulk signal was sent');
    assert.deepStrictEqual(onDeleted.keys, ['deleted']);
    assert.deepStrictEqual(allOnChild.keys, [], 'the `all` entry alone does not let the bulk signal through');
    assert.deepStrictEqual(allOnParent.keys, [], 'nor one on the parent of the deleted stream');
  });

  it('[SDSN10] a scope written as a stream query object survives the re-preparation a stream change triggers, and is listed as written', async function () {
    const ids = await tree('sdsn10');
    const query = { streams: [{ any: [ids.o], not: [ids.u] }] };
    const onObject = await connect({ key: 'obj', kind: 'events', query });
    await stream('sdsn10-new'); // a stream change: every scope is prepared again
    await sleep(300);
    assert.deepStrictEqual(await subscriptions(onObject), { obj: { kind: 'events', query } }, 'held, as written');
    await post([ids.o]);
    await pollUntil(async () => onObject.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
    assert.deepStrictEqual(onObject.keys, ['obj']);
  });

  it('[SDSN11] an app reading one stream, its scope\'s `any` resolving to nothing (named in `not`, or trashed), is told nothing of a stream it may not read, per event or by the bulk signal', async function () {
    const ids = await tree('sdsn11');
    const trashedId = 'sdsn11-t';
    await stream(trashedId);
    const app = await appToken([{ streamId: ids.u, level: 'read' }, { streamId: trashedId, level: 'read' }]);
    const trash = await coreRequest.delete(alice.streamsPath + '/' + trashedId).set('Authorization', alice.token);
    assert.strictEqual(trash.status, 200, JSON.stringify(trash.body));
    const notCase = await connect({ key: 'not', kind: 'events', query: { streams: [{ any: [ids.u], all: [ids.c], not: [ids.u] }], state: 'all' } }, app);
    const trashedCase = await connect({ key: 'trashed', kind: 'events', query: { streams: [{ any: [trashedId], all: [ids.c] }] } }, app);
    const onChild = await connect({ key: 'child', kind: 'events', query: { streams: [ids.c], state: 'all' } });
    const signals = listen();
    let perEvent;
    try {
      await post([ids.c]);
      await pollUntil(async () => onChild.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(300);
      perEvent = { not: [...notCase.keys], trashed: [...trashedCase.keys] };
      await deleteStream(ids.c, true);
      await pollUntil(async () => onChild.keys.length, (n) => n > 1, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      signals.off();
    }
    assert.strictEqual(signals.bulk().length, 1, 'the bulk signal was sent');
    assert.deepStrictEqual({ perEvent, all: { not: notCase.keys, trashed: trashedCase.keys } },
      { perEvent: { not: [], trashed: [] }, all: { not: [], trashed: [] } });
  });

  it('[SDSN9] a failing notification never fails the deletion: each failure is logged, the events and the streams still go', async function () {
    const { createStreamDeleteNotifier } = require('../src/methods/helpers/streamDeleteNotifications.ts');
    const ids = await tree('sdsn9');
    const gone = await post([ids.c], 'series:mass/kg');
    const kept = await post([ids.c, ids.o]);
    const moved = await tree('sdsn9m');
    const merged = await post([moved.c]);
    const restore = [];
    function stub (target, name, fn) {
      const own = Object.prototype.hasOwnProperty.call(target, name);
      const original = target[name];
      target[name] = function (...args) { return fn.call(this, original, ...args); };
      restore.push(() => { if (own) target[name] = original; else delete target[name]; });
    }
    // Only the events signals and the series messages fail: the stream
    // signals of the deletion are not the notifier's.
    stub(pubsub.scopedNotifications, 'emit', function (original, username, payload) {
      if (payload?.kind === 'events') throw new Error('sdsn9 scoped');
      return original.call(this, username, payload);
    });
    stub(pubsub.series, 'emit', function () { throw new Error('sdsn9 series'); });
    try {
      const warned = [];
      streamDeleteNotifyLimits.maxScopedEventSignals = 2;
      const notifier = createStreamDeleteNotifier(alice.username, ['x'], { warn: (msg) => warned.push(msg) });
      assert.doesNotThrow(() => {
        for (let i = 0; i < 3; i++) notifier.event({ id: 'e' + i, streamIds: ['x', 'y'], type: 'series:mass/kg' }, 'change');
        notifier.finish();
      });
      assert.deepStrictEqual(warned.map((m) => m.replace(/^stream deletion: (\w+) notification failed$/, '$1')),
        ['series', 'event', 'series', 'event', 'series', 'bulk']);

      streamDeleteNotifyLimits.maxScopedEventSignals = 1;
      const body = await deleteStream(ids.c, false);
      assert.deepStrictEqual(body.updatedEvents.map((u) => u.action).sort(), ['deleted', 'updatedStreamIds']);
      const mergedBody = await deleteStream(moved.c, true);
      assert.deepStrictEqual(mergedBody.updatedEvents.map((u) => u.action), ['mergedToParent']);
      const readGone = await coreRequest.get(alice.eventsPath + '/' + gone.id).set('Authorization', alice.token);
      assert.ok(readGone.body.event?.deleted != null, 'a deletion record: ' + JSON.stringify(readGone.body));
      const readKept = await coreRequest.get(alice.eventsPath + '/' + kept.id).set('Authorization', alice.token);
      assert.deepStrictEqual(readKept.body.event?.streamIds, [ids.o]);
      const readMerged = await coreRequest.get(alice.eventsPath + '/' + merged.id).set('Authorization', alice.token);
      assert.deepStrictEqual(readMerged.body.event?.streamIds, [moved.p]);
      for (const id of [ids.c, moved.c]) {
        const read = await coreRequest.get(alice.streamsPath).set('Authorization', alice.token).query({ state: 'all' });
        assert.ok(!JSON.stringify(read.body.streams).includes('"' + id + '"'), id + ' is deleted');
      }
    } finally {
      for (const undo of restore.reverse()) undo();
    }
  });
});

describe('[EUPS] events.update: a scope the event leaves is told', function () {
  this.timeout(60_000);
  let fixtures, server, socketServer, port, alice;
  const conns = [];

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    const username = 'eups' + cuid.slug().toLowerCase();
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    alice = { username, token, base: '/' + username, eventsPath: '/' + username + '/events' };
    for (const id of ['eups-a', 'eups-b', 'eups-u']) {
      const res = await coreRequest.post(alice.base + '/streams').set('Authorization', token).send({ id, name: id });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }
    server = http.createServer(app.expressApp);
    socketServer = (await setupSocketIO(server, app.api, app.getCustomAuthFunction('test'))).io;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async function () {
    for (const conn of conns.splice(0)) conn.disconnect();
    if (server != null) {
      server.closeAllConnections();
      await new Promise((resolve) => socketServer.close(() => resolve()));
    }
    if (fixtures != null) await fixtures.clean();
  });

  async function connect (scope) {
    const conn = ioClient.connect(`http://127.0.0.1:${port}/${alice.username}?auth=${alice.token}`,
      { forceNew: true, transports: ['websocket'], reconnection: false });
    conns.push(conn);
    const seen = { keys: [] };
    conn.on('notificationsChanged', (payload) => seen.keys.push(...(payload?.keys ?? [])));
    await new Promise((resolve, reject) => { conn.once('connect', resolve); conn.once('connect_error', reject); });
    const ack = await new Promise((resolve, reject) => conn.emit('subscribe', scope, (e, r) => (e ? reject(new Error(JSON.stringify(e))) : resolve(r))));
    assert.deepStrictEqual(ack.keys, [scope.key]);
    return seen;
  }

  it('[EUPS1] moved to another stream, then its content changed: the scope it left, the scope it entered, the content scope it left are each told once; an unrelated scope nothing', async function () {
    const created = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({ streamIds: ['eups-a'], type: 'note/txt', content: 'unread' });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const id = created.body.event.id;
    const onA = await connect({ key: 'a', kind: 'events', query: { streams: ['eups-a'] } });
    const onB = await connect({ key: 'b', kind: 'events', query: { streams: ['eups-b'] } });
    const unread = await connect({ key: 'unread', kind: 'events', query: { content: [{ path: '$', eq: 'unread' }] } });
    const onU = await connect({ key: 'u', kind: 'events', query: { streams: ['eups-u'] } });
    const signals = [];
    const off = pubsub.scopedNotifications.onAndGetRemovable(alice.username, (p) => { if (p?.event?.id === id) signals.push(p); });
    try {
      const moved = await coreRequest.put(alice.eventsPath + '/' + id).set('Authorization', alice.token).send({ streamIds: ['eups-b'] });
      assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));
      await pollUntil(async () => onA.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      const read = await coreRequest.put(alice.eventsPath + '/' + id).set('Authorization', alice.token).send({ content: 'read' });
      assert.strictEqual(read.status, 200, JSON.stringify(read.body));
      await sleep(500);
    } finally {
      off();
    }
    assert.strictEqual(signals.length, 2, JSON.stringify(signals));
    assert.deepStrictEqual(signals[0].previous?.streamIds, ['eups-a'], 'the move names the streams it left');
    assert.deepStrictEqual(signals[0].event.streamIds, ['eups-b']);
    assert.strictEqual(signals[1].previous?.content, 'unread', 'the content update names the content it replaced');
    assert.deepStrictEqual(onA.keys, ['a'], 'the scope the event left');
    assert.deepStrictEqual(onB.keys, ['b', 'b'], 'the scope it entered, then its content change');
    assert.deepStrictEqual(unread.keys, ['unread', 'unread'], 'matched before and after the move, then left by the content change');
    assert.deepStrictEqual(onU.keys, []);
  });
});

describe('[EDSU] events.delete and events.deleteAttachment: storageUsed.attachedFiles never goes below 0', function () {
  this.timeout(60_000);
  let fixtures, alice, usersRepository;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    const username = 'edsu' + cuid.slug().toLowerCase();
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    alice = { id: u.attrs.id, token, eventsPath: '/' + username + '/events' };
    const res = await coreRequest.post('/' + username + '/streams').set('Authorization', token).send({ id: 'edsu-s', name: 'edsu-s' });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
  });

  after(async function () {
    if (fixtures != null) await fixtures.clean();
  });

  /** An event with one attachment, then the account's figure set (stale) below its size. */
  async function eventWithFileAndStaleFigure (label) {
    const created = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
      .field('event', JSON.stringify({ streamIds: ['edsu-s'], type: 'file/attached' }))
      .attach('file', Buffer.from(label + ' attachment bytes'), { filename: label + '.txt', contentType: 'text/plain' });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const event = created.body.event;
    assert.ok(event.attachments[0].size > 1);
    await usersRepository.updateOne(await usersRepository.getUserById(alice.id), { attachedFiles: 1, dbDocuments: 10 }, 'system');
    return event;
  }

  it('[EDSU1] events.delete of an event whose files exceed the stored figure: the figure is 0, not negative', async function () {
    const event = await eventWithFileAndStaleFigure('edsu1');
    for (let i = 0; i < 2; i++) { // trash, then delete
      const res = await coreRequest.delete(alice.eventsPath + '/' + event.id).set('Authorization', alice.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    }
    assert.strictEqual((await usersRepository.getStorageUsedByUserId(alice.id)).attachedFiles, 0);
  });

  it('[EDSU2] events.deleteAttachment of a file larger than the stored figure: the figure is 0, not negative', async function () {
    const event = await eventWithFileAndStaleFigure('edsu2');
    const res = await coreRequest.delete(alice.eventsPath + '/' + event.id + '/' + event.attachments[0].id).set('Authorization', alice.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual((await usersRepository.getStorageUsedByUserId(alice.id)).attachedFiles, 0);
  });
});
