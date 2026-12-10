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
 * [CWSN] Events written outside the events API methods (by another method,
 * a background pass or a CMC handler) notify the scoped listeners of their
 * stream as an events write does: one scoped signal per write, from the row
 * as stored, to no scope that does not cover the stream.
 *   - shared secrets: an item created, consumed, scrubbed once expired; an
 *     app access that cannot read an item is never told of it;
 *   - events.deleteAttachment (it sent the coarse signal only);
 *   - the developer space: the terms agreement, a reviewer's decision notice;
 *   - CMC: a scope request stamped answered, a scope update's outcome
 *     recorded on its trigger before delivery.
 * Pattern C, in-process socket.io as [CISN], the CMC fetch shim.
 */

const http = require('node:http');
const ioClient = require('socket.io-client');
const setupSocketIO = require('../src/socket-io/index.ts').default;
const { pollUntil } = require('test-helpers');
const { pubsub } = require('messages');
const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const OTHER = 'cwsn-other';
const APP = 'cwsn-app';
const APP_ROOT = ':_cmc:apps:' + APP;
const DEV_ROOT = ':_cmc:apps:pryv-platform-portal';

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

describe('[CWSN] events the core writes outside the events API: scoped notifications', function () {
  this.timeout(120_000);
  let fixtures, originalFetch, server, socketServer, port;
  let alice, bob;
  const conns = [];

  before(async function () {
    await initTests();
    await initCore();
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    fixtures = getNewFixture();
    alice = await makeActor('cwsna' + cuid.slug().toLowerCase());
    bob = await makeActor('cwsnb' + cuid.slug().toLowerCase());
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

  async function ensureStream (actor, params) {
    const res = await coreRequest.post('/' + actor.username + '/streams').set('Authorization', actor.token).send(params);
    if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
      throw new Error('stream ' + params.id + ': ' + res.status + ' ' + JSON.stringify(res.body));
    }
  }

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    const actor = { id: u.attrs.id, username, token, base: '/' + username, eventsPath: '/' + username + '/events' };
    for (const id of [OTHER, 'vitals', 'notes', 'cwsn-files']) await ensureStream(actor, { id, name: id });
    await ensureStream(actor, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    return actor;
  }

  async function post (actor, streamId, type, content) {
    const res = await coreRequest.post(actor.eventsPath).set('Authorization', actor.token).send({ streamIds: [streamId], type, content });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  /** An open socket.io connection of `token` (by default `actor`'s personal token) on `actor`'s account. */
  async function open (actor, token = actor.token) {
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
    const subscribe = (scope) => new Promise((resolve) => conn.emit('subscribe', scope, (e, r) => resolve({ error: e, ack: r })));
    return { seen, subscribe };
  }

  /** A connection of `token` (default: `actor`'s personal token) subscribed on `scope`; what it received. */
  async function connect (actor, scope, token) {
    const { seen, subscribe } = await open(actor, token);
    const { error, ack } = await subscribe(scope);
    assert.ok(error == null, 'subscribed: ' + JSON.stringify(error));
    assert.deepStrictEqual(ack.keys, [scope.key]);
    return seen;
  }

  /** The scoped signals of `actor`'s account from now on. */
  function listen (actor) {
    const list = [];
    const off = pubsub.scopedNotifications.onAndGetRemovable(actor.username, (payload) => { if (payload?.kind === 'events') list.push(payload); });
    return { list, off, of: (id) => list.filter((s) => s.event?.id === id) };
  }

  it('[CWSN1] shared secrets: an item created, consumed, and scrubbed once expired each notify a subscription on the creating access\'s stream once; one scoped elsewhere hears nothing', async function () {
    const secretsPath = alice.base + '/shared-secrets';
    const body = (ttl) => ({ ttl, title: 'cwsn', onConsumed: { message: 'used', returnUrl: 'https://example.com/back' }, secret: { note: 'the payload' } });
    const createOk = async (ttl) => {
      const res = await coreRequest.post(secretsPath).set('Authorization', alice.token).send(body(ttl));
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.sharedSecret;
    };
    await createOk(300); // the namespace's streams exist before the scope is prepared
    const me = (await coreRequest.get(alice.base + '/access-info').set('Authorization', alice.token)).body;
    const itemsStream = ':_shared-secrets:' + me.id;
    const onItems = await connect(alice, { key: 'items', kind: 'events', query: { streams: [itemsStream] } });
    const onOther = await connect(alice, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    const signals = listen(alice);
    let consumed, expired;
    try {
      consumed = await createOk(300);
      const got = await coreRequest.post(secretsPath + '/retrieve').send({ key: consumed.key });
      assert.strictEqual(got.status, 200, JSON.stringify(got.body));
      expired = await createOk(60);
      const { scrubExpiredSharedSecrets } = require('../src/methods/helpers/sharedSecretsExpiry.ts');
      const scrub = await scrubExpiredSharedSecrets({ userIds: [alice.id], now: Date.now() / 1000 + 3600 });
      assert.ok(scrub.scrubbed >= 1, JSON.stringify(scrub));
      await pollUntil(async () => signals.of(expired.id).length, (n) => n >= 2, { timeoutMs: 10_000 });
      await pollUntil(async () => onItems.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500); // a second signal would land by now
    } finally {
      signals.off();
    }
    for (const [label, item, last] of [['consumed', consumed, 'consumed'], ['expired', expired, 'discarded']]) {
      const forItem = signals.of(item.id);
      assert.strictEqual(forItem.length, 2, label + ': one signal for its creation, one for its transition: ' + JSON.stringify(forItem));
      assert.ok(forItem.every((s) => s.changeType === 'change' && s.event.streamIds.includes(itemsStream)));
      assert.strictEqual(forItem[1].event.content.status, last, JSON.stringify(forItem[1].event.content));
      assert.strictEqual(JSON.stringify(forItem).includes('the payload'), false, label + ': the payload never travels');
      for (const s of forItem) {
        const c = s.event.content;
        assert.ok(!('secret' in c) && !('keyHash' in c), label + ': the item travels as a read returns it: ' + JSON.stringify(Object.keys(c)));
        if (c.signature != null) assert.deepStrictEqual(Object.keys(c.signature), ['type'], label + ': signature reduced to its type');
      }
    }
    assert.ok(onItems.keys.length > 0 && onItems.keys.every((k) => k === 'items'), JSON.stringify(onItems.keys));
    assert.deepStrictEqual(onOther.keys, [], 'a scope on another stream is not told');
  });

  it('[CWSN2] events.deleteAttachment notifies a subscription on the event\'s stream once; one scoped elsewhere hears nothing', async function () {
    const created = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
      .field('event', JSON.stringify({ streamIds: ['cwsn-files'], type: 'file/attached' }))
      .attach('file', Buffer.from('cwsn attachment'), { filename: 'cwsn.txt', contentType: 'text/plain' });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const event = created.body.event;
    const onFiles = await connect(alice, { key: 'files', kind: 'events', query: { streams: ['cwsn-files'] } });
    const onOther = await connect(alice, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    const signals = listen(alice);
    try {
      const del = await coreRequest.delete(alice.eventsPath + '/' + event.id + '/' + event.attachments[0].id).set('Authorization', alice.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      await pollUntil(async () => onFiles.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      signals.off();
    }
    const forEvent = signals.of(event.id);
    assert.strictEqual(forEvent.length, 1, JSON.stringify(forEvent));
    assert.deepStrictEqual([forEvent[0].changeType, forEvent[0].event.streamIds], ['change', ['cwsn-files']]);
    assert.deepStrictEqual(onFiles.keys, ['files']);
    assert.deepStrictEqual(onOther.keys, []);
  });

  it('[CWSN3] the developer space: the terms agreement and a reviewer\'s decision notice each notify a subscription on the developer space once; one scoped elsewhere hears nothing', async function () {
    await require('api-server/src/methods/oauthApps.ts').default(global.app.api);
    const restoreConfig = require('test-helpers').injectTestConfigSnapshot({
      oauth: {
        consentUrl: 'https://auth.test/oauth2-authorize',
        stateKey: 'test-oauth-state-key-' + 'k3J4h5G6f7'.repeat(2),
        audienceBoundSessions: false,
        clientRegistration: { audiences: ['https://resource.test/developer'], mode: 'delegated', whoMayRegister: 'validatedPublishers' },
        developerTerms: { url: 'https://terms.developer.test/v3', version: 'v3' },
      },
    });
    await ensureStream(alice, { id: DEV_ROOT, parentId: ':_cmc:apps', name: 'Developer space' });
    const onDev = await connect(alice, { key: 'dev', kind: 'events', query: { streams: [DEV_ROOT] } });
    const onOther = await connect(alice, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    const signals = listen(alice);
    let agreement, decision;
    try {
      const asked = await coreRequest.post(alice.base + '/oauth-publisher/request').set('Authorization', alice.token).send({ displayName: 'Cwsn Co', termsVersion: 'v3' });
      assert.strictEqual(asked.status, 200, JSON.stringify(asked.body));
      const values = {
        'services:email': { method: 'in-process', smtp: { host: 'smtp.cwsn.test' }, defaultLang: 'en' },
        'services:email:method': 'in-process',
        'services:email:smtp:host': 'smtp.cwsn.test',
        'service:name': 'Cwsn Platform'
      };
      const notice = require('../src/methods/helpers/oauthReviewNotice.ts');
      const out = await notice.noticeDecision({ get: (k) => values[k] }, alice.id, { subject: 'publisher', act: 'decide', status: 'validated', reason: 'ok' },
        { send: (s, t, r, sub, l, cb) => cb(), mailWaitMs: 200 });
      assert.strictEqual(out.event, true, JSON.stringify(out));
      const read = async (type) => (await coreRequest.get(alice.eventsPath).set('Authorization', alice.token).query({ streams: [DEV_ROOT], types: [type] })).body.events[0];
      agreement = await read('oauth-publisher/agreement');
      decision = await read('oauth-publisher/decision');
      assert.ok(agreement != null && decision != null, 'both written');
      await pollUntil(async () => signals.of(decision.id).length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      signals.off();
      restoreConfig();
    }
    for (const ev of [agreement, decision]) {
      const forEvent = signals.of(ev.id);
      assert.strictEqual(forEvent.length, 1, ev.type + ': ' + JSON.stringify(forEvent));
      assert.deepStrictEqual([forEvent[0].event.type, forEvent[0].event.streamIds], [ev.type, [DEV_ROOT]]);
      assert.deepStrictEqual(forEvent[0].event.content, ev.content, 'the row as stored');
    }
    assert.ok(onDev.keys.length > 0 && onDev.keys.every((k) => k === 'dev'), JSON.stringify(onDev.keys));
    assert.deepStrictEqual(onOther.keys, []);
  });

  it('[CWSN4] CMC: the scope request stamped answered and the scope update\'s outcome recorded before delivery each notify the subscriptions matching them once; one scoped elsewhere hears nothing', async function () {
    const settled = async (actor, id) => (await pollUntil(async () => (await coreRequest.get(actor.eventsPath + '/' + id).set('Authorization', actor.token)).body?.event,
      (e) => e?.content?.status === 'completed' || e?.content?.status === 'failed', { timeoutMs: 30_000 })).content;
    const accessesOf = async (actor) => (await coreRequest.get(actor.base + '/accesses').set('Authorization', actor.token)).body.accesses;
    const relationship = async (actor, peer, scope) => (await accessesOf(actor)).find((a) => a.clientData?.cmc?.role === 'counterparty' &&
      a.clientData.cmc.counterparty?.username === peer.username && a.clientData.cmc.scopeStreamId === scope);
    // alice invites, bob accepts.
    const scope = APP_ROOT + ':cwsn4';
    await ensureStream(alice, { id: scope, parentId: APP_ROOT, name: 'cwsn4' });
    const invite = await post(alice, scope, 'consent/request-cmc', {
      to: null,
      capabilityRequested: true,
      request: { title: { en: 't' }, description: { en: 'd' }, consent: { en: 'c' }, permissions: [{ streamId: 'vitals', level: 'read' }], features: { chat: false } },
      requesterMeta: { username: alice.username, appId: APP },
    });
    const accept = await post(bob, APP_ROOT, 'consent/accept-cmc', { capabilityUrl: invite.content.capabilityUrl, accessName: 'cwsn-' + cuid().slice(-6) });
    assert.strictEqual((await settled(bob, accept.id)).status, 'completed');
    const grant = await pollUntil(async () => await relationship(bob, alice, scope), (a) => typeof a?.clientData?.cmc?.counterparty?.remoteCollectorStreamId === 'string', { timeoutMs: 30_000 });
    const backChannel = await relationship(alice, bob, scope);
    const collector = grant.permissions.find((p) => /:collectors:/.test(p.streamId)).streamId;
    // alice asks for more; the request lands on bob's side.
    const request = await post(alice, backChannel.permissions.find((p) => /:collectors:/.test(p.streamId)).streamId, 'consent/scope-request-cmc', {
      newPermissions: [{ streamId: 'vitals', level: 'read' }, { streamId: 'notes', level: 'read' }],
    });
    const sent = await settled(alice, request.id);
    assert.strictEqual(sent.status, 'completed', JSON.stringify(sent));
    const received = (await coreRequest.get(bob.eventsPath + '/' + sent.remoteEventId).set('Authorization', bob.token)).body.event;
    assert.ok(received != null && received.content?.status !== 'accepted', JSON.stringify(received));
    // Only the core's stamps can match these two. Both on a final value (a
    // signal carries the row at read time, so a transient one can be skipped):
    // `applied` is set by the outcome write and kept by `completed`; the count
    // of the trigger's signals below proves the outcome write's own one.
    const answered = await connect(bob, { key: 'answered', kind: 'events', query: { streams: received.streamIds, types: ['consent/scope-request-cmc'], content: [{ path: 'status', eq: 'accepted' }] } });
    const outcome = await connect(bob, { key: 'outcome', kind: 'events', query: { streams: [collector], types: ['consent/scope-update-cmc'], content: [{ path: 'applied', eq: true }] } });
    const onOther = await connect(bob, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    const signals = listen(bob);
    let trigger;
    try {
      trigger = await post(bob, collector, 'consent/scope-update-cmc', { scopeRequestEventId: sent.remoteEventId, accept: true });
      assert.strictEqual((await settled(bob, trigger.id)).status, 'completed');
      await pollUntil(async () => answered.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await pollUntil(async () => outcome.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500);
    } finally {
      signals.off();
    }
    const forRequest = signals.of(received.id);
    assert.strictEqual(forRequest.length, 1, 'the request stamped answered: ' + JSON.stringify(forRequest));
    assert.strictEqual(forRequest[0].event.content.status, 'accepted');
    // The trigger: its creation, then delivered, the outcome, completed.
    assert.strictEqual(signals.of(trigger.id).length, 4, JSON.stringify(signals.of(trigger.id).map((s) => s.event.content)));
    assert.ok(answered.keys.every((k) => k === 'answered'), JSON.stringify(answered.keys));
    assert.ok(outcome.keys.length > 0 && outcome.keys.every((k) => k === 'outcome'), JSON.stringify(outcome.keys));
    assert.deepStrictEqual(onOther.keys, []);
  });

  it('[CWSN5] shared secrets: an app access that cannot read an item is never told of it, through `*` or by naming another access\'s stream; an app is told of its own items only', async function () {
    const secretsPath = alice.base + '/shared-secrets';
    const body = (ttl) => ({ ttl, title: 'cwsn5', onConsumed: { message: 'used', returnUrl: 'https://example.com/back' }, secret: { note: 'cwsn5 payload' } });
    const createOk = async (token, ttl) => {
      const res = await coreRequest.post(secretsPath).set('Authorization', token).send(body(ttl));
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.sharedSecret;
    };
    const appAccess = async () => {
      const res = await coreRequest.post(alice.base + '/accesses').set('Authorization', alice.token)
        .send({ name: 'cwsn5-' + cuid().slice(-8), type: 'app', permissions: [{ streamId: '*', level: 'read' }] });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return { id: res.body.access.id, token: res.body.access.token };
    };
    const appA = await appAccess();
    const appB = await appAccess();
    // The namespace streams of the personal token and of app A exist before the scopes are prepared.
    await createOk(alice.token, 300);
    await createOk(appA.token, 300);
    const personal = (await coreRequest.get(alice.base + '/access-info').set('Authorization', alice.token)).body;
    const personalStream = ':_shared-secrets:' + personal.id;
    const appAStream = ':_shared-secrets:' + appA.id;
    // Naming another access's items is refused (the read permission of events.get).
    const probe = await open(alice, appB.token);
    for (const stream of [personalStream, appAStream]) {
      const { error, ack } = await probe.subscribe({ key: 'theirs', kind: 'events', query: { streams: [stream] } });
      assert.strictEqual(ack, undefined, stream + ': ' + JSON.stringify(ack));
      assert.strictEqual(error?.error?.id, 'forbidden', stream + ': ' + JSON.stringify(error));
    }
    const aStar = await connect(alice, { key: 'a-star', kind: 'events', query: { streams: ['*'] } }, appA.token);
    const aOwn = await connect(alice, { key: 'a-own', kind: 'events', query: { streams: [appAStream] } }, appA.token);
    const bStar = await connect(alice, { key: 'b-star', kind: 'events', query: { streams: ['*'] } }, appB.token);
    const signals = listen(alice);
    let mine, theirs;
    try {
      // The personal token's items: created, consumed, scrubbed.
      mine = await createOk(alice.token, 300);
      assert.strictEqual((await coreRequest.post(secretsPath + '/retrieve').send({ key: mine.key })).status, 200);
      const expiring = await createOk(alice.token, 60);
      // App A's own item: created, consumed.
      theirs = await createOk(appA.token, 300);
      assert.strictEqual((await coreRequest.post(secretsPath + '/retrieve').send({ key: theirs.key })).status, 200);
      const { scrubExpiredSharedSecrets } = require('../src/methods/helpers/sharedSecretsExpiry.ts');
      await scrubExpiredSharedSecrets({ userIds: [alice.id], now: Date.now() / 1000 + 3600 });
      await pollUntil(async () => signals.of(expiring.id).length, (n) => n >= 2, { timeoutMs: 10_000 });
      await pollUntil(async () => aOwn.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500); // a stray key would land by now
    } finally {
      signals.off();
    }
    assert.strictEqual(signals.of(mine.id).length, 2, 'the personal token\'s item did signal');
    assert.strictEqual(signals.of(theirs.id).length, 2, 'app A\'s item did signal');
    assert.ok(aOwn.keys.length > 0 && aOwn.keys.every((k) => k === 'a-own'), JSON.stringify(aOwn.keys));
    assert.deepStrictEqual(aStar.keys, [], 'a `*` scope never covers shared secrets, its own included');
    assert.deepStrictEqual(bStar.keys, [], 'another app\'s `*` scope is told nothing');
    assert.deepStrictEqual(probe.seen.keys, []);
  });
});
