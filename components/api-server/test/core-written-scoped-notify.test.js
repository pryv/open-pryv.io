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
 *     recorded on its trigger before delivery;
 *   - the account fields and the emails container (account.update and the
 *     emails operations), and the read-only verification event of the
 *     account email;
 *   - a series event's duration, extended by the series metadata flush, here
 *     and in a spawned HFS server (through the broker).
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
const ACCOUNT_LANGUAGE = ':_system:language';
const ACCOUNT_EMAIL = ':system:email';
const ACCOUNT_EMAIL_VERIFICATION = ':system:emailVerification';
const EMAILS_CONTAINER = ':_emails:';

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

  /**
   * A user with a primary email, its personal token, an app token reading the
   * account email and one reading every stream (which covers no account field
   * nor the emails container).
   */
  async function makeEmailActor () {
    const username = 'cwsne' + cuid.slug().toLowerCase();
    const email = cuid() + '@cwsn.example.com';
    const token = cuid();
    const emailToken = cuid();
    const starToken = cuid();
    const u = await fixtures.user(username, { email });
    await u.access({ token, type: 'personal' });
    await u.session(token);
    await u.access({ token: emailToken, type: 'app', permissions: [{ streamId: ACCOUNT_EMAIL, level: 'read' }] });
    await u.access({ token: starToken, type: 'app', permissions: [{ streamId: '*', level: 'read' }] });
    const actor = { id: u.attrs.id, username, email, token, emailToken, starToken, base: '/' + username, eventsPath: '/' + username + '/events' };
    await ensureStream(actor, { id: OTHER, name: OTHER });
    return actor;
  }

  /** account.update with `update` as the body. */
  async function updateAccount (actor, update) {
    const res = await coreRequest.put(actor.base + '/account').set('Authorization', actor.token).send(update);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.account;
  }

  /** The coarse `eventsChanged` signals of `actor`'s account from now on. */
  function listenCoarse (actor) {
    const list = [];
    const off = pubsub.notifications.onAndGetRemovable(actor.username, (payload) => { if (payload === pubsub.USERNAME_BASED_EVENTS_CHANGED) list.push(payload); });
    return { list, off };
  }

  it('[CWSN6] account.update: each account field written notifies a subscription on its stream once; a scope elsewhere or bound to an access that cannot read it hears nothing', async function () {
    const u = await makeEmailActor();
    const onLanguage = await connect(u, { key: 'language', kind: 'events', query: { streams: [ACCOUNT_LANGUAGE] } });
    const onEmailApp = await connect(u, { key: 'email', kind: 'events', query: { streams: [ACCOUNT_EMAIL] } }, u.emailToken);
    const onStar = await connect(u, { key: 'star', kind: 'events', query: { streams: ['*'] } }, u.starToken);
    const onOther = await connect(u, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    const signals = listen(u);
    const coarse = listenCoarse(u);
    try {
      await updateAccount(u, { language: 'cw' });
      await pollUntil(async () => onLanguage.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500); // a second signal would land by now
    } finally {
      signals.off();
      coarse.off();
    }
    assert.deepStrictEqual(signals.list.map((s) => [s.changeType, s.event.id, s.event.streamIds, s.event.content]),
      [['change', ACCOUNT_LANGUAGE, [ACCOUNT_LANGUAGE], 'cw']], 'one scoped signal, from the field as stored');
    assert.strictEqual(coarse.list.length, 1, 'one coarse signal per call');
    assert.ok(onLanguage.keys.every((k) => k === 'language'), JSON.stringify(onLanguage.keys));
    assert.deepStrictEqual([onEmailApp.keys, onStar.keys, onOther.keys], [[], [], []]);
  });

  it('[CWSN7] the emails container and the account email: every write of an operation notifies the subscriptions covering it once, a deletion as a deletion; an app reading the account email hears of it, one reading `*` or a scope elsewhere hears nothing', async function () {
    const container = require('business/src/emails/container.ts');
    const u = await makeEmailActor();
    const second = cuid() + '@cwsn-second.example.com';
    // The container is seeded with the founding address before the scopes are prepared.
    await updateAccount(u, { emails: { add: [cuid() + '@cwsn-seed.example.com'] } });
    const founding = (await container.getRawEvents(u.id)).find((e) => e.content.value === u.email);
    assert.ok(founding?.content?.primary === true, 'the founding address is the primary entry');
    const onEmails = await connect(u, { key: 'emails', kind: 'events', query: { streams: [EMAILS_CONTAINER] } });
    const onEmailApp = await connect(u, { key: 'email', kind: 'events', query: { streams: [ACCOUNT_EMAIL] } }, u.emailToken);
    const onStar = await connect(u, { key: 'star', kind: 'events', query: { streams: ['*'] } }, u.starToken);
    const onOther = await connect(u, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    const signals = listen(u);
    const coarse = listenCoarse(u);
    // Waits for `n` signals of `id` in all, then a beat for a stray one.
    const settle = async (id, n) => {
      await pollUntil(async () => signals.of(id).length, (k) => k >= n, { timeoutMs: 10_000 });
      await sleep(400);
    };
    const shape = (id) => signals.of(id).map((s) => [s.changeType, s.event.streamIds]);
    let added;
    try {
      // add: the entry is created, then its verification token stamped.
      await updateAccount(u, { emails: { add: [second] } });
      added = (await container.getRawEvents(u.id)).find((e) => e.content.value === second);
      await settle(added.id, 2);
      assert.deepStrictEqual(shape(added.id), [['change', [EMAILS_CONTAINER]], ['change', [EMAILS_CONTAINER]]], 'create + stamp');
      assert.strictEqual(onEmailApp.keys.length, 0, 'no change of the account email yet');
      // proved (the operator seam the verification endpoints use)
      assert.strictEqual(await container.markVerified(u.id, second, 'email-link'), true);
      await settle(added.id, 3);
      // setPrimary: the account email field, the former primary demoted, the
      // new one promoted, and with it the read-only verification event.
      await updateAccount(u, { emails: { setPrimary: second } });
      await settle(ACCOUNT_EMAIL_VERIFICATION, 1);
      assert.strictEqual(signals.of(added.id).length, 4, JSON.stringify(shape(added.id)));
      assert.deepStrictEqual(signals.of(ACCOUNT_EMAIL).map((s) => [s.changeType, s.event.streamIds, s.event.content]), [['change', [ACCOUNT_EMAIL], second]]);
      assert.deepStrictEqual(signals.of(ACCOUNT_EMAIL_VERIFICATION).map((s) => [s.event.type, s.event.content.verified]), [['verification/email', true]]);
      assert.deepStrictEqual(shape(founding.id), [['change', [EMAILS_CONTAINER]]], 'the former primary demoted');
      // remove the former primary: a deletion, told from the event as it was.
      await updateAccount(u, { emails: { remove: [u.email] } });
      await settle(founding.id, 2);
    } finally {
      signals.off();
      coarse.off();
    }
    assert.deepStrictEqual(shape(founding.id), [['change', [EMAILS_CONTAINER]], ['delete', [EMAILS_CONTAINER]]]);
    assert.strictEqual(signals.of(ACCOUNT_EMAIL).length, 1);
    assert.strictEqual(signals.of(ACCOUNT_EMAIL_VERIFICATION).length, 1);
    assert.strictEqual(coarse.list.length, 3, 'one coarse signal per account.update call (the operator seam sends none)');
    assert.ok(onEmails.keys.length > 0 && onEmails.keys.every((k) => k === 'emails'), JSON.stringify(onEmails.keys));
    assert.ok(onEmailApp.keys.length > 0 && onEmailApp.keys.every((k) => k === 'email'), JSON.stringify(onEmailApp.keys));
    assert.deepStrictEqual([onStar.keys, onOther.keys], [[], []]);
  });

  it('[CWSN8] series: a duration flush that extends the event notifies a subscription on its stream once, coarse and scoped; a flush that changes nothing notifies nothing; a scope elsewhere hears nothing', async function () {
    const { flush } = require('hfs-server/src/metadata_updater.ts');
    const created = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({ streamIds: ['vitals'], type: 'series:mass/kg' });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const series = created.body.event;
    const onVitals = await connect(alice, { key: 'vitals', kind: 'events', query: { streams: ['vitals'] } });
    const onOther = await connect(alice, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    const signals = listen(alice);
    const coarse = listenCoarse(alice);
    const request = (to) => ({ request: { userId: alice.username, eventId: series.id, authorId: 'cwsn8', timestamp: Date.now() / 1000, dataExtent: { from: 0, to } } });
    try {
      await flush(request(2e9));
      await pollUntil(async () => onVitals.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500);
      assert.deepStrictEqual(signals.of(series.id).map((s) => [s.changeType, s.event.streamIds, s.event.type]), [['change', ['vitals'], 'series:mass/kg']]);
      assert.strictEqual(coarse.list.length, 1);
      // a shorter extent: the stored duration is kept, nothing was written
      await flush(request(1e9));
      await sleep(500);
    } finally {
      signals.off();
      coarse.off();
    }
    assert.strictEqual(signals.of(series.id).length, 1, 'no signal for a flush that wrote nothing');
    assert.strictEqual(coarse.list.length, 1);
    assert.deepStrictEqual(onVitals.keys, ['vitals']);
    assert.deepStrictEqual(onOther.keys, []);
  });

  /**
   * Seeds `u`'s container with the founding address and adds `extra` (pending),
   * before the scopes of a test are prepared; returns once the scoped signals
   * of these writes landed, so none reaches the test's own listeners.
   */
  async function seedEmails (u, extra) {
    const seeding = listen(u);
    try {
      await updateAccount(u, { emails: { add: [extra] } });
      await pollUntil(async () => seeding.list.length, (n) => n >= 3, { timeoutMs: 10_000 }); // the founding entry; the added one created, then stamped
      await sleep(500);
    } finally {
      seeding.off();
    }
  }

  it('[CWSN9] account.update { email } (the legacy field): the field, the container entries it writes and the verification event each notify once, with one coarse signal; an app reading the account email hears of it, one reading `*` or a scope elsewhere hears nothing', async function () {
    const container = require('business/src/emails/container.ts');
    const u = await makeEmailActor();
    await seedEmails(u, cuid() + '@cwsn-seed.example.com');
    const founding = (await container.getRawEvents(u.id)).find((e) => e.content.value === u.email);
    assert.ok(founding?.content?.primary === true, 'the founding address is the primary entry');
    const replacement = cuid() + '@cwsn-legacy.example.com';
    const onEmails = await connect(u, { key: 'emails', kind: 'events', query: { streams: [EMAILS_CONTAINER] } });
    const onEmailApp = await connect(u, { key: 'email', kind: 'events', query: { streams: [ACCOUNT_EMAIL] } }, u.emailToken);
    const onStar = await connect(u, { key: 'star', kind: 'events', query: { streams: ['*'] } }, u.starToken);
    const onOther = await connect(u, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    const signals = listen(u);
    const coarse = listenCoarse(u);
    const shape = (id) => signals.of(id).map((s) => [s.changeType, s.event.streamIds]);
    let created;
    try {
      await updateAccount(u, { email: replacement });
      created = (await container.getRawEvents(u.id)).find((e) => e.content.value === replacement);
      assert.ok(created?.content?.primary === true, 'the new address is the primary entry');
      await pollUntil(async () => signals.of(ACCOUNT_EMAIL_VERIFICATION).length + signals.of(created.id).length + signals.of(founding.id).length,
        (n) => n >= 3, { timeoutMs: 10_000 });
      await pollUntil(async () => onEmailApp.keys.length, (n) => n > 0, { timeoutMs: 10_000 });
      await sleep(500); // a second signal would land by now
    } finally {
      signals.off();
      coarse.off();
    }
    assert.deepStrictEqual(signals.of(ACCOUNT_EMAIL).map((s) => [s.changeType, s.event.streamIds, s.event.content]), [['change', [ACCOUNT_EMAIL], replacement]]);
    assert.deepStrictEqual(signals.of(ACCOUNT_EMAIL_VERIFICATION).map((s) => s.event.type), ['verification/email']);
    assert.deepStrictEqual(shape(created.id), [['change', [EMAILS_CONTAINER]]], 'the new primary entry created');
    assert.deepStrictEqual(shape(founding.id), [['change', [EMAILS_CONTAINER]]], 'the former primary demoted');
    assert.strictEqual(coarse.list.length, 1, 'one coarse signal per call');
    assert.ok(onEmails.keys.length > 0 && onEmails.keys.every((k) => k === 'emails'), JSON.stringify(onEmails.keys));
    assert.ok(onEmailApp.keys.every((k) => k === 'email'), JSON.stringify(onEmailApp.keys));
    assert.deepStrictEqual([onStar.keys, onOther.keys], [[], []]);
  });

  it('[CWSN10] account.update: one coarse signal for a call writing both fields and `emails` operations, after the operations; none for an `emails` operation refused before any write', async function () {
    const u = await makeEmailActor();
    const pending = cuid() + '@cwsn10-pending.example.com';
    // The pending address's verification mail was just sent: its resend is inside the cooldown.
    await seedEmails(u, pending);
    const refused = async (emails) => {
      const res = await coreRequest.put(u.base + '/account').set('Authorization', u.token).send({ emails });
      assert.strictEqual(res.status, 400, JSON.stringify(emails) + ': ' + JSON.stringify(res.body));
    };
    const coarse = listenCoarse(u);
    const signals = listen(u);
    let afterMixed, scopedAfterMixed;
    try {
      const added = cuid() + '@cwsn10-added.example.com';
      await updateAccount(u, { language: 'cx', emails: { add: [added] } });
      await pollUntil(async () => signals.list.length, (n) => n >= 3, { timeoutMs: 10_000 }); // the field, the entry created and stamped
      await sleep(300);
      afterMixed = coarse.list.length;
      scopedAfterMixed = signals.list.length;
      await refused({ resend: [pending] }); // inside the cooldown
      await refused({ remove: [cuid() + '@cwsn10-unknown.example.com'] });
      await refused({ setPrimary: pending }); // not verified
      await sleep(500); // a stray signal would land by now
    } finally {
      coarse.off();
      signals.off();
    }
    assert.strictEqual(afterMixed, 1, 'one coarse signal for a call writing fields and emails');
    assert.strictEqual(scopedAfterMixed, 3, JSON.stringify(signals.list.map((s) => s.event.id)));
    assert.strictEqual(coarse.list.length, 1, 'no coarse signal for the refused operations');
    assert.strictEqual(signals.list.length, 3, 'nor any scoped one');
  });

  it('[CWSN11] series: a duration flush made in another process (an HFS server) reaches a socket.io subscription of this API server through the broker, once', async function () {
    const { TestServerContext } = require('test-helpers');
    const created = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({ streamIds: ['vitals'], type: 'series:mass/kg' });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const series = created.body.event;
    const onVitals = await connect(alice, { key: 'vitals', kind: 'events', query: { streams: ['vitals'] } });
    const onOther = await connect(alice, { key: 'other', kind: 'events', query: { streams: [OTHER] } });
    const signals = listen(alice);
    const coarse = listenCoarse(alice);
    // Messages another process publishes reach this one once the broker confirmed its subscriptions.
    const subscribed = await pollUntil(async () => pubsub.scopedNotifications.isSubscribed(alice.username) && pubsub.notifications.isSubscribed(alice.username),
      (ok) => ok, { timeoutMs: 10_000 });
    assert.ok(subscribed, 'this process subscribed to the account\'s channels on the broker');
    const hfs = new TestServerContext(require.resolve('hfs-server/test/support/child_process.js'), 'hfsPort');
    try {
      const server = await hfs.spawn();
      assert.ok(server.process.childProcess.pid !== process.pid);
      await server.process.sendToChild('flushSeriesMetadata',
        { userId: alice.username, eventId: series.id, authorId: 'cwsn11', timestamp: Date.now() / 1000, dataExtent: { from: 0, to: 5e9 } });
      await pollUntil(async () => onVitals.keys.length, (n) => n > 0, { timeoutMs: 15_000 });
      await sleep(500); // a second signal would land by now
    } finally {
      signals.off();
      coarse.off();
      await hfs.shutdown();
    }
    assert.deepStrictEqual(onVitals.keys, ['vitals']);
    assert.deepStrictEqual(signals.of(series.id).map((s) => [s.changeType, s.event.streamIds, s.event.type]), [['change', ['vitals'], 'series:mass/kg']]);
    assert.strictEqual(coarse.list.length, 1);
    assert.deepStrictEqual(onOther.keys, []);
    const stored = (await coreRequest.get(alice.eventsPath + '/' + series.id).set('Authorization', alice.token)).body.event;
    assert.strictEqual(stored.duration, 5, 'written by the other process');
  });
});
