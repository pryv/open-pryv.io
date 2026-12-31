/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC accept: JSON fetched from the peer holding a lone UTF-16 surrogate.
 *
 * [PJSA] covers: the offer the accepter's core reads behind the capability
 * URL, and the requester's answer to the delivered accept, as a peer could
 * send them (a `\uXXXX` escape of a lone surrogate). The API refuses such text
 * in request input; these answers are fetched by the core itself and parts of
 * them are written through the mall. An offer holding one fails the accept
 * (`cmc-handler-offer-read-failed`, the place named) with nothing created; an
 * answer holding one is read as no body. An offer with emoji is accepted.
 *
 * Pattern C: initCore + coreRequest + getNewFixture + cuid, with the shared
 * in-process fetch shim, wrapped to stand for the peer's answers.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 15_000;
const HIGH = '\ud800';
const LOW = '\udc00';
const EMOJI = '😀';
const NUL = '\u0000';

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// Every string and key in `value`.
function collectStrings (value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value != null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) { out.push(k); collectStrings(v, out); }
  }
  return out;
}

// A response as the peer would send it: the body's text, a lone surrogate
// written as its escape (JSON.stringify), parsed again by json().
function peerResponse (status, body) {
  const text = JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, async json () { return JSON.parse(text); }, async text () { return text; } };
}

async function ensureStream (path, token, params) {
  const res = await coreRequest.post(path).set('Authorization', token).send(params);
  if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
    throw new Error('ensureStream(' + params.id + ') failed: ' + res.status + ' ' + JSON.stringify(res.body));
  }
}

describe('[PJSA] cmc accept: JSON fetched from the peer holding a lone UTF-16 surrogate', function () {
  this.timeout(120_000);

  let alice, bob, originalFetch, fixtures;
  // Capability token -> how the peer's answers are altered for that invite.
  // Kept for the whole suite: a retry of a failed accept meets the same peer.
  const peers = new Map();

  before(async function () {
    await initTests();
    await initCore();
    originalFetch = globalThis.fetch;
    const shim = buildFetchShim(originalFetch, global.coreServer);
    globalThis.fetch = async function peerShim (url, init) {
      let u;
      try { u = new URL(url); } catch (_e) { return shim(url, init); }
      const token = decodeURIComponent(u.username || '') || (init?.headers?.authorization ?? '');
      const peer = peers.get(token);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (peer?.offer != null && method === 'GET' && u.pathname.endsWith('/events') && u.search.includes(encodeURIComponent('consent/request-cmc'))) {
        const res = await shim(url, init);
        const body = JSON.parse(await res.text());
        if (Array.isArray(body.events) && body.events[0] != null) peer.offer(body.events[0]);
        return peerResponse(res.status, body);
      }
      if (peer?.acceptAnswer != null && method === 'POST' && u.pathname.endsWith('/events') && String(init?.body ?? '').includes('consent/accept-cmc')) {
        return peerResponse(peer.acceptAnswer.status, peer.acceptAnswer.body);
      }
      return shim(url, init);
    };
    fixtures = getNewFixture();
    alice = await makeActor('pjsa-a-' + cuid().slice(-8));
    bob = await makeActor('pjsa-b-' + cuid().slice(-8));
  });

  after(async function () {
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    const actor = { username, token, streamsPath: '/' + username + '/streams', eventsPath: '/' + username + '/events', accessesPath: '/' + username + '/accesses' };
    await ensureStream(actor.streamsPath, token, { id: ':_cmc:apps:my-app', parentId: ':_cmc:apps', name: 'My App' });
    return actor;
  }

  // Alice offers, the peer's answers are altered as `peer` says, Bob accepts;
  // returns Bob's settled trigger.
  async function offerAndAccept (peer) {
    const scope = ':_cmc:apps:my-app:pjsa-' + cuid().slice(-8);
    await ensureStream(alice.streamsPath, alice.token, { id: scope, parentId: ':_cmc:apps:my-app', name: scope });
    const reqRes = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({
      streamIds: [scope],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: { title: { en: 'PJSA' }, description: { en: 'd' }, consent: { en: 'I consent.' }, permissions: [{ streamId: 'fertility', level: 'read' }] },
        requesterMeta: { username: alice.username, appId: 'my-app', displayName: 'Dr A' },
      },
    });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const capabilityUrl = reqRes.body.event.content.capabilityUrl;
    peers.set(decodeURIComponent(new URL(capabilityUrl).username), peer);
    const accRes = await coreRequest.post(bob.eventsPath).set('Authorization', bob.token).send({
      streamIds: [':_cmc:apps:my-app'],
      type: 'consent/accept-cmc',
      content: { capabilityUrl, accessName: 'pjsa-grant-' + cuid().slice(-8) },
    });
    assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
    const t0 = Date.now();
    while (Date.now() - t0 < POLL_TIMEOUT_MS) {
      const res = await coreRequest.get(bob.eventsPath + '/' + accRes.body.event.id).set('Authorization', bob.token);
      const content = res.body?.event?.content ?? {};
      if (content.status === 'completed' || content.status === 'failed') return { trigger: res.body.event };
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error('accept did not settle: ' + accRes.body.event.id);
  }

  async function grantsOf (trigger) {
    const res = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return (res.body.accesses || []).filter((a) => a.clientData?.cmc?.acceptEventId === trigger.id);
  }

  async function bobStreamIds () {
    const res = await coreRequest.get(bob.streamsPath).set('Authorization', bob.token).query({ parentId: ':_cmc:apps:my-app' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return collectStrings(res.body.streams).filter((s) => !s.isWellFormed() || s.includes('�') || s.includes(NUL));
  }

  for (const [code, label, mutate, path, what] of [
    ['PJSA1', 'originStreamId', (o) => { o.content.originStreamId += HIGH; }, 'events[0].content.originStreamId'],
    ['PJSA2', 'requesterMeta.appId', (o) => { o.content.requesterMeta.appId = 'my' + LOW + 'app'; }, 'events[0].content.requesterMeta.appId'],
    ['PJSA3', 'the offer event id', (o) => { o.id += HIGH; }, 'events[0].id'],
    ['PJSA4', 'requesterMeta.displayName', (o) => { o.content.requesterMeta.displayName = 'Dr ' + LOW; }, 'events[0].content.requesterMeta.displayName'],
    ['PJSA5', 'an offered permission stream id', (o) => { o.content.request.permissions[0].streamId = 'fert' + HIGH; }, 'events[0].content.request.permissions[0].streamId'],
    ['PJSA6', 'requesterUserId', (o) => { o.content.requesterUserId = 'u' + LOW; }, 'events[0].content.requesterUserId'],
    ['PJSA9', 'originStreamId (a NUL character)', (o) => { o.content.originStreamId += NUL; }, 'events[0].content.originStreamId', 'a NUL character'],
  ]) {
    it('[' + code + '] an offer holding one in ' + label + ' fails the accept with the place named, nothing is created', async function () {
      const { trigger } = await offerAndAccept({ offer: mutate });
      assert.strictEqual(trigger.content.status, 'failed', JSON.stringify(trigger.content));
      assert.strictEqual(trigger.content.failure?.reason, 'cmc-handler-offer-read-failed', JSON.stringify(trigger.content));
      assert.ok(String(trigger.content.failure?.detail?.message).includes(path + ' holds ' + (what ?? 'a lone UTF-16 surrogate')), JSON.stringify(trigger.content));
      assert.ok(collectStrings(trigger).every((s) => s.isWellFormed()), 'the trigger as stored is valid text');
      assert.deepStrictEqual(await grantsOf(trigger), []);
      assert.deepStrictEqual(await bobStreamIds(), []);
    });
  }

  it('[PJSA7] a 4xx answer to the delivered accept holding one: rejected, recorded without its body, no grant left', async function () {
    const { trigger } = await offerAndAccept({ acceptAnswer: { status: 400, body: { error: { id: 'invalid-parameters-format', message: 'bad ' + HIGH } } } });
    assert.strictEqual(trigger.content.status, 'failed', JSON.stringify(trigger.content));
    assert.strictEqual(trigger.content.failure?.reason, 'cmc-handler-delivery-rejected', JSON.stringify(trigger.content));
    assert.strictEqual(trigger.content.failure?.detail?.status, 400);
    assert.strictEqual(trigger.content.failure?.detail?.body, null);
    assert.ok(collectStrings(trigger).every((s) => s.isWellFormed()), 'the trigger as stored is valid text');
    assert.deepStrictEqual(await grantsOf(trigger), []);
  });

  it('[PJSA10] a 4xx answer to the delivered accept holding a NUL: the trigger settles, recorded without the body', async function () {
    const { trigger } = await offerAndAccept({ acceptAnswer: { status: 400, body: { error: { id: 'invalid-parameters-format', message: 'bad ' + NUL } } } });
    assert.strictEqual(trigger.content.status, 'failed', JSON.stringify(trigger.content));
    assert.strictEqual(trigger.content.failure?.reason, 'cmc-handler-delivery-rejected', JSON.stringify(trigger.content));
    assert.strictEqual(trigger.content.failure?.detail?.body, null);
    assert.deepStrictEqual(await grantsOf(trigger), []);
  });

  it('[PJSA8] an offer with emoji in displayName and appId is accepted', async function () {
    const { trigger } = await offerAndAccept({ offer: (o) => { o.content.requesterMeta.displayName = 'Dr ' + EMOJI; o.content.requesterMeta.appId = 'my-app-' + EMOJI; } });
    assert.strictEqual(trigger.content.status, 'completed', JSON.stringify(trigger.content));
    assert.strictEqual((await grantsOf(trigger)).length, 1);
  });
});
