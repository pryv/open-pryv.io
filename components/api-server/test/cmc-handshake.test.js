/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — two-user handshake integration tests.
 *
 * [CMCHI] covers the full cross-user CMC flow against the in-process
 * api-server with a real PostgreSQL (or SQLite) backend:
 *   - request → accept → back-channel handshake (CN12).
 *   - chat round-trip after handshake (CN13).
 *   - accept re-delivery idempotency (CN14).
 *
 * Outbound HTTP from the dispatch loop is intercepted by a fetch shim
 * that translates `https://<username>.pryv.me/*` URLs into the
 * in-process supertest agent. External fetches (data-types flat.json
 * etc.) pass through to the native fetch.
 *
 * Pattern C — initCore + coreRequest + getNewFixture + cuid. Requires
 * `events.ts` to resolve `globalThis.fetch` lazily (each call), so the
 * shim installed in the `before` hook is picked up by the cmc dispatch
 * middleware even though the middleware was registered earlier.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const C = require('cmc');
// Shared in-process fetch shim (also used by the OAuth2 e2e suite).
const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 10_000;

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/**
 * The token-bearing endpoint a relationship access calls its peer with: a
 * server-only property of the stored access (never in an API result; its
 * `clientData.cmc` names the endpoint without the token).
 */
async function storedPeerEndpointOf (actor, accessId) {
  const storageLayer = await require('storage').getStorageLayer();
  const a = await new Promise((resolve, reject) => storageLayer.accesses.findOne({ id: actor.id, username: actor.username }, { id: accessId }, null,
    (err, r) => (err ? reject(err) : resolve(r))));
  return a?.peerEndpoints?.counterparty ?? a?.peerEndpoints?.backChannel;
}

async function ensureStream (path, token, params) {
  const res = await coreRequest.post(path).set('Authorization', token).send(params);
  // 201 created, or 400 item-already-exists — both fine.
  if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
    throw new Error('ensureStream(' + params.id + ') failed: ' +
      res.status + ' ' + JSON.stringify(res.body));
  }
}

async function pollInboxFor (path, token, type, predicate, timeoutMs = POLL_TIMEOUT_MS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const res = await coreRequest.get(path)
      .set('Authorization', token)
      .query({ streams: [':_cmc:inbox'], types: [type], limit: 20 });
    const events = res.body?.events || [];
    const match = events.find((e) => predicate(e));
    if (match != null) return match;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('poll timeout: ' + type + ' on :_cmc:inbox via ' + path);
}

async function pollStreamFor (path, token, streamId, type, predicate) {
  const t0 = Date.now();
  while (Date.now() - t0 < POLL_TIMEOUT_MS) {
    const res = await coreRequest.get(path)
      .set('Authorization', token)
      .query({ streams: [streamId], types: [type], limit: 50 });
    const events = res.body?.events || [];
    const match = events.find((e) => predicate(e));
    if (match != null) return match;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('poll timeout: ' + type + ' on ' + streamId + ' via ' + path);
}

describe('[CMCHI] cmc two-user handshake (in-process integration)', function () {
  this.timeout(60_000);

  let alice, bob;          // { username, token, streamsPath, eventsPath, accessesPath }
  let originalFetch;
  let fixtures;

  before(async function () {
    await initTests();
    await initCore();

    // Install fetch shim. The events.ts cmc deps wrap `globalThis.fetch`
    // in a per-call closure (so the shim installed after middleware
    // registration is picked up by the dispatch loop).
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);

    fixtures = getNewFixture();
    alice = await makeActor('alice-' + cuid().slice(-8));
    bob = await makeActor('bob-' + cuid().slice(-8));
  });

  after(async function () {
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    const actor = {
      id: u.attrs.id,
      username,
      token,
      streamsPath: '/' + username + '/streams',
      eventsPath: '/' + username + '/events',
      accessesPath: '/' + username + '/accesses',
    };
    // Provision the :_cmc:apps:my-app scope (lazy auto-provision creates
    // :_cmc:* + :_cmc:apps on the FIRST events.create touching CMC; we
    // pre-provision the app-scope so request / accept have a place to
    // land. The trigger sub-stream is created per test below.
    await ensureStream(actor.streamsPath, token,
      { id: ':_cmc:apps:my-app', parentId: ':_cmc:apps', name: 'My App' });
    return actor;
  }

  describe('[CMCHI-OK] full request → accept → back-channel handshake', function () {
    it('[CN12] alice issues request, bob accepts, both inboxes see counterpart\'s message', async function () {
      const triggerStreamId = ':_cmc:apps:my-app:study-1';

      // Alice creates the trigger sub-stream + the request event.
      await ensureStream(alice.streamsPath, alice.token, {
        id: triggerStreamId, parentId: ':_cmc:apps:my-app', name: 'Study 1',
      });

      const reqRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [triggerStreamId],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: {
              title: { en: 'CN12 study' },
              description: { en: 'Two-user handshake integration test' },
              consent: { en: 'I consent.' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
            },
            requesterMeta: { username: alice.username, appId: 'my-app' },
          },
        });
      assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
      const capabilityUrl = reqRes.body?.event?.content?.capabilityUrl;
      assert.ok(typeof capabilityUrl === 'string' && capabilityUrl.length > 0,
        'capabilityUrl should be stamped synchronously: ' + JSON.stringify(reqRes.body?.event?.content));

      // Bob accepts via capabilityUrl. Accept's dispatch is fire-and-forget;
      // we poll alice's inbox for the resulting consent/accept-cmc.
      await ensureStream(bob.streamsPath, bob.token, {
        id: ':_cmc:apps:my-app', parentId: ':_cmc:apps', name: 'My App',
      });
      const accRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/accept-cmc',
          content: { capabilityUrl, accessName: 'cmc-grant-cn12-' + Date.now() },
        });
      assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
      // The 201 body is the persisted row: token-less from the first write.
      assert.strictEqual(new URL(accRes.body.event.content.capabilityUrl).username, '',
        'the create response echoed the invite token back: ' +
        accRes.body.event.content.capabilityUrl);
      // And re-reading immediately, before the dispatch has settled, shows the
      // same. This is the window the earlier after-the-fact scrub left open.
      const freshRead = await coreRequest.get(bob.eventsPath + '/' + accRes.body.event.id)
        .set('Authorization', bob.token);
      assert.strictEqual(new URL(freshRead.body.event.content.capabilityUrl).username, '',
        'the stored accept trigger held the invite token before its dispatch settled: ' +
        freshRead.body.event.content.capabilityUrl);

      const inboxAccept = await pollInboxFor(
        alice.eventsPath, alice.token, 'consent/accept-cmc',
        (e) => e.content?.from?.username === bob.username
      );
      const dataGrant = inboxAccept.content?.grantedAccess;
      assert.ok(dataGrant?.apiEndpoint?.match(/^https?:\/\//),
        'inbox accept must carry grantedAccess.apiEndpoint, got: ' + JSON.stringify(inboxAccept.content));
      // ...WITH its token. waitForAccept() returns this and apps open a
      // connection with it; stripping it would 401 the documented handshake.
      // Asserted explicitly so a future widening of the scrub cannot pass.
      assert.notStrictEqual(new URL(dataGrant.apiEndpoint).username, '',
        'the requester\'s inbox mirror must keep the grant token: ' + dataGrant.apiEndpoint);

      // Back-channel handshake: alice fans out a consent/back-channel-cmc
      // to bob's inbox carrying alice's back-channel apiEndpoint +
      // remote stream-ids (so bob's data-grant can be updated to know
      // where to POST back to alice).
      const inboxBackChannel = await pollInboxFor(
        bob.eventsPath, bob.token, 'consent/back-channel-cmc',
        (e) => e.content?.from?.username === alice.username
      );
      assert.ok(inboxBackChannel.content?.apiEndpoint?.match(/^https?:\/\//),
        'bob\'s back-channel inbox event must carry alice\'s back-channel apiEndpoint, got: ' +
        JSON.stringify(inboxBackChannel.content));
      // Token-less at the FIRST sighting, not merely after the dispatch has
      // settled: the stash hook takes it out before the row is persisted, so
      // there is no window in which a poller could see a usable credential.
      assert.strictEqual(new URL(inboxBackChannel.content.apiEndpoint).username, '',
        'the peer token was visible in bob\'s inbox before the dispatch settled: ' +
        inboxBackChannel.content.apiEndpoint);
      assert.ok(typeof inboxBackChannel.content?.remoteChatStreamId === 'string',
        'back-channel must carry remoteChatStreamId');
      assert.ok(typeof inboxBackChannel.content?.remoteCollectorStreamId === 'string',
        'back-channel must carry remoteCollectorStreamId');

      // ...and once its dispatch has settled, the stored copy in bob's inbox
      // must not carry alice's back-channel TOKEN. `:_cmc:inbox` is polled by
      // apps and included in an export, and the endpoint the plugin actually
      // uses lives on the data-grant access's clientData by now. Re-read until
      // the status stamp lands rather than asserting on the first sighting:
      // the event is visible from the moment it is created.
      const bcT0 = Date.now();
      let bc = inboxBackChannel.content;
      while (Date.now() - bcT0 < POLL_TIMEOUT_MS) {
        const r = await coreRequest.get(bob.eventsPath + '/' + inboxBackChannel.id)
          .set('Authorization', bob.token);
        bc = r.body?.event?.content ?? bc;
        if (bc?.status === 'completed' || bc?.status === 'failed') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(bc?.status, 'completed', JSON.stringify(bc));
      assert.strictEqual(typeof bc.apiEndpoint, 'string',
        'the back-channel record must still name the endpoint: ' + JSON.stringify(bc));
      assert.strictEqual(new URL(bc.apiEndpoint).username, '',
        'the peer back-channel token is stored in bob\'s inbox: ' + bc.apiEndpoint);
      // The routing fields it is read for survive.
      assert.strictEqual(typeof bc.remoteChatStreamId, 'string');
      assert.strictEqual(typeof bc.remoteCollectorStreamId, 'string');

      // Bob's own accept trigger, once settled, must carry no usable
      // credential: it lives in `:_cmc:apps:my-app`, which bob can grant an
      // app `read` on and which every export of his account includes. The
      // hosts stay (they say WHICH endpoint), the tokens go.
      const acceptEventId = accRes.body.event.id;
      const t0 = Date.now();
      let trigger;
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const r = await coreRequest.get(bob.eventsPath + '/' + acceptEventId)
          .set('Authorization', bob.token);
        trigger = r.body?.event?.content;
        if (trigger?.status === 'completed' || trigger?.status === 'failed') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(trigger?.status, 'completed', JSON.stringify(trigger));
      assert.ok(typeof trigger.dataGrantAccessId === 'string' && trigger.dataGrantAccessId.length > 0,
        'the trigger must still record WHICH access was granted: ' + JSON.stringify(trigger));
      // Assert the fields are PRESENT before asserting they are token-less, so
      // a regression that drops them entirely fails here rather than passing
      // an empty loop.
      assert.strictEqual(typeof trigger.capabilityUrl, 'string',
        'the accepter posted capabilityUrl; it must still be on the record: ' + JSON.stringify(trigger));
      assert.strictEqual(typeof trigger.acceptedBy?.apiEndpoint, 'string',
        'acceptedBy.apiEndpoint must still name the granted endpoint: ' + JSON.stringify(trigger));
      // A token in a Pryv apiEndpoint is the URL's userinfo part.
      for (const [field, url] of [['acceptedBy.apiEndpoint', trigger.acceptedBy.apiEndpoint],
        ['capabilityUrl', trigger.capabilityUrl]]) {
        assert.strictEqual(new URL(url).username, '',
          field + ' must be stored without its token, got: ' + url);
      }
      // The grant token itself must appear nowhere in the stored content.
      const grantToken = new URL(dataGrant.apiEndpoint).username;
      assert.ok(grantToken.length > 0, 'fixture check: the delivered grant carries a token');
      assert.strictEqual(JSON.stringify(trigger).includes(grantToken), false,
        'the data-grant token leaked into the accepter\'s trigger event: ' + JSON.stringify(trigger));
    });
  });

  describe('[CMCHS-CHAT] chat round-trip after handshake', function () {
    let aliceChatStreamId, bobChatStreamId;

    before(async function () {
      // Its own handshake rather than CN12's, so CN13 also passes when
      // selected on its own. Both sides anchor the per-peer chats streams
      // under the REQUESTER'S per-request scope (see
      // pickScopeFromOfferOrTrigger in handleAccept.ts).
      const h = await runFreshHandshake('study-chat');
      aliceChatStreamId = h.aliceChatStreamId;
      bobChatStreamId = h.bobChatStreamId;
    });

    it('[CN13] alice posts chat → bob receives it on his chats stream', async function () {
      const text = 'hello from alice ' + Date.now();
      const chatRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [aliceChatStreamId],
          type: 'message/chat-cmc',
          content: { content: text },
        });
      assert.strictEqual(chatRes.status, 201, JSON.stringify(chatRes.body));

      const received = await pollStreamFor(
        bob.eventsPath, bob.token, bobChatStreamId, 'message/chat-cmc',
        (e) => e.content?.content === text
      );
      assert.equal(received.content.from?.username, alice.username,
        'received message must carry alice as origin');
    });
  });

  // NOTE: CMCHS-IDEMP (CN14) is defined LAST in this file so it doesn't
  // pollute the CMCHS-EXT / CMCHS-SU describes' back-channel state. The
  // current handleIncomingBackChannel matcher keys on (peer.username,
  // peer.host, appCode) and overwrites the FIRST counterparty access
  // matching when a second back-channel arrives — fine for the CN14
  // idempotency test, but leaves earlier handshakes' remote-stream
  // pointers stale, which would break CN15-CN17 / CN18.

  // --- Extended in-process scenarios ---
  //
  // The CN12-CN14 block above covers the canonical handshake:
  //   request → accept → back-channel + chat (one-way) + accept re-delivery.
  // The extended block below covers the bidirectional / post-acceptance
  // flows, exercised in-process via the same fetch shim. Deployed-infra
  // scenarios (cross-cores, cross-infra) are exercised by separate
  // deployment tests.
  //
  // These tests establish their OWN fresh handshake (study-ext / study-su)
  // rather than re-use CN12's, so each scenario stays hermetic and reads
  // independently of what ran before it.
  //
  // (Historically this was not a preference but a requirement: the matcher
  // keyed on (peer.username, peer.host, appCode), so a second handshake with
  // the same peer overwrote the first's back-channel pointers. Relationships
  // are now keyed on their per-request scope — see [CMCHS-DUP].)

  /**
   * Run a fresh request → accept handshake for a given study-id, return
   * the per-peer chat / collector stream-ids on both sides.
   *
   * This mirrors what CN12 does, factored out so the extended /
   * scope-update describes can each get their own clean access pair.
   *
   * `appId` (default 'my-app') selects the app scope. The revocation
   * describes pass a dedicated app-code per test; that used to be load-
   * bearing (the matcher picked the FIRST access matching (peer, appCode),
   * so only a unique app-code guaranteed the fresh data-grant received the
   * back-channel pointers). Relationships are now keyed on their
   * per-request scope, so it is merely tidy isolation.
   */
  async function runFreshHandshake (studyId, appId = 'my-app', opts = {}) {
    const appRootStreamId = ':_cmc:apps:' + appId;
    const triggerStreamId = appRootStreamId + ':' + studyId;
    await ensureStream(alice.streamsPath, alice.token, {
      id: appRootStreamId, parentId: ':_cmc:apps', name: appId,
    });
    await ensureStream(alice.streamsPath, alice.token, {
      id: triggerStreamId, parentId: appRootStreamId, name: studyId,
    });
    const reqRes = await coreRequest.post(alice.eventsPath)
      .set('Authorization', alice.token)
      .send({
        streamIds: [triggerStreamId],
        type: 'consent/request-cmc',
        content: {
          to: null,
          capabilityRequested: true,
          // Default is single-use; open-link is opt-in (multiple accepts
          // until the requester invalidates the link).
          ...(opts.mode != null ? { capability: { mode: opts.mode } } : {}),
          request: {
            title: { en: studyId },
            description: { en: 'fresh handshake for in-process test' },
            consent: { en: 'I consent.' },
            permissions: opts.permissions ?? [{ streamId: 'fertility', level: 'read' }],
            ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
            ...(opts.features !== undefined ? { features: opts.features } : {}),
            ...(opts.accessType !== undefined ? { accessType: opts.accessType } : {}),
          },
          // The app's self-declared id may differ from the scope's app segment.
          requesterMeta: { username: alice.username, appId: opts.requesterAppId ?? appId },
        },
      });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const capabilityUrl = reqRes.body?.event?.content?.capabilityUrl;
    const capabilityId = reqRes.body?.event?.content?.capabilityId;
    assert.ok(typeof capabilityUrl === 'string' && capabilityUrl.length > 0);

    await ensureStream(bob.streamsPath, bob.token, {
      id: appRootStreamId, parentId: ':_cmc:apps', name: appId,
    });
    const accRes = await coreRequest.post(bob.eventsPath)
      .set('Authorization', bob.token)
      .send({
        streamIds: [appRootStreamId],
        type: 'consent/accept-cmc',
        content: {
          capabilityUrl,
          accessName: 'cmc-grant-' + studyId + '-' + Date.now(),
          ...(opts.acceptFeatures !== undefined ? { features: opts.acceptFeatures } : {}),
        },
      });
    assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
    // A relationship without chat names no chat stream in its back-channel:
    // wait on the collectors one instead.
    const withChat = opts.features?.chat !== false && opts.acceptFeatures?.chat !== false;
    const bobSlugForWait = C.slug.counterpartySlug({ username: bob.username, host: 'x.pryv.me' });

    // Wait until the back-channel-cmc landed on bob's inbox — that's
    // the marker that bob's data-grant has been updated with alice's
    // remote streams for THIS study.
    //
    // Generous deadline (4x): this marker sits THREE chained
    // fire-and-forget hops behind the accept (accept dispatch on bob →
    // incoming-accept on alice → back-channel POST back to bob), each
    // doing real PG + HTTP work through the in-process shim. On an
    // unloaded box the whole chain lands in well under a second, but
    // under matrix load it has been seen to exceed both 10 s and 20 s
    // while remaining perfectly healthy — a lapse here fails a whole
    // describe's before-all, so the deadline is deliberately far above
    // the observed worst case rather than close to it. It costs nothing
    // when the chain is fast (the poll returns as soon as the marker
    // appears); it only spends time when the box is genuinely slow.
    await pollInboxFor(
      bob.eventsPath, bob.token, 'consent/back-channel-cmc',
      (e) => e.content?.from?.username === alice.username && (withChat
        ? e.content?.remoteChatStreamId === triggerStreamId + ':chats:' + bobSlugForWait
        : e.content?.remoteCollectorStreamId === triggerStreamId + ':collectors:' + bobSlugForWait),
      POLL_TIMEOUT_MS * 4
    );

    const TEST_HOST = 'x.pryv.me';
    const aliceSlug = C.slug.counterpartySlug({ username: alice.username, host: TEST_HOST });
    const bobSlug = C.slug.counterpartySlug({ username: bob.username, host: TEST_HOST });
    return {
      triggerStreamId,
      capabilityUrl,
      capabilityId,
      // The invite trigger itself: what a revoke arrival's `inviteEventId`
      // must match, from the requester's point of view.
      requestEventId: reqRes.body?.event?.id,
      // The accepter's own accept trigger.
      acceptEventId: accRes.body?.event?.id,
      capabilityExpiresAt: reqRes.body?.event?.content?.capabilityExpiresAt,
      aliceChatStreamId: C.chatStreamUnder(triggerStreamId, bobSlug),
      bobChatStreamId: C.chatStreamUnder(triggerStreamId, aliceSlug),
      aliceCollectorStreamId: C.collectorStreamUnder(triggerStreamId, bobSlug),
      bobCollectorStreamId: C.collectorStreamUnder(triggerStreamId, aliceSlug),
    };
  }

  /**
   * Who has joined `owner`'s invite for `capabilityId`: the counterparties of
   * the live relationship accesses carrying that capability id.
   */
  async function liveAccepters (owner, capabilityId) {
    const res = await coreRequest.get(owner.accessesPath).set('Authorization', owner.token);
    return (res.body?.accesses || [])
      .filter((a) => a?.clientData?.cmc?.role === 'counterparty' &&
        a?.clientData?.cmc?.capabilityId === capabilityId)
      .map((a) => ({ ...a.clientData.cmc.counterparty, accessId: a.id, created: a.created }));
  }

  /**
   * Poll `actor`'s accesses until one matches: clientData.cmc identifies
   * `peerUsername` as the counterparty AND its stored remoteChat
   * stream-id sits under `expectedScope`. Disambiguates between
   * multiple counterparty accesses to the same peer.
   *
   * `runFreshHandshake` returns when the back-channel-cmc EVENT lands
   * on bob's inbox, but bob's counterparty access is updated via a
   * separate async path (cmc post-hook + pubsub). On heavily loaded
   * runs (`just test all` matrix) that update can land a few hundred
   * ms after the inbox event. Polling here aligns the two paths.
   * (Shared by the scope-update + revocation describes.)
   */
  async function pollCounterpartyAccessForScope (actor, peerUsername, expectedScope) {
    const t0 = Date.now();
    while (Date.now() - t0 < POLL_TIMEOUT_MS) {
      const res = await coreRequest.get(actor.accessesPath)
        .set('Authorization', actor.token);
      const accesses = res.body?.accesses || [];
      const match = accesses.find((a) => {
        const cmc = a?.clientData?.cmc;
        if (cmc?.role !== 'counterparty') return false;
        if (cmc?.counterparty?.username !== peerUsername) return false;
        const rcs = cmc?.counterparty?.remoteChatStreamId;
        return typeof rcs === 'string' && rcs.startsWith(expectedScope + ':chats:');
      });
      if (match != null) return match;
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error('poll timeout: counterparty access with back-channel under ' + expectedScope + ' for peer ' + peerUsername);
  }

  describe('[CMCHS-AC] both sides carry the same app-code', function () {
    it('[CNAC1] a requester whose requesterMeta.appId differs from its scope\'s app: the grant and the back-channel both carry the scope\'s app-code', async function () {
      const appId = 'ac-app-' + cuid().slice(-6).toLowerCase();
      const h = await runFreshHandshake('study-ac', appId, { requesterAppId: 'self-declared-app' });
      const bobGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const aliceBackChannel = await pollCounterpartyAccessForScope(alice, bob.username, h.triggerStreamId);
      assert.strictEqual(bobGrant.clientData.cmc.appCode, appId, JSON.stringify(bobGrant.clientData.cmc));
      assert.strictEqual(aliceBackChannel.clientData.cmc.appCode, appId, JSON.stringify(aliceBackChannel.clientData.cmc));
      assert.strictEqual(bobGrant.clientData.cmc.scopeStreamId, h.triggerStreamId);
    });
  });

  describe('[CMCHS-OWN] an invite the owner writes on no :_cmc:apps:* stream', function () {
    it('[ZSCE1] both sides anchor the relationship under :_cmc:apps:<requesterMeta.appId>, and chat lines up', async function () {
      const appId = 'own-app-' + cuid().slice(-6).toLowerCase();
      const scope = ':_cmc:apps:' + appId;
      const diary = 'zsce1-diary-' + cuid().slice(-6).toLowerCase();
      await ensureStream(alice.streamsPath, alice.token, { id: diary, name: diary });
      const reqRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [diary],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: {
              title: { en: 'ZSCE1' },
              description: { en: 'an invite written outside the app scopes' },
              consent: { en: 'I consent.' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
            },
            requesterMeta: { username: alice.username, appId },
          },
        });
      assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
      const capabilityUrl = reqRes.body.event.content.capabilityUrl;
      const accRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({ streamIds: [scope], type: 'consent/accept-cmc', content: { capabilityUrl, accessName: 'cmc-grant-zsce1-' + Date.now() } });
      assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));

      const TEST_HOST = 'x.pryv.me';
      const aliceSlug = C.slug.counterpartySlug({ username: alice.username, host: TEST_HOST });
      const bobSlug = C.slug.counterpartySlug({ username: bob.username, host: TEST_HOST });
      await pollInboxFor(bob.eventsPath, bob.token, 'consent/back-channel-cmc',
        (e) => e.content?.from?.username === alice.username && e.content?.remoteChatStreamId === C.chatStreamUnder(scope, bobSlug),
        POLL_TIMEOUT_MS * 4);
      const bobGrant = await pollCounterpartyAccessForScope(bob, alice.username, scope);
      const aliceBackChannel = await pollCounterpartyAccessForScope(alice, bob.username, scope);
      for (const cmc of [bobGrant.clientData.cmc, aliceBackChannel.clientData.cmc]) {
        assert.strictEqual(cmc.appCode, appId, JSON.stringify(cmc));
        assert.strictEqual(cmc.scopeStreamId, scope, JSON.stringify(cmc));
      }

      const text = 'zsce1 hello ' + Date.now();
      const chatRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({ streamIds: [C.chatStreamUnder(scope, bobSlug)], type: 'message/chat-cmc', content: { content: text } });
      assert.strictEqual(chatRes.status, 201, JSON.stringify(chatRes.body));
      const received = await pollStreamFor(bob.eventsPath, bob.token, C.chatStreamUnder(scope, aliceSlug), 'message/chat-cmc',
        (e) => e.content?.content === text);
      assert.strictEqual(received.content.from?.username, alice.username);
    });
  });

  describe('[CMCHS-EXT] bidirectional messaging post-handshake', function () {
    let h; // handshake handles

    before(async function () {
      h = await runFreshHandshake('study-ext');
    });

    it('[CN15] bob posts chat → alice receives it on her chats stream (return direction)', async function () {
      const text = 'hi back from bob ' + Date.now();
      const chatRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobChatStreamId],
          type: 'message/chat-cmc',
          content: { content: text },
        });
      assert.strictEqual(chatRes.status, 201, JSON.stringify(chatRes.body));

      const received = await pollStreamFor(
        alice.eventsPath, alice.token, h.aliceChatStreamId, 'message/chat-cmc',
        (e) => e.content?.content === text
      );
      assert.equal(received.content.from?.username, bob.username,
        'received message must carry bob as origin');
    });

    it('[CN16] alice posts system alert → bob receives it on his collectors stream', async function () {
      const code = 'ext-alert-' + Date.now();
      const alertRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [h.aliceCollectorStreamId],
          type: 'notification/alert-cmc',
          content: {
            code,
            level: 'info',
            title: { en: 'CN16 alert A→B' },
            body: { en: 'extended messaging integration test' },
          },
        });
      assert.strictEqual(alertRes.status, 201, JSON.stringify(alertRes.body));

      const received = await pollStreamFor(
        bob.eventsPath, bob.token, h.bobCollectorStreamId, 'notification/alert-cmc',
        (e) => e.content?.code === code
      );
      assert.equal(received.content.from?.username, alice.username,
        'received alert must carry alice as origin');
    });

    it('[CN17] bob posts system alert → alice receives it on her collectors stream (return direction)', async function () {
      const code = 'ext-alert-back-' + Date.now();
      const alertRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'notification/alert-cmc',
          content: {
            code,
            level: 'info',
            title: { en: 'CN17 alert B→A' },
            body: { en: 'extended messaging return direction' },
          },
        });
      assert.strictEqual(alertRes.status, 201, JSON.stringify(alertRes.body));

      const received = await pollStreamFor(
        alice.eventsPath, alice.token, h.aliceCollectorStreamId, 'notification/alert-cmc',
        (e) => e.content?.code === code
      );
      assert.equal(received.content.from?.username, bob.username,
        'received alert must carry bob as origin');
    });
  });

  describe('[CMCHS-SU] scope-update local-apply + peer notify', function () {
    // Unit-level coverage: handleSystemScopeUpdate has [HS22]-[HS28b]
    // unit tests; accessesUpdateHook has [AU45]-[AU48] and [AU05]-[AU10]. The integration
    // test here fires the actual events.create → dispatch loop end-to-end
    // through the api-server + plugin to catch wiring regressions (e.g.
    // dispatch switch missing the type, or the local-apply suppression
    // failing to mute the post-hook).
    //
    // We establish a FRESH handshake (study-su) so bob's data-grant has
    // a known starting state — `fertility:read` only.

    let h;
    let bobDataGrantId; // bob's counterparty access pointing to alice

    before(async function () {
      h = await runFreshHandshake('study-su');
      const dg = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      bobDataGrantId = dg.id;
    });

    it('[CN18] accepter (bob) widens grant → local access updated + requester (alice) notified', async function () {
      // Look up the access fresh so we have the latest permissions list
      // (the auto-merge in handleSystemScopeUpdate uses it as the base
      // for re-attaching CMC machinery).
      const dgRes = await coreRequest.get(bob.accessesPath)
        .set('Authorization', bob.token);
      const dataGrantBefore = (dgRes.body?.accesses || []).find((a) => a.id === bobDataGrantId);
      assert.ok(dataGrantBefore != null);
      const beforeStreamIds = new Set(
        (dataGrantBefore.permissions || []).map((p) => p.streamId));
      assert.ok(beforeStreamIds.has('fertility'),
        'baseline data-grant should permit fertility (from study-su request)');
      assert.ok(!beforeStreamIds.has('steps'),
        'baseline data-grant must NOT yet permit steps');

      const newPermissions = [
        { streamId: 'fertility', level: 'read' },
        { streamId: 'steps', level: 'read' },
      ];

      const triggerRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/scope-update-cmc',
          content: {
            accessId: bobDataGrantId,
            newPermissions,
            previousPermissions: dataGrantBefore.permissions,
          },
        });
      assert.strictEqual(triggerRes.status, 201, JSON.stringify(triggerRes.body));

      // 1. Local data-grant permissions should reflect the update.
      //    handleSystemScopeUpdate auto-merges the :_cmc:* machinery
      //    permissions back in (HS28a/b).
      const t0 = Date.now();
      let dataGrantAfter = null;
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const r = await coreRequest.get(bob.accessesPath)
          .set('Authorization', bob.token);
        dataGrantAfter = (r.body?.accesses || []).find((a) => a.id.split(':')[0] === bobDataGrantId);
        const ids = new Set((dataGrantAfter?.permissions || []).map((p) => p.streamId));
        if (ids.has('steps')) break;
        await sleep(POLL_INTERVAL_MS);
      }
      const afterStreamIds = new Set(
        (dataGrantAfter?.permissions || []).map((p) => p.streamId));
      assert.ok(afterStreamIds.has('steps'),
        'data-grant permissions should now include steps:read — got ' +
        JSON.stringify(dataGrantAfter?.permissions));
      assert.ok(afterStreamIds.has('fertility'),
        'data-grant must still grant fertility:read after widening');

      // 2. Alice should receive a consent/scope-update-cmc notification on
      //    her collectors stream (handleSystemScopeUpdate routes through
      //    handleSystemEvent which POSTs to the peer's collectors stream).
      const peerNotif = await pollStreamFor(
        alice.eventsPath, alice.token, h.aliceCollectorStreamId,
        'consent/scope-update-cmc',
        (e) => Array.isArray(e.content?.newPermissions) &&
               e.content.newPermissions.some((p) => p.streamId === 'steps')
      );
      assert.ok(peerNotif?.id != null,
        'alice must receive consent/scope-update-cmc carrying the new permissions');
    });
  });

  describe('[CMCHI-SR] collector scope request answered by the user', function () {
    let h;
    let bobDataGrantId;

    async function pollEvent (actor, eventId, predicate, label) {
      const t0 = Date.now();
      let last;
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const res = await coreRequest.get(actor.eventsPath + '/' + eventId)
          .set('Authorization', actor.token);
        last = res.body?.event;
        if (last != null && predicate(last)) return last;
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error('poll timeout: ' + label + '; last content=' + JSON.stringify(last?.content));
    }

    async function grantStreamIds (actor, accessId) {
      const res = await coreRequest.get(actor.accessesPath).set('Authorization', actor.token);
      const acc = (res.body?.accesses || []).find((a) => a.id.split(':')[0] === accessId);
      return new Set((acc?.permissions || []).map((p) => p.streamId));
    }

    // Collector side: propose, wait for delivery, return the id the request
    // got on the user's account.
    async function propose (hs, newPermissions) {
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({ streamIds: [hs.aliceCollectorStreamId], type: 'consent/scope-request-cmc', content: { newPermissions } });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const done = await pollEvent(alice, res.body.event.id,
        (e) => e.content?.status === 'completed' || e.content?.status === 'failed', 'scope request delivered');
      assert.strictEqual(done.content.status, 'completed', JSON.stringify(done.content));
      assert.ok(typeof done.content.remoteEventId === 'string', 'completed request must carry remoteEventId');
      return done.content.remoteEventId;
    }

    async function answer (streamId, content) {
      const res = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({ streamIds: [streamId], type: 'consent/scope-update-cmc', content });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return pollEvent(bob, res.body.event.id,
        (e) => e.content?.status === 'completed' || e.content?.status === 'failed', 'scope update processed');
    }

    before(async function () {
      h = await runFreshHandshake('study-sr');
      const dg = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      bobDataGrantId = dg.id;
    });

    it('[CN40] the collector\'s completed request carries the id it has on the user\'s account, created by the user\'s grant for that collector', async function () {
      const remoteId = await propose(h, [{ streamId: 'fertility', level: 'read' }, { streamId: 'steps', level: 'read' }]);
      const res = await coreRequest.get(bob.eventsPath + '/' + remoteId).set('Authorization', bob.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const arrived = res.body.event;
      assert.strictEqual(arrived.type, 'consent/scope-request-cmc');
      assert.ok(arrived.streamIds.includes(h.bobCollectorStreamId));
      assert.strictEqual(arrived.createdBy.split(' ')[0], bobDataGrantId);
      assert.strictEqual(arrived.content.from.username, alice.username);
    });

    it('[CN41] accepting applies the request\'s permissions to that grant, completes with applied, and notifies the collector', async function () {
      const remoteId = await propose(h, [{ streamId: 'fertility', level: 'read' }, { streamId: 'steps', level: 'read' }]);
      assert.ok(!(await grantStreamIds(bob, bobDataGrantId)).has('steps'), 'baseline must not grant steps');
      const done = await answer(h.bobCollectorStreamId, { scopeRequestEventId: remoteId, accept: true });
      assert.strictEqual(done.content.status, 'completed', JSON.stringify(done.content));
      assert.strictEqual(done.content.applied, true);
      assert.strictEqual(done.content.accessId, bobDataGrantId);
      const ids = await grantStreamIds(bob, bobDataGrantId);
      assert.ok(ids.has('steps') && ids.has('fertility'), JSON.stringify([...ids]));
      assert.ok([...ids].some((s) => s.startsWith(':_cmc:')), 'machinery permissions must survive');
      await pollStreamFor(alice.eventsPath, alice.token, h.aliceCollectorStreamId, 'consent/scope-update-cmc',
        (e) => e.content?.scopeRequestEventId === remoteId && e.content?.accept === true &&
          e.content?.newPermissions?.some((p) => p.streamId === 'steps'));
      // A second answer to the same request is refused.
      const again = await answer(h.bobCollectorStreamId, { scopeRequestEventId: remoteId, accept: true });
      assert.strictEqual(again.content.status, 'failed');
      assert.strictEqual(again.content.failure.reason, 'cmc-scope-request-already-answered');
    });

    it('[CN42] an answer on another relationship\'s collectors stream changes neither grant', async function () {
      const other = await runFreshHandshake('study-sr-other');
      const otherGrant = await pollCounterpartyAccessForScope(bob, alice.username, other.triggerStreamId);
      const remoteId = await propose(h, [{ streamId: 'fertility', level: 'read' }, { streamId: 'mood', level: 'read' }]);
      const done = await answer(other.bobCollectorStreamId, { scopeRequestEventId: remoteId, accept: true });
      assert.strictEqual(done.content.status, 'failed');
      assert.strictEqual(done.content.failure.reason, 'cmc-scope-request-stream-mismatch');
      assert.ok(!(await grantStreamIds(bob, bobDataGrantId)).has('mood'));
      assert.ok(!(await grantStreamIds(bob, otherGrant.id)).has('mood'));
    });

    it('[CN43] a request the user wrote themself cannot be answered into a grant change', async function () {
      const forged = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/scope-request-cmc',
          content: { newPermissions: [{ streamId: '*', level: 'manage' }] },
        });
      assert.strictEqual(forged.status, 201, JSON.stringify(forged.body));
      const done = await answer(h.bobCollectorStreamId, { scopeRequestEventId: forged.body.event.id, accept: true });
      assert.strictEqual(done.content.status, 'failed');
      assert.strictEqual(done.content.failure.reason, 'cmc-scope-request-not-from-peer');
      assert.ok(!(await grantStreamIds(bob, bobDataGrantId)).has('*'));
    });

    it('[CN44] refusing applies nothing, completes with applied false, and tells the collector', async function () {
      const remoteId = await propose(h, [{ streamId: 'fertility', level: 'read' }, { streamId: 'sleep', level: 'read' }]);
      const done = await answer(h.bobCollectorStreamId, { scopeRequestEventId: remoteId, accept: false });
      assert.strictEqual(done.content.status, 'completed', JSON.stringify(done.content));
      assert.strictEqual(done.content.applied, false);
      assert.ok(!(await grantStreamIds(bob, bobDataGrantId)).has('sleep'));
      await pollStreamFor(alice.eventsPath, alice.token, h.aliceCollectorStreamId, 'consent/scope-update-cmc',
        (e) => e.content?.scopeRequestEventId === remoteId && e.content?.accept === false);
    });

    it('[CN105] accepting a request for an account-stream permission accesses.update refuses applies nothing', async function () {
      for (const permission of [
        { streamId: ':_system:invitationToken', level: 'read' },
        { streamId: ':_system:cmcunknownfield', level: 'read' },
        { streamId: ':_system:language', level: 'contribute' },
      ]) {
        const remoteId = await propose(h, [{ streamId: 'fertility', level: 'read' }, permission]);
        const done = await answer(h.bobCollectorStreamId, { scopeRequestEventId: remoteId, accept: true });
        assert.strictEqual(done.content.status, 'failed', JSON.stringify(done.content));
        assert.strictEqual(done.content.failure?.reason, 'cmc-offer-invalid-permissions', JSON.stringify(done.content));
        assert.ok(!(await grantStreamIds(bob, bobDataGrantId)).has(permission.streamId), permission.streamId + ' must not be granted');
      }
    });
  });

  describe('[CMCHS-AS] accept on an app scope the accepter never created', function () {
    async function issueRequest (appId) {
      const root = ':_cmc:apps:' + appId;
      const trigger = root + ':study';
      await ensureStream(alice.streamsPath, alice.token, { id: root, parentId: ':_cmc:apps', name: appId });
      await ensureStream(alice.streamsPath, alice.token, { id: trigger, parentId: root, name: 'study' });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [trigger],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: {
              title: { en: appId },
              description: { en: 'absent accept scope' },
              consent: { en: 'I consent.' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
            },
            requesterMeta: { username: alice.username, appId },
          },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.event.content.capabilityUrl;
    }

    async function streamExists (actor, streamId) {
      const res = await coreRequest.get(actor.streamsPath).set('Authorization', actor.token);
      const find = (list) => {
        for (const s of list || []) {
          if (s.id === streamId) return s;
          const c = find(s.children);
          if (c != null) return c;
        }
        return null;
      };
      return find(res.body?.streams);
    }

    it('[CN45] a personal-token accept provisions the absent scope and completes', async function () {
      const appId = 'fresh-' + cuid().slice(-8).toLowerCase();
      const capabilityUrl = await issueRequest(appId);
      const scope = ':_cmc:apps:' + appId + ':cohort';
      assert.strictEqual(await streamExists(bob, ':_cmc:apps:' + appId), null, 'precondition: scope absent');
      const res = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({ streamIds: [scope], type: 'consent/accept-cmc', content: { capabilityUrl, accessName: 'cmc-grant-' + appId } });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const created = await streamExists(bob, scope);
      assert.ok(created != null, 'scope stream must now exist');
      assert.strictEqual(created.clientData?.cmc?.autoProvisioned, true);
      const t0 = Date.now();
      let status;
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const ev = await coreRequest.get(bob.eventsPath + '/' + res.body.event.id).set('Authorization', bob.token);
        status = ev.body?.event?.content?.status;
        if (status === 'completed' || status === 'failed') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(status, 'completed');
    });

    it('[CN46] a non-personal token gets no provisioning', async function () {
      const appId = 'fresh-' + cuid().slice(-8).toLowerCase();
      const capabilityUrl = await issueRequest(appId);
      const appToken = cuid();
      const accRes = await coreRequest.post(bob.accessesPath)
        .set('Authorization', bob.token)
        .send({ type: 'app', name: 'app-' + appId, token: appToken, permissions: [{ streamId: ':_cmc:apps:' + appId, level: 'manage' }] });
      assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
      const scope = ':_cmc:apps:' + appId + ':cohort';
      const res = await coreRequest.post(bob.eventsPath)
        .set('Authorization', appToken)
        .send({ streamIds: [scope], type: 'consent/accept-cmc', content: { capabilityUrl } });
      assert.notStrictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.id, 'unknown-referenced-resource', JSON.stringify(res.body));
      assert.strictEqual(await streamExists(bob, scope), null);
    });
  });

  describe('[CMCHS-IDEMP] accept re-delivery idempotency', function () {
    // Defined LAST: this test triggers a second back-channel-cmc to bob
    // from a different scope, which (per the current matcher) overwrites
    // an existing data-grant's remote-stream pointers. Earlier describes
    // (CMCHS-EXT / CMCHS-SU) need a clean back-channel, so they go first.

    before(async function () {
      // Full-matrix runs have intermittently seen `404 !== 201` in [CN14]
      // — an actor fixture going missing/stale deep in a matrix, not
      // idempotency logic. Fail legibly here instead of cryptically below.
      for (const actor of [alice, bob]) {
        const res = await coreRequest
          .get('/' + actor.username + '/access-info')
          .set('Authorization', actor.token);
        assert.strictEqual(res.status, 200,
          'fixture user/session "' + actor.username + '" is missing or stale entering [CMCHS-IDEMP]: ' +
          res.status + ' ' + JSON.stringify(res.body));
      }
      // The first accept from bob, under the same app, so CN14's accept is a
      // second one even when it is selected on its own.
      await runFreshHandshake('study-idemp-first');
    });
    it('[CN14] second accept from the same peer for a different scope does not collide on back-channel access name', async function () {
      const triggerStreamId = ':_cmc:apps:my-app:study-2';
      await ensureStream(alice.streamsPath, alice.token, {
        id: triggerStreamId, parentId: ':_cmc:apps:my-app', name: 'Study 2',
      });

      const reqRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [triggerStreamId],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: {
              title: { en: 'CN14 second study' },
              description: { en: 'Second handshake from the same peer' },
              consent: { en: 'I consent.' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
            },
            requesterMeta: { username: alice.username, appId: 'my-app' },
          },
        });
      assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
      const capabilityUrl = reqRes.body?.event?.content?.capabilityUrl;

      const accRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/accept-cmc',
          content: { capabilityUrl, accessName: 'cmc-grant-cn14-' + Date.now() },
        });
      assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));

      // We expect a SECOND consent/accept-cmc to land on alice's inbox.
      // The bug-#12 regression would have shown up as the dispatch loop
      // failing with `duplicate key violates unique constraint`; the
      // bug-#13 regression would have shown the trigger event flipped
      // to status='failed' without delivery. Either would prevent this
      // poll from succeeding.
      const accepts = [];
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS && accepts.length < 2) {
        const res = await coreRequest.get(alice.eventsPath)
          .set('Authorization', alice.token)
          .query({ streams: [':_cmc:inbox'], types: ['consent/accept-cmc'], limit: 20 });
        const events = res.body?.events || [];
        accepts.length = 0;
        for (const e of events) {
          if (e.content?.from?.username === bob.username) accepts.push(e);
        }
        if (accepts.length < 2) await sleep(POLL_INTERVAL_MS);
      }
      assert.ok(accepts.length >= 2,
        're-delivery should land a second consent/accept-cmc; got ' + accepts.length);
    });
  });

  describe('[CMCHS-COLL] accept reusing an already-taken accessName', function () {
    // A client app typically passes its own fixed app name as accessName
    // on every accept. Accesses are unique on (name, type, deviceName),
    // so the second accept's data-grant used to fail permanently on the
    // uniqueness constraint (raw duplicate-key surfaced, retries burned).
    // The handler now uniquifies with a deterministic per-accept suffix.
    it('[CN19] second accept with the same accessName mints a suffixed data-grant instead of failing', async function () {
      const FIXED_NAME = 'my-fixed-app-name';
      const acceptEventIds = [];

      async function requestAndAccept (studyId) {
        const triggerStreamId = ':_cmc:apps:my-app:' + studyId;
        await ensureStream(alice.streamsPath, alice.token, {
          id: triggerStreamId, parentId: ':_cmc:apps:my-app', name: studyId,
        });
        const reqRes = await coreRequest.post(alice.eventsPath)
          .set('Authorization', alice.token)
          .send({
            streamIds: [triggerStreamId],
            type: 'consent/request-cmc',
            content: {
              to: null,
              capabilityRequested: true,
              request: {
                title: { en: studyId },
                description: { en: 'accessName-collision repro' },
                consent: { en: 'I consent.' },
                permissions: [{ streamId: 'fertility', level: 'read' }],
              },
              requesterMeta: { username: alice.username, appId: 'my-app' },
            },
          });
        assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
        const capabilityUrl = reqRes.body?.event?.content?.capabilityUrl;
        const accRes = await coreRequest.post(bob.eventsPath)
          .set('Authorization', bob.token)
          .send({
            streamIds: [':_cmc:apps:my-app'],
            type: 'consent/accept-cmc',
            content: { capabilityUrl, accessName: FIXED_NAME },
          });
        assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
        return accRes.body.event.id;
      }

      async function grantsFor (ids) {
        const res = await coreRequest.get(bob.accessesPath)
          .set('Authorization', bob.token);
        return (res.body?.accesses || [])
          .filter((a) => ids.includes(a.clientData?.cmc?.acceptEventId));
      }

      async function pollGrants (ids, count) {
        const t0 = Date.now();
        let grants = await grantsFor(ids);
        while (Date.now() - t0 < POLL_TIMEOUT_MS && grants.length < count) {
          await sleep(POLL_INTERVAL_MS);
          grants = await grantsFor(ids);
        }
        return grants;
      }

      // Round 1 — plain name. Await its data-grant so round 2
      // deterministically hits the collision.
      acceptEventIds.push(await requestAndAccept('coll-study-1'));
      let grants = await pollGrants(acceptEventIds, 1);
      assert.strictEqual(grants.length, 1, 'first accept must mint its data-grant');
      assert.strictEqual(grants[0].name, FIXED_NAME);

      // Round 2 — same accessName.
      acceptEventIds.push(await requestAndAccept('coll-study-2'));
      grants = await pollGrants(acceptEventIds, 2);
      assert.strictEqual(grants.length, 2,
        'second accept must mint a data-grant despite the name collision; got ' +
        JSON.stringify(grants.map((g) => g.name)));
      const secondGrant = grants.find((g) => g.clientData?.cmc?.acceptEventId === acceptEventIds[1]);
      assert.strictEqual(secondGrant.name,
        FIXED_NAME + ' (' + acceptEventIds[1].slice(-8) + ')');

      // Neither trigger event may end up failed.
      for (const id of acceptEventIds) {
        const evRes = await coreRequest.get(bob.eventsPath + '/' + id)
          .set('Authorization', bob.token);
        assert.notStrictEqual(evRes.body?.event?.content?.status, 'failed',
          JSON.stringify(evRes.body?.event?.content));
      }
    });
  });

  // Defined LAST so the extra alice accesses created below do not interfere
  // with the back-channel state CN12-CN17 / CN18 rely on. The CMCHS-IDEMP /
  // CMCHS-EXT / CMCHS-SU describes share the alice/bob actors and key
  // counterparty-access lookups on (username, host, appCode) — extra
  // alice-side accesses granting :_cmc:* perms confuse those lookups under
  // the current handleIncomingBackChannel matcher.
  describe('[CMCHS-AP] accesses.create accepts :_cmc:* permissions', function () {
    // Regression: `accesses.create` with a permission
    // referencing a `:`-prefixed CMC stream-id (e.g. `:_cmc:apps:<app>`,
    // `:_cmc:inbox`) used to hit the local-store streamId regex in
    // ensureStream() and fail with invalid-request-structure
    // ("forbidden character(s) in streamId ...") at access-create time —
    // blocking new-doctor onboarding via app-web-auth-3 and bridge flows.
    // The fix in createDataStructureFromPermissions skips the auto-create
    // step for `:_cmc:*` stream-ids (the CMC plugin owns provisioning).
    it('[CAP01] creates an app access whose permissions reference :_cmc:* stream-ids', async function () {
      const res = await coreRequest.post(alice.accessesPath)
        .set('Authorization', alice.token)
        .send({
          name: 'cmc-perms-ap01-' + Date.now(),
          type: 'app',
          permissions: [
            { defaultName: 'My App scope', level: 'manage', streamId: ':_cmc:apps:my-app' },
            { defaultName: 'CMC inbox', level: 'manage', streamId: ':_cmc:inbox' },
          ],
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.ok(res.body?.access?.token, 'created access must carry a token');
      const grantedStreamIds = (res.body.access.permissions || []).map((p) => p.streamId);
      assert.ok(grantedStreamIds.includes(':_cmc:apps:my-app'));
      assert.ok(grantedStreamIds.includes(':_cmc:inbox'));
    });

    it('[CAP02] creates an access mixing local + :_cmc:* perms in one call', async function () {
      // Mirrors the doctor-dashboard / app-web-auth-3 onboarding payload
      // that triggered the regression: a real app permission alongside two
      // CMC ones in a single accesses.create.
      const localStreamId = 'app-ap02-' + cuid().slice(-8);
      await ensureStream(alice.streamsPath, alice.token,
        { id: localStreamId, parentId: null, name: 'App CAP02' });
      const res = await coreRequest.post(alice.accessesPath)
        .set('Authorization', alice.token)
        .send({
          name: 'cmc-perms-ap02-' + Date.now(),
          type: 'app',
          permissions: [
            { defaultName: 'App scope', level: 'manage', streamId: localStreamId },
            { defaultName: 'Collector scope', level: 'manage', streamId: ':_cmc:apps:my-app' },
            { defaultName: 'Inbox', level: 'manage', streamId: ':_cmc:inbox' },
          ],
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    });

    it('[CAP03] still rejects truly invalid local stream-ids (regex un-touched for non-CMC)', async function () {
      // Pin that the fix narrowly skips only the `:_cmc:*` namespace.
      // A bare local stream-id that breaks `^[a-z0-9-]{1,100}` (uppercase)
      // must still be rejected with the same invalid-request-structure
      // error and the (now fixed) "forbidden character(s)" message.
      const res = await coreRequest.post(alice.accessesPath)
        .set('Authorization', alice.token)
        .send({
          name: 'cmc-perms-ap03-' + Date.now(),
          type: 'app',
          permissions: [
            { defaultName: 'Bad scope', level: 'manage', streamId: 'BadStreamId' },
          ],
        });
      assert.ok(res.status >= 400 && res.status < 500,
        'should reject; got status ' + res.status + ' body ' + JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.id, 'invalid-request-structure');
      assert.ok(/forbidden character/.test(res.body?.error?.message || ''),
        'error should cite forbidden character, got: ' + res.body?.error?.message);
    });
  });

  describe('[CMCHS-AP-PER-APP] accesses.{create,update} auto-provision per-app appScope roots', function () {
    // Reported by an implementer on 2026-05-26. The 5 reserved
    // parents under :_cmc:* are pre-provisioned at user creation
    // (provisioning.ts). Per-app sub-trees under :_cmc:apps:<app-code>
    // were historically created on-demand at CMC-acceptance time — but
    // the OAuth-grant flow (doctor-dashboard via app-web-auth-3) never
    // reaches an acceptance event before the first invite, so the
    // per-app *root* :_cmc:apps:<app-code> was missing when downstream
    // streams.create for a child of it ran, returning
    // unknown-referenced-resource ("Unknown referenced unknown Stream").
    //
    // The fix: a new hook (createAccessProvisionAppScopeHook) runs after
    // createAccess / snapshotAndApplyUpdate, scans the post-state perms
    // for any streamId resolving to a valid app-code via getAppCode(),
    // and lazy-creates :_cmc:apps:<app-code> as a child of :_cmc:apps
    // via mall.streams.create.
    //
    // Verification pattern: re-attempt creating the leaf via the user's
    // personal token after accesses.create / accesses.update — if the
    // hook fired, the second create returns item-already-exists (the
    // intended outcome); if it didn't, the create succeeds 201 (test
    // fails — hook regressed).

    it('[PA05] accesses.create with :_cmc:apps:<new-app> perm auto-provisions the leaf', async function () {
      const appCode = 'pa01-' + cuid().slice(-6);
      const leafStreamId = ':_cmc:apps:' + appCode;

      const res = await coreRequest.post(alice.accessesPath)
        .set('Authorization', alice.token)
        .send({
          name: 'cmc-perms-pa01-' + Date.now(),
          type: 'app',
          permissions: [
            { defaultName: 'App scope', level: 'manage', streamId: leafStreamId },
          ],
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));

      // Re-attempt the leaf create — must collide with the
      // auto-provisioned stream.
      const verify = await coreRequest.post(alice.streamsPath)
        .set('Authorization', alice.token)
        .send({ id: leafStreamId, parentId: ':_cmc:apps', name: appCode });
      assert.strictEqual(verify.body?.error?.id, 'item-already-exists',
        'leaf should already exist after accesses.create; got ' + JSON.stringify(verify.body));
    });

    it('[PA06] accesses.create with an already-existing leaf perm succeeds (idempotent)', async function () {
      // :_cmc:apps:my-app was pre-provisioned by makeActor.
      const res = await coreRequest.post(alice.accessesPath)
        .set('Authorization', alice.token)
        .send({
          name: 'cmc-perms-pa02-' + Date.now(),
          type: 'app',
          permissions: [
            { defaultName: 'App scope', level: 'manage', streamId: ':_cmc:apps:my-app' },
          ],
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    });

    it('[PA07] accesses.update that ADDS a per-app perm provisions the new leaf', async function () {
      // Start with an access that has no per-app perm.
      const createRes = await coreRequest.post(alice.accessesPath)
        .set('Authorization', alice.token)
        .send({
          name: 'cmc-perms-pa03-' + Date.now(),
          type: 'app',
          permissions: [
            { defaultName: 'Inbox', level: 'manage', streamId: ':_cmc:inbox' },
          ],
        });
      assert.strictEqual(createRes.status, 201, JSON.stringify(createRes.body));
      const accessId = createRes.body.access.id;

      const appCode = 'pa03-' + cuid().slice(-6);
      const leafStreamId = ':_cmc:apps:' + appCode;

      // Update to add the per-app perm. Route auto-wraps body into {update}.
      // accesses.update now accepts the same `defaultName`/`name` extras as
      // accesses.create (symmetry fix); kept bare here so the
      // test exercises the minimal canonical shape.
      const updateRes = await coreRequest.put(alice.accessesPath + '/' + accessId)
        .set('Authorization', alice.token)
        .send({
          permissions: [
            { level: 'manage', streamId: ':_cmc:inbox' },
            { level: 'manage', streamId: leafStreamId },
          ],
        });
      assert.strictEqual(updateRes.status, 200, JSON.stringify(updateRes.body));

      // Verify the new leaf exists.
      const verify = await coreRequest.post(alice.streamsPath)
        .set('Authorization', alice.token)
        .send({ id: leafStreamId, parentId: ':_cmc:apps', name: appCode });
      assert.strictEqual(verify.body?.error?.id, 'item-already-exists',
        'leaf should exist after accesses.update; got ' + JSON.stringify(verify.body));
    });

    it('[PA04] accesses.create with deep :_cmc:apps:<app>:chats:* perm also provisions the leaf', async function () {
      // OAuth-grant flow typically asks for the leaf, but deep perms
      // must work too — the leaf is required for any descendant create.
      const appCode = 'pa04-' + cuid().slice(-6);
      const leafStreamId = ':_cmc:apps:' + appCode;
      const deepStreamId = leafStreamId + ':chats:peer--example-com';

      const res = await coreRequest.post(alice.accessesPath)
        .set('Authorization', alice.token)
        .send({
          name: 'cmc-perms-pa04-' + Date.now(),
          type: 'app',
          permissions: [
            { defaultName: 'Chats', level: 'manage', streamId: deepStreamId },
          ],
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));

      const verify = await coreRequest.post(alice.streamsPath)
        .set('Authorization', alice.token)
        .send({ id: leafStreamId, parentId: ':_cmc:apps', name: appCode });
      assert.strictEqual(verify.body?.error?.id, 'item-already-exists',
        'leaf should exist even for deep-path perm; got ' + JSON.stringify(verify.body));
    });
  });

  describe('[CMCHS-UP] raw accesses.update forwarded to the counterparty', function () {
    // A scope edit performed with plain accesses.update (no CMC trigger
    // event) must reach the peer's COLLECTORS stream via the route-level
    // post-hook — system-family types are rejected on the peer's inbox,
    // which is exactly the regression this test pins.

    it('[CN23] bob edits his data-grant via accesses.update → alice receives consent/scope-update-cmc on her collectors stream', async function () {
      const h = await runFreshHandshake('study-upd', 'upd-app');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      // A fresh stream to widen the grant onto.
      await ensureStream(bob.streamsPath, bob.token, { id: 'updextra', name: 'Upd Extra' });
      const newPermissions = (dataGrant.permissions || []).concat([{ streamId: 'updextra', level: 'read' }]);

      const updRes = await coreRequest.put(bob.accessesPath + '/' + dataGrant.id)
        .set('Authorization', bob.token)
        .send({ permissions: newPermissions });
      assert.strictEqual(updRes.status, 200, JSON.stringify(updRes.body));

      const peerNotif = await pollStreamFor(
        alice.eventsPath, alice.token, h.aliceCollectorStreamId,
        'consent/scope-update-cmc',
        (e) => e.content?.source === 'post-hook' &&
               Array.isArray(e.content?.newPermissions) &&
               e.content.newPermissions.some((p) => p.streamId === 'updextra')
      );
      assert.equal(peerNotif.content.from?.username, bob.username,
        'delivered scope-update must carry bob as server-stamped origin');
      // Post-update the access id is the composite <base>:<serial> form
      // (access versioning bumps the serial on every update).
      const newAccessId = String(peerNotif.content.newAccessId);
      assert.ok(newAccessId === dataGrant.id || newAccessId.startsWith(dataGrant.id + ':'),
        'newAccessId must reference the updated data-grant: ' + newAccessId);
    });

    it('[CN23B] the counterparty is an account of this core: the scope update reaches it in-process, never through the core\'s own public URL', async function () {
      const h = await runFreshHandshake('study-upl', 'upl-app');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      await ensureStream(bob.streamsPath, bob.token, { id: 'uplextra', name: 'Upl Extra' });
      const shim = globalThis.fetch;
      const network = [];
      globalThis.fetch = (url, init) => {
        if (String(init?.method ?? 'GET').toUpperCase() === 'POST' && String(url).includes(alice.username)) network.push(String(url));
        return shim(url, init);
      };
      try {
        const updRes = await coreRequest.put(bob.accessesPath + '/' + dataGrant.id)
          .set('Authorization', bob.token)
          .send({ permissions: (dataGrant.permissions || []).concat([{ streamId: 'uplextra', level: 'read' }]) });
        assert.strictEqual(updRes.status, 200, JSON.stringify(updRes.body));
        await pollStreamFor(alice.eventsPath, alice.token, h.aliceCollectorStreamId, 'consent/scope-update-cmc',
          (e) => e.content?.source === 'post-hook' && (e.content?.newPermissions || []).some((p) => p.streamId === 'uplextra'));
        assert.deepStrictEqual(network, [], 'no network call to the account of this core');
      } finally {
        globalThis.fetch = shim;
      }
    });

    it('[CN24] the local scope-update record lands on the relationship\'s own collectors stream, readable with events.get, on both sides', async function () {
      // A relationship under a nested scope (`:_cmc:apps:<app>:<path>`):
      // its collectors stream is `<path scope>:collectors:<peer>`, not the
      // app root's.
      const h = await runFreshHandshake('study-rec', 'rec-app');
      const isRecord = (marker) => (e) => e.content?.source === 'post-hook' &&
        (e.content?.newPermissions || []).some((p) => p.streamId === marker);

      // Accepter side: bob widens his data-grant.
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      await ensureStream(bob.streamsPath, bob.token, { id: 'recextra-b', name: 'Rec Extra B' });
      const bobUpd = await coreRequest.put(bob.accessesPath + '/' + dataGrant.id)
        .set('Authorization', bob.token)
        .send({ permissions: (dataGrant.permissions || []).concat([{ streamId: 'recextra-b', level: 'read' }]) });
      assert.strictEqual(bobUpd.status, 200, JSON.stringify(bobUpd.body));
      const bobRecord = await pollStreamFor(bob.eventsPath, bob.token, h.bobCollectorStreamId,
        'consent/scope-update-cmc', isRecord('recextra-b'));
      assert.deepStrictEqual(bobRecord.streamIds, [h.bobCollectorStreamId]);

      // Requester side: alice widens her back-channel for the same relationship.
      const backChannel = await pollCounterpartyAccessForScope(alice, bob.username, h.triggerStreamId);
      await ensureStream(alice.streamsPath, alice.token, { id: 'recextra-a', name: 'Rec Extra A' });
      const aliceUpd = await coreRequest.put(alice.accessesPath + '/' + backChannel.id)
        .set('Authorization', alice.token)
        .send({ permissions: (backChannel.permissions || []).concat([{ streamId: 'recextra-a', level: 'read' }]) });
      assert.strictEqual(aliceUpd.status, 200, JSON.stringify(aliceUpd.body));
      const aliceRecord = await pollStreamFor(alice.eventsPath, alice.token, h.aliceCollectorStreamId,
        'consent/scope-update-cmc', isRecord('recextra-a'));
      assert.deepStrictEqual(aliceRecord.streamIds, [h.aliceCollectorStreamId]);
    });
  });

  describe('[CMCHS-RV] revocation forwarded to the counterparty', function () {
    // Defined at the very end: these tests DESTROY relationship accesses.
    // Each test runs its own handshake under a DEDICATED app-code (see
    // runFreshHandshake docstring: the back-channel matcher needs a
    // unique (peer, appCode) tuple to deterministically wire the fresh
    // data-grant), so they are hermetic w.r.t. the earlier describes.

    async function pollInboxRevokeFor (actor, fromUsername, accessId) {
      return await pollInboxFor(
        actor.eventsPath, actor.token, 'consent/revoke-cmc',
        (e) => e.content?.from?.username === fromUsername &&
               e.content?.accessId === accessId
      );
    }

    async function countInboxRevokesFor (actor, accessId) {
      const res = await coreRequest.get(actor.eventsPath)
        .set('Authorization', actor.token)
        .query({ streams: [':_cmc:inbox'], types: ['consent/revoke-cmc'], limit: 50 });
      return (res.body?.events || [])
        .filter((e) => e.content?.accessId === accessId).length;
    }

    it('[CN20] helper-driven revoke (consent/revoke-cmc trigger) lands in the requester\'s inbox', async function () {
      const h = await runFreshHandshake('study-rva', 'rev-app-a');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      // Bob (accepter) revokes via the CMC lifecycle event — the helper
      // flow (pryv.cmc.revokeAcceptance writes exactly this trigger).
      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: dataGrant.id, reason: { en: 'CN20 helper revoke' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      // Alice (requester) must observe the revocation in her inbox,
      // carrying the revoked access id.
      const inboxRevoke = await pollInboxRevokeFor(alice, bob.username, dataGrant.id);
      assert.equal(inboxRevoke.content.appCode, 'rev-app-a');

      // And bob's local data-grant must be gone (handleRevoke teardown).
      const t0 = Date.now();
      let stillThere = true;
      while (Date.now() - t0 < POLL_TIMEOUT_MS && stillThere) {
        const r = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token);
        stillThere = (r.body?.accesses || []).some((a) => a.id === dataGrant.id);
        if (stillThere) await sleep(POLL_INTERVAL_MS);
      }
      assert.equal(stillThere, false, 'bob\'s data-grant access must be deleted by the revoke');
    });

    it('[CN21] raw accesses.delete of the data-grant forwards consent/revoke-cmc to the requester', async function () {
      const h = await runFreshHandshake('study-rvb', 'rev-app-b');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      // Bob removes the relationship access from a generic
      // "connected apps"-style path: plain accesses.delete, personal token.
      const delRes = await coreRequest.delete(bob.accessesPath + '/' + dataGrant.id)
        .set('Authorization', bob.token);
      assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));
      assert.equal(delRes.body?.accessDeletion?.id, dataGrant.id);

      // The requester must observe the revocation exactly as if it had
      // been issued through the CMC helpers.
      const inboxRevoke = await pollInboxRevokeFor(alice, bob.username, dataGrant.id);
      assert.equal(inboxRevoke.content.appCode, 'rev-app-b');
    });

    it('[CN22] revoke after raw delete is idempotent: no duplicate inbox revoke, delete 404s', async function () {
      const h = await runFreshHandshake('study-rvc', 'rev-app-c');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      // Raw delete first (fires the post-delete forwarding).
      const delRes = await coreRequest.delete(bob.accessesPath + '/' + dataGrant.id)
        .set('Authorization', bob.token);
      assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));
      await pollInboxRevokeFor(alice, bob.username, dataGrant.id);

      // A helper revoke for the same (already-deleted) relationship must
      // not produce a second inbox revoke on alice's side — handleRevoke
      // finds no counterparty access and fails the trigger locally.
      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: dataGrant.id, reason: { en: 'CN22 duplicate revoke' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      // A second raw delete of the same access must 404.
      const delAgain = await coreRequest.delete(bob.accessesPath + '/' + dataGrant.id)
        .set('Authorization', bob.token);
      assert.strictEqual(delAgain.status, 404, JSON.stringify(delAgain.body));

      // Give the (fire-and-forget) pipelines time to run, then assert
      // alice still has exactly ONE revoke for this access id.
      await sleep(1500);
      const count = await countInboxRevokesFor(alice, dataGrant.id);
      assert.equal(count, 1, 'alice must see exactly one consent/revoke-cmc for ' + dataGrant.id);
    });
  });

  // Two concurrent relationships between the SAME pair under the SAME app.
  //
  // Every other describe here keeps its scenario hermetic by handshaking
  // once (or by using a per-test app-code), which is precisely why this gap
  // has never been exercised: the back-channel matcher and the outbound
  // chat/system/revoke selectors BOTH resolve a counterparty access by
  // (peer username, peer host, appCode) first-match, and appCode is derived
  // from the app scope — not from the per-request scope. So two
  // relationships with one peer under one app are indistinguishable to both
  // halves, and they agree with each other only because they are wrong in
  // the same direction.
  //
  // Concretely: the second handshake's back-channel overwrites the FIRST
  // grant's remote stream pointers with the second relationship's scope.
  // A send on the first relationship then resolves that same first grant
  // and delivers to the SECOND relationship's streams.
  //
  // Deliveries on the older relationship are therefore misrouted, and a
  // consent-revocation on it cannot reach the counterparty at all.
  //
  // Both halves now resolve through the shared selector in relationshipKey,
  // keyed on the per-request scope stream rather than on appCode.
  describe('[CMCHS-DUP] two relationships with one peer under one app', function () {
    let first, second;

    before(async function () {
      // Same appId (the default 'my-app') — only the per-request scope differs.
      first = await runFreshHandshake('study-dup-a');
      second = await runFreshHandshake('study-dup-b');
    });

    it('[CN26] the newer relationship delivers to its own streams', async function () {
      const text = 'newer relationship ' + Date.now();
      const res = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [second.bobChatStreamId],
          type: 'message/chat-cmc',
          content: { content: text },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));

      await pollStreamFor(
        alice.eventsPath, alice.token, second.aliceChatStreamId, 'message/chat-cmc',
        (e) => e.content?.content === text
      );
    });

    it('[CN27] the older relationship delivers to its own streams, not the newer one\'s', async function () {
      const text = 'older relationship ' + Date.now();
      const res = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [first.bobChatStreamId],
          type: 'message/chat-cmc',
          content: { content: text },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));

      // The message must land on the FIRST relationship's stream.
      await pollStreamFor(
        alice.eventsPath, alice.token, first.aliceChatStreamId, 'message/chat-cmc',
        (e) => e.content?.content === text
      );

      // ...and must NOT have been misrouted onto the second's.
      const onSecond = await coreRequest.get(alice.eventsPath)
        .set('Authorization', alice.token)
        .query({ streams: [second.aliceChatStreamId], types: ['message/chat-cmc'], limit: 100 });
      const leaked = (onSecond.body?.events || [])
        .some((e) => e.content?.content === text);
      assert.equal(leaked, false,
        'message sent on the older relationship must not surface on the newer one\'s stream');
    });

    it('[CN28] each relationship keeps its own back-channel pointers', async function () {
      const res = await coreRequest.get(bob.accessesPath)
        .set('Authorization', bob.token);
      const grants = (res.body?.accesses || []).filter((a) => {
        const cmc = a?.clientData?.cmc;
        return cmc?.role === 'counterparty' &&
               cmc?.counterparty?.username === alice.username;
      });
      const scopeOf = (g) => g?.clientData?.cmc?.counterparty?.remoteChatStreamId;
      const scopes = grants.map(scopeOf).filter((s) => typeof s === 'string');

      // Both scopes must be represented across the grants — if the second
      // handshake overwrote the first grant, one of them is simply absent.
      const hasFirst = scopes.some((s) => s.startsWith(first.triggerStreamId + ':'));
      const hasSecond = scopes.some((s) => s.startsWith(second.triggerStreamId + ':'));
      assert.ok(hasFirst,
        'a grant must still point at ' + first.triggerStreamId + '; scopes seen: ' + JSON.stringify(scopes));
      assert.ok(hasSecond,
        'a grant must point at ' + second.triggerStreamId + '; scopes seen: ' + JSON.stringify(scopes));
    });

    it('[PCSB2] the sealed peer endpoints of one relationship copied onto the other (same peer, same endpoint): a chat on the target calls no peer', async function () {
      const storageLayer = await require('storage').getStorageLayer();
      const res = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token);
      const grantOf = (scope) => (res.body?.accesses || []).find((a) => a?.clientData?.cmc?.role === 'counterparty' &&
        a.clientData.cmc.counterparty?.username === alice.username &&
        (a.clientData.cmc.counterparty?.remoteChatStreamId ?? '').startsWith(scope + ':'));
      const target = grantOf(first.triggerStreamId);
      const source = grantOf(second.triggerStreamId);
      assert.ok(target != null && source != null, 'premise: both grants found');
      // premise: both name the same peer endpoint (the case the clientData check alone cannot see)
      assert.strictEqual(target.clientData.cmc.counterparty.apiEndpoint, source.clientData.cmc.counterparty.apiEndpoint);
      const sourceToken = new URL(await storedPeerEndpointOf(bob, source.id)).username;
      assert.ok(sourceToken.length > 0, 'premise: the source holds a token-bearing endpoint');

      // Raw copy of the stored (sealed) value, as a write to the database would.
      let restore;
      if (storageLayer.engine === 'postgresql') {
        const db = require('storages').databasePG;
        const before = (await db.query('SELECT peer_endpoints FROM accesses WHERE user_id = $1 AND id = $2', [bob.id, target.id])).rows[0].peer_endpoints;
        await db.query('UPDATE accesses SET peer_endpoints = (SELECT peer_endpoints FROM accesses WHERE user_id = $1 AND id = $2) WHERE user_id = $1 AND id = $3',
          [bob.id, source.id, target.id]);
        restore = () => db.query('UPDATE accesses SET peer_endpoints = $1 WHERE user_id = $2 AND id = $3', [before, bob.id, target.id]);
      } else {
        const { UserBaseStorageDb } = require('storages/engines/sqlite/src/userBaseStorage/UserBaseStorageDb.ts');
        const udb = await UserBaseStorageDb.forUser(bob.id);
        const dataOf = (id) => JSON.parse(udb.db.prepare('SELECT data FROM accesses WHERE id = ?').get(id).data);
        const before = dataOf(target.id);
        udb.db.prepare('UPDATE accesses SET data = ? WHERE id = ?').run(JSON.stringify(Object.assign({}, before, { peerEndpointsEnc: dataOf(source.id).peerEndpointsEnc })), target.id);
        restore = async () => udb.db.prepare('UPDATE accesses SET data = ? WHERE id = ?').run(JSON.stringify(before), target.id);
      }
      const shim = globalThis.fetch;
      const called = [];
      globalThis.fetch = (url, opts) => {
        const h = opts?.headers;
        const headers = h == null ? '' : (typeof h.entries === 'function' ? JSON.stringify([...h.entries()]) : JSON.stringify(h));
        called.push(String(url?.url ?? url) + ' ' + headers);
        return shim(url, opts);
      };
      try {
        assert.strictEqual(await storedPeerEndpointOf(bob, target.id), undefined, 'the copied value does not open on the target');
        const chat = await coreRequest.post(bob.eventsPath).set('Authorization', bob.token)
          .send({ streamIds: [first.bobChatStreamId], type: 'message/chat-cmc', content: { content: 'pcsb2 ' + Date.now() } });
        assert.strictEqual(chat.status, 201, JSON.stringify(chat.body));
        let content;
        const t0 = Date.now();
        while (Date.now() - t0 < POLL_TIMEOUT_MS) {
          const r = await coreRequest.get(bob.eventsPath + '/' + chat.body.event.id).set('Authorization', bob.token);
          content = r.body?.event?.content;
          if (content?.status === 'completed' || content?.status === 'failed') break;
          await sleep(POLL_INTERVAL_MS);
        }
        assert.strictEqual(content?.status, 'failed', JSON.stringify(content));
        assert.strictEqual(content.failure?.reason, 'cmc-chat-no-remote-apiendpoint', JSON.stringify(content));
        assert.deepStrictEqual(called.filter((u) => u.includes(sourceToken)), [], 'no call with the copied endpoint');
      } finally {
        globalThis.fetch = shim;
        await restore();
      }
    });
  });

  // Withdraw-then-re-consent through a still-open shareable link.
  //
  // Who joined an open-link invite is the set of live relationship
  // accesses the requester holds for its capability, and a second accept
  // from a subject still in that set is refused
  // (`cmc-capability-already-accepted-by-you`). When that subject
  // withdraws, their relationship access goes, so a fresh consent through
  // the SAME link is accepted again — while every OTHER accepter stays
  // joined.
  describe('[CMCHS-RECONSENT] withdraw ends the join so the same link accepts again', function () {
    // Each case runs a full two-party open-link handshake plus a revoke round
    // trip (several chained fire-and-forget hops); under full-matrix CPU
    // contention these balloon, so the bound is generous (matches the oauth2
    // reconsent block). The bodies complete in ~1s isolated.
    this.timeout(120_000);

    async function capabilityAcceptedBy (owner, capabilityId) {
      return await liveAccepters(owner, capabilityId);
    }

    async function pollAcceptedBy (owner, capabilityId, username, shouldContain, label) {
      const t0 = Date.now();
      let names = [];
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const list = await capabilityAcceptedBy(owner, capabilityId);
        names = list.map((e) => e.username);
        if (names.includes(username) === shouldContain) return list;
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error((label || '') + ' timeout: joined contains(' + username +
        ')=' + shouldContain + '; saw ' + JSON.stringify(names));
    }

    async function postAccept (actor, capabilityUrl, tag) {
      const res = await coreRequest.post(actor.eventsPath)
        .set('Authorization', actor.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/accept-cmc',
          content: { capabilityUrl, accessName: 'cmc-grant-' + tag + '-' + Date.now() },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.event.id;
    }

    async function pollEventStatus (actor, eventId, statuses) {
      const t0 = Date.now();
      let last;
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const res = await coreRequest.get(actor.eventsPath + '/' + eventId)
          .set('Authorization', actor.token);
        last = res.body?.event?.content;
        if (statuses.includes(last?.status)) return res.body.event;
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error('event ' + eventId + ' never reached ' + JSON.stringify(statuses) +
        '; last status=' + JSON.stringify(last?.status));
    }

    it('[CN29] helper-driven revoke of an open-link accept lets the SAME link accept again', async function () {
      const h = await runFreshHandshake('reco-a', 'my-app', { mode: 'open-link' });
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      // First accept: bob holds a relationship through the capability.
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN29 pre-revoke');

      // Bob withdraws via the CMC helper trigger.
      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: dataGrant.id, reason: { en: 'CN29 withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      // The withdrawal ends bob's join (his relationship access is gone on
      // alice's side), so re-consent is no longer blocked.
      await pollAcceptedBy(alice, h.capabilityId, bob.username, false, 'CN29 post-revoke');

      // A fresh accept through the SAME capability URL now succeeds — proven
      // by bob joining again (a rejected accept mints no relationship).
      await postAccept(bob, h.capabilityUrl, 'reco-a-again');
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN29 re-accept');
    });

    it('[CN30] raw accesses.delete of the accept lets the SAME link accept again', async function () {
      const h = await runFreshHandshake('reco-b', 'my-app', { mode: 'open-link' });
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN30 pre-revoke');

      // Bob withdraws by removing the relationship access directly
      // (the delete-hook forwarding path; no CMC helper trigger).
      const delRes = await coreRequest.delete(bob.accessesPath + '/' + dataGrant.id)
        .set('Authorization', bob.token);
      assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));

      await pollAcceptedBy(alice, h.capabilityId, bob.username, false, 'CN30 post-revoke');
      await postAccept(bob, h.capabilityUrl, 'reco-b-again');
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN30 re-accept');
    });

    it('[CN31] one accepter\'s withdrawal leaves a co-accepter blocked; only the withdrawer re-accepts', async function () {
      const carol = await makeActor('carol-' + cuid().slice(-8));

      // Bob handshakes the open-link; carol accepts the SAME link.
      const h = await runFreshHandshake('reco-c', 'my-app', { mode: 'open-link' });
      const bobGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN31 bob accepted');

      await postAccept(carol, h.capabilityUrl, 'reco-c-carol');
      await pollAcceptedBy(alice, h.capabilityId, carol.username, true, 'CN31 carol accepted');

      // Bob withdraws (raw delete). Only bob must be cleared.
      const delRes = await coreRequest.delete(bob.accessesPath + '/' + bobGrant.id)
        .set('Authorization', bob.token);
      assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));
      await pollAcceptedBy(alice, h.capabilityId, bob.username, false, 'CN31 bob cleared');

      // Co-accepter stays joined.
      const stillCarol = await capabilityAcceptedBy(alice, h.capabilityId);
      assert.ok(stillCarol.some((e) => e.username === carol.username),
        'CN31: carol\'s relationship must survive bob\'s withdrawal; saw ' +
        JSON.stringify(stillCarol.map((e) => e.username)));

      // Carol's re-accept is STILL rejected — she never withdrew.
      const carolAgain = await postAccept(carol, h.capabilityUrl, 'reco-c-carol-again');
      const carolTrigger = await pollEventStatus(carol, carolAgain, ['failed', 'completed']);
      assert.equal(carolTrigger.content.status, 'failed',
        'CN31: carol\'s re-accept must be refused (she is still joined)');
      // The peer's typed CMC id rides in error.data.id; error.id is the
      // generic Pryv error class ('invalid-operation').
      const carolErr = carolTrigger.content.failure?.detail?.body?.error;
      assert.equal(carolErr?.data?.id, 'cmc-capability-already-accepted-by-you',
        'CN31: refusal must carry the already-accepted-by-you id; got ' +
        JSON.stringify(carolTrigger.content.failure));

      // Bob (who withdrew) can re-consent through the same link.
      await postAccept(bob, h.capabilityUrl, 'reco-c-bob-again');
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN31 bob re-accept');
    });

    it('[CN32] requester-local revoke of the back-channel ends the join for re-consent', async function () {
      const h = await runFreshHandshake('reco-d', 'my-app', { mode: 'open-link' });
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN32 pre-revoke');

      // Locate alice's OWN back-channel access for this relationship (carries
      // the capabilityId stamp), and tear it down locally with a raw delete —
      // the requester-side withdrawal path.
      let backChannel = null;
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS && backChannel == null) {
        const res = await coreRequest.get(alice.accessesPath).set('Authorization', alice.token);
        backChannel = (res.body?.accesses || []).find((a) => {
          const cmc = a?.clientData?.cmc;
          return cmc?.role === 'counterparty' && cmc?.capabilityId === h.capabilityId &&
                 cmc?.counterparty?.username === bob.username;
        }) || null;
        if (backChannel == null) await sleep(POLL_INTERVAL_MS);
      }
      assert.ok(backChannel != null,
        'CN32: alice\'s back-channel access (with capabilityId stamp) must exist');

      // Requester withdraws her own relationship via the CMC helper trigger
      // (consent/revoke-cmc targeting the back-channel access by id). This is
      // the requester-side teardown path that carries the capabilityId stamp,
      // so deleting it ends the accepter's join.
      const revRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [h.aliceCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: backChannel.id, reason: { en: 'CN32 requester withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      await pollAcceptedBy(alice, h.capabilityId, bob.username, false, 'CN32 post-revoke');

      // Bob re-consents through the same link.
      await postAccept(bob, h.capabilityUrl, 'reco-d-again');
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN32 re-accept');
    });

    it('[CN33] requester RAW accesses.delete of the back-channel ends the join locally', async function () {
      // CN32 exercises the requester-side teardown via the CMC helper trigger
      // (dispatch path). This drives the OTHER requester-side teardown: a raw
      // accesses.delete of the back-channel, which runs the accesses.delete
      // post-hook. Re-consent through the same link must be accepted once the
      // relationship access is gone. Exercises the real
      // production wiring the DH12/DH13 unit tests (fake mall) could not.
      const h = await runFreshHandshake('reco-e', 'my-app', { mode: 'open-link' });
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN33 pre-revoke');

      // Locate alice's OWN back-channel access for this relationship (carries the
      // capabilityId stamp).
      let backChannel = null;
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS && backChannel == null) {
        const res = await coreRequest.get(alice.accessesPath).set('Authorization', alice.token);
        backChannel = (res.body?.accesses || []).find((a) => {
          const cmc = a?.clientData?.cmc;
          return cmc?.role === 'counterparty' && cmc?.capabilityId === h.capabilityId &&
                 cmc?.counterparty?.username === bob.username;
        }) || null;
        if (backChannel == null) await sleep(POLL_INTERVAL_MS);
      }
      assert.ok(backChannel != null,
        'CN33: alice\'s back-channel access (with capabilityId stamp) must exist');

      // Raw delete (NOT the CMC helper) — drives the delete post-hook.
      const delRes = await coreRequest.delete(alice.accessesPath + '/' + backChannel.id)
        .set('Authorization', alice.token);
      assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));

      await pollAcceptedBy(alice, h.capabilityId, bob.username, false, 'CN33 post-revoke');

      // Bob re-consents through the same link (blocked while he was joined).
      await postAccept(bob, h.capabilityUrl, 'reco-e-again');
      await pollAcceptedBy(alice, h.capabilityId, bob.username, true, 'CN33 re-accept');
    });
  });

  describe('[CMCHS-EXP] capability expiry per mode', function () {
    this.timeout(120_000);

    const TWO_YEARS = 2 * 365 * 24 * 60 * 60;

    async function capabilityAccess (owner, capabilityId) {
      const res = await coreRequest.get(owner.accessesPath).set('Authorization', owner.token);
      return (res.body?.accesses || []).find((a) =>
        a?.clientData?.cmc?.kind === 'capability' &&
        a?.clientData?.cmc?.capabilityId === capabilityId);
    }

    async function postRequest (studyId, { mode, expiresAt }) {
      const triggerStreamId = ':_cmc:apps:my-app:' + studyId;
      await ensureStream(alice.streamsPath, alice.token, {
        id: triggerStreamId, parentId: ':_cmc:apps:my-app', name: studyId,
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [triggerStreamId],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            ...(mode != null ? { capability: { mode } } : {}),
            request: {
              title: { en: studyId },
              description: { en: 'expiry test' },
              consent: { en: 'I consent.' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
              expiresAt,
            },
            requesterMeta: { username: alice.username, appId: 'my-app' },
          },
        });
      return { res, triggerStreamId };
    }

    async function acceptAndWaitOutcome (actor, capabilityUrl, tag) {
      const res = await coreRequest.post(actor.eventsPath)
        .set('Authorization', actor.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/accept-cmc',
          content: { capabilityUrl, accessName: 'cmc-grant-' + tag + '-' + Date.now() },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const eventId = res.body.event.id;
      const t0 = Date.now();
      let content;
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const r = await coreRequest.get(actor.eventsPath + '/' + eventId).set('Authorization', actor.token);
        content = r.body?.event?.content;
        if (content?.status === 'completed' || content?.status === 'failed') return content;
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error('accept ' + eventId + ' never settled; last status=' + JSON.stringify(content?.status));
    }

    it('[CN47] an open-link invite with expiresAt null has no expiry and completes a handshake', async function () {
      const h = await runFreshHandshake('noexp-a', 'my-app', { mode: 'open-link', expiresAt: null });
      assert.strictEqual(h.capabilityExpiresAt, null);
      const acc = await capabilityAccess(alice, h.capabilityId);
      assert.ok(acc != null, 'capability access must be listed');
      assert.ok(acc.expires == null, 'capability access must carry no expiry: ' + JSON.stringify(acc.expires));
    });

    it('[CN48] a single-use invite with expiresAt null is refused and not persisted', async function () {
      const { res, triggerStreamId } = await postRequest('noexp-b', { expiresAt: null });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-capability-no-expiry-not-allowed');
      const list = await coreRequest.get(alice.eventsPath)
        .set('Authorization', alice.token)
        .query({ streams: [triggerStreamId], types: ['consent/request-cmc'] });
      assert.strictEqual((list.body?.events || []).length, 0);
    });

    it('[CN49] invalidation still ends an open-link invite that has no expiry', async function () {
      const h = await runFreshHandshake('noexp-c', 'my-app', { mode: 'open-link', expiresAt: null });
      const invRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/invalidate-link-cmc',
          content: { capabilityId: h.capabilityId },
        });
      assert.strictEqual(invRes.status, 201, JSON.stringify(invRes.body));
      const t0 = Date.now();
      let state;
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        state = (await capabilityAccess(alice, h.capabilityId))?.clientData?.cmc?.capability?.state;
        if (state === 'invalidated') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(state, 'invalidated');
      const outcome = await acceptAndWaitOutcome(bob, h.capabilityUrl, 'noexp-c-again');
      assert.strictEqual(outcome.status, 'failed', JSON.stringify(outcome));
      assert.strictEqual(outcome.failure?.reason, 'cmc-capability-invalidated', JSON.stringify(outcome));
    });

    it('[CN50] a numeric expiresAt two years ahead is accepted for open-link and refused for single-use', async function () {
      const expiresAt = Math.floor(Date.now() / 1000) + TWO_YEARS;
      const h = await runFreshHandshake('noexp-d', 'my-app', { mode: 'open-link', expiresAt });
      // The hook and the mint each read the clock once; a second boundary
      // between the two reads is the only way the stamp can differ (by 1).
      assert.ok(h.capabilityExpiresAt === expiresAt || h.capabilityExpiresAt === expiresAt + 1,
        'capabilityExpiresAt ' + h.capabilityExpiresAt + ' vs requested ' + expiresAt);

      const { res } = await postRequest('noexp-e', { expiresAt });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-capability-ttl-out-of-range');
      assert.strictEqual(res.body?.error?.data?.mode, 'single-use');
      assert.strictEqual(res.body?.error?.data?.maxTtlSeconds, 30 * 24 * 60 * 60);
    });

    it('[CN51] accepting through an unknown capability token fails with cmc-capability-invalid', async function () {
      const h = await runFreshHandshake('noexp-f', 'my-app', { mode: 'open-link' });
      const url = new URL(h.capabilityUrl);
      url.username = 'unknowntoken' + cuid().slice(-8);
      const outcome = await acceptAndWaitOutcome(bob, url.toString(), 'noexp-f-bad');
      assert.strictEqual(outcome.status, 'failed', JSON.stringify(outcome));
      assert.strictEqual(outcome.failure?.reason, 'cmc-capability-invalid', JSON.stringify(outcome));
    });
  });

  /**
   * [CMCHS-INVITE] the request trigger reports the invite's outcome.
   *
   * The requester's app watches its `consent/request-cmc` trigger; the core
   * writes each transition there (accepted / refused / revoked for single-use,
   * invalidated for open-link). Who joined an open-link invite is read from the
   * live relationship accesses, which nothing rewrites per accept.
   */
  describe('[CMCHS-INVITE] invite state on the request trigger', function () {
    this.timeout(180_000);

    async function pollTrigger (actor, eventId, predicate, label) {
      const t0 = Date.now();
      let last;
      while (Date.now() - t0 < POLL_TIMEOUT_MS * 3) {
        const res = await coreRequest.get(actor.eventsPath + '/' + eventId).set('Authorization', actor.token);
        last = res.body?.event;
        if (last != null && predicate(last.content || {})) return last;
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error(label + ': event ' + eventId + ' never matched; last content=' +
        JSON.stringify(last?.content));
    }

    async function postInvite (studyId, mode) {
      const triggerStreamId = ':_cmc:apps:my-app:' + studyId;
      await ensureStream(alice.streamsPath, alice.token, {
        id: triggerStreamId, parentId: ':_cmc:apps:my-app', name: studyId,
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [triggerStreamId],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            ...(mode != null ? { capability: { mode } } : {}),
            request: {
              title: { en: studyId },
              description: { en: 'invite state test' },
              consent: { en: 'I consent.' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
            },
            requesterMeta: { username: alice.username, appId: 'my-app' },
          },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return {
        triggerStreamId,
        requestEventId: res.body.event.id,
        capabilityUrl: res.body.event.content.capabilityUrl,
        capabilityId: res.body.event.content.capabilityId,
      };
    }

    async function postAnswer (actor, type, capabilityUrl, extra = {}) {
      const res = await coreRequest.post(actor.eventsPath)
        .set('Authorization', actor.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type,
          content: { capabilityUrl, ...extra },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.event.id;
    }

    async function capabilityAccessOf (owner, capabilityId) {
      const res = await coreRequest.get(owner.accessesPath).set('Authorization', owner.token);
      return (res.body?.accesses || []).find((a) =>
        a?.clientData?.cmc?.kind === 'capability' && a?.clientData?.cmc?.capabilityId === capabilityId);
    }

    const settled = (c) => c.status === 'completed' || c.status === 'failed';

    it('[CN52] a single-use accept marks the invite accepted, naming the accepter and the back-channel', async function () {
      const h = await runFreshHandshake('inv-a');
      const trigger = await pollTrigger(alice, h.requestEventId, (c) => c.status === 'accepted', 'CN52');
      assert.strictEqual(trigger.content.acceptedBy?.username, bob.username, JSON.stringify(trigger.content));
      assert.ok(typeof trigger.content.acceptedAt === 'number', JSON.stringify(trigger.content));
      const joined = await liveAccepters(alice, h.capabilityId);
      assert.strictEqual(joined.length, 1, JSON.stringify(joined));
      assert.strictEqual(trigger.content.backChannelAccessId, joined[0].accessId);
    });

    it('[CN53] a refusal reaches the requester and marks the invite refused; the subject may still accept', async function () {
      const inv = await postInvite('inv-b');
      const refuseId = await postAnswer(bob, 'consent/refuse-cmc', inv.capabilityUrl, { reason: { en: 'CN53 no' } });
      const refuse = await pollTrigger(bob, refuseId, settled, 'CN53 refuse trigger');
      assert.strictEqual(refuse.content.status, 'completed', JSON.stringify(refuse.content));
      const refused = await pollTrigger(alice, inv.requestEventId, (c) => c.status === 'refused', 'CN53 invite');
      assert.strictEqual(refused.content.refusedBy?.username, bob.username, JSON.stringify(refused.content));

      // A refusal does not consume a single-use link.
      const acceptId = await postAnswer(bob, 'consent/accept-cmc', inv.capabilityUrl,
        { accessName: 'cmc-grant-inv-b-' + Date.now() });
      const accept = await pollTrigger(bob, acceptId, settled, 'CN53 accept trigger');
      assert.strictEqual(accept.content.status, 'completed', JSON.stringify(accept.content));
      await pollTrigger(alice, inv.requestEventId, (c) => c.status === 'accepted', 'CN53 accepted after refusal');
    });

    it('[CN54] invalidating an open-link marks the invite invalidated and later accepts fail', async function () {
      const h = await runFreshHandshake('inv-c', 'my-app', { mode: 'open-link' });
      const invRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/invalidate-link-cmc',
          content: { capabilityId: h.capabilityId },
        });
      assert.strictEqual(invRes.status, 201, JSON.stringify(invRes.body));
      await pollTrigger(alice, h.requestEventId, (c) => c.status === 'invalidated', 'CN54');

      const carol = await makeActor('carol-' + cuid().slice(-8));
      const acceptId = await postAnswer(carol, 'consent/accept-cmc', h.capabilityUrl,
        { accessName: 'cmc-grant-inv-c-' + Date.now() });
      const accept = await pollTrigger(carol, acceptId, settled, 'CN54 late accept');
      assert.strictEqual(accept.content.failure?.reason, 'cmc-capability-invalidated', JSON.stringify(accept.content));
      const after = await pollTrigger(alice, h.requestEventId, () => true, 'CN54 after');
      assert.strictEqual(after.content.status, 'invalidated');
    });

    it('[CN100] the app that created a single-use invite withdraws it while open: the invite is marked invalidated and the later accept fails (issue 160)', async function () {
      // The app holds manage on its scope and on the inbox, as an app that
      // creates invites does; no personal token. The capability access is
      // created by the server, so the app can neither list nor delete it.
      const appId = 'wd-app-' + cuid().slice(-8).toLowerCase();
      const scope = ':_cmc:apps:' + appId;
      await ensureStream(alice.streamsPath, alice.token, { id: scope, parentId: ':_cmc:apps', name: appId });
      const appToken = cuid();
      const accRes = await coreRequest.post(alice.accessesPath).set('Authorization', alice.token)
        .send({ type: 'app', name: 'app-' + appId, token: appToken, permissions: [{ streamId: scope, level: 'manage' }, { streamId: ':_cmc:inbox', level: 'manage' }] });
      assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
      const app = { username: alice.username, token: appToken, eventsPath: alice.eventsPath, accessesPath: alice.accessesPath };
      const inv = await coreRequest.post(app.eventsPath).set('Authorization', appToken)
        .send({
          streamIds: [scope],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: {
              title: { en: 'CN56' },
              description: { en: 'misdirected invite' },
              consent: { en: 'I consent.' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
            },
            requesterMeta: { username: alice.username, appId },
          },
        });
      assert.strictEqual(inv.status, 201, JSON.stringify(inv.body));
      const { id: requestEventId, content: { capabilityUrl, capabilityId } } = inv.body.event;
      assert.ok(typeof capabilityUrl === 'string' && capabilityUrl.length > 0);
      const listed = await coreRequest.get(app.accessesPath).set('Authorization', appToken);
      assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
      assert.ok((listed.body.accesses || []).every((a) => a?.clientData?.cmc?.kind !== 'capability'), 'the app cannot see the capability access');

      const wd = await coreRequest.post(app.eventsPath).set('Authorization', appToken)
        .send({ streamIds: [scope], type: 'consent/invalidate-link-cmc', content: { capabilityId, reason: { en: 'sent to the wrong person' } } });
      assert.strictEqual(wd.status, 201, JSON.stringify(wd.body));
      const settledWd = await pollTrigger(app, wd.body.event.id, settled, 'CN56 withdrawal trigger');
      assert.strictEqual(settledWd.content.status, 'completed', JSON.stringify(settledWd.content));
      const invite = await pollTrigger(app, requestEventId, (c) => c.status === 'invalidated', 'CN56 invite');
      assert.ok(typeof invite.content.invalidatedAt === 'number', JSON.stringify(invite.content));
      assert.deepStrictEqual(invite.content.reason, { en: 'sent to the wrong person' });
      const cap = await capabilityAccessOf(alice, capabilityId);
      assert.strictEqual(cap?.clientData?.cmc?.capability?.mode, 'single-use');
      assert.strictEqual(cap?.clientData?.cmc?.capability?.state, 'invalidated');

      // The link is no longer acceptable: the patient's accept fails typed.
      const acceptId = await postAnswer(bob, 'consent/accept-cmc', capabilityUrl, { accessName: 'cmc-grant-cn56-' + Date.now() });
      const accept = await pollTrigger(bob, acceptId, settled, 'CN56 late accept');
      assert.strictEqual(accept.content.status, 'failed', JSON.stringify(accept.content));
      assert.strictEqual(accept.content.failure?.reason, 'cmc-capability-invalidated', JSON.stringify(accept.content));
      const after = await pollTrigger(app, requestEventId, () => true, 'CN56 after');
      assert.strictEqual(after.content.status, 'invalidated');
      assert.strictEqual((await liveAccepters(alice, capabilityId)).length, 0);
      // A refusal is not an accept: a refused invite can still be withdrawn.
      const inv2 = await postInvite('wd-refused');
      const refuseId = await postAnswer(bob, 'consent/refuse-cmc', inv2.capabilityUrl, { reason: { en: 'CN56 no' } });
      await pollTrigger(bob, refuseId, settled, 'CN56 refuse trigger');
      await pollTrigger(alice, inv2.requestEventId, (c) => c.status === 'refused', 'CN56 refused');
      const wd2 = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({ streamIds: [inv2.triggerStreamId], type: 'consent/invalidate-link-cmc', content: { capabilityId: inv2.capabilityId } });
      assert.strictEqual(wd2.status, 201, JSON.stringify(wd2.body));
      await pollTrigger(alice, inv2.requestEventId, (c) => c.status === 'invalidated', 'CN56 refused then invalidated');
    });

    it('[CN106] two accepts sent at once on one single-use link: one relationship, the other accept fails as consumed', async function () {
      const inv = await postInvite('two-accepts');
      const carol = await makeActor('carol-' + cuid().slice(-8));
      const stamp = Date.now();
      const [bobAcceptId, carolAcceptId] = await Promise.all([
        postAnswer(bob, 'consent/accept-cmc', inv.capabilityUrl, { accessName: 'cmc-grant-cn106-b-' + stamp }),
        postAnswer(carol, 'consent/accept-cmc', inv.capabilityUrl, { accessName: 'cmc-grant-cn106-c-' + stamp })
      ]);
      const outcomes = await Promise.all([
        pollTrigger(bob, bobAcceptId, settled, 'CN106 bob accept'),
        pollTrigger(carol, carolAcceptId, settled, 'CN106 carol accept')
      ]);
      const statuses = outcomes.map((t) => t.content.status).sort();
      assert.deepStrictEqual(statuses, ['completed', 'failed'], JSON.stringify(outcomes.map((t) => t.content)));
      const failed = outcomes.find((t) => t.content.status === 'failed');
      assert.strictEqual(failed.content.failure?.reason, 'cmc-capability-consumed', JSON.stringify(failed.content));
      // The requester's side of the relationship lands through its own
      // delivery, possibly a moment after the accepter's trigger settled.
      let accepters = [];
      for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
        accepters = await liveAccepters(alice, inv.capabilityId);
        if (accepters.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.strictEqual((await liveAccepters(alice, inv.capabilityId)).length, 1, 'one relationship: ' + JSON.stringify(accepters));
      const cap = await capabilityAccessOf(alice, inv.capabilityId);
      assert.strictEqual(cap?.clientData?.cmc?.capability?.state, 'consumed');
    });

    it('[CN101] withdrawing a consumed single-use invite is a no-op: the relationship stands, the invite stays accepted', async function () {
      const h = await runFreshHandshake('wd-consumed');
      await pollTrigger(alice, h.requestEventId, (c) => c.status === 'accepted', 'CN101 accepted');
      const wd = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({ streamIds: [h.triggerStreamId], type: 'consent/invalidate-link-cmc', content: { capabilityId: h.capabilityId } });
      assert.strictEqual(wd.status, 201, JSON.stringify(wd.body));
      const settledWd = await pollTrigger(alice, wd.body.event.id, settled, 'CN101 withdrawal trigger');
      assert.strictEqual(settledWd.content.status, 'completed', JSON.stringify(settledWd.content));
      const cap = await capabilityAccessOf(alice, h.capabilityId);
      assert.strictEqual(cap?.clientData?.cmc?.capability?.state, 'consumed');
      const invite = await pollTrigger(alice, h.requestEventId, () => true, 'CN101 invite');
      assert.strictEqual(invite.content.status, 'accepted', JSON.stringify(invite.content));
      assert.strictEqual((await liveAccepters(alice, h.capabilityId)).length, 1);
    });

    it('[CN102] a withdrawal that lands before the accept mints: the link flips invalidated, the accept is refused, no relationship is left (S1)', async function () {
      // Drive the two sides directly so the withdrawal wins the race: read the
      // offer, invalidate the (single-use) link, THEN deliver the accept. The
      // responses-stream write-hook admits the accept (state was read open on
      // the capability token path), and handleIncomingAccept must re-read the
      // state and refuse rather than open a relationship the requester closed.
      const h = await postInvite('s1-race');
      const wd = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({ streamIds: [h.triggerStreamId], type: 'consent/invalidate-link-cmc', content: { capabilityId: h.capabilityId } });
      assert.strictEqual(wd.status, 201, JSON.stringify(wd.body));
      await pollTrigger(alice, h.requestEventId, (c) => c.status === 'invalidated', 'CN102 invalidated');
      const acceptId = await postAnswer(bob, 'consent/accept-cmc', h.capabilityUrl, { accessName: 'cmc-grant-s1-' + Date.now() });
      const accept = await pollTrigger(bob, acceptId, settled, 'CN102 accept');
      assert.strictEqual(accept.content.status, 'failed', JSON.stringify(accept.content));
      assert.strictEqual(accept.content.failure?.reason, 'cmc-capability-invalidated', JSON.stringify(accept.content));
      // The invite stays invalidated and nobody joined.
      const after = await pollTrigger(alice, h.requestEventId, () => true, 'CN102 after');
      assert.strictEqual(after.content.status, 'invalidated');
      assert.strictEqual((await liveAccepters(alice, h.capabilityId)).length, 0);
    });

    it('[CN104] a refusal on a consumed or a withdrawn single-use link fails with the capability\'s typed id', async function () {
      // Consumed: bob accepted, then answers the same link with a refusal.
      const h = await runFreshHandshake('refuse-consumed');
      await pollTrigger(alice, h.requestEventId, (c) => c.status === 'accepted', 'CN104 accepted');
      const refuseId = await postAnswer(bob, 'consent/refuse-cmc', h.capabilityUrl, { reason: { en: 'CN104 late no' } });
      const refuse = await pollTrigger(bob, refuseId, settled, 'CN104 refuse on consumed');
      assert.strictEqual(refuse.content.status, 'failed', JSON.stringify(refuse.content));
      assert.strictEqual(refuse.content.failure?.reason, 'cmc-capability-consumed', JSON.stringify(refuse.content));
      assert.strictEqual(refuse.content.failure?.detail?.status, 400, JSON.stringify(refuse.content));
      const accepted = await pollTrigger(alice, h.requestEventId, () => true, 'CN104 still accepted');
      assert.strictEqual(accepted.content.status, 'accepted', JSON.stringify(accepted.content));

      // Invalidated: the requester withdrew the link before the refusal.
      const inv = await postInvite('refuse-invalidated');
      const wd = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({ streamIds: [inv.triggerStreamId], type: 'consent/invalidate-link-cmc', content: { capabilityId: inv.capabilityId } });
      assert.strictEqual(wd.status, 201, JSON.stringify(wd.body));
      await pollTrigger(alice, inv.requestEventId, (c) => c.status === 'invalidated', 'CN104 invalidated');
      const refuse2Id = await postAnswer(bob, 'consent/refuse-cmc', inv.capabilityUrl, { reason: { en: 'CN104 no' } });
      const refuse2 = await pollTrigger(bob, refuse2Id, settled, 'CN104 refuse on invalidated');
      assert.strictEqual(refuse2.content.status, 'failed', JSON.stringify(refuse2.content));
      assert.strictEqual(refuse2.content.failure?.reason, 'cmc-capability-invalidated', JSON.stringify(refuse2.content));
    });

    it('[CN103] the offer stays readable through a withdrawn link until it expires (S2)', async function () {
      // The capability access is kept with its permissions after withdrawal so
      // the accept gets the typed cmc-capability-invalidated; a side effect is
      // that the offer event is still readable through the capability URL. The
      // guide tells implementers to set a short expiresAt for sensitive invites.
      const h = await postInvite('s2-read');
      const wd = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({ streamIds: [h.triggerStreamId], type: 'consent/invalidate-link-cmc', content: { capabilityId: h.capabilityId } });
      assert.strictEqual(wd.status, 201, JSON.stringify(wd.body));
      await pollTrigger(alice, h.requestEventId, (c) => c.status === 'invalidated', 'CN103 invalidated');
      // Read exactly as `readOffer` does: the capability token has read on its
      // offer stream only, so a bare events.get returns the offer event (the
      // internal read guard drops an explicitly-named internal id, but the
      // token's own permission substitution for `*` keeps its offer readable).
      const u = new URL(h.capabilityUrl);
      const capToken = u.username;
      const offerRead = await coreRequest.get('/' + alice.username + '/events')
        .set('Authorization', capToken).query({ limit: 5 });
      assert.strictEqual(offerRead.status, 200, JSON.stringify(offerRead.body));
      assert.ok((offerRead.body.events || []).some((e) => e.type === 'consent/request-cmc'),
        'the offer event is still readable through the link: ' + JSON.stringify(offerRead.body.events?.map((e) => e.type)));
    });

    /** The single-use capability once its accept consumed it, with the link's token. */
    async function consumedLink (studyId) {
      const h = await runFreshHandshake(studyId);
      await pollTrigger(alice, h.requestEventId, (c) => c.status === 'accepted', studyId + ' accepted');
      let cap;
      for (const deadline = Date.now() + POLL_TIMEOUT_MS; Date.now() < deadline;) {
        cap = await capabilityAccessOf(alice, h.capabilityId);
        if (cap?.clientData?.cmc?.capability?.state === 'consumed') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(cap?.clientData?.cmc?.capability?.state, 'consumed', JSON.stringify(cap?.clientData));
      return { h, cap, capToken: new URL(h.capabilityUrl).username };
    }

    it('[CN111] a consumed single-use link still answers: access-info names it consumed, the offer reads, the stored token authenticates', async function () {
      const { h, cap, capToken } = await consumedLink('consumed-read');
      assert.strictEqual(cap.token, capToken, 'the capability access keeps the token of the link');
      const info = await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', capToken);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      assert.strictEqual(info.body.id, cap.id);
      assert.strictEqual(info.body.clientData?.cmc?.capability?.state, 'consumed', JSON.stringify(info.body.clientData));
      const offer = await coreRequest.get('/' + alice.username + '/events').set('Authorization', capToken)
        .query({ types: ['consent/request-cmc'], limit: 1 });
      assert.strictEqual(offer.status, 200, JSON.stringify(offer.body));
      assert.strictEqual(offer.body.events?.length, 1, JSON.stringify(offer.body.events));
      assert.strictEqual(offer.body.events[0].type, 'consent/request-cmc');
      assert.strictEqual(offer.body.events[0].content?.request?.title?.en, 'consumed-read');
      // the stored row, read through storage, still holds that token
      const storageLayer = await require('storage').getStorageLayer();
      const stored = await new Promise((resolve, reject) => storageLayer.accesses.findOne({ id: alice.id }, { token: capToken }, null,
        (err, res) => err != null ? reject(err) : resolve(res)));
      assert.strictEqual(stored?.id, cap.id);
      assert.strictEqual(stored.clientData?.cmc?.capabilityId, h.capabilityId);
    });

    it('[CN112] the reads a client makes to open a consumed link (a batch events.get, then access-info) return the offer and the consumed state', async function () {
      const { capToken } = await consumedLink('consumed-offer');
      const batch = await coreRequest.post('/' + alice.username + '/').set('Authorization', capToken)
        .send([{ method: 'events.get', params: { types: ['consent/request-cmc'], limit: 1 } }]);
      assert.strictEqual(batch.status, 200, JSON.stringify(batch.body));
      const [result] = batch.body.results || [];
      assert.ok(result?.error == null, JSON.stringify(result));
      assert.strictEqual(result.events?.length, 1, JSON.stringify(result));
      assert.strictEqual(result.events[0].content?.request?.title?.en, 'consumed-offer');
      const info = await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', capToken);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      const capabilityState = info.body?.clientData?.cmc?.capability?.state;
      assert.strictEqual(typeof capabilityState === 'string' ? capabilityState : null, 'consumed');
    });

    it('[CN55] withdrawing a single-use relationship marks the invite revoked, from either side', async function () {
      // The accepter withdraws.
      const a = await runFreshHandshake('inv-d');
      await pollTrigger(alice, a.requestEventId, (c) => c.status === 'accepted', 'CN55 a accepted');
      const bobGrant = await pollCounterpartyAccessForScope(bob, alice.username, a.triggerStreamId);
      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [a.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: bobGrant.id, reason: { en: 'CN55 withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));
      const revoked = await pollTrigger(alice, a.requestEventId, (c) => c.status === 'revoked', 'CN55 a revoked');
      assert.ok(typeof revoked.content.revokedAt === 'number', JSON.stringify(revoked.content));

      // The requester deletes her own back-channel.
      const b = await runFreshHandshake('inv-e');
      await pollTrigger(alice, b.requestEventId, (c) => c.status === 'accepted', 'CN55 b accepted');
      const [joined] = await liveAccepters(alice, b.capabilityId);
      const delRes = await coreRequest.delete(alice.accessesPath + '/' + joined.accessId)
        .set('Authorization', alice.token);
      assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));
      await pollTrigger(alice, b.requestEventId, (c) => c.status === 'revoked', 'CN55 b revoked');
    });

    it('[CN56] concurrent accepts on one open-link all join, and the capability access is never rewritten', async function () {
      const inv = await postInvite('inv-f', 'open-link');
      // The post-create hook stamps requestEventId on the capability access;
      // take the baseline once that write has landed.
      let baseline;
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        baseline = await capabilityAccessOf(alice, inv.capabilityId);
        if (baseline?.clientData?.cmc?.requestEventId === inv.requestEventId) break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(baseline?.clientData?.cmc?.requestEventId, inv.requestEventId);

      const actors = [];
      for (let i = 0; i < 5; i++) actors.push(await makeActor('joiner' + i + '-' + cuid().slice(-8)));
      const triggerIds = await Promise.all(actors.map((actor, i) =>
        postAnswer(actor, 'consent/accept-cmc', inv.capabilityUrl, { accessName: 'cmc-grant-inv-f-' + i })));
      for (let i = 0; i < actors.length; i++) {
        const t = await pollTrigger(actors[i], triggerIds[i], settled, 'CN56 accept ' + i);
        assert.strictEqual(t.content.status, 'completed', JSON.stringify(t.content));
      }

      const t1 = Date.now();
      let names = [];
      while (Date.now() - t1 < POLL_TIMEOUT_MS * 3) {
        names = (await liveAccepters(alice, inv.capabilityId)).map((e) => e.username);
        if (names.length >= actors.length) break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.deepStrictEqual(names.sort(), actors.map((a) => a.username).sort());

      const after = await capabilityAccessOf(alice, inv.capabilityId);
      assert.strictEqual(after.modified, baseline.modified, 'the capability access must not be rewritten per accept');
      assert.strictEqual(after.clientData.cmc.capability.acceptedBy, undefined);
      const trigger = await pollTrigger(alice, inv.requestEventId, () => true, 'CN56 trigger');
      assert.ok(['pending', 'delivered'].includes(trigger.content.status), JSON.stringify(trigger.content));
    });

    it('[CN57] two concurrent accepts by the same subject leave exactly one relationship', async function () {
      const inv = await postInvite('inv-g', 'open-link');
      const dave = await makeActor('dave-' + cuid().slice(-8));
      const ids = await Promise.all([0, 1].map((i) =>
        postAnswer(dave, 'consent/accept-cmc', inv.capabilityUrl, { accessName: 'cmc-grant-inv-g-' + i })));
      for (const id of ids) {
        const t = await pollTrigger(dave, id, settled, 'CN57 accept');
        if (t.content.status === 'failed') {
          assert.strictEqual(t.content.failure?.detail?.body?.error?.data?.id,
            'cmc-capability-already-accepted-by-you', JSON.stringify(t.content));
        }
      }
      // Let a late back-channel settle before counting.
      let joined = [];
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        joined = (await liveAccepters(alice, inv.capabilityId)).filter((e) => e.username === dave.username);
        if (joined.length >= 1) break;
        await sleep(POLL_INTERVAL_MS);
      }
      await sleep(1000);
      joined = (await liveAccepters(alice, inv.capabilityId)).filter((e) => e.username === dave.username);
      assert.strictEqual(joined.length, 1, JSON.stringify(joined));
    });
  });

  /**
   * [CMCHS-TEARDOWN] a received revocation destroys the access it arrived
   * through.
   *
   * Each side deletes the access the PEER holds against its own account: the
   * withdrawing side does its half locally, and the receiving side does the
   * other half when the revoke lands. Before that second half existed, the
   * withdrawing side kept a live token on the peer's data after both sides
   * considered the relationship over.
   *
   * Destructive by nature (every case tears a relationship down), so this
   * describe runs last and each case builds its own fresh handshake.
   */
  describe('[CMCHS-TEARDOWN] a received revoke deletes the access it arrived through', function () {
    // The requester's back-channel access for ONE relationship, identified by
    // the channel permissions it holds (scope-keyed, so it works in every
    // capability mode and with several relationships per peer).
    async function backChannelFor (actor, triggerStreamId) {
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const res = await coreRequest.get(actor.accessesPath).set('Authorization', actor.token);
        const hit = (res.body?.accesses || []).find((a) => {
          if (a?.clientData?.cmc?.role !== 'counterparty') return false;
          return (a.permissions || []).some((p) =>
            typeof p?.streamId === 'string' && p.streamId.startsWith(triggerStreamId + ':'));
        });
        if (hit != null) return hit;
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error('no counterparty access found under ' + triggerStreamId);
    }

    // The token the REQUESTER received for the peer's data, taken from the
    // accept mirror that names this relationship's back-channel access.
    async function requesterGrantToken (h) {
      const bc = await backChannelFor(alice, h.triggerStreamId);
      const mirror = await pollInboxFor(
        alice.eventsPath, alice.token, 'consent/accept-cmc',
        (e) => e.content?.backChannelAccessId === bc.id
      );
      const apiEndpoint = mirror.content?.grantedAccess?.apiEndpoint;
      assert.ok(typeof apiEndpoint === 'string' && apiEndpoint.length > 0,
        'accept mirror must carry grantedAccess.apiEndpoint: ' + JSON.stringify(mirror.content));
      return { token: tokenOf(apiEndpoint), backChannel: bc };
    }

    function tokenOf (apiEndpoint) {
      return apiEndpoint.replace(/^https?:\/\//, '').split('@')[0];
    }

    // Is `token` still a live access on `owner`'s account? access-info answers
    // that without depending on any stream existing.
    async function tokenLivesOn (owner, token) {
      const res = await coreRequest.get('/' + owner.username + '/access-info')
        .set('Authorization', token);
      return res.status === 200;
    }

    async function pollTokenDead (owner, token, label) {
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        if (!await tokenLivesOn(owner, token)) return;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.fail(label + ': the token still authenticates on ' + owner.username +
        ' after the revoke was delivered');
    }

    async function accessExists (owner, accessId) {
      const res = await coreRequest.get(owner.accessesPath).set('Authorization', owner.token);
      return (res.body?.accesses || []).some((a) => a.id === accessId);
    }

    async function countInboxRevokes (actor) {
      const res = await coreRequest.get(actor.eventsPath)
        .set('Authorization', actor.token)
        .query({ streams: [':_cmc:inbox'], types: ['consent/revoke-cmc'], limit: 50 });
      return (res.body?.events || []).length;
    }

    // Local copies of the re-consent describe's helpers: that one's postAccept
    // hardcodes the `my-app` scope, and these cases each run under their own
    // app code.
    async function pollAcceptedByLocal (owner, capabilityId, username, shouldContain, label) {
      const t0 = Date.now();
      let names = [];
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        names = (await liveAccepters(owner, capabilityId)).map((e) => e.username);
        if (names.includes(username) === shouldContain) return;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.fail(label + ' timeout: joined contains(' + username + ')=' +
        shouldContain + '; saw ' + JSON.stringify(names));
    }

    async function postAcceptUnder (actor, appId, capabilityUrl, tag) {
      const res = await coreRequest.post(actor.eventsPath)
        .set('Authorization', actor.token)
        .send({
          streamIds: [':_cmc:apps:' + appId],
          type: 'consent/accept-cmc',
          content: { capabilityUrl, accessName: 'cmc-grant-' + tag + '-' + Date.now() },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.event.id;
    }

    it('[CN34] requester withdraws: her own token on the accepter dies with the relationship', async function () {
      const h = await runFreshHandshake('td-a', 'td-app-a', { mode: 'open-link' });
      const { token: grantToken, backChannel } = await requesterGrantToken(h);

      // Premise: the grant works before the revoke. Without this the test
      // could pass on a token that never worked at all.
      assert.equal(await tokenLivesOn(bob, grantToken), true,
        'CN34 premise: the requester grant must authenticate before the revoke');
      // Resolve the grant's id NOW: after the teardown there is nothing left to
      // look it up by, and an id resolved then would be undefined, making the
      // "is it gone" assertion vacuously true.
      const grantOnBob = (await coreRequest.get(bob.accessesPath)
        .set('Authorization', bob.token)).body?.accesses?.find((a) => a.token === grantToken);
      assert.ok(grantOnBob?.id, 'CN34 premise: the grant must be listed on the accepter account');
      const revokesOnAliceBefore = await countInboxRevokes(alice);

      const revRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [h.aliceCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: backChannel.id, reason: { en: 'CN34 requester withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      // The accepter observes the withdrawal ...
      await pollInboxFor(bob.eventsPath, bob.token, 'consent/revoke-cmc',
        (e) => e.content?.from?.username === alice.username);
      // ... and acts on it: the requester's token is dead and the access gone.
      await pollTokenDead(bob, grantToken, 'CN34');

      assert.equal(await accessExists(bob, grantOnBob.id), false,
        'CN34: the grant must be gone from the accepter account');

      // Loop-safety: the receiving side enforces locally and POSTs nothing,
      // so no revoke bounces back to the withdrawing side.
      assert.equal(await countInboxRevokes(alice), revokesOnAliceBefore,
        'CN34: the teardown must not deliver anything back to the requester');
    });

    it('[CN35] accepter withdraws: the requester-side back-channel access dies too', async function () {
      const h = await runFreshHandshake('td-b', 'td-app-b', { mode: 'open-link' });
      const bc = await backChannelFor(alice, h.triggerStreamId);
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      // The token the ACCEPTER holds on the requester account. Read it where
      // the plugin itself reads it, off the stored data-grant access (its
      // server-only peer endpoints): it arrived in a back-channel event, but
      // that event's stored copy is scrubbed of its token once the delivery
      // completes (`:_cmc:inbox` is app-readable and in every export), so the
      // event is not a source of a usable token. `pollCounterpartyAccessForScope`
      // above already waited for the back-channel to land on this access.
      const bcEndpoint = await storedPeerEndpointOf(bob, dataGrant.id);
      assert.strictEqual(typeof bcEndpoint, 'string',
        'CN35 premise: the data-grant access must carry the back-channel endpoint: ' +
        JSON.stringify(dataGrant?.clientData));
      const bcToken = tokenOf(bcEndpoint);
      assert.equal(await tokenLivesOn(alice, bcToken), true,
        'CN35 premise: the accepter back-channel token must authenticate before the revoke');
      // Assert bob IS recorded before asserting he is cleared: without this the
      // post-revoke poll passes instantly if the accept never recorded him.
      await pollAcceptedByLocal(alice, h.capabilityId, bob.username, true, 'CN35 pre-revoke');

      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: dataGrant.id, reason: { en: 'CN35 accepter withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      await pollInboxFor(alice.eventsPath, alice.token, 'consent/revoke-cmc',
        (e) => e.content?.from?.username === bob.username);
      await pollTokenDead(alice, bcToken, 'CN35');
      assert.equal(await accessExists(alice, bc.id), false,
        'CN35: the back-channel access must be gone from the requester account');

      // The bookkeeping half still runs, and re-consent through the same link
      // still works even though the back-channel access was deleted.
      await pollAcceptedByLocal(alice, h.capabilityId, bob.username, false, 'CN35 post-revoke');
      await postAcceptUnder(bob, 'td-app-b', h.capabilityUrl, 'td-b-again');
      await pollAcceptedByLocal(alice, h.capabilityId, bob.username, true, 'CN35 re-accept');
    });

    it('[CN36] raw accesses.delete by the requester tears the accepter side down as well', async function () {
      const h = await runFreshHandshake('td-c', 'td-app-c', { mode: 'open-link' });
      const { token: grantToken, backChannel } = await requesterGrantToken(h);
      assert.equal(await tokenLivesOn(bob, grantToken), true, 'CN36 premise');

      // The generic "connected apps" path: a plain delete, not the CMC helper.
      const delRes = await coreRequest.delete(alice.accessesPath + '/' + backChannel.id)
        .set('Authorization', alice.token);
      assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));

      await pollInboxFor(bob.eventsPath, bob.token, 'consent/revoke-cmc',
        (e) => e.content?.from?.username === alice.username);
      await pollTokenDead(bob, grantToken, 'CN36');
    });

    it('[CN37] revoking one relationship leaves a second one with the same peer untouched', async function () {
      // Two relationships, one app code, one peer: the isolation the
      // scope-keying work established must survive the teardown too.
      const h1 = await runFreshHandshake('td-d1', 'td-app-d', { mode: 'open-link' });
      const h2 = await runFreshHandshake('td-d2', 'td-app-d', { mode: 'open-link' });
      const r1 = await requesterGrantToken(h1);
      const r2 = await requesterGrantToken(h2);
      assert.notEqual(r1.token, r2.token, 'CN37 premise: two distinct grants');
      assert.equal(await tokenLivesOn(bob, r1.token), true, 'CN37 premise r1');
      assert.equal(await tokenLivesOn(bob, r2.token), true, 'CN37 premise r2');

      const revRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [h1.aliceCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: r1.backChannel.id, reason: { en: 'CN37 withdraw one' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      await pollTokenDead(bob, r1.token, 'CN37');
      assert.equal(await tokenLivesOn(bob, r2.token), true,
        'CN37: the untouched relationship must keep its grant');
    });

    it('[CN38] the requester\'s arrival is enriched with ids her app already holds', async function () {
      // Direction: the accepter withdraws, the requester receives. Her app knows
      // the relationship by the accept mirror it stored, so the arrival is
      // joined to that by the back-channel access id and the invite event id.
      const h = await runFreshHandshake('td-e', 'td-app-e', { mode: 'open-link' });
      const bc = await backChannelFor(alice, h.triggerStreamId);
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: dataGrant.id, reason: { en: 'CN38 accepter withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      // Poll until the enrichment lands: it runs after the teardown, so the
      // arrival is observable before it is enriched.
      const arrival = await pollInboxFor(
        alice.eventsPath, alice.token, 'consent/revoke-cmc',
        // Scope the match: the inbox accumulates arrivals from the earlier
        // cases in this describe, all of them also from bob and also enriched.
        (e) => e.content?.from?.username === bob.username &&
               e.content?.scopeStreamId === h.triggerStreamId &&
               e.content?.backChannelAccessId != null
      );
      assert.equal(arrival.content.backChannelAccessId, bc.id,
        'CN38: the arrival must name the requester-side access, not the sender\'s');
      assert.equal(arrival.content.inviteEventId, h.requestEventId,
        'CN38: the arrival must name the invite the relationship descends from');
      assert.equal(arrival.content.scopeStreamId, h.triggerStreamId);
      assert.deepEqual(arrival.content.revokedAccessIds, [bc.id]);
      // The sender's own id is still there, unchanged, as the schema requires.
      assert.equal(arrival.content.accessId, dataGrant.id);
    });

    it('[CN39] the accepter\'s arrival is enriched with his own grant and trigger ids', async function () {
      const h = await runFreshHandshake('td-f', 'td-app-f', { mode: 'open-link' });
      const { backChannel } = await requesterGrantToken(h);
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      const revRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [h.aliceCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: backChannel.id, reason: { en: 'CN39 requester withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      const arrival = await pollInboxFor(
        bob.eventsPath, bob.token, 'consent/revoke-cmc',
        (e) => e.content?.from?.username === alice.username &&
               e.content?.scopeStreamId === h.triggerStreamId &&
               e.content?.dataGrantAccessId != null
      );
      assert.equal(arrival.content.dataGrantAccessId, dataGrant.id,
        'CN39: the arrival must name the accepter-side grant');
      assert.equal(arrival.content.scopeStreamId, h.triggerStreamId);
      assert.deepEqual(arrival.content.revokedAccessIds, [dataGrant.id]);
      // The trigger ids must equal what bob's own grant was stamped with, which
      // is what his app matched the relationship by in the first place.
      const grantCmc = dataGrant.clientData?.cmc || {};
      assert.equal(arrival.content.offerEventId, grantCmc.offerEventId,
        'CN39: offerEventId must match the accepter\'s own grant');
      assert.equal(arrival.content.acceptEventId, grantCmc.acceptEventId,
        'CN39: acceptEventId must match the accepter\'s own grant');
    });

    // streams.delete trashes first, then deletes: two calls.
    async function deleteStreamTwice (actor, streamId, query = { mergeEventsWithParent: false }) {
      const path = actor.streamsPath + '/' + encodeURIComponent(streamId);
      const trash = await coreRequest.delete(path).set('Authorization', actor.token).query(query);
      if (trash.status !== 200) return trash;
      return await coreRequest.delete(path).set('Authorization', actor.token).query(query);
    }

    async function streamExists (actor, streamId) {
      const res = await coreRequest.get(actor.streamsPath)
        .set('Authorization', actor.token).query({ state: 'all' });
      const walk = (list) => (list || []).some((s) => s.id === streamId || walk(s.children));
      return walk(res.body?.streams);
    }

    async function pollAccessGone (owner, accessId, label) {
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        if (!await accessExists(owner, accessId)) return;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.fail(label + ': access ' + accessId + ' still on ' + owner.username);
    }

    async function postChat (actor, streamId, text) {
      const res = await coreRequest.post(actor.eventsPath)
        .set('Authorization', actor.token)
        .send({ streamIds: [streamId], type: 'message/chat-cmc', content: { content: text } });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }

    async function assertEventGone (actor, type, predicate, label) {
      const res = await coreRequest.get(actor.eventsPath)
        .set('Authorization', actor.token).query({ types: [type], state: 'all', limit: 1000 });
      assert.strictEqual(res.status, 200, label + ': ' + JSON.stringify(res.body));
      assert.equal((res.body.events || []).some(predicate), false, label + ': the event must be gone');
    }

    function assertUndeletable (res, label) {
      assert.strictEqual(res.status, 400, label + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-reserved-stream-undeletable', label);
    }

    it('[CN109] accepter withdraws: both sides may then delete their chat stream with its messages, not before', async function () {
      const h = await runFreshHandshake('cd-a', 'cd-app-a', { mode: 'open-link' });
      const bc = await backChannelFor(alice, h.triggerStreamId);
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      await postChat(alice, h.aliceChatStreamId, 'CN109 message');
      await pollStreamFor(bob.eventsPath, bob.token, h.bobChatStreamId, 'message/chat-cmc',
        (e) => e.content?.content === 'CN109 message');

      // A live relationship keeps its chat stream.
      assertUndeletable(await deleteStreamTwice(alice, h.aliceChatStreamId), 'CN109 live (requester)');
      assertUndeletable(await deleteStreamTwice(bob, h.bobChatStreamId), 'CN109 live (accepter)');

      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: dataGrant.id, reason: { en: 'CN109 accepter withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));
      await pollAccessGone(bob, dataGrant.id, 'CN109 accepter');
      await pollAccessGone(alice, bc.id, 'CN109 requester');

      // Merging would move the messages into the plugin's chats parent.
      assertUndeletable(await deleteStreamTwice(alice, h.aliceChatStreamId, { mergeEventsWithParent: true }),
        'CN109 merge refused');

      for (const [actor, streamId, side] of [[alice, h.aliceChatStreamId, 'requester'], [bob, h.bobChatStreamId, 'accepter']]) {
        const res = await deleteStreamTwice(actor, streamId);
        assert.strictEqual(res.status, 200, 'CN109 ' + side + ': ' + JSON.stringify(res.body));
        assert.equal(await streamExists(actor, streamId), false, 'CN109 ' + side + ': the chat stream must be gone');
        await assertEventGone(actor, 'message/chat-cmc', (e) => e.content?.content === 'CN109 message', 'CN109 ' + side + ' message');
      }
      // The plugin's own regions stay protected.
      assertUndeletable(await deleteStreamTwice(alice, h.triggerStreamId + ':chats'), 'CN109 chats parent');
    });

    it('[CN107] requester withdraws: both sides may then delete their chat stream', async function () {
      const h = await runFreshHandshake('cd-b', 'cd-app-b', { mode: 'open-link' });
      const bc = await backChannelFor(alice, h.triggerStreamId);
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      await postChat(bob, h.bobChatStreamId, 'CN107 message');
      await pollStreamFor(alice.eventsPath, alice.token, h.aliceChatStreamId, 'message/chat-cmc',
        (e) => e.content?.content === 'CN107 message');

      const revRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [h.aliceCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: bc.id, reason: { en: 'CN107 requester withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));
      await pollAccessGone(alice, bc.id, 'CN107 requester');
      await pollAccessGone(bob, dataGrant.id, 'CN107 accepter');

      for (const [actor, streamId, side] of [[bob, h.bobChatStreamId, 'accepter'], [alice, h.aliceChatStreamId, 'requester']]) {
        const res = await deleteStreamTwice(actor, streamId);
        assert.strictEqual(res.status, 200, 'CN107 ' + side + ': ' + JSON.stringify(res.body));
        assert.equal(await streamExists(actor, streamId), false, 'CN107 ' + side + ': the chat stream must be gone');
        await assertEventGone(actor, 'message/chat-cmc', (e) => e.content?.content === 'CN107 message', 'CN107 ' + side + ' message');
      }

      // The collector stream goes the same way, with the revoke record posted on it.
      await pollStreamFor(alice.eventsPath, alice.token, h.aliceCollectorStreamId, 'consent/revoke-cmc',
        (e) => e.content?.reason?.en === 'CN107 requester withdraw');
      const res = await deleteStreamTwice(alice, h.aliceCollectorStreamId);
      assert.strictEqual(res.status, 200, 'CN107 collector: ' + JSON.stringify(res.body));
      assert.equal(await streamExists(alice, h.aliceCollectorStreamId), false, 'CN107: the collector stream must be gone');
      await assertEventGone(alice, 'consent/revoke-cmc', (e) => e.content?.reason?.en === 'CN107 requester withdraw', 'CN107 revoke record');
    });

    async function findStream (actor, streamId) {
      const res = await coreRequest.get(actor.streamsPath)
        .set('Authorization', actor.token).query({ state: 'all' });
      const walk = (list) => {
        for (const s of list || []) {
          if (s.id === streamId) return s;
          const hit = walk(s.children);
          if (hit != null) return hit;
        }
        return null;
      };
      return walk(res.body?.streams);
    }

    async function pollUntrashed (actor, streamId, label) {
      const t0 = Date.now();
      let stream = null;
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        stream = await findStream(actor, streamId);
        if (stream != null && stream.trashed !== true) return;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.fail(label + ': ' + streamId + ' still trashed: ' + JSON.stringify(stream));
    }

    it('[CN108] a chat stream trashed after the revoke is taken back when the same peer accepts again', async function () {
      const h = await runFreshHandshake('cd-c', 'cd-app-c', { mode: 'open-link' });
      const bc = await backChannelFor(alice, h.triggerStreamId);
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: dataGrant.id, reason: { en: 'CN108 accepter withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));
      await pollAccessGone(bob, dataGrant.id, 'CN108 accepter');
      await pollAccessGone(alice, bc.id, 'CN108 requester');

      // The first streams.delete call only trashes; the owner stops there.
      for (const [actor, streamId, side] of [[alice, h.aliceChatStreamId, 'requester'], [bob, h.bobChatStreamId, 'accepter']]) {
        const res = await coreRequest.delete(actor.streamsPath + '/' + encodeURIComponent(streamId))
          .set('Authorization', actor.token).query({ mergeEventsWithParent: false });
        assert.strictEqual(res.status, 200, 'CN108 trash ' + side + ': ' + JSON.stringify(res.body));
        assert.strictEqual((await findStream(actor, streamId))?.trashed, true, 'CN108 premise: ' + side + ' chat stream trashed');
      }

      await postAcceptUnder(bob, 'cd-app-c', h.capabilityUrl, 'cd-c-again');
      await pollAcceptedByLocal(alice, h.capabilityId, bob.username, true, 'CN108 re-accept');
      await pollUntrashed(bob, h.bobChatStreamId, 'CN108 accepter');
      await pollUntrashed(alice, h.aliceChatStreamId, 'CN108 requester');
      await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);

      // Messages flow again, both ways.
      await postChat(alice, h.aliceChatStreamId, 'CN108 to bob');
      await pollStreamFor(bob.eventsPath, bob.token, h.bobChatStreamId, 'message/chat-cmc',
        (e) => e.content?.content === 'CN108 to bob');
      await postChat(bob, h.bobChatStreamId, 'CN108 to alice');
      await pollStreamFor(alice.eventsPath, alice.token, h.aliceChatStreamId, 'message/chat-cmc',
        (e) => e.content?.content === 'CN108 to alice');
    });
  });

  describe('[CMCHS-WD] the withdrawal is recorded on the accepter\'s own accept event', function () {
    const { integrity } = require('business');

    // The accepter's grant for one relationship, with the LOCAL accept event
    // id it was minted from.
    async function grantWithAccept (h) {
      const grant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const acceptEventId = grant.clientData?.cmc?.acceptEventId;
      assert.ok(typeof acceptEventId === 'string', 'premise: the grant names its accept event: ' + JSON.stringify(grant.clientData));
      const before = await readEvent(bob, acceptEventId);
      assert.strictEqual(before.type, 'consent/accept-cmc');
      assert.strictEqual(before.content.withdrawal, undefined, 'premise: the accept event reads as given');
      return { grant, acceptEventId };
    }

    async function readEvent (actor, eventId) {
      const res = await coreRequest.get(actor.eventsPath + '/' + eventId).set('Authorization', actor.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body.event;
    }

    async function pollWithdrawal (actor, eventId, label) {
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const event = await readEvent(actor, eventId);
        if (event.content?.withdrawal != null) return event;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.fail(label + ': the accept event never received a withdrawal');
    }

    // The stored integrity of the stamped event must match a recomputation,
    // i.e. the server-side write went through the integrity-setting path.
    function assertIntegrity (event, label) {
      if (!integrity.events.isActive) return;
      assert.ok(typeof event.integrity === 'string', label + ': the event carries an integrity');
      assert.strictEqual(integrity.events.compute(event).integrity, event.integrity,
        label + ': the integrity must match the stamped content');
    }

    it('[CN58] the accepter\'s raw accesses.delete marks the accept event; the client cannot remove or change the mark', async function () {
      const h = await runFreshHandshake('wd-a', 'wd-app-a');
      const { grant, acceptEventId } = await grantWithAccept(h);
      // the handshake has settled: from here, capture bob's notifications (other
      // suites install their own test notifier, so install one for this test,
      // still forwarding to the shared helper's list)
      await sleep(500);
      const { pubsub } = require('messages');
      const forward = (args) => { if (Array.isArray(global.testMsgs)) global.testMsgs.push(args); };
      const seen = [];
      pubsub.setTestNotifier({ emit: (...args) => { seen.push(args); forward(args); } });
      const eventsChangedForBob = () => seen.filter((m) => m[0] === 'test-events-changed' && m[1] === bob.username).length;
      let stamped;
      try {
        const delRes = await coreRequest.delete(bob.accessesPath + '/' + grant.id).set('Authorization', bob.token);
        assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));
        stamped = await pollWithdrawal(bob, acceptEventId, 'CN58');
        // the stamp lands after the delete answered: socket clients are told
        await sleep(100);
        assert.ok(eventsChangedForBob() >= 1, 'CN58: an eventsChanged notification must follow the stamp');
      } finally {
        // Not a true restore (pubsub exposes no getter for the notifier in
        // place): leave the plain forwarder to the shared list, which is what
        // the shared helper installs; suites that need their own install it.
        pubsub.setTestNotifier({ emit: (...args) => forward(args) });
      }
      const { withdrawal } = stamped.content;
      assert.deepStrictEqual(Object.keys(withdrawal).sort(), ['accessId', 'at', 'by']);
      assert.strictEqual(withdrawal.by, 'accesses.delete');
      assert.strictEqual(withdrawal.accessId, grant.id);
      assert.strictEqual(typeof withdrawal.at, 'number');
      assertIntegrity(stamped, 'CN58');

      // the requester is told as before
      await pollInboxFor(alice.eventsPath, alice.token, 'consent/revoke-cmc',
        (e) => e.content?.from?.username === bob.username && e.content?.accessId === grant.id);

      // a client update can neither erase nor rewrite the server-owned mark
      const { withdrawal: _w, ...withoutMark } = stamped.content;
      for (const content of [withoutMark, { ...withoutMark, withdrawal: { at: 1, by: 'forged', accessId: 'x' } }]) {
        const upd = await coreRequest.put(bob.eventsPath + '/' + acceptEventId)
          .set('Authorization', bob.token)
          .send({ content });
        assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
        assert.deepStrictEqual(upd.body.event.content.withdrawal, withdrawal);
      }
      const after = await readEvent(bob, acceptEventId);
      assert.deepStrictEqual(after.content.withdrawal, withdrawal);
      assertIntegrity(after, 'CN58 after the client update');
    });

    it('[CN61] a withdrawal stamped while a client update of the accept is in flight is kept', async function () {
      const h = await runFreshHandshake('wd-r', 'wd-app-r');
      const { grant, acceptEventId } = await grantWithAccept(h);
      await sleep(500); // let the handshake's own stamps settle
      const { getMall } = require('mall');
      const timestamp = require('unix-timestamp');
      const mall = await getMall();
      const before = await readEvent(bob, acceptEventId);
      assert.strictEqual(before.content.withdrawal, undefined);
      const withdrawal = { at: timestamp.now(), by: 'accesses.delete', accessId: grant.id };
      // The request's read of the accept is followed by the stamp, written
      // through the mall as the real writer does: the client's PUT is built
      // from a copy without it.
      const original = mall.events.getOne;
      let stamped = false;
      mall.events.getOne = async function (userId, id) {
        const event = await original.call(this, userId, id);
        if (id === acceptEventId && !stamped) {
          stamped = true;
          await mall.events.update(userId, { ...event, content: { ...event.content, withdrawal }, modified: withdrawal.at });
        }
        return event;
      };
      let upd;
      try {
        upd = await coreRequest.put(bob.eventsPath + '/' + acceptEventId)
          .set('Authorization', bob.token)
          .send({ content: { ...before.content, note: 'edited' } });
      } finally {
        mall.events.getOne = original;
      }
      assert.ok(stamped, 'CN61: the stamp must have been injected');
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
      assert.strictEqual(upd.body.event.content.note, 'edited');
      assert.deepStrictEqual(upd.body.event.content.withdrawal, withdrawal);
      const after = await readEvent(bob, acceptEventId);
      assert.deepStrictEqual(after.content.withdrawal, withdrawal);
      assert.strictEqual(after.content.note, 'edited');
      assertIntegrity(after, 'CN61');
    });

    // The reverse of CN61: a client update lands between the withdrawal
    // stamp's read of the accept and its write. The stamp's read (the hook's
    // `getOne` of the accept) is followed, once, by `edit(read copy)` written
    // through the mall as a client update would be.
    async function deleteGrantWithEditAfterStampRead (h, edit) {
      const { grant, acceptEventId } = await grantWithAccept(h);
      await sleep(500); // let the handshake's own stamps settle
      const { getMall } = require('mall');
      const timestamp = require('unix-timestamp');
      const mall = await getMall();
      const original = mall.events.getOne;
      let edited = false;
      let markEdited;
      const editDone = new Promise((resolve) => { markEdited = resolve; });
      mall.events.getOne = async function (userId, id) {
        const event = await original.call(this, userId, id);
        if (id === acceptEventId && !edited) {
          edited = true;
          await mall.events.update(userId, { ...edit(structuredClone(event)), modified: timestamp.now() });
          markEdited();
        }
        return event;
      };
      let stamped;
      try {
        const delRes = await coreRequest.delete(bob.accessesPath + '/' + grant.id).set('Authorization', bob.token);
        assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));
        // No read of the accept from this test until the edit is in: the first
        // read after the delete is then the withdrawal writer's own.
        await Promise.race([editDone, sleep(POLL_TIMEOUT_MS)]);
        assert.ok(edited, 'the withdrawal writer must have read the accept');
        stamped = await pollWithdrawal(bob, acceptEventId, 'withdrawal after an edit');
      } finally {
        mall.events.getOne = original;
      }
      assert.ok(edited, 'the edit must have been injected after the stamp\'s read');
      return { grant, acceptEventId, stamped };
    }

    it('[CN80] a client update landed between the withdrawal stamp\'s read and its write is kept', async function () {
      const h = await runFreshHandshake('wd-s', 'wd-app-s');
      const { grant, acceptEventId, stamped } = await deleteGrantWithEditAfterStampRead(h,
        (e) => ({ ...e, content: { ...e.content, note: 'edited' } }));
      assert.strictEqual(stamped.content.withdrawal.by, 'accesses.delete');
      assert.strictEqual(stamped.content.withdrawal.accessId, grant.id);
      assert.strictEqual(stamped.content.note, 'edited', 'CN80: the client update survives the stamp');
      assertIntegrity(stamped, 'CN80');
      const after = await readEvent(bob, acceptEventId);
      assert.deepStrictEqual(after.content, stamped.content);
    });

    it('[CN81] a withdrawal another writer recorded between the stamp\'s read and its write is kept as written', async function () {
      const h = await runFreshHandshake('wd-t', 'wd-app-t');
      const first = { at: 1700000000, by: 'revoke-cmc', accessId: 'first-writer' };
      const { acceptEventId } = await deleteGrantWithEditAfterStampRead(h,
        (e) => ({ ...e, content: { ...e.content, withdrawal: first } }));
      // The injected withdrawal is what the poll saw first; give the stamp,
      // which runs after the delete answered, time to write if it were to.
      await sleep(1000);
      const after = await readEvent(bob, acceptEventId);
      assert.deepStrictEqual(after.content.withdrawal, first, 'CN81: the first withdrawal is not overwritten');
      assertIntegrity(after, 'CN81');
    });

    it('[CN59] the accepter\'s consent/revoke-cmc marks the accept event with the trigger id', async function () {
      const h = await runFreshHandshake('wd-b', 'wd-app-b');
      const { grant, acceptEventId } = await grantWithAccept(h);

      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: grant.id, reason: { en: 'CN59 accepter withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      const stamped = await pollWithdrawal(bob, acceptEventId, 'CN59');
      assert.strictEqual(stamped.content.withdrawal.by, 'revoke-cmc');
      assert.strictEqual(stamped.content.withdrawal.accessId, grant.id);
      assert.strictEqual(stamped.content.withdrawal.revokeEventId, revRes.body.event.id);
      assertIntegrity(stamped, 'CN59');
    });

    it('[CN60] the requester\'s withdrawal marks the accepter\'s accept event with the arrival id', async function () {
      const h = await runFreshHandshake('wd-c', 'wd-app-c');
      const { grant, acceptEventId } = await grantWithAccept(h);
      // the requester's back-channel for this relationship: the counterparty
      // access holding channel permissions under its scope
      const accesses = (await coreRequest.get(alice.accessesPath).set('Authorization', alice.token)).body?.accesses || [];
      const backChannel = accesses.find((a) => a?.clientData?.cmc?.role === 'counterparty' &&
        (a.permissions || []).some((p) => typeof p?.streamId === 'string' && p.streamId.startsWith(h.triggerStreamId + ':')));
      assert.ok(backChannel != null, 'premise: the requester holds a back-channel for the relationship');

      const revRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [h.aliceCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: backChannel.id, reason: { en: 'CN60 requester withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      const arrival = await pollInboxFor(bob.eventsPath, bob.token, 'consent/revoke-cmc',
        (e) => e.content?.from?.username === alice.username && e.content?.dataGrantAccessId === grant.id);
      const stamped = await pollWithdrawal(bob, acceptEventId, 'CN60');
      assert.strictEqual(stamped.content.withdrawal.by, 'peer-revoke');
      assert.strictEqual(stamped.content.withdrawal.accessId, grant.id);
      assert.strictEqual(stamped.content.withdrawal.revokeEventId, arrival.id);
      assertIntegrity(stamped, 'CN60');
    });
  });

  describe('[SWST] events the server writes carry the tracking properties', function () {
    const { getMall } = require('mall');
    const validation = require('./helpers').validation;
    const eventsMethodsSchema = require('../src/schema/eventsMethods.ts');
    let h, tBefore;

    before(async function () {
      tBefore = Date.now() / 1000;
      h = await runFreshHandshake('study-stamp', 'stamp-app');
    });

    function assertSystemStamped (event, label) {
      assert.strictEqual(typeof event.created, 'number', label + ': created');
      assert.strictEqual(typeof event.modified, 'number', label + ': modified');
      assert.ok(event.created >= tBefore && event.modified >= event.created, label + ': written during the test');
      assert.strictEqual(event.createdBy, 'system', label + ': createdBy');
      assert.strictEqual(event.modifiedBy, 'system', label + ': modifiedBy');
      validation.checkSchema({ events: [event] }, eventsMethodsSchema.get.result);
    }

    async function idsModifiedSince (actor, query, since) {
      const res = await coreRequest.get(actor.eventsPath).set('Authorization', actor.token)
        .query({ ...query, modifiedSince: since, limit: 100 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body.events.map((e) => e.id);
    }

    it('[SWS1] the requester\'s inbox copy of an accept: system as author; modifiedSince returns it once', async function () {
      const mirror = await pollInboxFor(alice.eventsPath, alice.token, 'consent/accept-cmc',
        (e) => e.content?.inviteEventId === h.requestEventId);
      assertSystemStamped(mirror, 'inbox copy');
      const query = { streams: [':_cmc:inbox'], types: ['consent/accept-cmc'] };
      assert.ok((await idsModifiedSince(alice, query, tBefore)).includes(mirror.id), 'returned by a sync from before the accept');
      assert.ok(!(await idsModifiedSince(alice, query, mirror.modified)).includes(mirror.id), 'not returned again by the next sync');
    });

    it('[SWS2] the local scope-update record of a raw accesses.update: system as author; modifiedSince returns it', async function () {
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      await ensureStream(bob.streamsPath, bob.token, { id: 'stampextra', name: 'Stamp Extra' });
      const tUpdate = Date.now() / 1000;
      const updRes = await coreRequest.put(bob.accessesPath + '/' + dataGrant.id)
        .set('Authorization', bob.token)
        .send({ permissions: (dataGrant.permissions || []).concat([{ streamId: 'stampextra', level: 'read' }]) });
      assert.strictEqual(updRes.status, 200, JSON.stringify(updRes.body));
      // The local record is written before the peer is told: once the peer
      // has it, the record exists.
      await pollStreamFor(alice.eventsPath, alice.token, h.aliceCollectorStreamId, 'consent/scope-update-cmc',
        (e) => e.content?.source === 'post-hook' && (e.content?.newPermissions || []).some((p) => p.streamId === 'stampextra'));
      // Where the hook writes it: the relationship's own collectors stream for this peer.
      const recordStreamId = h.bobCollectorStreamId;
      const mall = await getMall();
      const records = (await mall.events.get(bob.username, { types: ['consent/scope-update-cmc'], streams: [{ any: [recordStreamId] }] }))
        .filter((e) => e.content?.source === 'post-hook' && (e.content?.newPermissions || []).some((p) => p.streamId === 'stampextra'));
      assert.strictEqual(records.length, 1, 'one local record: ' + JSON.stringify(records));
      const record = records[0];
      assertSystemStamped(record, 'scope-update record');
      const since = await mall.events.get(bob.username, { types: ['consent/scope-update-cmc'], streams: [{ any: [recordStreamId] }], modifiedSince: tUpdate });
      assert.ok(since.some((e) => e.id === record.id), 'returned by a sync from before the update');
    });
  });

  describe('[CMCHS-NOCHAT] a relationship offered without chat gets no chat channel', function () {
    const APP = 'nochat-app';
    let h, aliceSlug, bobSlug;
    const NO_CHAT = { chat: false, systemMessaging: true, reach: false };

    // The relationship access an actor holds for this relationship.
    async function relationshipAccess (actor, scope) {
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const res = await coreRequest.get(actor.accessesPath).set('Authorization', actor.token);
        const hit = (res.body?.accesses || []).find((a) =>
          a?.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.scopeStreamId === scope);
        if (hit != null) return hit;
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error('no relationship access under ' + scope + ' for ' + actor.username);
    }

    async function streamIdsUnder (actor, parentId) {
      const res = await coreRequest.get(actor.streamsPath).set('Authorization', actor.token).query({ parentId });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const ids = [];
      const walk = (list) => { for (const s of list || []) { ids.push(s.id); walk(s.children); } };
      walk(res.body.streams);
      return ids;
    }

    before(async function () {
      // The offer turns chat off; the accept tries to turn it on.
      h = await runFreshHandshake('study-nochat', APP, { features: { chat: false }, acceptFeatures: { chat: true, systemMessaging: true } });
      aliceSlug = C.slug.counterpartySlug({ username: alice.username, host: 'x.pryv.me' });
      bobSlug = C.slug.counterpartySlug({ username: bob.username, host: 'x.pryv.me' });
    });

    it('[CN70] both sides record the resolved features: the accept trigger and the requester\'s inbox mirror', async function () {
      const t0 = Date.now();
      let trigger;
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        trigger = (await coreRequest.get(bob.eventsPath + '/' + h.acceptEventId).set('Authorization', bob.token)).body.event;
        if (trigger?.content?.status === 'completed') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(trigger?.content?.status, 'completed', JSON.stringify(trigger?.content));
      assert.deepStrictEqual(trigger.content.features, NO_CHAT);

      const backChannel = await relationshipAccess(alice, h.triggerStreamId);
      const mirror = await pollInboxFor(alice.eventsPath, alice.token, 'consent/accept-cmc',
        (e) => e.content?.backChannelAccessId === backChannel.id);
      assert.deepStrictEqual(mirror.content.features, NO_CHAT);
    });

    it('[CN62] no per-peer chat stream on either side; the chats parent and the collectors leaf exist', async function () {
      for (const [actor, peerSlug] of [[bob, aliceSlug], [alice, bobSlug]]) {
        const ids = await streamIdsUnder(actor, h.triggerStreamId);
        assert.ok(ids.includes(h.triggerStreamId + ':chats'), actor.username + ': chats parent: ' + JSON.stringify(ids));
        assert.ok(!ids.includes(h.triggerStreamId + ':chats:' + peerSlug), actor.username + ': no chat leaf: ' + JSON.stringify(ids));
        assert.ok(ids.includes(h.triggerStreamId + ':collectors:' + peerSlug), actor.username + ': collectors leaf: ' + JSON.stringify(ids));
        // a query on the chats parent stays valid
        const q = await coreRequest.get(actor.eventsPath).set('Authorization', actor.token)
          .query({ streams: [h.triggerStreamId + ':chats'] });
        assert.strictEqual(q.status, 200, JSON.stringify(q.body));
      }
    });

    it('[CN63] neither relationship access holds a chat permission; both record chat false', async function () {
      for (const [actor, peerSlug] of [[bob, aliceSlug], [alice, bobSlug]]) {
        const acc = await relationshipAccess(actor, h.triggerStreamId);
        assert.deepStrictEqual((acc.permissions || []).filter((p) => /:chats/.test(p.streamId)), [], actor.username);
        assert.ok(acc.permissions.some((p) => p.streamId === h.triggerStreamId + ':collectors:' + peerSlug), actor.username);
        assert.deepStrictEqual(acc.clientData.cmc.features, NO_CHAT, actor.username);
      }
      const backChannel = await relationshipAccess(alice, h.triggerStreamId);
      assert.strictEqual(backChannel.clientData.cmc.counterparty.remoteChatStreamId, null);
    });

    it('[CN64] system alerts still travel both ways', async function () {
      for (const [from, to, fromStream, toStream] of [
        [alice, bob, h.aliceCollectorStreamId, h.bobCollectorStreamId],
        [bob, alice, h.bobCollectorStreamId, h.aliceCollectorStreamId],
      ]) {
        const code = 'nochat-alert-' + from.username + '-' + Date.now();
        const res = await coreRequest.post(from.eventsPath).set('Authorization', from.token).send({
          streamIds: [fromStream],
          type: 'notification/alert-cmc',
          content: { code, level: 'info', title: { en: 'CN64' }, body: { en: 'no-chat relationship' } },
        });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        await pollStreamFor(to.eventsPath, to.token, toStream, 'notification/alert-cmc', (e) => e.content?.code === code);
      }
    });

    it('[CN66] an app writing a chat on the no-chat relationship is refused: the chat stream does not exist', async function () {
      const res = await coreRequest.post(bob.eventsPath).set('Authorization', bob.token).send({
        streamIds: [h.bobChatStreamId],
        type: 'message/chat-cmc',
        content: { content: 'should not exist' },
      });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'unknown-referenced-resource', JSON.stringify(res.body));
    });

    it('[CN65] a relationship provisioned with chat whose features say no chat: a counterparty\'s direct chat write gets 403 cmc-chat-disabled', async function () {
      // The shape of a relationship accepted before chat-less relationships
      // were provisioned without a chat channel: the chat stream and the chat
      // permission exist, the recorded features say no chat.
      const legacy = await runFreshHandshake('study-legacy-nochat', 'legacy-nochat-app');
      const backChannel = await relationshipAccess(alice, legacy.triggerStreamId);
      assert.ok(backChannel.permissions.some((p) => p.streamId === legacy.aliceChatStreamId), 'premise: the chat permission exists');
      // written while the relationship still allowed chat, updated below
      const earlier = {};
      for (const [key, type, content] of [['chat', 'message/chat-cmc', { content: 'earlier' }], ['note', 'note/txt', 'a note']]) {
        const res = await coreRequest.post(alice.eventsPath).set('Authorization', backChannel.token).send({
          streamIds: [legacy.aliceChatStreamId], type, content,
        });
        assert.strictEqual(res.status, 201, key + ': ' + JSON.stringify(res.body));
        earlier[key] = res.body.event.id;
      }
      const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
      const { getUsersRepository } = require('business/src/users/index.ts');
      const mall = await buildMallForCmc();
      const aliceUserId = await (await getUsersRepository()).getUserIdForUsername(alice.username);
      await mall.accesses.update(aliceUserId, {
        id: backChannel.id,
        update: { clientData: { cmc: { ...backChannel.clientData.cmc, features: NO_CHAT } } },
      });

      const chat = await coreRequest.post(alice.eventsPath).set('Authorization', backChannel.token).send({
        streamIds: [legacy.aliceChatStreamId],
        type: 'message/chat-cmc',
        content: { content: 'direct write' },
      });
      assert.strictEqual(chat.status, 403, JSON.stringify(chat.body));
      assert.strictEqual(chat.body.error.id, 'forbidden');
      assert.strictEqual(chat.body.error.data?.id, 'cmc-chat-disabled', JSON.stringify(chat.body));

      // the update path: editing an existing chat, or retyping another event to a chat
      for (const [id, update] of [
        [earlier.chat, { content: { content: 'edited' } }],
        [earlier.note, { type: 'message/chat-cmc', content: { content: 'retyped' } }],
      ]) {
        const res = await coreRequest.put(alice.eventsPath + '/' + id).set('Authorization', backChannel.token).send(update);
        assert.strictEqual(res.status, 403, JSON.stringify(res.body));
        assert.strictEqual(res.body.error.data?.id, 'cmc-chat-disabled', JSON.stringify(res.body));
      }
      const note = await coreRequest.put(alice.eventsPath + '/' + earlier.note).set('Authorization', backChannel.token)
        .send({ content: 'an edited note' });
      assert.strictEqual(note.status, 200, JSON.stringify(note.body));

      const alert = await coreRequest.post(alice.eventsPath).set('Authorization', backChannel.token).send({
        streamIds: [legacy.aliceCollectorStreamId],
        type: 'notification/alert-cmc',
        content: { code: 'legacy-alert', level: 'info', title: { en: 'CN65' }, body: { en: 'still allowed' } },
      });
      assert.strictEqual(alert.status, 201, JSON.stringify(alert.body));
    });

    async function inboxAcceptsFrom (actor, username, since) {
      const res = await coreRequest.get(actor.eventsPath).set('Authorization', actor.token)
        .query({ streams: [':_cmc:inbox'], types: ['consent/accept-cmc', 'consent/refuse-cmc'], fromTime: since - 1, sortAscending: true });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return (res.body.events || []).filter((e) => e.content?.from?.username === username && e.created >= since);
    }

    it('[CN68] an accept the peer posts on the inbox with its back-channel token is refused and changes nothing', async function () {
      const backChannel = await relationshipAccess(alice, h.triggerStreamId);
      const since = Date.now() / 1000;
      const forged = await coreRequest.post(alice.eventsPath).set('Authorization', backChannel.token).send({
        streamIds: [':_cmc:inbox'],
        type: 'consent/accept-cmc',
        content: {
          grantedAccess: { apiEndpoint: backChannel.clientData.cmc.counterparty.apiEndpoint },
          requesterOriginStreamId: h.triggerStreamId,
          features: { chat: true, systemMessaging: true },
        },
      });
      assert.strictEqual(forged.status, 400, JSON.stringify(forged.body));
      assert.strictEqual(forged.body.error.id, 'invalid-operation');
      // A relationship access writes no accept in any flow: refused by the
      // mint gate, before the inbox's own type rule.
      assert.strictEqual(forged.body.error.data.id, 'cmc-accept-requires-personal-token');
      assert.deepStrictEqual(await inboxAcceptsFrom(alice, bob.username, since), []);
      const after = await relationshipAccess(alice, h.triggerStreamId);
      assert.strictEqual(after.id, backChannel.id);
      assert.deepStrictEqual((after.permissions || []).filter((p) => /:chats/.test(p.streamId)), []);
      assert.deepStrictEqual(after.clientData.cmc.features, NO_CHAT);
      const ids = await streamIdsUnder(alice, h.triggerStreamId);
      assert.ok(!ids.includes(h.triggerStreamId + ':chats:' + bobSlug), JSON.stringify(ids));
    });

    it('[CN73] an accept the peer posts on the inbox naming another scope provisions nothing there', async function () {
      const backChannel = await relationshipAccess(alice, h.triggerStreamId);
      const appRoot = ':_cmc:apps:forged-' + cuid().slice(-6);
      const forgedScope = appRoot + ':forged';
      await ensureStream(alice.streamsPath, alice.token, { id: appRoot, parentId: ':_cmc:apps', name: appRoot.slice(11) });
      await ensureStream(alice.streamsPath, alice.token, { id: forgedScope, parentId: appRoot, name: 'forged' });
      const forged = await coreRequest.post(alice.eventsPath).set('Authorization', backChannel.token).send({
        streamIds: [':_cmc:inbox'],
        type: 'consent/accept-cmc',
        content: {
          grantedAccess: { apiEndpoint: backChannel.clientData.cmc.counterparty.apiEndpoint },
          requesterOriginStreamId: forgedScope,
        },
      });
      assert.strictEqual(forged.status, 400, JSON.stringify(forged.body));
      assert.strictEqual(forged.body.error.data.id, 'cmc-accept-requires-personal-token');
      await sleep(300); // nothing is dispatched; give a wrong path the time to show
      assert.deepStrictEqual(await streamIdsUnder(alice, forgedScope), []);
      const accesses = await coreRequest.get(alice.accessesPath).set('Authorization', alice.token);
      assert.strictEqual(accesses.status, 200, JSON.stringify(accesses.body));
      assert.deepStrictEqual(accesses.body.accesses.filter((a) => a.clientData?.cmc?.scopeStreamId === forgedScope), []);
    });

    it('[CN74] a refuse the peer posts on the inbox is refused too', async function () {
      const backChannel = await relationshipAccess(alice, h.triggerStreamId);
      const since = Date.now() / 1000;
      const forged = await coreRequest.post(alice.eventsPath).set('Authorization', backChannel.token).send({
        streamIds: [':_cmc:inbox'],
        type: 'consent/refuse-cmc',
        content: { capabilityUrl: 'https://placeholder@example.com/', requesterOriginStreamId: h.triggerStreamId },
      });
      assert.strictEqual(forged.status, 400, JSON.stringify(forged.body));
      assert.strictEqual(forged.body.error.data.id, 'cmc-event-type-not-allowed');
      assert.deepStrictEqual(await inboxAcceptsFrom(alice, bob.username, since), []);
    });
  });

  describe('[CMCHS-SELF] an account opening its own invite', function () {
    it('[CN67] the requester approving its own open link is refused: the accept fails, no relationship is provisioned', async function () {
      const appId = 'self-accept-app';
      const appRoot = ':_cmc:apps:' + appId;
      const scope = appRoot + ':study-self';
      await ensureStream(alice.streamsPath, alice.token, { id: appRoot, parentId: ':_cmc:apps', name: appId });
      await ensureStream(alice.streamsPath, alice.token, { id: scope, parentId: appRoot, name: 'study-self' });
      const offer = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({
        streamIds: [scope],
        type: 'consent/request-cmc',
        content: {
          to: null,
          capabilityRequested: true,
          capability: { mode: 'open-link' },
          request: {
            title: { en: 'study-self' },
            description: { en: 'self accept' },
            consent: { en: 'I consent.' },
            permissions: [{ streamId: 'fertility', level: 'read' }],
          },
          requesterMeta: { username: alice.username, appId },
        },
      });
      assert.strictEqual(offer.status, 201, JSON.stringify(offer.body));
      const accept = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({
        streamIds: [appRoot],
        type: 'consent/accept-cmc',
        content: { capabilityUrl: offer.body.event.content.capabilityUrl, accessName: 'self-accept-' + Date.now() },
      });
      assert.strictEqual(accept.status, 201, JSON.stringify(accept.body));

      let trigger;
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        trigger = (await coreRequest.get(alice.eventsPath + '/' + accept.body.event.id).set('Authorization', alice.token)).body.event;
        if (trigger?.content?.status === 'failed' || trigger?.content?.status === 'completed') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(trigger?.content?.status, 'failed', JSON.stringify(trigger?.content));
      assert.strictEqual(trigger.content.failure?.reason, 'cmc-self-accept-forbidden', JSON.stringify(trigger.content));

      const accesses = (await coreRequest.get(alice.accessesPath).set('Authorization', alice.token)).body.accesses;
      assert.deepStrictEqual(
        accesses.filter((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.scopeStreamId === scope).map((a) => a.id),
        []
      );
    });

    it('[CN69] a self-relationship made before the refusal: deleting its access records the withdrawal on its accept', async function () {
      // The shape a self-accept left: ONE relationship access (the data grant
      // reused as the back-channel), capabilityId key, no acceptEventId, its
      // own token as the peer endpoint; the accept names it as its data grant.
      const appId = 'self-legacy-app';
      const appRoot = ':_cmc:apps:' + appId;
      const scope = appRoot + ':study-legacy';
      await ensureStream(alice.streamsPath, alice.token, { id: appRoot, parentId: ':_cmc:apps', name: appId });
      await ensureStream(alice.streamsPath, alice.token, { id: scope, parentId: appRoot, name: 'study-legacy' });
      const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
      const { getUsersRepository } = require('business/src/users/index.ts');
      const mall = await buildMallForCmc();
      const aliceUserId = await (await getUsersRepository()).getUserIdForUsername(alice.username);
      const cmc = {
        role: 'counterparty',
        appCode: appId,
        scopeStreamId: scope,
        capabilityId: 'cap-legacy-self',
        counterparty: { username: alice.username, host: 'x.pryv.me' },
      };
      const access = await mall.accesses.create(aliceUserId, {
        name: 'legacy-self-' + Date.now(),
        type: 'shared',
        permissions: [{ streamId: scope, level: 'read' }],
        clientData: { cmc },
      });
      const selfEndpoint = 'https://' + access.token + '@' + alice.username + '.x.pryv.me/';
      await mall.accesses.update(aliceUserId, {
        id: access.id,
        update: { clientData: { cmc: { ...cmc, counterparty: { ...cmc.counterparty, apiEndpoint: selfEndpoint }, backChannelApiEndpoint: selfEndpoint } } },
      });
      const accept = await mall.events.create(aliceUserId, {
        streamIds: [appRoot],
        type: 'consent/accept-cmc',
        content: { status: 'completed', dataGrantAccessId: access.id },
      });

      const del = await coreRequest.delete(alice.accessesPath + '/' + access.id).set('Authorization', alice.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      let withdrawal;
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const ev = (await coreRequest.get(alice.eventsPath + '/' + accept.id).set('Authorization', alice.token)).body.event;
        withdrawal = ev?.content?.withdrawal;
        if (withdrawal != null) break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(withdrawal?.by, 'accesses.delete', JSON.stringify(withdrawal));
      assert.strictEqual(withdrawal.accessId, access.id);
    });
  });

  // Defined last: it deletes accounts. Each test hands the shared helpers two
  // fresh accounts in place of alice and bob, and puts them back after.
  describe('[CMCHS-RQ] a revoke notice the counterparty cannot take is queued and re-sent by the retry loop', function () {
    // The counterparty "down": every request to its account fails at the
    // socket while the outage lasts; the rest of the shim is untouched.
    function outageOf (username) {
      const shim = globalThis.fetch;
      let down = true;
      globalThis.fetch = async (url, init) => {
        if (down && String(url).includes(username)) throw new Error('ECONNREFUSED (simulated outage)');
        return shim(url, init);
      };
      return { up () { down = false; }, restore () { globalThis.fetch = shim; } };
    }
    async function pollTriggerCompleted (actor, streamId, eventId) {
      return await pollStreamFor(actor.eventsPath, actor.token, streamId, 'consent/revoke-cmc',
        (e) => e.id === eventId && e.content?.status === 'completed');
    }
    async function queuedNotices (mall, userId) {
      const rows = await mall.events.get(userId, { streams: [{ any: [C.NS_INTERNAL_RETRIES] }], limit: 100 });
      return rows.filter((e) => e.type === C.ET_RETRY && e.content?.delivery != null);
    }
    // One pass of the loop as the designated worker runs it, with a clock
    // set past the record's next attempt.
    async function runLoop (mall, userId, atMs) {
      return await C.retryQueue.runRetryLoop({
        userId,
        deps: {
          mall,
          dispatch: C.dispatch.dispatch,
          dispatchDeps: { mall, fetch: (url, init) => globalThis.fetch(url, init), selfIdentityFor: () => ({ username: userId, host: 'x.pryv.me' }), peerPolicy: require('api-server/src/methods/helpers/cmcCounterpartyVerifier.ts').cmcPeerPolicy(), enqueueRetries: false },
          now: () => atMs,
        },
      });
    }

    it('[CN85] the requester down: the revoke completes locally and queues the notice; once the requester is back, the loop delivers it to their inbox', async function () {
      const { getMall } = require('mall');
      const mall = await getMall();
      const h = await runFreshHandshake('study-rq-a', 'rq-app-a');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const outage = outageOf(alice.username);
      let trigger;
      try {
        const revRes = await coreRequest.post(bob.eventsPath)
          .set('Authorization', bob.token)
          .send({ streamIds: [h.bobCollectorStreamId], type: 'consent/revoke-cmc', content: { accessId: dataGrant.id, reason: { en: 'CN85 revoke during an outage' } } });
        assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));
        trigger = await pollTriggerCompleted(bob, h.bobCollectorStreamId, revRes.body.event.id);
      } finally {
        outage.up();
      }
      assert.equal(trigger.content.peerNotified, false);
      assert.equal(trigger.content.deliveryQueued, true, JSON.stringify(trigger.content));
      assert.equal(trigger.content.deliveryFailure?.reason, 'network');
      const r = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token);
      assert.equal((r.body?.accesses || []).some((a) => a.id === dataGrant.id), false, 'the local teardown is authoritative');
      const queued = (await queuedNotices(mall, bob.username)).filter((e) => e.content.status === 'pending');
      const mine = queued.find((e) => e.content.delivery.body?.content?.accessId === dataGrant.id);
      assert.ok(mine != null, 'the notice is queued with its body');
      assert.equal(mine.content.attempts, 1);
      assert.ok(mine.content.delivery.apiEndpoint.startsWith('sealed:'), 'the endpoint is stored sealed while pending');
      assert.ok(C.retryQueue.openRecord(bob.username, mine).record.content.delivery.apiEndpoint.includes('@'), 'the endpoint carries the token while pending');
      assert.equal(mine.content.nextAttemptAfter > Date.now(), true, 'due a minute later');
      let revokes = (await coreRequest.get(alice.eventsPath).set('Authorization', alice.token)
        .query({ streams: [':_cmc:inbox'], types: ['consent/revoke-cmc'], limit: 50 })).body.events
        .filter((e) => e.content?.accessId === dataGrant.id);
      assert.equal(revokes.length, 0, 'nothing reached the requester during the outage');

      // The requester is back; the loop's next due tick.
      try {
        const summary = await runLoop(mall, bob.username, Date.now() + 2 * 60_000);
        assert.ok(summary.succeeded >= 1, JSON.stringify(summary));
      } finally {
        outage.restore();
      }
      const settled = (await queuedNotices(mall, bob.username)).find((e) => e.id === mine.id);
      assert.equal(settled.content.status, 'succeeded');
      assert.equal(settled.content.delivery.apiEndpoint.includes('@'), false, 'the token leaves the settled record');
      revokes = (await coreRequest.get(alice.eventsPath).set('Authorization', alice.token)
        .query({ streams: [':_cmc:inbox'], types: ['consent/revoke-cmc'], limit: 50 })).body.events
        .filter((e) => e.content?.accessId === dataGrant.id);
      assert.equal(revokes.length, 1, 'the requester got the notice once the outage ended');
      assert.equal(revokes[0].content.from?.username, bob.username);
      assert.equal(revokes[0].content.appCode, 'rq-app-a');
    });

    it('[CN86] a notice that lands after the parties re-established the relationship under the same scope leaves the new one standing on both sides', async function () {
      // The requester never learnt of the revoke (outage), so it still holds
      // its relationship access for the accepter; a new invite under the same
      // scope, accepted, heals that access in place (same token). The late
      // notice then arrives through the very access of the new relationship.
      const { getMall } = require('mall');
      const mall = await getMall();
      const h = await runFreshHandshake('study-rq-c', 'rq-app-c');
      const firstGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const outage = outageOf(alice.username);
      try {
        const revRes = await coreRequest.post(bob.eventsPath).set('Authorization', bob.token)
          .send({ streamIds: [h.bobCollectorStreamId], type: 'consent/revoke-cmc', content: { accessId: firstGrant.id, reason: { en: 'CN86 revoke during an outage' } } });
        assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));
        const trigger = await pollTriggerCompleted(bob, h.bobCollectorStreamId, revRes.body.event.id);
        assert.equal(trigger.content.deliveryQueued, true, JSON.stringify(trigger.content));
      } finally {
        outage.up();
      }
      // The requester is back and invites again under the same scope; bob accepts.
      await runFreshHandshake('study-rq-c', 'rq-app-c');
      let secondGrant;
      await (async () => {
        const t0 = Date.now();
        while (Date.now() - t0 < POLL_TIMEOUT_MS * 2) {
          const r = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token);
          secondGrant = (r.body?.accesses || []).find((a) => a.id !== firstGrant.id && a?.clientData?.cmc?.role === 'counterparty' &&
            a.clientData.cmc.counterparty?.username === alice.username && a.clientData.cmc.scopeStreamId === h.triggerStreamId &&
            typeof a.clientData.cmc.counterparty?.apiEndpoint === 'string');
          if (secondGrant != null) break;
          await sleep(POLL_INTERVAL_MS);
        }
      })();
      assert.ok(secondGrant != null, 'the re-accept minted a fresh grant with the back-channel stamped');
      const bobToken = decodeURIComponent(new URL(await storedPeerEndpointOf(bob, secondGrant.id)).username);
      assert.strictEqual((await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', bobToken)).status, 200, 'premise: bob can reach alice through the new relationship');

      // The late notice is re-sent now.
      const mine = (await queuedNotices(mall, bob.username)).find((e) => e.content.delivery.body?.content?.accessId === firstGrant.id);
      assert.ok(mine != null);
      try {
        const summary = await runLoop(mall, bob.username, Date.now() + 2 * 60_000);
        assert.ok(summary.succeeded >= 1, JSON.stringify(summary));
      } finally {
        outage.restore();
      }
      const arrival = await pollInboxFor(alice.eventsPath, alice.token, 'consent/revoke-cmc', (e) => e.content?.accessId === firstGrant.id && e.content?.superseded != null);
      assert.equal(arrival.content.superseded, 'relationship-re-established', 'the arrival is marked so an app does not read it as the end of the current relationship');
      assert.strictEqual((await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', bobToken)).status, 200, 'the re-established relationship stands on the requester side');
      const bobSide = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token);
      assert.ok((bobSide.body.accesses || []).some((a) => a.id === secondGrant.id), 'and on the accepter side');
      assert.ok(!(bobSide.body.accesses || []).some((a) => a.id === firstGrant.id), 'the revoked grant is gone');
    });

    it('[CN88] the requester never back: an accept that never reached it fails for good and its data grant is deleted', async function () {
      const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
      const { getUsersRepository } = require('business/src/users/index.ts');
      const mall = await buildMallForCmc();
      const bobUserId = await (await getUsersRepository()).getUserIdForUsername(bob.username);
      const appRoot = ':_cmc:apps:rq-app-d';
      const scope = appRoot + ':study-rq-d';
      await ensureStream(alice.streamsPath, alice.token, { id: appRoot, parentId: ':_cmc:apps', name: 'rq-app-d' });
      await ensureStream(alice.streamsPath, alice.token, { id: scope, parentId: appRoot, name: 'study-rq-d' });
      const reqRes = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({
          streamIds: [scope],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: { title: { en: 'study-rq-d' }, description: { en: 'CN88' }, consent: { en: 'I consent.' }, permissions: [{ streamId: 'fertility', level: 'read' }] },
            requesterMeta: { username: alice.username, appId: 'rq-app-d' },
          },
        });
      assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
      await ensureStream(bob.streamsPath, bob.token, { id: appRoot, parentId: ':_cmc:apps', name: 'rq-app-d' });
      // The offer still reads (the grant is minted from it); the accept's
      // delivery to the requester fails at the socket.
      const shim = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url).includes(alice.username) && String(init?.method ?? 'GET').toUpperCase() === 'POST') throw new Error('ECONNREFUSED (simulated outage)');
        return shim(url, init);
      };
      const outage = { restore () { globalThis.fetch = shim; } };
      try {
        const accRes = await coreRequest.post(bob.eventsPath).set('Authorization', bob.token)
          .send({ streamIds: [appRoot], type: 'consent/accept-cmc', content: { capabilityUrl: reqRes.body.event.content.capabilityUrl, accessName: 'cmc-grant-rq-d-' + Date.now() } });
        assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
        const acceptId = accRes.body.event.id;
        const failed = await pollStreamFor(bob.eventsPath, bob.token, appRoot, 'consent/accept-cmc', (e) => e.id === acceptId && e.content?.status === 'failed');
        assert.ok(failed != null, 'the accept failed during the outage');
        const grantOf = async () => ((await coreRequest.get(bob.accessesPath).set('Authorization', bob.token)).body.accesses || [])
          .find((a) => a?.clientData?.cmc?.acceptEventId === acceptId);
        assert.ok(await grantOf() != null, 'premise: the grant is kept for the retries');

        // Past the record's whole schedule: retired, and its grant with it.
        const summary = await runLoop(mall, bobUserId, Date.now() + 3 * 60 * 60 * 1000);
        assert.ok(summary.failedPermanent >= 1, JSON.stringify(summary));
        assert.equal(await grantOf(), undefined, 'the grant of the relationship that never formed is deleted');
      } finally {
        outage.restore();
      }
    });

    it('[CN87] the requester never back: the notice is failed-permanent after the last attempt, the record keeps the host without the token', async function () {
      const { getMall } = require('mall');
      const mall = await getMall();
      const h = await runFreshHandshake('study-rq-b', 'rq-app-b');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const outage = outageOf(alice.username);
      try {
        const revRes = await coreRequest.post(bob.eventsPath)
          .set('Authorization', bob.token)
          .send({ streamIds: [h.bobCollectorStreamId], type: 'consent/revoke-cmc', content: { accessId: dataGrant.id, reason: { en: 'CN87 revoke, requester gone' } } });
        assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));
        await pollTriggerCompleted(bob, h.bobCollectorStreamId, revRes.body.event.id);
        const mine = (await queuedNotices(mall, bob.username)).find((e) => e.content.delivery.body?.content?.accessId === dataGrant.id);
        assert.ok(mine != null);
        let at = mine.content.nextAttemptAfter;
        let last;
        for (let i = 0; i < C.retryQueue.DELIVERY_MAX_ATTEMPTS + 1; i++) {
          await runLoop(mall, bob.username, at);
          last = (await queuedNotices(mall, bob.username)).find((e) => e.id === mine.id);
          if (last.content.status !== 'pending') break;
          at = last.content.nextAttemptAfter;
        }
        assert.equal(last.content.status, 'failed-permanent', JSON.stringify(last.content));
        assert.equal(last.content.attempts, C.retryQueue.DELIVERY_MAX_ATTEMPTS);
        assert.equal(last.content.delivery.apiEndpoint.includes('@'), false);
        assert.equal(last.content.delivery.apiEndpoint.includes(alice.username), true, 'the operator sees the host');
        assert.equal(last.content.lastFailureDetail?.peerReason, 'network');
      } finally {
        outage.restore();
      }
    });
  });

  describe('[CMCHS-GUARD] what an offer can reach, where an invite can be closed, what a deletion record keeps', function () {
    // The data grant bob gave alice, token included (the requester's inbox
    // mirror keeps it: apps open a connection with it), found through the
    // back-channel access the mirror names for this handshake's scope.
    async function grantTokenOf (h) {
      let bc = null;
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS && bc == null) {
        const res = await coreRequest.get(alice.accessesPath).set('Authorization', alice.token);
        bc = (res.body?.accesses || []).find((a) => a?.clientData?.cmc?.role === 'counterparty' &&
          (a.permissions || []).some((p) => typeof p?.streamId === 'string' && p.streamId.startsWith(h.triggerStreamId + ':')));
        if (bc == null) await sleep(POLL_INTERVAL_MS);
      }
      assert.ok(bc != null, 'no back-channel access under ' + h.triggerStreamId);
      const mirror = await pollInboxFor(alice.eventsPath, alice.token, 'consent/accept-cmc',
        (e) => e.content?.backChannelAccessId === bc.id && e.content?.grantedAccess?.apiEndpoint != null);
      return decodeURIComponent(new URL(mirror.content.grantedAccess.apiEndpoint).username);
    }
    async function readWith (token, streams) {
      return await coreRequest.get(bob.eventsPath).set('Authorization', token).query({ streams, limit: 100 });
    }

    it('[CN110] an offer asking the accepter\'s :_cmc:inbox (every grant endpoint they received) is refused at write', async function () {
      await ensureStream(alice.streamsPath, alice.token, { id: ':_cmc:apps:guard-app-a', parentId: ':_cmc:apps', name: 'guard-app-a' });
      for (const streamId of [':_cmc:inbox', ':_cmc:_internal:retries', ':_cmc:apps:guard-app-a:s:chats:bob--x-pryv-me']) {
        const res = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({
          streamIds: [':_cmc:apps:guard-app-a'],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: { title: { en: 't' }, description: { en: 'd' }, consent: { en: 'c' }, permissions: [{ streamId: 'fertility', level: 'read' }, { streamId, level: 'read' }] },
            requesterMeta: { username: alice.username, appId: 'guard-app-a' },
          },
        });
        assert.strictEqual(res.status, 400, streamId + ': ' + JSON.stringify(res.body));
        assert.equal(res.body.error?.data?.id, 'cmc-invalid-event-content', streamId);
        assert.ok(JSON.stringify(res.body.error.data.errors).includes(streamId));
      }
    });

    it('[CN71] an offer asking star reads the accepter\'s data, never the inbox nor the plugin-internal subtree', async function () {
      const h = await runFreshHandshake('study-guard-b', 'guard-app-b', { permissions: [{ streamId: '*', level: 'read' }] });
      const token = await grantTokenOf(h);
      const all = await readWith(token, ['*']);
      assert.strictEqual(all.status, 200, JSON.stringify(all.body));
      const hidden = (all.body.events || []).filter((e) => (e.streamIds || []).some((s) => s === ':_cmc:inbox' || s.startsWith(':_cmc:_internal')));
      assert.equal(hidden.length, 0, 'star reached a hidden stream: ' + JSON.stringify(hidden.map((e) => [e.type, e.streamIds])));
      for (const target of [[':_cmc:inbox'], [':_cmc:_internal:retries'], [':_cmc:_internal:members']]) {
        const res = await readWith(token, target);
        const got = (res.body?.events || []).filter((e) => (e.streamIds || []).some((s) => target.includes(s)));
        assert.equal(got.length, 0, target[0] + ' read through star: ' + res.status + ' ' + JSON.stringify(got.map((e) => e.type)));
      }
    });

    it('[CN72] an invite is closed from its own app scope only: an invalidate written on another app scope is refused and the link still accepts', async function () {
      const h = await runFreshHandshake('study-guard-c', 'guard-app-c', { mode: 'open-link' });
      await ensureStream(alice.streamsPath, alice.token, { id: ':_cmc:apps:guard-app-other', parentId: ':_cmc:apps', name: 'other' });
      const wrong = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({ streamIds: [':_cmc:apps:guard-app-other'], type: 'consent/invalidate-link-cmc', content: { capabilityId: h.capabilityId } });
      assert.strictEqual(wrong.status, 201, JSON.stringify(wrong.body));
      const settled = await pollStreamFor(alice.eventsPath, alice.token, ':_cmc:apps:guard-app-other', 'consent/invalidate-link-cmc',
        (e) => e.id === wrong.body.event.id && (e.content?.status === 'failed' || e.content?.status === 'completed'));
      assert.equal(settled.content.status, 'failed', JSON.stringify(settled.content));
      assert.equal(settled.content.failure?.reason, 'cmc-invalidate-link-scope-mismatch');
      const cap = (await coreRequest.get(alice.accessesPath).set('Authorization', alice.token)).body.accesses
        .find((a) => a?.clientData?.cmc?.kind === 'capability' && a?.clientData?.cmc?.capabilityId === h.capabilityId);
      assert.equal(cap?.clientData?.cmc?.capability?.state, 'open', 'the link stays open');
      const right = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({ streamIds: [h.triggerStreamId], type: 'consent/invalidate-link-cmc', content: { capabilityId: h.capabilityId } });
      assert.strictEqual(right.status, 201, JSON.stringify(right.body));
      const done = await pollStreamFor(alice.eventsPath, alice.token, h.triggerStreamId, 'consent/invalidate-link-cmc',
        (e) => e.id === right.body.event.id && e.content?.status === 'completed');
      assert.equal(done.content.status, 'completed');
    });

    it('[CN89] a deleted relationship access keeps no credential in its deletion record nor in its history rows, at rest, and no token', async function () {
      const { getStorageLayer } = require('storage');
      const storageLayer = await getStorageLayer();
      const h = await runFreshHandshake('study-guard-d', 'guard-app-d');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const live = await new Promise((resolve, reject) => storageLayer.accesses.findOne(bob.username, { id: dataGrant.id }, {}, (err, row) => err ? reject(err) : resolve(row)));
      assert.ok(live?.peerEndpoints?.counterparty?.includes('@'), 'the live row holds the peer endpoint with its token (server-only)');
      assert.equal(JSON.stringify(live?.clientData).includes('@'), false, 'its clientData names the endpoint without the token: ' + JSON.stringify(live?.clientData));
      // An update through the route snapshots the head, endpoint included, into a history row
      // (addressed by the id the API returns now: the back-channel stamp bumped its serial).
      const base = dataGrant.id.split(':')[0];
      const headRow = await new Promise((resolve, reject) => storageLayer.accesses.findOne(bob.username, { id: base }, {}, (err, row) => err ? reject(err) : resolve(row)));
      const ref = headRow.serial == null ? base : base + ':' + headRow.serial;
      const upd = await coreRequest.put(bob.accessesPath + '/' + ref).set('Authorization', bob.token).send({ expireAfter: 3600 });
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
      const historyBefore = await storageLayer.accesses.findHistory(bob.username, base);
      assert.ok(historyBefore.length >= 1, 'premise: a history row exists');
      assert.ok(JSON.stringify(historyBefore.map((r) => r.peerEndpoints)).includes('@'), 'premise: the history row holds the token');
      // The delete is addressed by the id the update answered (its new serial).
      const del = await coreRequest.delete(bob.accessesPath + '/' + upd.body.access.id).set('Authorization', bob.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      const records = await new Promise((resolve, reject) => storageLayer.accesses.findDeletionRecords(bob.username, { id: dataGrant.id }, {}, (err, rows) => err ? reject(err) : resolve(rows)));
      assert.equal(records.length, 1);
      const stored = JSON.stringify(records[0].clientData);
      assert.equal(stored.includes('@'), false, 'the deletion record still holds a credential: ' + stored);
      assert.ok(records[0].clientData?.cmc?.counterparty?.apiEndpoint?.startsWith('http'), 'the host and path stay: ' + stored);
      assert.equal(records[0].token == null, true, 'the deletion row keeps no token');
      assert.ok(!('peerEndpoints' in records[0]), 'the deletion row keeps no peer endpoint');
      const historyAfter = await storageLayer.accesses.findHistory(bob.username, dataGrant.id);
      assert.equal(historyAfter.length, historyBefore.length);
      assert.equal(JSON.stringify(historyAfter.map((r) => [r.clientData, r.peerEndpoints ?? null])).includes('@'), false, 'the history rows are scrubbed too');
      const wire = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token).query({ includeDeletions: true });
      assert.ok((wire.body.accessDeletions || []).some((d) => d.id.split(':')[0] === base), 'still listed with includeDeletions');
    });

    it('[CN90] an open link is closed from its scope even after a member deleted the invite event: the server-written offer copy names the scope', async function () {
      const h = await runFreshHandshake('study-guard-e', 'guard-app-e', { mode: 'open-link' });
      for (let i = 0; i < 2; i++) {
        const d = await coreRequest.delete(alice.eventsPath + '/' + h.requestEventId).set('Authorization', alice.token);
        assert.strictEqual(d.status, 200, JSON.stringify(d.body));
      }
      const inv = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({ streamIds: [h.triggerStreamId], type: 'consent/invalidate-link-cmc', content: { capabilityId: h.capabilityId } });
      assert.strictEqual(inv.status, 201, JSON.stringify(inv.body));
      const done = await pollStreamFor(alice.eventsPath, alice.token, h.triggerStreamId, 'consent/invalidate-link-cmc',
        (e) => e.id === inv.body.event.id && (e.content?.status === 'completed' || e.content?.status === 'failed'));
      assert.equal(done.content.status, 'completed', JSON.stringify(done.content));
      const cap = (await coreRequest.get(alice.accessesPath).set('Authorization', alice.token)).body.accesses
        .find((a) => a?.clientData?.cmc?.kind === 'capability' && a?.clientData?.cmc?.capabilityId === h.capabilityId);
      assert.equal(cap?.clientData?.cmc?.capability?.state, 'invalidated');
    });
  });

  describe('[CMCHS-DEL] deleting an account revokes its relationships on the counterparty', function () {
    let savedAlice, savedBob, adminKey;

    before(async function () {
      savedAlice = alice;
      savedBob = bob;
      await require('api-server/src/methods/auth/delete.ts').default(global.app.api);
      adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
    });
    afterEach(function () {
      alice = savedAlice;
      bob = savedBob;
    });

    async function freshPair () {
      alice = await makeActor('alice-' + cuid().slice(-8));
      bob = await makeActor('bob-' + cuid().slice(-8));
    }
    async function deleteAccount (actor) {
      const res = await coreRequest.delete('/users/' + actor.username).set('Authorization', adminKey);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    }
    async function relationshipAccessWith (owner, peerUsername) {
      const res = await coreRequest.get(owner.accessesPath).set('Authorization', owner.token);
      return (res.body?.accesses || []).find((a) => a?.clientData?.cmc?.role === 'counterparty' &&
        a.clientData.cmc.counterparty?.username === peerUsername) ?? null;
    }
    async function pollGone (owner, accessId) {
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const res = await coreRequest.get(owner.accessesPath).set('Authorization', owner.token);
        if (!(res.body?.accesses || []).some((a) => a.id === accessId)) return true;
        await sleep(POLL_INTERVAL_MS);
      }
      return false;
    }

    it('[CN82] the requester is deleted: the data grant the accepter gave it is deleted', async function () {
      await freshPair();
      const h = await runFreshHandshake('study-del-a', 'del-app-a');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const accepter = bob;
      await deleteAccount(alice);
      assert.ok(await pollGone(accepter, dataGrant.id), 'the data grant held by the deleted account is deleted');
    });

    it('[CN83] the accepter is deleted: the requester\'s back-channel to it is deleted', async function () {
      await freshPair();
      const h = await runFreshHandshake('study-del-b', 'del-app-b');
      await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const backChannel = await relationshipAccessWith(alice, bob.username);
      assert.ok(backChannel != null, 'the requester holds a relationship access for the accepter');
      const requester = alice;
      await deleteAccount(bob);
      assert.ok(await pollGone(requester, backChannel.id), 'the back-channel held by the deleted account is deleted');
    });

    it('[CN84] same core: the revocation is applied in-process before the deletion answers', async function () {
      await freshPair();
      const h = await runFreshHandshake('study-del-c', 'del-app-c');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const accepter = bob;
      const outbound = [];
      const shim = globalThis.fetch;
      globalThis.fetch = (url, init) => { outbound.push(String(url)); return shim(url, init); };
      try {
        await deleteAccount(alice);
      } finally {
        globalThis.fetch = shim;
      }
      const res = await coreRequest.get(accepter.accessesPath).set('Authorization', accepter.token);
      assert.ok(!(res.body?.accesses || []).some((a) => a.id === dataGrant.id), 'gone when the deletion answered');
      assert.deepStrictEqual(outbound.filter((u) => u.includes(accepter.username)), [], 'no request to this core\'s own URL');
    });

    // The counterparty as if on another core: the deleted account's
    // relationship endpoints rewritten to the URL form `service:api` does
    // not use (the fetch shim routes both), so the deletion's notices go out
    // through the network fetch, where an outage can be simulated.
    async function asForeignPeers (owner) {
      const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
      const { getUsersRepository } = require('business/src/users/index.ts');
      const apiFormat = (await require('@pryv/boiler').getConfig()).get('service:api');
      const mall = await buildMallForCmc();
      const ownerId = await (await getUsersRepository()).getUserIdForUsername(owner.username);
      const rels = ((await mall.accesses.get(ownerId, {})) || [])
        .filter((a) => a?.deleted == null && a?.peerEndpoints?.counterparty != null);
      for (const a of rels) {
        const cp = a.clientData.cmc.counterparty;
        // The token-bearing endpoint is the access's server-only peer endpoints.
        const token = new URL(a.peerEndpoints.counterparty).username;
        const foreign = apiFormat.includes('127.0.0.1')
          ? `https://${token}@${cp.username}.pryv.me/`
          : `http://${token}@127.0.0.1:3000/${cp.username}/`;
        // Both forms, as the plugin writes them (the stored endpoint is used only
        // when it is the one clientData names).
        await mall.accesses.update(ownerId, {
          id: a.id,
          update: {
            clientData: { cmc: { ...a.clientData.cmc, counterparty: { ...cp, apiEndpoint: require('cmc/src/peerEndpoints.ts').clientDataEndpoint(foreign) } } },
            peerEndpoints: { ...a.peerEndpoints, counterparty: foreign }
          }
        });
      }
      return { ownerId, count: rels.length };
    }
    function peerAnswering (username, answer) {
      const shim = globalThis.fetch;
      globalThis.fetch = async (url, init) => String(url).includes(username) ? answer() : shim(url, init);
      return () => { globalThis.fetch = shim; };
    }
    const unreachable = () => { throw new Error('ECONNREFUSED (simulated outage)'); };
    async function deletionOutbox () {
      return await require('business/src/auth/deletionNotices.ts').getDeletionNoticesLocal();
    }
    // One pass as the designated worker runs it, at `atMs`.
    async function runOutboxPass (outbox, atMs) {
      return await C.retryQueue.runDeletionOutboxPass({ outbox, deps: { dispatchDeps: { fetch: (url, init) => globalThis.fetch(url, init) }, now: () => atMs } });
    }

    it('[CND01] the counterparty unreachable during the deletion: the notice waits in the core\'s outbox, the pass delivers it later; a second delivery finds the access gone and settles', async function () {
      await freshPair();
      const h = await runFreshHandshake('study-del-d', 'del-app-d');
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const accepter = bob;
      const { ownerId, count } = await asForeignPeers(alice);
      assert.strictEqual(count, 1, 'premise: one relationship to tell');
      const outbox = await deletionOutbox();
      await outbox.deleteAll();
      const restore = peerAnswering(accepter.username, unreachable);
      const t0 = Date.now();
      try {
        await deleteAccount(alice);
      } finally {
        restore();
      }
      assert.ok(Date.now() - t0 < 10_000, 'the deletion is not held by the outage');
      let res = await coreRequest.get(accepter.accessesPath).set('Authorization', accepter.token);
      assert.ok((res.body?.accesses || []).some((a) => a.id === dataGrant.id), 'not told yet: the data grant is still there');
      const rows = await outbox.listAll();
      assert.strictEqual(rows.length, 1, JSON.stringify(rows));
      const row = rows[0];
      assert.strictEqual(row.deletedUserId, ownerId);
      assert.strictEqual(row.status, 'pending');
      assert.strictEqual(row.attempts, 1);
      assert.ok(row.apiEndpoint.includes('@'), 'the endpoint carries the token while pending');
      assert.strictEqual(row.body.type, 'consent/revoke-cmc');

      const r = await runOutboxPass(outbox, row.nextAttemptAfter);
      assert.strictEqual(r.succeeded, 1, JSON.stringify(r));
      assert.deepStrictEqual(await outbox.listAll(), [], 'a delivered row is deleted');
      assert.ok(await pollGone(accepter, dataGrant.id), 'the counterparty tore the relationship down');

      // The same notice once more (a crash between the answer and the row
      // delete): the access it is sent through is gone, the row settles.
      await outbox.insert(row);
      const again = await runOutboxPass(outbox, row.nextAttemptAfter);
      assert.strictEqual(again.settled, 1, JSON.stringify(again));
      assert.deepStrictEqual(await outbox.listAll(), []);
      res = await coreRequest.get(accepter.accessesPath).set('Authorization', accepter.token);
      assert.strictEqual(res.status, 200);
    });

    it('[CND02] the counterparty refuses the notice later (a 4xx): failed-permanent, kept without the token', async function () {
      await freshPair();
      const h = await runFreshHandshake('study-del-e', 'del-app-e');
      await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      const accepter = bob;
      await asForeignPeers(alice);
      const outbox = await deletionOutbox();
      await outbox.deleteAll();
      let restore = peerAnswering(accepter.username, unreachable);
      try {
        await deleteAccount(alice);
      } finally {
        restore();
      }
      const [row] = await outbox.listAll();
      assert.ok(row != null, 'queued');
      restore = peerAnswering(accepter.username, () => Response.json({ error: { id: 'invalid-parameters-format', message: 'no' } }, { status: 400 }));
      let r;
      try {
        r = await runOutboxPass(outbox, row.nextAttemptAfter);
      } finally {
        restore();
      }
      assert.strictEqual(r.failedPermanent, 1, JSON.stringify(r));
      const [failed] = await outbox.listAll();
      assert.strictEqual(failed.status, 'failed-permanent');
      assert.ok(!failed.apiEndpoint.includes('@'), 'the host only: ' + failed.apiEndpoint);
      await outbox.deleteAll();
    });
  });

  // A consent grant minted as `app` (offer `request.accessType: 'app'`) lets
  // the requester create `shared` sub-accesses on the accepter's account. When
  // the grant goes, whichever path takes it, the sub-accesses must go with it:
  // a withdrawn consent leaves no credential derived from it behind.
  describe('[CMCHS-APPGRANT] revoking an app consent grant ends the sub-accesses created from it', function () {
    const FERTILITY = 'fertility';

    before(async function () {
      await ensureStream(bob.streamsPath, bob.token, { id: FERTILITY, name: 'Fertility' });
    });

    async function tokenLivesOn (owner, token) {
      const res = await coreRequest.get('/' + owner.username + '/access-info')
        .set('Authorization', token);
      return res.status === 200;
    }

    async function pollTokenDead (owner, token, label) {
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        if (!await tokenLivesOn(owner, token)) return;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.fail(label + ': the token still authenticates on ' + owner.username + ' after the revoke');
    }

    async function accessExists (owner, accessId) {
      const res = await coreRequest.get(owner.accessesPath).set('Authorization', owner.token);
      return (res.body?.accesses || []).some((a) => a.id === accessId);
    }

    // The requester's relationship access for the handshake's scope.
    async function backChannelFor (actor, triggerStreamId) {
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS) {
        const res = await coreRequest.get(actor.accessesPath).set('Authorization', actor.token);
        const hit = (res.body?.accesses || []).find((a) => {
          if (a?.clientData?.cmc?.role !== 'counterparty') return false;
          return (a.permissions || []).some((p) =>
            typeof p?.streamId === 'string' && p.streamId.startsWith(triggerStreamId + ':'));
        });
        if (hit != null) return hit;
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error('no counterparty access found under ' + triggerStreamId);
    }

    // An app grant with a sub-access the requester created from it, verified
    // live before anything is revoked (so the assertions below cannot pass on
    // a token that never worked).
    async function grantWithSubAccess (studyId, appId, callerId) {
      const h = await runFreshHandshake(studyId, appId, { accessType: 'app' });
      const dataGrant = await pollCounterpartyAccessForScope(bob, alice.username, h.triggerStreamId);
      assert.strictEqual(dataGrant.type, 'app', 'premise: the grant is minted as an app access');
      const authorization = callerId == null ? dataGrant.token : dataGrant.token + ' ' + callerId;
      const res = await coreRequest.post(bob.accessesPath)
        .set('Authorization', authorization)
        .send({ name: 'sub-' + studyId, type: 'shared', permissions: [{ streamId: FERTILITY, level: 'read' }] });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const child = res.body.access;
      assert.strictEqual(child.createdBy, callerId == null ? dataGrant.id : dataGrant.id + ' ' + callerId,
        'premise: the sub-access is recorded as created by the grant');
      assert.strictEqual(await tokenLivesOn(bob, child.token), true, 'premise: the sub-access authenticates');
      return { h, dataGrant, child };
    }

    it('[CN91] the accepter withdraws (consent/revoke-cmc): the sub-access dies with the grant', async function () {
      const { h, dataGrant, child } = await grantWithSubAccess('study-ag-a', 'ag-app-a');

      const revRes = await coreRequest.post(bob.eventsPath)
        .set('Authorization', bob.token)
        .send({
          streamIds: [h.bobCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: dataGrant.id, reason: { en: 'CN91 accepter withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      await pollTokenDead(bob, child.token, 'CN91');
      assert.strictEqual(await accessExists(bob, dataGrant.id), false, 'the grant is gone');
      assert.strictEqual(await accessExists(bob, child.id), false, 'the sub-access is gone');
    });

    it('[CN92] the requester withdraws: the revoke received by the accepter ends the sub-access too', async function () {
      const { h, dataGrant, child } = await grantWithSubAccess('study-ag-b', 'ag-app-b');
      const backChannel = await backChannelFor(alice, h.triggerStreamId);

      const revRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [h.aliceCollectorStreamId],
          type: 'consent/revoke-cmc',
          content: { accessId: backChannel.id, reason: { en: 'CN92 requester withdraw' } },
        });
      assert.strictEqual(revRes.status, 201, JSON.stringify(revRes.body));

      await pollTokenDead(bob, child.token, 'CN92');
      assert.strictEqual(await accessExists(bob, dataGrant.id), false, 'the grant is gone');
      assert.strictEqual(await accessExists(bob, child.id), false, 'the sub-access is gone');
    });

    it('[CN93] accesses.delete of the grant takes a sub-access created under a caller id with it', async function () {
      const { dataGrant, child } = await grantWithSubAccess('study-ag-c', 'ag-app-c', 'caller-cn62');

      // The grant lists what it created, caller id or not.
      const listRes = await coreRequest.get(bob.accessesPath).set('Authorization', dataGrant.token);
      assert.strictEqual(listRes.status, 200, JSON.stringify(listRes.body));
      assert.ok(listRes.body.accesses.some((a) => a.id === child.id),
        'the grant must list the sub-access it created under a caller id: ' + JSON.stringify(listRes.body.accesses.map((a) => a.id)));

      const delRes = await coreRequest.delete(bob.accessesPath + '/' + dataGrant.id)
        .set('Authorization', bob.token);
      assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));
      assert.deepStrictEqual(delRes.body.relatedDeletions, [{ id: child.id }]);

      assert.strictEqual(await tokenLivesOn(bob, child.token), false, 'CN93: the sub-access token is dead');
      assert.strictEqual(await accessExists(bob, child.id), false, 'the sub-access is gone');
    });

    it('[CN94] a sub-access created under a caller id, deleted by the grant, is among the grant\'s deletions', async function () {
      const { dataGrant, child } = await grantWithSubAccess('study-ag-d', 'ag-app-d', 'caller-cn63');

      const delRes = await coreRequest.delete(bob.accessesPath + '/' + child.id)
        .set('Authorization', dataGrant.token);
      assert.strictEqual(delRes.status, 200, JSON.stringify(delRes.body));

      const listRes = await coreRequest.get(bob.accessesPath)
        .set('Authorization', dataGrant.token).query({ includeDeletions: true });
      assert.strictEqual(listRes.status, 200, JSON.stringify(listRes.body));
      assert.ok(!listRes.body.accesses.some((a) => a.id === child.id), 'no longer listed as live');
      const deletion = (listRes.body.accessDeletions || []).find((a) => a.id === child.id);
      assert.ok(deletion != null, 'listed among the grant\'s deletions: ' + JSON.stringify(listRes.body.accessDeletions));
      assert.strictEqual(deletion.token, undefined, 'a deletion record carries no token');
    });
  });

  describe('[CMCHS-FROM] an accept naming another counterparty of the scope', function () {
    this.timeout(120_000);

    // Stored rows (tokens and clientData as kept), not the API's redacted view.
    async function rawAccesses (actor) {
      const storageLayer = await require('storage').getStorageLayer();
      return await new Promise((resolve, reject) => storageLayer.accesses.find({ id: actor.id, username: actor.username }, {}, null,
        (err, rows) => (err ? reject(err) : resolve(rows))));
    }

    function relationshipWith (accesses, username, scope) {
      return accesses.find((a) => a?.clientData?.cmc?.role === 'counterparty' &&
        a.clientData.cmc.counterparty?.username === username &&
        a.clientData.cmc.scopeStreamId === scope);
    }

    it('[CHTC1] a holder of another invite of the scope cannot take over the relationship of the counterparty it names', async function () {
      const h = await runFreshHandshake('from-' + cuid().slice(-6));
      const before = relationshipWith(
        (await coreRequest.get(alice.accessesPath).set('Authorization', alice.token)).body.accesses, bob.username, h.triggerStreamId);
      assert.ok(before != null, 'alice holds the relationship with bob');

      // A second single-use invite on the same stream, held by someone else.
      const reqRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.token)
        .send({
          streamIds: [h.triggerStreamId],
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            request: {
              title: { en: 'second invite' },
              description: { en: 'second invite' },
              consent: { en: 'I consent.' },
              permissions: [{ streamId: 'fertility', level: 'read' }],
            },
            requesterMeta: { username: alice.username, appId: 'my-app' },
          },
        });
      assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
      const capabilityId = reqRes.body.event.content.capabilityId;
      const capabilityToken = decodeURIComponent(new URL(reqRes.body.event.content.capabilityUrl).username);
      const mallory = await makeActor('mallory-' + cuid().slice(-8));

      // The accept written straight to the responses stream, naming bob.
      const accRes = await coreRequest.post(alice.eventsPath)
        .set('Authorization', capabilityToken)
        .send({
          streamIds: [C.responsesStreamIdFor(capabilityId)],
          type: 'consent/accept-cmc',
          content: {
            from: { ...before.clientData.cmc.counterparty, apiEndpoint: undefined },
            capabilityId,
            grantedAccess: { apiEndpoint: 'https://' + mallory.token + '@' + mallory.username + '.pryv.me/' },
          },
        });
      assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));

      // The accept is processed and fails; bob's relationship is not rewritten.
      // Read through the mall: the responses stream is internal to the API.
      const { getMall } = require('mall');
      const mall = await getMall();
      const t0 = Date.now();
      let content;
      while (Date.now() - t0 < POLL_TIMEOUT_MS * 4) {
        content = (await mall.events.getOne(alice.username, accRes.body.event.id))?.content;
        if (content?.status === 'failed' || content?.status === 'completed') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(content?.status, 'failed', JSON.stringify(content));
      // Refused at the identity check (the granted endpoint is mallory's, not
      // bob's), before the relationship lookup whose endpoint comparison
      // (`cmc-incoming-accept-counterparty-endpoint-mismatch`) stays as the
      // second line.
      assert.strictEqual(content.failure?.reason, 'cmc-counterparty-unverified');
      assert.strictEqual(content.failure?.detail?.cause, 'endpoint-mismatch');
      assert.strictEqual(typeof before.clientData.cmc.counterparty.apiEndpoint, 'string');
      const after = (await coreRequest.get(alice.accessesPath).set('Authorization', alice.token)).body.accesses
        .find((a) => a.id === before.id);
      assert.ok(after != null, 'the relationship still exists');
      assert.strictEqual(after.clientData.cmc.counterparty.apiEndpoint, before.clientData.cmc.counterparty.apiEndpoint);
    });

    // mallory holds a grant on bob's account (her own relationship with bob,
    // of `accessType`) and names it as bob's endpoint in an accept on alice's
    // link: alice's back-channel is then delivered through mallory's grant and
    // stamped on it. Returns mallory's token on bob and alice's token.
    async function crossWire (accessType) {
      const h = await runFreshHandshake('ai-' + cuid().slice(-6));
      const aliceRel = relationshipWith(await rawAccesses(alice), bob.username, h.triggerStreamId);
      assert.ok(typeof aliceRel?.token === 'string', 'alice\'s back-channel access for bob');

      // mallory <-> bob: mallory asks, bob accepts.
      const mallory = await makeActor('mallory-' + cuid().slice(-8));
      const mScope = ':_cmc:apps:my-app:ai-m-' + cuid().slice(-6);
      await ensureStream(mallory.streamsPath, mallory.token, { id: mScope, parentId: ':_cmc:apps:my-app', name: 'm' });
      const ask = (title, by, type) => ({
        to: null,
        capabilityRequested: true,
        request: {
          title: { en: title },
          description: { en: title },
          consent: { en: title },
          permissions: [{ streamId: 'fertility', level: 'read' }],
          ...(type != null ? { accessType: type } : {}),
        },
        requesterMeta: { username: by, appId: 'my-app' },
      });
      const mReq = await coreRequest.post(mallory.eventsPath).set('Authorization', mallory.token)
        .send({ streamIds: [mScope], type: 'consent/request-cmc', content: ask('m', mallory.username, accessType) });
      assert.strictEqual(mReq.status, 201, JSON.stringify(mReq.body));
      const bAcc = await coreRequest.post(bob.eventsPath).set('Authorization', bob.token).send({
        streamIds: [':_cmc:apps:my-app'],
        type: 'consent/accept-cmc',
        content: { capabilityUrl: mReq.body.event.content.capabilityUrl, accessName: 'cmc-grant-ai-' + Date.now() },
      });
      assert.strictEqual(bAcc.status, 201, JSON.stringify(bAcc.body));
      // bob's grant for mallory, as mallory's side recorded it
      let grantForMallory;
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS * 4) {
        grantForMallory = relationshipWith(await rawAccesses(mallory), bob.username, mScope)?.peerEndpoints?.counterparty;
        if (typeof grantForMallory === 'string') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.ok(typeof grantForMallory === 'string', 'mallory holds bob\'s grant');
      const malloryTokenOnBob = decodeURIComponent(new URL(grantForMallory).username);
      assert.ok(malloryTokenOnBob.length > 0);

      // Another invite of alice's scope, accepted as bob through mallory's grant.
      const reqRes = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token)
        .send({ streamIds: [h.triggerStreamId], type: 'consent/request-cmc', content: ask('i2', alice.username) });
      assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
      const capabilityId = reqRes.body.event.content.capabilityId;
      const capabilityToken = decodeURIComponent(new URL(reqRes.body.event.content.capabilityUrl).username);
      const forged = await coreRequest.post(alice.eventsPath).set('Authorization', capabilityToken).send({
        streamIds: [C.responsesStreamIdFor(capabilityId)],
        type: 'consent/accept-cmc',
        content: {
          from: { username: bob.username, host: aliceRel.clientData.cmc.counterparty.host },
          capabilityId,
          grantedAccess: { apiEndpoint: grantForMallory },
        },
      });
      assert.strictEqual(forged.status, 201, JSON.stringify(forged.body));
      // alice's core reads the granted access with its own token: it is the
      // grant bob made for mallory, not one made for alice. The accept is
      // refused before anything is recorded or delivered.
      const { getMall } = require('mall');
      const mall = await getMall();
      const malloryGrant = (await rawAccesses(bob)).find((a) => a.token === malloryTokenOnBob);
      const t1 = Date.now();
      let outcome = null;
      while (Date.now() - t1 < POLL_TIMEOUT_MS * 4) {
        outcome = (await mall.events.getOne(alice.id, forged.body.event.id))?.content;
        if (outcome?.status === 'failed' || outcome?.status === 'completed') break;
        await sleep(POLL_INTERVAL_MS);
      }
      assert.strictEqual(outcome?.failure?.reason, 'cmc-incoming-accept-grant-mismatch', JSON.stringify(outcome));
      assert.ok(!JSON.stringify((await rawAccesses(bob)).find((a) => a.id === malloryGrant.id)?.peerEndpoints ?? {}).includes(aliceRel.token));
      // The precondition of the redaction tests, as a core of an earlier
      // release could have recorded it: alice's credential stamped on
      // mallory's grant.
      const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
      const cmcMall = await buildMallForCmc();
      const aliceBc = (await cmcMall.accesses.get(alice.id, {})).find((a) => a.id === aliceRel.id)?.apiEndpoint;
      assert.ok(typeof aliceBc === 'string' && aliceBc.includes(aliceRel.token));
      await cmcMall.accesses.update(bob.id, { id: malloryGrant.id, update: { peerEndpoints: { counterparty: aliceBc, backChannel: aliceBc } } });
      const stamped = JSON.stringify((await rawAccesses(bob)).find((a) => a.id === malloryGrant.id)?.peerEndpoints ?? {}).includes(aliceRel.token);
      assert.ok(stamped, 'alice\'s credential on mallory\'s grant (the precondition of these tests)');
      return { malloryTokenOnBob, aliceToken: aliceRel.token };
    }

    it('[CHTC2] access-info does not hand the holder a credential another account stamped on its access', async function () {
      const { malloryTokenOnBob, aliceToken } = await crossWire();
      const info = await coreRequest.get('/' + bob.username + '/access-info').set('Authorization', malloryTokenOnBob);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      assert.strictEqual(info.body.token, malloryTokenOnBob, 'its own token is still returned');
      assert.ok(!JSON.stringify(info.body).includes(aliceToken), 'access-info returned another account\'s token');
    });

    it('[CHTC3] an app-type grant reading its own access by id does not get that credential either', async function () {
      const { malloryTokenOnBob, aliceToken } = await crossWire('app');
      const info = await coreRequest.get('/' + bob.username + '/access-info').set('Authorization', malloryTokenOnBob);
      assert.strictEqual(info.body.type, 'app', JSON.stringify(info.body));
      const own = await coreRequest.get(bob.accessesPath + '/' + info.body.id).set('Authorization', malloryTokenOnBob);
      assert.strictEqual(own.status, 200, JSON.stringify(own.body));
      assert.strictEqual(own.body.access.token, malloryTokenOnBob, 'its own token is still returned');
      assert.ok(!JSON.stringify(own.body).includes(aliceToken), 'accesses.getOne returned another account\'s token');
    });
  });

  /**
   * [CMCHS-PEER] the peer endpoints of a relationship (the token-bearing URLs
   * each core calls the other with) are a server-only property of the access:
   * stored sealed, never returned, not covered by its integrity.
   */
  describe('[CMCHS-PEER] the peer endpoints are server-only', function () {
    const integrity = () => require('business/src/integrity/index.ts').default;
    let h, grantToken, backChannelToken;

    async function storedAccesses (actor) {
      const storageLayer = await require('storage').getStorageLayer();
      return await new Promise((resolve, reject) => storageLayer.accesses.find({ id: actor.id, username: actor.username }, {}, null,
        (err, rows) => (err ? reject(err) : resolve(rows))));
    }
    /** The whole stored row of an access, as the engine keeps it. */
    async function rawRowText (actor, accessId) {
      const storageLayer = await require('storage').getStorageLayer();
      if (storageLayer.engine === 'postgresql') {
        const res = await require('storages').databasePG.query('SELECT * FROM accesses WHERE user_id = $1 AND id = $2', [actor.id, accessId]);
        return JSON.stringify(res.rows[0]);
      }
      const { UserBaseStorageDb } = require('storages/engines/sqlite/src/userBaseStorage/UserBaseStorageDb.ts');
      const udb = await UserBaseStorageDb.forUser(actor.id);
      return udb.db.prepare('SELECT * FROM accesses WHERE id = ?').get(accessId).data;
    }
    function relationshipOf (accesses, peer, scope) {
      return accesses.find((a) => a?.clientData?.cmc?.role === 'counterparty' &&
        a.clientData.cmc.counterparty?.username === peer.username && a.clientData.cmc.scopeStreamId === scope);
    }

    before(async function () {
      h = await runFreshHandshake('peer-' + cuid().slice(-6));
      const aliceRel = relationshipOf(await storedAccesses(alice), bob, h.triggerStreamId);
      assert.ok(aliceRel != null, 'alice holds the relationship');
      grantToken = new URL(aliceRel.peerEndpoints.counterparty).username;
      // bob's grant learns alice's back-channel (asynchronously).
      const t0 = Date.now();
      while (Date.now() - t0 < POLL_TIMEOUT_MS * 4) {
        const grant = (await storedAccesses(bob)).find((a) => a.token === grantToken);
        if (grant?.peerEndpoints?.backChannel != null) { backChannelToken = new URL(grant.peerEndpoints.backChannel).username; break; }
        await sleep(POLL_INTERVAL_MS);
      }
      assert.ok(backChannelToken === aliceRel.token, 'bob\'s grant holds alice\'s back-channel endpoint');
    });

    it('[PCHS1] after a full accept the owner reads the endpoints without their token, the relationship token reads them so too, the stored rows hold neither token, and the peers still reach each other', async function () {
      const aliceRel = relationshipOf((await coreRequest.get(alice.accessesPath).set('Authorization', alice.token)).body.accesses, bob, h.triggerStreamId);
      assert.strictEqual(new URL(aliceRel.clientData.cmc.counterparty.apiEndpoint).username, '', 'the owner reads the endpoint without its token');
      assert.ok(!JSON.stringify(aliceRel).includes(grantToken));
      const info = await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', backChannelToken);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      assert.strictEqual(new URL(info.body.clientData.cmc.counterparty.apiEndpoint).username, '');
      // The stored rows: neither the grant token on alice's side, nor alice's back-channel token on bob's.
      assert.ok(!(await rawRowText(alice, aliceRel.id)).includes(grantToken), 'alice\'s stored relationship holds the grant token');
      const bobGrant = (await storedAccesses(bob)).find((a) => a.token === grantToken);
      assert.ok(!(await rawRowText(bob, bobGrant.id)).includes(backChannelToken), 'bob\'s stored grant holds the back-channel token');
      // The handlers read the stored endpoints: a chat in each direction arrives.
      for (const [from, to, fromStream, toStream] of [[alice, bob, h.aliceChatStreamId, h.bobChatStreamId], [bob, alice, h.bobChatStreamId, h.aliceChatStreamId]]) {
        const text = 'pchs1 ' + from.username + ' ' + Date.now();
        const res = await coreRequest.post(from.eventsPath).set('Authorization', from.token)
          .send({ streamIds: [fromStream], type: 'message/chat-cmc', content: { content: text } });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        await pollStreamFor(to.eventsPath, to.token, toStream, 'message/chat-cmc', (e) => e.content?.content === text);
      }
    });

    it('[PCCD11] the property is in no API result: accesses.get, getOne, its history, an update, access-info, for the owner and for the access reading itself', async function () {
      const bodies = [];
      const list = await coreRequest.get(alice.accessesPath).set('Authorization', alice.token).query({ includeDeletions: true });
      bodies.push(['accesses.get', list.body]);
      const rel = relationshipOf(list.body.accesses, bob, h.triggerStreamId);
      const upd = await coreRequest.put(alice.accessesPath + '/' + rel.id).set('Authorization', alice.token)
        .send({ clientData: { pccd11: true } });
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
      bodies.push(['accesses.update', upd.body]);
      const one = await coreRequest.get(alice.accessesPath + '/' + rel.id).set('Authorization', alice.token).query({ includeHistory: true });
      assert.ok(one.body.history?.length >= 1, JSON.stringify(one.body));
      bodies.push(['accesses.getOne', one.body]);
      bodies.push(['getOne (itself)', (await coreRequest.get(alice.accessesPath + '/' + rel.id).set('Authorization', backChannelToken)).body]);
      bodies.push(['access-info', (await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', backChannelToken)).body]);
      for (const [what, body] of bodies) {
        const text = JSON.stringify(body);
        assert.ok(!text.includes('peerEndpoints'), what + ' returned the peer endpoints');
        assert.ok(!text.includes(grantToken), what + ' returned the grant token');
      }
    });

    it('[PCCD12] the integrity of a relationship access verifies on the object the API returns, for the owner and for the access reading itself', async function () {
      if (!integrity().accesses.isActive) this.skip();
      const rel = relationshipOf((await coreRequest.get(alice.accessesPath).set('Authorization', alice.token)).body.accesses, bob, h.triggerStreamId);
      assert.strictEqual(integrity().accesses.hash(rel), rel.integrity, 'the owner');
      // An app-type data grant reading itself (its clientData passes the
      // credential removal, which now finds nothing to remove).
      const h2 = await runFreshHandshake('peer-app-' + cuid().slice(-6), 'my-app', { accessType: 'app' });
      const aliceRel2 = relationshipOf(await storedAccesses(alice), bob, h2.triggerStreamId);
      const appGrantToken = new URL(aliceRel2.peerEndpoints.counterparty).username;
      const info = await coreRequest.get('/' + bob.username + '/access-info').set('Authorization', appGrantToken);
      assert.strictEqual(info.body.type, 'app', JSON.stringify(info.body));
      const self = (await coreRequest.get(bob.accessesPath + '/' + info.body.id).set('Authorization', appGrantToken)).body.access;
      assert.ok(self?.integrity != null, JSON.stringify(self));
      assert.ok(!JSON.stringify(self.clientData).includes('@'), JSON.stringify(self.clientData));
      assert.strictEqual(integrity().accesses.hash(self), self.integrity, 'the access reading itself');
      const asOwner = (await coreRequest.get(bob.accessesPath + '/' + info.body.id).set('Authorization', bob.token)).body.access;
      assert.strictEqual(integrity().accesses.hash(asOwner), asOwner.integrity, 'the owner of the grant');
    });
  });
});
