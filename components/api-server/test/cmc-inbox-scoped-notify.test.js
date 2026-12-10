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
 * [CISN] The accept copy the requester's core writes into its `:_cmc:inbox`
 * (no API call announces it) notifies the scoped listeners of that stream,
 * socket.io subscriptions and webhooks alike, as an API write there would:
 * once, with the stored event, and to no scope that does not cover the inbox.
 * The coarse `eventsChanged` still reaches the unscoped connections.
 */

const http = require('node:http');
const ioClient = require('socket.io-client');
const setupSocketIO = require('../src/socket-io/index.ts').default;
const { pollUntil } = require('test-helpers');
const { pubsub } = require('messages');
const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const INBOX = ':_cmc:inbox';
const OTHER = 'cisn-other';

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

describe('[CISN] CMC inbox copy: scoped notifications', function () {
  this.timeout(60_000);
  let fixtures, originalFetch, server, socketServer, port;
  let alice, bob;
  const conns = [];

  before(async function () {
    await initTests();
    await initCore();
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    fixtures = getNewFixture();
    alice = await makeActor('cisna' + cuid.slug().toLowerCase());
    bob = await makeActor('cisnb' + cuid.slug().toLowerCase());
    await post(alice.streamsPath, alice.token, { id: OTHER, name: 'Other' });
    server = http.createServer(app.expressApp);
    socketServer = (await setupSocketIO(server, app.api, app.getCustomAuthFunction('test'))).io;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async function () {
    for (const conn of conns.splice(0)) conn.disconnect();
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (server != null) {
      server.closeAllConnections();
      await new Promise((resolve) => socketServer.close(() => resolve()));
    }
    if (fixtures != null) await fixtures.clean();
  });

  async function post (path, token, body) {
    const res = await coreRequest.post(path).set('Authorization', token).send(body);
    if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
      throw new Error(path + ': ' + res.status + ' ' + JSON.stringify(res.body));
    }
    return res.body;
  }

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    const actor = { id: u.attrs.id, username, token, streamsPath: '/' + username + '/streams', eventsPath: '/' + username + '/events' };
    await post(actor.streamsPath, token, { id: ':_cmc:apps:my-app', parentId: ':_cmc:apps', name: 'My App' });
    return actor;
  }

  async function appToken (permissions) {
    const res = await coreRequest.post('/' + alice.username + '/accesses').set('Authorization', alice.token)
      .send({ name: 'cisn-' + cuid(), type: 'app', permissions });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.access.token;
  }

  /** An open socket.io connection of alice's, with what it received. */
  async function connect (token, scope) {
    const conn = ioClient.connect(`http://127.0.0.1:${port}/${alice.username}?auth=${token}`,
      { forceNew: true, transports: ['websocket'], reconnection: false });
    conns.push(conn);
    const seen = { keys: [], coarse: 0 };
    conn.on('notificationsChanged', (payload) => seen.keys.push(...(payload?.keys ?? [])));
    conn.on('eventsChanged', () => { seen.coarse++; });
    const err = await new Promise((resolve) => {
      conn.once('connect', () => resolve(undefined));
      conn.once('connect_error', (e) => resolve(e));
    });
    assert.strictEqual(err, undefined, 'connected: ' + err?.message);
    if (scope != null) {
      const ack = await new Promise((resolve, reject) => conn.emit('subscribe', scope, (e, r) => (e ? reject(new Error(JSON.stringify(e))) : resolve(r))));
      assert.deepStrictEqual(ack.keys, [scope.key]);
    }
    return seen;
  }

  /** A stored scoped webhook of alice's, listening, its sends recorded instead of made. */
  async function listeningWebhook (token, scopes) {
    const res = await coreRequest.post('/' + alice.username + '/webhooks').set('Authorization', token)
      .send({ url: 'https://cisn.example/hook-' + cuid(), scopes });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const storage = await require('storage').getStorageLayer();
    const repo = new (require('business').webhooks.Repository)(storage.webhooks, storage.events, storage.accesses);
    const hook = await repo.getById({ id: alice.id, username: alice.username }, res.body.webhook.id);
    const sent = [];
    hook.send = async (key) => { sent.push(key); };
    hook.startListenting(alice.username);
    return { sent, stop: () => hook.stop() };
  }

  /** Bob accepts an invite alice issued; resolves with the copy written into alice's inbox (and the invite, as created). */
  async function acceptInvite (label) {
    const triggerStreamId = ':_cmc:apps:my-app:' + label;
    await post(alice.streamsPath, alice.token, { id: triggerStreamId, parentId: ':_cmc:apps:my-app', name: label });
    const req = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({
      streamIds: [triggerStreamId],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: { title: { en: label }, description: { en: label }, consent: { en: 'I consent.' }, permissions: [{ streamId: 'fertility', level: 'read' }] },
        requesterMeta: { username: alice.username, appId: 'my-app' },
      },
    });
    assert.strictEqual(req.status, 201, JSON.stringify(req.body));
    const capabilityUrl = req.body.event.content.capabilityUrl;
    const acc = await coreRequest.post(bob.eventsPath).set('Authorization', bob.token).send({
      streamIds: [':_cmc:apps:my-app'],
      type: 'consent/accept-cmc',
      content: { capabilityUrl, accessName: 'cisn-' + label + '-' + Date.now() },
    });
    assert.strictEqual(acc.status, 201, JSON.stringify(acc.body));
    const copy = await pollUntil(async () => {
      const res = await coreRequest.get(alice.eventsPath).set('Authorization', alice.token)
        .query({ streams: [INBOX], types: ['consent/accept-cmc'], limit: 50 });
      return (res.body?.events ?? []).find((e) => e.content?.from?.username === bob.username && e.content?.inviteEventId === req.body.event.id) ?? null;
    }, (e) => e != null, { timeoutMs: 15_000 });
    assert.ok(copy != null, 'the accept copy reached alice\'s inbox');
    return { copy, invite: req.body.event };
  }

  it('[CISN1] an accept reaches a socket.io subscription scoped on the inbox (not one on another stream, nor a scope bound to an access without the inbox), once, with the stored copy; the invite marked accepted reaches one scoped on the app\'s streams; unscoped connections still get eventsChanged', async function () {
    // The invite's stream exists before the scopes are prepared (a scope covers the streams it was prepared on).
    await post(alice.streamsPath, alice.token, { id: ':_cmc:apps:my-app:cisn1', parentId: ':_cmc:apps:my-app', name: 'cisn1' });
    const inboxScoped = await connect(alice.token, { key: 'inbox', kind: 'events', query: { streams: [INBOX] } });
    const otherScoped = await connect(alice.token, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    // Every stream, as far as an access that cannot read the inbox goes.
    const narrowAll = await connect(await appToken([{ streamId: OTHER, level: 'read' }]), { key: 'all', kind: 'events', query: { streams: ['*'] } });
    // Only the core's stamp can match: the invite as the app created it is not accepted.
    const acceptedStamp = await connect(alice.token, {
      key: 'accepted',
      kind: 'events',
      query: { streams: [':_cmc:apps:my-app'], types: ['consent/request-cmc'], content: [{ path: 'status', eq: 'accepted' }] }
    });
    const unscoped = await connect(alice.token, null);
    const signals = [];
    const off = pubsub.scopedNotifications.onAndGetRemovable(alice.username, (payload) => { signals.push(payload); });
    let copy, invite;
    try {
      ({ copy, invite } = await acceptInvite('cisn1'));
      await pollUntil(async () => inboxScoped.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await pollUntil(async () => acceptedStamp.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500); // a second signal would land by now
    } finally {
      off();
    }
    assert.deepStrictEqual(inboxScoped.keys, ['inbox']);
    assert.deepStrictEqual(otherScoped.keys, [], 'a scope on another stream is not told');
    assert.deepStrictEqual(narrowAll.keys, [], 'a scope is bound to its access: no inbox, no app stream without a permission on it');
    assert.ok(unscoped.coarse > 0, 'the coarse eventsChanged still reaches an unscoped connection');
    assert.strictEqual(inboxScoped.coarse, 0, 'a scoped connection gets notificationsChanged instead of eventsChanged');
    const forCopy = signals.filter((s) => s.kind === 'events' && s.event?.id === copy.id);
    assert.strictEqual(forCopy.length, 1, 'one signal for one write: ' + JSON.stringify(forCopy));
    assert.strictEqual(forCopy[0].changeType, 'change');
    assert.deepStrictEqual(forCopy[0].event.streamIds, [INBOX]);
    assert.strictEqual(forCopy[0].event.type, 'consent/accept-cmc');
    assert.deepStrictEqual(forCopy[0].event.content, copy.content, 'the copy as stored (as an API read returns it)');
    // The stamp on the invite: told to the app scope, with the row as stored.
    assert.ok(acceptedStamp.keys.every((k) => k === 'accepted'), JSON.stringify(acceptedStamp.keys));
    const forInvite = signals.filter((s) => s.kind === 'events' && s.event?.id === invite.id && s.event?.content?.status === 'accepted');
    assert.ok(forInvite.length > 0, 'the invite marked accepted is signalled: ' + JSON.stringify(signals.map((s) => s.event?.id)));
    const read = await coreRequest.get(alice.eventsPath + '/' + invite.id).set('Authorization', alice.token);
    assert.strictEqual(read.status, 200, JSON.stringify(read.body));
    assert.deepStrictEqual(forInvite[forInvite.length - 1].event.content, read.body.event.content, 'the invite as stored (as an API read returns it)');
  });

  it('[CISN2] an accept fires a scoped webhook on the inbox, not one scoped on another stream', async function () {
    const token = await appToken([{ streamId: INBOX, level: 'read' }, { streamId: OTHER, level: 'read' }]);
    const onInbox = await listeningWebhook(token, { inbox: { kind: 'events', query: { streams: [INBOX] } } });
    const onOther = await listeningWebhook(token, { other: { kind: 'events', query: { streams: [OTHER] } } });
    try {
      await acceptInvite('cisn2');
      await pollUntil(async () => onInbox.sent.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      onInbox.stop();
      onOther.stop();
    }
    assert.deepStrictEqual(onInbox.sent, ['inbox']);
    assert.deepStrictEqual(onOther.sent, []);
  });
});
