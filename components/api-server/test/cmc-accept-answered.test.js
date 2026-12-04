/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC: an accept delivered through a single-use invite link is answered once
 * the requester's core handled it. The accepting side marks its trigger
 * `completed` on that answer, so a client reading the link right after its
 * accept completed finds it consumed, even when the requester's handling is
 * slow (a core that just restarted: cold caches, slow peer calls). The slow
 * handling is simulated by delaying the accepter's `access-info` answers,
 * which the requester's core reads to verify the accepter and its grant, and
 * the back-channel post to the accepter's inbox.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { buildFetchShim, resolveSupertestPath } = require('./cmc-fetch-shim.cjs');

const POLL_INTERVAL_MS = 20;
const POLL_TIMEOUT_MS = 20_000;
const PEER_DELAY_MS = 800;

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

describe('[CMCAA] cmc: an accept through an invite link is answered once handled', function () {
  this.timeout(60_000);

  let alice, bob, originalFetch, fixtures;
  let delayedPaths = new Set();

  before(async function () {
    await initTests();
    await initCore();
    originalFetch = globalThis.fetch;
    const shim = buildFetchShim(originalFetch, global.coreServer);
    globalThis.fetch = async (url, init) => {
      let path = null;
      try { path = resolveSupertestPath(new URL(url)); } catch (_e) { /* not a URL of this core */ }
      if (path != null && delayedPaths.has(path.split('?')[0])) await sleep(PEER_DELAY_MS);
      return shim(url, init);
    };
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

  async function ensureStream (path, token, params) {
    const res = await coreRequest.post(path).set('Authorization', token).send(params);
    if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
      throw new Error('ensureStream(' + params.id + ') failed: ' + res.status + ' ' + JSON.stringify(res.body));
    }
  }

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    const actor = { id: u.attrs.id, username, token, eventsPath: '/' + username + '/events', streamsPath: '/' + username + '/streams' };
    await ensureStream(actor.streamsPath, token, { id: ':_cmc:apps:my-app', parentId: ':_cmc:apps', name: 'My App' });
    return actor;
  }

  async function invite (studyId) {
    const triggerStreamId = ':_cmc:apps:my-app:' + studyId;
    await ensureStream(alice.streamsPath, alice.token, { id: triggerStreamId, parentId: ':_cmc:apps:my-app', name: studyId });
    const res = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({
      streamIds: [triggerStreamId],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: {
          title: { en: studyId },
          description: { en: 'accept answered once handled' },
          consent: { en: 'I consent.' },
          permissions: [{ streamId: 'fertility', level: 'read' }],
        },
        requesterMeta: { username: alice.username, appId: 'my-app' },
      },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return { requestEventId: res.body.event.id, capabilityUrl: res.body.event.content.capabilityUrl };
  }

  async function accept (capabilityUrl, studyId) {
    const res = await coreRequest.post(bob.eventsPath).set('Authorization', bob.token).send({
      streamIds: [':_cmc:apps:my-app'],
      type: 'consent/accept-cmc',
      content: { capabilityUrl, accessName: 'cmc-grant-' + studyId + '-' + Date.now() },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event.id;
  }

  /** Bob's trigger as soon as it settles, polled the way a client polls it (tight). */
  async function settledTrigger (eventId) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < POLL_TIMEOUT_MS) {
      const res = await coreRequest.get(bob.eventsPath + '/' + eventId).set('Authorization', bob.token);
      last = res.body?.event?.content;
      if (last?.status === 'completed' || last?.status === 'failed') return last;
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error('trigger ' + eventId + ' never settled: ' + JSON.stringify(last));
  }

  async function capabilityState (capabilityUrl) {
    const capToken = new URL(capabilityUrl).username;
    const info = await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', capToken);
    assert.strictEqual(info.status, 200, JSON.stringify(info.body));
    return info.body?.clientData?.cmc?.capability?.state;
  }

  it('[CAA1] once the accepting side reads its accept completed, the single-use link reads consumed and the invite accepted', async function () {
    const { requestEventId, capabilityUrl } = await invite('answered-1');
    assert.strictEqual(await capabilityState(capabilityUrl), 'open', 'fixture: the link is open before the accept');
    // The accepter's identity and grant checks, and the back-channel post to its inbox.
    delayedPaths = new Set(['/' + bob.username + '/access-info', '/' + bob.username + '/events']);
    try {
      const acceptEventId = await accept(capabilityUrl, 'answered-1');
      const trigger = await settledTrigger(acceptEventId);
      assert.strictEqual(trigger.status, 'completed', JSON.stringify(trigger));
      // At once, no polling: what a client reads right after its accept.
      assert.strictEqual(await capabilityState(capabilityUrl), 'consumed');
      const invited = await coreRequest.get(alice.eventsPath + '/' + requestEventId).set('Authorization', alice.token);
      assert.strictEqual(invited.body?.event?.content?.status, 'accepted', JSON.stringify(invited.body?.event?.content));
      // And the back-channel is on the accepter's grant (what keeps the grant
      // when a redelivery meets the consumed link).
      const accesses = await coreRequest.get('/' + bob.username + '/accesses').set('Authorization', bob.token);
      const grant = (accesses.body?.accesses || []).find((a) => a.id === trigger.dataGrantAccessId);
      assert.ok(grant != null, 'the grant ' + trigger.dataGrantAccessId + ' is listed');
      const backChannel = grant.clientData?.cmc?.backChannelApiEndpoint;
      assert.ok(typeof backChannel === 'string' && backChannel.length > 0, 'no back-channel on the grant: ' + JSON.stringify(grant.clientData?.cmc));
    } finally {
      delayedPaths = new Set();
    }
  });

  it('[CAA2] the delivered accept\'s answer carries the event as written, not the requester\'s outcome fields', async function () {
    const { capabilityUrl } = await invite('answered-2');
    const capToken = new URL(capabilityUrl).username;
    const capabilityId = new URL(capabilityUrl).pathname.split('/').filter((s) => s.length > 0).pop();
    const info = await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', capToken);
    const responsesStreamId = (info.body?.permissions || [])
      .map((p) => p.streamId).find((s) => typeof s === 'string' && s.startsWith(':_cmc:_internal:responses:'));
    assert.ok(responsesStreamId != null, 'fixture: the link writes on a responses stream: ' + JSON.stringify(info.body?.permissions) + ' ' + capabilityId);
    // An accept the handler refuses (no granted access): the answer is still
    // the event as written, with no failure detail of this account.
    const res = await coreRequest.post('/' + alice.username + '/events').set('Authorization', capToken).send({
      streamIds: [responsesStreamId],
      type: 'consent/accept-cmc',
      content: { from: { username: bob.username, host: 'x.pryv.me' } },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const content = res.body?.event?.content ?? {};
    assert.strictEqual(content.failure, undefined, JSON.stringify(content));
    assert.strictEqual(content.backChannelAccessId, undefined, JSON.stringify(content));
    assert.notStrictEqual(content.status, 'failed', JSON.stringify(content));
  });
});
