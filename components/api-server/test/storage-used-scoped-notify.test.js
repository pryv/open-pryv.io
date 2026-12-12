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
 * [SUN] The storage accounting figures (`:_system:dbDocuments`,
 * `:_system:attachedFiles`, children of `:_system:storageUsed`) are written
 * only when they change, and each change tells the scoped listeners of the
 * figure's stream (never a coarse signal of its own):
 *   - the storage-size pass (recount of every account);
 *   - events.delete, events.deleteAttachment and streams.delete, which lower
 *     `attachedFiles` by the files they remove;
 *   - events.create and events.update with files, which raise it.
 * A failed figure update never fails the method it follows.
 * Pattern C, in-process socket.io as [CWSN].
 */

const http = require('node:http');
const ioClient = require('socket.io-client');
const setupSocketIO = require('../src/socket-io/index.ts').default;
const { pollUntil } = require('test-helpers');
const { pubsub } = require('messages');
const { Size } = require('storage');
const { computeStorageUsedForAllAccounts } = require('api-server/src/methods/helpers/storageUsedJob.ts');
const { getUsersRepository } = require('business/src/users/index.ts');

const STORAGE_USED = ':_system:storageUsed';
const DB_DOCUMENTS = ':_system:dbDocuments';
const ATTACHED_FILES = ':_system:attachedFiles';
const FIGURE_IDS = [DB_DOCUMENTS, ATTACHED_FILES];
const FIGURE_KEYS = ['dbDocuments', 'attachedFiles'];
const OTHER = 'sun-other';

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
const quietLogger = () => {
  const errors = [];
  return { info: () => {}, warn: () => {}, error: (m) => errors.push(m), errors };
};

describe('[SUN] storage accounting figures: written and notified only when they change', function () {
  this.timeout(120_000);
  let fixtures, server, socketServer, port, repository;
  const conns = [];

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    repository = await getUsersRepository();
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

  async function makeActor (prefix) {
    const username = prefix + cuid.slug().toLowerCase();
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    const actor = { id: u.attrs.id, username, token, base: '/' + username, eventsPath: '/' + username + '/events', streamsPath: '/' + username + '/streams' };
    for (const id of [OTHER, 'sun-files']) {
      const res = await coreRequest.post(actor.streamsPath).set('Authorization', token).send({ id, name: id });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }
    return actor;
  }

  async function appToken (actor, permissions) {
    const res = await coreRequest.post(actor.base + '/accesses').set('Authorization', actor.token)
      .send({ name: 'sun-' + cuid(), type: 'app', permissions });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.access.token;
  }

  async function post (actor, streamId, content = 'sun') {
    const res = await coreRequest.post(actor.eventsPath).set('Authorization', actor.token).send({ streamIds: [streamId], type: 'note/txt', content });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  async function postWithFile (actor, streamId, label) {
    const res = await coreRequest.post(actor.eventsPath).set('Authorization', actor.token)
      .field('event', JSON.stringify({ streamIds: [streamId], type: 'file/attached' }))
      .attach('file', Buffer.from(label + ' attachment bytes'), { filename: label + '.txt', contentType: 'text/plain' });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.ok(res.body.event.attachments[0].size > 0);
    return res.body.event;
  }

  async function del (actor, path) {
    const res = await coreRequest.delete(actor.eventsPath + '/' + path).set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  /** A connection of `token` (default: the personal token) subscribed on `scope`; the keys it received. */
  async function connect (actor, scope, token = actor.token) {
    const conn = ioClient.connect(`http://127.0.0.1:${port}/${actor.username}?auth=${token}`,
      { forceNew: true, transports: ['websocket'], reconnection: false });
    conns.push(conn);
    const seen = { keys: [] };
    conn.on('notificationsChanged', (payload) => seen.keys.push(...(payload?.keys ?? [])));
    const err = await new Promise((resolve) => {
      conn.once('connect', () => resolve(undefined));
      conn.once('connect_error', (e) => resolve(e));
    });
    assert.strictEqual(err, undefined, 'connected: ' + err?.message);
    const { error, ack } = await new Promise((resolve) => conn.emit('subscribe', scope, (e, r) => resolve({ error: e, ack: r })));
    assert.ok(error == null, 'subscribed: ' + JSON.stringify(error));
    assert.deepStrictEqual(ack.keys, [scope.key]);
    return seen;
  }

  /** The scoped and coarse signals of `actor`'s account from now on; `figures` lists the figure signals. */
  function listen (actor) {
    const list = [];
    const coarse = [];
    const offScoped = pubsub.scopedNotifications.onAndGetRemovable(actor.username, (payload) => { if (payload?.kind === 'events') list.push(payload); });
    const offCoarse = pubsub.notifications.onAndGetRemovable(actor.username, (payload) => { if (payload === pubsub.USERNAME_BASED_EVENTS_CHANGED) coarse.push(payload); });
    return {
      list,
      coarse,
      off: () => { offScoped(); offCoarse(); },
      figures: () => list.filter((s) => FIGURE_IDS.includes(s.event?.id))
        .map((s) => [s.changeType, s.event.id, s.event.streamIds, s.event.content])
        .sort((a, b) => a[1].localeCompare(b[1]))
    };
  }

  /** The two figure events as stored (`modified` included), by stream id. */
  async function figureEvents (actor) {
    const res = await coreRequest.get(actor.eventsPath).set('Authorization', actor.token).query({ streams: [STORAGE_USED] });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const byStream = {};
    for (const e of res.body.events) byStream[e.streamIds[0]] = { content: e.content, modified: e.modified };
    return byStream;
  }

  const figuresOf = async (actor) => await repository.getStorageUsedByUserId(actor.id);
  const computeFor = async (actor) => await new Size().computeForUser(await repository.getUserById(actor.id));

  /** Counts the storage figure reads and writes of the users repository while `work` runs. */
  async function spyFigureAccess (work) {
    const counts = { reads: 0, writes: 0 };
    const { getOnePropertyValue, updateOne } = repository;
    repository.getOnePropertyValue = function (userId, key, ...rest) {
      if (FIGURE_KEYS.includes(key)) counts.reads++;
      return getOnePropertyValue.call(this, userId, key, ...rest);
    };
    repository.updateOne = function (user, update, ...rest) {
      if (Object.keys(update ?? {}).some((k) => FIGURE_KEYS.includes(k))) counts.writes++;
      return updateOne.call(this, user, update, ...rest);
    };
    try {
      await work();
    } finally {
      repository.getOnePropertyValue = getOnePropertyValue;
      repository.updateOne = updateOne;
    }
    return counts;
  }

  /** Waits until `signals` holds `n` figure signals (0: a beat for a stray one), then a beat for a stray one. */
  async function settle (signals, n) {
    if (n > 0) await pollUntil(async () => signals.figures().length, (k) => k >= n, { timeoutMs: 10_000 });
    await sleep(500);
  }

  it('[SUN1] a storage-size pass after the account gained events and a file: one scoped signal per figure that changed, with the new figure; a subscription on the parent stream is told; no coarse signal', async function () {
    const u = await makeActor('sun1');
    await post(u, OTHER);
    await postWithFile(u, 'sun-files', 'sun1');
    await repository.setStorageUsed(u.id, { dbDocuments: 0, attachedFiles: 0 });
    const onStorage = await connect(u, { key: 'storage', kind: 'events', query: { streams: [STORAGE_USED] } });
    const onOther = await connect(u, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    await sleep(300);
    const signals = listen(u);
    try {
      await computeFor(u);
      await settle(signals, 2);
      await pollUntil(async () => onStorage.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
    } finally {
      signals.off();
    }
    const figures = await figuresOf(u);
    assert.ok(figures.dbDocuments >= 4 && figures.attachedFiles > 0, JSON.stringify(figures));
    assert.deepStrictEqual(signals.figures(), [
      ['change', ATTACHED_FILES, [ATTACHED_FILES], figures.attachedFiles],
      ['change', DB_DOCUMENTS, [DB_DOCUMENTS], figures.dbDocuments]
    ]);
    assert.strictEqual(signals.list.length, 2, 'nothing else: ' + JSON.stringify(signals.list));
    assert.strictEqual(signals.coarse.length, 0, 'no coarse signal');
    assert.ok(onStorage.keys.every((k) => k === 'storage'), JSON.stringify(onStorage.keys));
    assert.deepStrictEqual(onOther.keys, []);
  });

  it('[SUN2] a second pass with nothing changed: no write, no signal; the figure events keep their `modified`', async function () {
    const u = await makeActor('sun2');
    await post(u, OTHER);
    await computeFor(u);
    const before = await figureEvents(u);
    assert.deepStrictEqual(Object.keys(before).sort(), [ATTACHED_FILES, DB_DOCUMENTS], JSON.stringify(before));
    await sleep(1100); // a rewrite would move `modified` by now
    const signals = listen(u);
    let counts;
    try {
      counts = await spyFigureAccess(async () => { await computeFor(u); });
      await settle(signals, 0);
    } finally {
      signals.off();
    }
    assert.deepStrictEqual(signals.figures(), []);
    assert.strictEqual(signals.coarse.length, 0);
    assert.strictEqual(counts.writes, 0, 'no figure written');
    assert.deepStrictEqual(await figureEvents(u), before);
  });

  it('[SUN3] a pass over two accounts, one of them changed: signals for that one only', async function () {
    const changed = await makeActor('sun3c');
    const steady = await makeActor('sun3s');
    for (const a of [changed, steady]) await computeFor(a);
    await post(changed, OTHER);
    const dbDocumentsBefore = (await figuresOf(changed)).dbDocuments;
    await sleep(300);
    const onChanged = listen(changed);
    const onSteady = listen(steady);
    const getAll = repository.getAllUsersIdAndName;
    repository.getAllUsersIdAndName = async () => [{ id: changed.id, username: changed.username }, { id: steady.id, username: steady.username }];
    try {
      const logger = quietLogger();
      const r = await computeStorageUsedForAllAccounts(logger);
      assert.deepStrictEqual([r.accounts, r.failed, logger.errors], [2, 0, []]);
      await settle(onChanged, 1);
    } finally {
      repository.getAllUsersIdAndName = getAll;
      onChanged.off();
      onSteady.off();
    }
    assert.deepStrictEqual(onChanged.figures(), [['change', DB_DOCUMENTS, [DB_DOCUMENTS], dbDocumentsBefore + 1]]);
    assert.deepStrictEqual(onSteady.figures(), []);
    assert.deepStrictEqual([onChanged.coarse.length, onSteady.coarse.length], [0, 0]);
  });

  it('[SUN4] events.delete of an event with a file: one `attachedFiles` signal with the lowered figure, its own coarse signal only; of an event without a file: no figure read, write nor signal', async function () {
    const u = await makeActor('sun4');
    const withFile = await postWithFile(u, 'sun-files', 'sun4');
    const size = withFile.attachments[0].size;
    const plain = await post(u, OTHER);
    await del(u, withFile.id); // trash
    await del(u, plain.id); // trash
    await repository.setStorageUsed(u.id, { attachedFiles: 100_000 });
    const dbDocumentsBefore = (await figureEvents(u))[DB_DOCUMENTS];
    await sleep(1100); // a rewrite of dbDocuments would move its `modified` by now
    let signals = listen(u);
    try {
      await del(u, withFile.id);
      await settle(signals, 1);
    } finally {
      signals.off();
    }
    assert.deepStrictEqual(signals.figures(), [['change', ATTACHED_FILES, [ATTACHED_FILES], 100_000 - size]]);
    assert.strictEqual(signals.coarse.length, 1, 'the deletion\'s own coarse signal, no second one');
    assert.deepStrictEqual((await figureEvents(u))[DB_DOCUMENTS], dbDocumentsBefore, 'dbDocuments untouched');

    signals = listen(u);
    let counts;
    try {
      counts = await spyFigureAccess(async () => { await del(u, plain.id); });
      await settle(signals, 0);
    } finally {
      signals.off();
    }
    assert.deepStrictEqual(counts, { reads: 0, writes: 0 }, 'no figure read nor written');
    assert.deepStrictEqual(signals.figures(), []);
    assert.strictEqual(signals.coarse.length, 1);
    assert.strictEqual((await figuresOf(u)).attachedFiles, 100_000 - size);
  });

  it('[SUN5] events.deleteAttachment and streams.delete: one `attachedFiles` signal each; with the figure already at 0, none', async function () {
    const u = await makeActor('sun5');
    // events.deleteAttachment
    const ev = await postWithFile(u, 'sun-files', 'sun5a');
    const sizeA = ev.attachments[0].size;
    await repository.setStorageUsed(u.id, { attachedFiles: 100_000 });
    await sleep(300);
    let signals = listen(u);
    try {
      await del(u, ev.id + '/' + ev.attachments[0].id);
      await settle(signals, 1);
    } finally {
      signals.off();
    }
    assert.deepStrictEqual(signals.figures(), [['change', ATTACHED_FILES, [ATTACHED_FILES], 100_000 - sizeA]]);
    // streams.delete without merge
    const streamId = 'sun5-' + cuid.slug().toLowerCase();
    const created = await coreRequest.post(u.streamsPath).set('Authorization', u.token).send({ id: streamId, name: streamId });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const inStream = await postWithFile(u, streamId, 'sun5b');
    const sizeB = inStream.attachments[0].size;
    await repository.setStorageUsed(u.id, { attachedFiles: 100_000 });
    const trash = await coreRequest.delete(u.streamsPath + '/' + streamId).set('Authorization', u.token);
    assert.strictEqual(trash.status, 200, JSON.stringify(trash.body));
    await sleep(300);
    signals = listen(u);
    try {
      const res = await coreRequest.delete(u.streamsPath + '/' + streamId).query({ mergeEventsWithParent: false }).set('Authorization', u.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      await settle(signals, 1);
    } finally {
      signals.off();
    }
    assert.deepStrictEqual(signals.figures(), [['change', ATTACHED_FILES, [ATTACHED_FILES], 100_000 - sizeB]]);
    // the figure already at 0
    const zero = await postWithFile(u, 'sun-files', 'sun5c');
    await repository.setStorageUsed(u.id, { attachedFiles: 0 });
    await sleep(300);
    signals = listen(u);
    try {
      await del(u, zero.id + '/' + zero.attachments[0].id);
      await settle(signals, 0);
    } finally {
      signals.off();
    }
    assert.deepStrictEqual(signals.figures(), []);
    assert.strictEqual((await figuresOf(u)).attachedFiles, 0);
  });

  it('[SUN6] an app reading `*` and an app reading another stream hear nothing; an app reading `:_system:storageUsed` hears', async function () {
    const u = await makeActor('sun6');
    const starToken = await appToken(u, [{ streamId: '*', level: 'read' }]);
    const otherToken = await appToken(u, [{ streamId: OTHER, level: 'read' }]);
    const storageToken = await appToken(u, [{ streamId: STORAGE_USED, level: 'read' }]);
    const onStar = await connect(u, { key: 'star', kind: 'events', query: { streams: ['*'] } }, starToken);
    const onOther = await connect(u, { key: 'other', kind: 'events', query: { streams: [OTHER] } }, otherToken);
    const onStorage = await connect(u, { key: 'storage', kind: 'events', query: { streams: [STORAGE_USED] } }, storageToken);
    const signals = listen(u);
    try {
      await repository.setStorageUsed(u.id, { attachedFiles: 4242 });
      await settle(signals, 1);
      await pollUntil(async () => onStorage.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
    } finally {
      signals.off();
    }
    assert.deepStrictEqual(signals.figures(), [['change', ATTACHED_FILES, [ATTACHED_FILES], 4242]]);
    assert.ok(onStorage.keys.every((k) => k === 'storage'), JSON.stringify(onStorage.keys));
    assert.deepStrictEqual([onStar.keys, onOther.keys], [[], []]);
  });

  it('[SUN7] the figure update failing: events.create, events.delete and events.deleteAttachment still answer and send their own signals', async function () {
    const u = await makeActor('sun7');
    const ev = await postWithFile(u, 'sun-files', 'sun7a');
    const gone = await postWithFile(u, 'sun-files', 'sun7b');
    await del(u, gone.id); // trash
    await sleep(300);
    const adjust = repository.adjustAttachedFiles;
    repository.adjustAttachedFiles = async () => { throw new Error('sun7 figure failure'); };
    const signals = listen(u);
    let created;
    try {
      created = await postWithFile(u, 'sun-files', 'sun7c');
      const deletion = await del(u, gone.id);
      assert.deepStrictEqual(deletion.eventDeletion, { id: gone.id });
      const detached = await del(u, ev.id + '/' + ev.attachments[0].id);
      assert.strictEqual(detached.event.attachments?.length ?? 0, 0, JSON.stringify(detached.event));
      await pollUntil(async () => signals.list.length, (n) => n >= 3, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      repository.adjustAttachedFiles = adjust;
      signals.off();
    }
    const of = (id) => signals.list.filter((s) => s.event?.id === id).map((s) => s.changeType);
    assert.deepStrictEqual([of(created.id), of(gone.id), of(ev.id)], [['change'], ['delete'], ['change']]);
    assert.strictEqual(signals.coarse.length, 3, 'one coarse signal per call');
    assert.deepStrictEqual(signals.figures(), []);
  });

  it('[SUN8] events.create and events.update with files raise `attachedFiles` by their size, with one signal each', async function () {
    const u = await makeActor('sun8');
    await repository.setStorageUsed(u.id, { attachedFiles: 1000 });
    await sleep(300);
    let signals = listen(u);
    let ev;
    try {
      ev = await postWithFile(u, 'sun-files', 'sun8a');
      await settle(signals, 1);
    } finally {
      signals.off();
    }
    const sizeA = ev.attachments[0].size;
    assert.deepStrictEqual(signals.figures(), [['change', ATTACHED_FILES, [ATTACHED_FILES], 1000 + sizeA]]);
    signals = listen(u);
    let updated;
    try {
      const res = await coreRequest.post(u.eventsPath + '/' + ev.id).set('Authorization', u.token)
        .attach('file', Buffer.from('sun8b more attachment bytes'), { filename: 'sun8b.txt', contentType: 'text/plain' });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      updated = res.body.event;
      await settle(signals, 1);
    } finally {
      signals.off();
    }
    assert.strictEqual(updated.attachments.length, 2);
    const sizeB = updated.attachments.find((a) => a.fileName === 'sun8b.txt').size;
    assert.deepStrictEqual(signals.figures(), [['change', ATTACHED_FILES, [ATTACHED_FILES], 1000 + sizeA + sizeB]]);
    assert.strictEqual((await figuresOf(u)).attachedFiles, 1000 + sizeA + sizeB);
  });
});
