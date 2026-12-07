/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC: an accept received through an invite link whose handling is cut on the
 * requester's core (a worker stopped or crashed between two of its writes) is
 * finished by the retry loop, from the record written before it was handled.
 * The cut is simulated by a peer call that never answers: the requester's
 * handling stops there for good, as a process gone would. The loop is driven
 * by hand, its clock past the resume delay.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { buildFetchShim, resolveSupertestPath } = require('./cmc-fetch-shim.cjs');

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
const never = () => new Promise(() => {});

describe('[CMCAR] cmc: an accept whose handling is cut is finished by the retry loop', function () {
  this.timeout(60_000);

  let alice, bob, carol, originalFetch, fixtures, cmc, mall;
  // Requests that never answer while set: (path, parsed body) => boolean.
  let cutWhen = null;
  // Requests delivered whose answer is lost while set (same signature).
  let loseAnswerWhen = null;
  // Requests answered 503 without being delivered while set (same signature).
  let failWhen = null;
  // The consume of this capability access never answers, once: the handling
  // stops between its relationship and the consume, as a process gone would
  // (that window has no peer call to cut).
  let holdConsumeOf = null;
  // The ids `mall.accesses.update` returns for this access id.
  let watchUpdateOf = null;
  const updateReturnedIds = [];
  let originalUpdate = null;
  // The delete of this access id throws, once (a storage error).
  let failDeleteOnceOf = null;
  let originalDelete = null;

  before(async function () {
    await initTests();
    await initCore();
    cmc = require('cmc');
    mall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
    originalFetch = globalThis.fetch;
    const shim = buildFetchShim(originalFetch, global.coreServer);
    globalThis.fetch = async (url, init) => {
      let path = null;
      try { path = resolveSupertestPath(new URL(url)); } catch (_e) { /* not a URL of this core */ }
      let body = null;
      try { body = init?.body != null ? JSON.parse(init.body) : null; } catch (_e) { /* not JSON */ }
      const method = (init?.method ?? 'GET').toUpperCase();
      if (path != null && cutWhen != null && cutWhen(path.split('?')[0], body, method)) return never();
      if (path != null && failWhen != null && failWhen(path.split('?')[0], body, method)) {
        return new Response(JSON.stringify({ error: { id: 'unexpected-error' } }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      // Delivered, but its answer lost on the way back (a connection cut).
      if (path != null && loseAnswerWhen != null && loseAnswerWhen(path.split('?')[0], body, method)) {
        await shim(url, init);
        throw new TypeError('fetch failed');
      }
      return shim(url, init);
    };
    // The plugin's accesses group is shared by every CMC caller of this core
    // (one composed mall per process), so the hold reaches the live handling.
    originalUpdate = mall.accesses.update;
    mall.accesses.update = async function (userId, params) {
      if (holdConsumeOf != null && params?.id === holdConsumeOf && params?.update?.clientData?.cmc?.capability?.state === 'consumed') {
        holdConsumeOf = null;
        return never();
      }
      const updated = await originalUpdate.call(this, userId, params);
      if (watchUpdateOf != null && params?.id === watchUpdateOf) updateReturnedIds.push(updated?.id);
      return updated;
    };
    originalDelete = mall.accesses.delete;
    mall.accesses.delete = async function (userId, params) {
      if (failDeleteOnceOf != null && params?.id === failDeleteOnceOf) {
        failDeleteOnceOf = null;
        throw new Error('storage down');
      }
      return await originalDelete.call(this, userId, params);
    };
    fixtures = getNewFixture();
    alice = await makeActor('alice-' + cuid().slice(-8));
    bob = await makeActor('bob-' + cuid().slice(-8));
    carol = await makeActor('carol-' + cuid().slice(-8));
  });

  after(async function () {
    cutWhen = null;
    loseAnswerWhen = null;
    failWhen = null;
    holdConsumeOf = null;
    watchUpdateOf = null;
    if (originalUpdate != null) mall.accesses.update = originalUpdate;
    failDeleteOnceOf = null;
    if (originalDelete != null) mall.accesses.delete = originalDelete;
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
    const { getUsersRepository } = require('business/src/users/index.ts');
    const id = await (await getUsersRepository()).getUserIdForUsername(username);
    const actor = { id, username, token, eventsPath: '/' + username + '/events', streamsPath: '/' + username + '/streams' };
    await ensureStream(actor.streamsPath, token, { id: ':_cmc:apps:my-app', parentId: ':_cmc:apps', name: 'My App' });
    return actor;
  }

  async function invite (studyId, mode) {
    const triggerStreamId = ':_cmc:apps:my-app:' + studyId;
    await ensureStream(alice.streamsPath, alice.token, { id: triggerStreamId, parentId: ':_cmc:apps:my-app', name: studyId });
    const res = await coreRequest.post(alice.eventsPath).set('Authorization', alice.token).send({
      streamIds: [triggerStreamId],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        ...(mode != null ? { capability: { mode } } : {}),
        request: {
          title: { en: studyId },
          description: { en: 'an accept finished after a cut' },
          consent: { en: 'I consent.' },
          permissions: [{ streamId: 'fertility', level: 'read' }],
        },
        requesterMeta: { username: alice.username, appId: 'my-app' },
      },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const capabilityUrl = res.body.event.content.capabilityUrl;
    const info = await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', new URL(capabilityUrl).username);
    const capabilityId = info.body?.clientData?.cmc?.capabilityId;
    assert.ok(typeof capabilityId === 'string' && capabilityId.length > 0, JSON.stringify(info.body));
    return { requestEventId: res.body.event.id, capabilityUrl, capabilityId, capabilityAccessId: info.body?.id };
  }

  /** The single-use claim of `actor`'s accept on the link runs out (as it does a minute later). */
  async function releaseClaim (capabilityId) {
    const { createHash } = require('node:crypto');
    const { clientFor } = require('messages/src/cluster_kv.ts');
    await clientFor().delete('cmc-accept-claim/' + createHash('sha256').update(alice.id + '/' + capabilityId).digest('hex').slice(0, 32));
  }

  /** Alice's relationship records (`consent/relationship-cmc`) on a scope, by counterparty username. */
  async function aliceRecords (studyId) {
    const res = await coreRequest.get(alice.eventsPath).query({ streams: [':_cmc:apps:my-app:' + studyId], types: ['consent/relationship-cmc'], limit: 100 }).set('Authorization', alice.token);
    const out = {};
    for (const e of res.body?.events ?? []) out[e.content?.counterparty?.username] = e.content;
    return out;
  }

  async function eventOf (actor, eventId) {
    const res = await coreRequest.get(actor.eventsPath + '/' + eventId).set('Authorization', actor.token);
    return res.body?.event ?? null;
  }

  async function inboxRevokesOf (actor) {
    const res = await coreRequest.get(actor.eventsPath).query({ streams: [':_cmc:inbox'], types: ['consent/revoke-cmc'], limit: 100 }).set('Authorization', actor.token);
    return res.body?.events ?? [];
  }

  /** Waits until none of `accessIds` is listed on `actor`'s account (the revoke is handled after its write). */
  async function grantsGone (actor, accessIds) {
    const t0 = Date.now();
    let left;
    while (Date.now() - t0 < 20_000) {
      left = [];
      for (const id of accessIds) if ((await grantOf(actor, id)) != null) left.push(id);
      if (left.length === 0) return true;
      await sleep(50);
    }
    return left;
  }

  /** The `withdrawal` of `actor`'s accept event, waited for (stamped after the grant is deleted). */
  async function withdrawalOf (actor, eventId) {
    const t0 = Date.now();
    let w;
    while (Date.now() - t0 < 20_000) {
      w = (await eventOf(actor, eventId))?.content?.withdrawal;
      if (w != null) return w;
      await sleep(50);
    }
    return w ?? null;
  }

  /** Accept with `actor` while alice's consume of the link never answers: the handling stops after the relationship is made. */
  async function acceptCutBeforeConsume (actor, link, studyId) {
    holdConsumeOf = link.capabilityAccessId;
    let trigger, acceptEventId;
    try {
      acceptEventId = await accept(actor, link.capabilityUrl, studyId);
      trigger = await settledTrigger(actor, acceptEventId);
    } finally {
      const reached = holdConsumeOf == null;
      holdConsumeOf = null;
      assert.ok(reached, 'the handling reached the consume');
    }
    return { trigger, acceptEventId };
  }

  async function accept (actor, capabilityUrl, studyId) {
    const res = await coreRequest.post(actor.eventsPath).set('Authorization', actor.token).send({
      streamIds: [':_cmc:apps:my-app'],
      type: 'consent/accept-cmc',
      content: { capabilityUrl, accessName: 'cmc-grant-' + studyId + '-' + Date.now() },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event.id;
  }

  async function settledTrigger (actor, eventId) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < 20_000) {
      const res = await coreRequest.get(actor.eventsPath + '/' + eventId).set('Authorization', actor.token);
      last = res.body?.event?.content;
      if (last?.status === 'completed' || last?.status === 'failed') return last;
      await sleep(50);
    }
    throw new Error('trigger ' + eventId + ' never settled: ' + JSON.stringify(last));
  }

  async function capabilityOf (capabilityUrl) {
    const info = await coreRequest.get('/' + alice.username + '/access-info').set('Authorization', new URL(capabilityUrl).username);
    assert.strictEqual(info.status, 200, JSON.stringify(info.body));
    return info.body?.clientData?.cmc?.capability;
  }

  async function grantOf (actor, accessId) {
    const res = await coreRequest.get('/' + actor.username + '/accesses').set('Authorization', actor.token);
    return (res.body?.accesses || []).find((a) => a.id === accessId) ?? null;
  }

  async function aliceRelationships (capabilityId) {
    const res = await coreRequest.get('/' + alice.username + '/accesses').set('Authorization', alice.token);
    return (res.body?.accesses || []).filter((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData?.cmc?.capabilityId === capabilityId);
  }

  async function aliceInboxAccepts () {
    const res = await coreRequest.get(alice.eventsPath).query({ streams: [':_cmc:inbox'], types: ['consent/accept-cmc'], limit: 100 }).set('Authorization', alice.token);
    return res.body?.events ?? [];
  }

  async function retryRecordsOf (actor) {
    const rows = await mall.events.get(actor.id, { streams: [{ any: [':_cmc:_internal:retries'] }], limit: 200 });
    return rows.filter((e) => e.type === 'cmc-internal/retry-cmc')
      .map((e) => ({ ...e, opened: cmc.retryQueue.openRecord(actor.id, e).record.content }));
  }
  const aliceRetryRecords = () => retryRecordsOf(alice);

  /** One pass of alice's retry loop as the designated worker runs it, its clock past the resume delay. */
  function runAliceLoop () {
    return runLoopOf(alice, cmc.dispatch.INCOMING_ACCEPT_RESUME_AFTER_MS + 1000);
  }

  /** One pass of `actor`'s retry loop as the designated worker runs it, its clock `aheadMs` from now. */
  async function runLoopOf (actor, aheadMs) {
    const { cmcSelfIdentityFor } = require('api-server/src/methods/helpers/cmcMemberSweep.ts');
    const helpers = require('api-server/src/methods/helpers/cmcCounterpartyVerifier.ts');
    const { claimSingleUseAccept } = require('api-server/src/methods/helpers/cmcAcceptClaim.ts');
    const { peerFetch } = require('business/src/outbound/peerFetch.ts');
    return await cmc.retryQueue.runRetryLoop({
      userId: actor.id,
      deps: {
        mall,
        dispatch: cmc.dispatch.dispatch,
        dispatchDeps: {
          mall,
          fetch: (url, init) => peerFetch(url, init),
          selfIdentityFor: cmcSelfIdentityFor,
          verifyCounterparty: helpers.cmcCounterpartyVerifier(),
          confirmGrant: helpers.cmcGrantConfirmer(),
          peerPolicy: helpers.cmcPeerPolicy(),
          claimAccept: claimSingleUseAccept,
          enqueueRetries: false,
        },
        now: () => Date.now() + aheadMs,
      },
    });
  }

  it('[CAR1] cut before its back-channel left: the accepter is answered, its grant unpaired; the loop finishes the pairing, the inbox copy written once', async function () {
    const { requestEventId, capabilityUrl, capabilityId } = await invite('resumed-1');
    // The requester's back-channel post to bob's inbox never answers: its
    // handling stops there, after the consume, the invite stamp and the copy.
    cutWhen = (path, body, method) => method === 'POST' && path === bob.eventsPath && body?.type === 'consent/back-channel-cmc';
    let trigger;
    try {
      const acceptEventId = await accept(bob, capabilityUrl, 'resumed-1');
      trigger = await settledTrigger(bob, acceptEventId);
    } finally {
      cutWhen = null;
    }
    assert.strictEqual(trigger.status, 'completed', JSON.stringify(trigger));
    const cap = await capabilityOf(capabilityUrl);
    assert.strictEqual(cap.state, 'consumed');
    // What access-info gives the link holder names no access of alice.
    const rels = await aliceRelationships(capabilityId);
    assert.strictEqual(rels.length, 1);
    assert.match(cap.consumedBy, /^[0-9a-f]{32}$/);
    assert.strictEqual(JSON.stringify(cap).includes(rels[0].id), false, 'the link holder never sees the relationship access id');
    assert.strictEqual((await grantOf(bob, trigger.dataGrantAccessId))?.clientData?.cmc?.backChannelApiEndpoint ?? null, null, 'not paired: the back-channel never left');
    const pendingBefore = (await aliceRetryRecords()).filter((r) => r.opened.status === 'pending');
    assert.strictEqual(pendingBefore.length, 1, 'the record of the cut accept is pending');
    assert.strictEqual(pendingBefore[0].opened.lastFailureReason, 'cmc-incoming-accept-unfinished');

    const pass = await runAliceLoop();
    assert.strictEqual(pass.succeeded, 1, JSON.stringify(pass));
    const grant = await grantOf(bob, trigger.dataGrantAccessId);
    assert.ok(typeof grant?.clientData?.cmc?.backChannelApiEndpoint === 'string', 'paired: ' + JSON.stringify(grant?.clientData?.cmc));
    const copies = (await aliceInboxAccepts()).filter((e) => e.content?.backChannelAccessId === rels[0].id);
    assert.strictEqual(copies.length, 1, 'one inbox copy');
    const invited = await coreRequest.get(alice.eventsPath + '/' + requestEventId).set('Authorization', alice.token);
    assert.strictEqual(invited.body?.event?.content?.status, 'accepted');
    assert.strictEqual((await aliceRelationships(capabilityId)).length, 1);
    assert.strictEqual((await aliceRetryRecords()).filter((r) => r.opened.status === 'pending').length, 0);
  });

  it('[CAR3] open link: the requester cut before its back-channel and the accepter\'s answer lost; the redelivery, answered "already accepted by you", keeps the grant; one loop pass on the requester pairs it', async function () {
    const { capabilityUrl, capabilityId } = await invite('resumed-3', 'open-link');
    // The requester's back-channel post to bob never answers (its handling
    // stops there, after the relationship and the inbox copy), and bob's
    // delivery of the accept lands but its answer is lost: bob retries.
    cutWhen = (path, body, method) => method === 'POST' && path === bob.eventsPath && body?.type === 'consent/back-channel-cmc';
    loseAnswerWhen = (path, body, method) => method === 'POST' && path === alice.eventsPath && body?.type === 'consent/accept-cmc';
    let trigger, acceptEventId;
    try {
      acceptEventId = await accept(bob, capabilityUrl, 'resumed-3');
      trigger = await settledTrigger(bob, acceptEventId);
    } finally {
      loseAnswerWhen = null;
    }
    assert.strictEqual(trigger.status, 'failed', JSON.stringify(trigger));
    assert.strictEqual(trigger.failure?.reason, 'cmc-handler-delivery-failed', 'retryable: ' + JSON.stringify(trigger));
    const minted = await coreRequest.get('/' + bob.username + '/accesses').set('Authorization', bob.token);
    const grantId = (minted.body?.accesses || []).find((a) => a.name === trigger.accessName)?.id;
    assert.ok(typeof grantId === 'string', 'the grant is in place: ' + JSON.stringify(trigger));
    const rels = await aliceRelationships(capabilityId);
    assert.strictEqual(rels.length, 1, 'the requester holds the relationship');
    assert.strictEqual((await capabilityOf(capabilityUrl)).state, 'open');

    // Bob's redelivery: the link answers "already accepted by you" (the
    // relationship exists); the grant is kept and the pairing awaited.
    const bobRetry = await runLoopOf(bob, 60_000);
    assert.strictEqual(bobRetry.rescheduled, 1, JSON.stringify(bobRetry));
    const bobRecords = (await retryRecordsOf(bob)).filter((r) => r.opened.status === 'pending');
    assert.strictEqual(bobRecords.length, 1);
    assert.strictEqual(bobRecords[0].opened.lastFailureReason, 'cmc-handler-accept-awaiting-pairing');
    const kept = await grantOf(bob, grantId);
    assert.ok(kept != null, 'the grant is kept');
    assert.strictEqual(kept.clientData?.cmc?.backChannelApiEndpoint ?? null, null, 'not paired yet');

    // The requester's loop finishes the cut handling: the back-channel reaches the kept grant.
    cutWhen = null;
    const pass = await runAliceLoop();
    assert.strictEqual(pass.succeeded, 1, JSON.stringify(pass));
    const grant = await grantOf(bob, grantId);
    assert.ok(typeof grant?.clientData?.cmc?.backChannelApiEndpoint === 'string', 'paired: ' + JSON.stringify(grant?.clientData?.cmc));
    assert.strictEqual((await aliceRelationships(capabilityId)).length, 1, 'one relationship');
    const copies = (await aliceInboxAccepts()).filter((e) => e.content?.backChannelAccessId === rels[0].id);
    assert.strictEqual(copies.length, 1, 'one inbox copy');
    assert.strictEqual((await capabilityOf(capabilityUrl)).state, 'open', 'an open link stays open');

    // Bob's next attempt finds its grant paired: completed, grant kept.
    const bobDone = await runLoopOf(bob, 30 * 60_000);
    assert.strictEqual(bobDone.succeeded, 1, JSON.stringify(bobDone));
    const finalTrigger = await coreRequest.get(bob.eventsPath + '/' + acceptEventId).set('Authorization', bob.token);
    assert.strictEqual(finalTrigger.body?.event?.content?.status, 'completed', JSON.stringify(finalTrigger.body?.event?.content));
    assert.ok((await grantOf(bob, grantId)) != null, 'the paired grant stays');
  });

  it('[CAR2] cut before its relationship was made, another account taking the link meanwhile: one relationship only, the cut accept refused as consumed when run again', async function () {
    const { capabilityUrl, capabilityId } = await invite('resumed-2');
    // The requester's check of bob's grant never answers: bob's accept stops
    // before anything is minted.
    cutWhen = (path, body, method) => method === 'GET' && path === '/' + bob.username + '/access-info';
    let bobTrigger;
    try {
      const bobAccept = await accept(bob, capabilityUrl, 'resumed-2');
      bobTrigger = await settledTrigger(bob, bobAccept);
    } finally {
      cutWhen = null;
    }
    assert.strictEqual(bobTrigger.status, 'completed', 'answered at the budget: ' + JSON.stringify(bobTrigger));
    assert.strictEqual((await capabilityOf(capabilityUrl)).state, 'open');
    // Bob's claim on the link runs out (as it does a minute later).
    const { createHash } = require('node:crypto');
    const { clientFor } = require('messages/src/cluster_kv.ts');
    await clientFor().delete('cmc-accept-claim/' + createHash('sha256').update(alice.id + '/' + capabilityId).digest('hex').slice(0, 32));
    // Carol takes the link.
    const carolTrigger = await settledTrigger(carol, await accept(carol, capabilityUrl, 'resumed-2'));
    assert.strictEqual(carolTrigger.status, 'completed', JSON.stringify(carolTrigger));
    const cap = await capabilityOf(capabilityUrl);
    assert.strictEqual(cap.state, 'consumed');
    const rels = await aliceRelationships(capabilityId);
    assert.deepStrictEqual(rels.map((a) => a.clientData.cmc.counterparty.username), [carol.username]);

    // Bob's cut accept, run again: refused, nothing made for bob.
    const pass = await runAliceLoop();
    assert.strictEqual(pass.failedPermanent, 1, JSON.stringify(pass));
    const records = await aliceRetryRecords();
    const bobs = records.filter((r) => [r.opened.originalContent, r.content?.originalContent].some((c) => c?.from?.username === bob.username && c?.capabilityId === capabilityId));
    assert.strictEqual(bobs.length, 1, JSON.stringify(records.map((r) => r.content)));
    assert.strictEqual(bobs[0].content.status, 'failed-permanent');
    assert.strictEqual(bobs[0].content.lastFailureReason, 'cmc-capability-consumed');
    const after = await aliceRelationships(capabilityId);
    assert.deepStrictEqual(after.map((a) => a.clientData.cmc.counterparty.username), [carol.username], 'one relationship, carol\'s');
    assert.strictEqual((await capabilityOf(capabilityUrl)).consumedBy, cap.consumedBy, 'the link still names carol\'s');
  });

  it('[CAR4] cut after its relationship was made, another account taking the link: run again, the cut accept is refused and its relationship ended on both sides', async function () {
    const link = await invite('resumed-4');
    const { trigger: bobTrigger, acceptEventId: bobAcceptId } = await acceptCutBeforeConsume(bob, link, 'resumed-4');
    assert.strictEqual(bobTrigger.status, 'completed', 'answered at the budget: ' + JSON.stringify(bobTrigger));
    assert.strictEqual((await capabilityOf(link.capabilityUrl)).state, 'open');
    assert.deepStrictEqual((await aliceRelationships(link.capabilityId)).map((a) => a.clientData.cmc.counterparty.username), [bob.username], 'bob\'s relationship made');
    const bobGrant = bobTrigger.dataGrantAccessId;
    assert.ok((await grantOf(bob, bobGrant)) != null);
    await releaseClaim(link.capabilityId);
    const carolTrigger = await settledTrigger(carol, await accept(carol, link.capabilityUrl, 'resumed-4'));
    assert.strictEqual(carolTrigger.status, 'completed', JSON.stringify(carolTrigger));

    const pass = await runAliceLoop();
    assert.strictEqual(pass.failedPermanent, 1, JSON.stringify(pass));
    const bobs = (await aliceRetryRecords()).filter((r) => r.opened.originalContent?.from?.username === bob.username && r.opened.originalContent?.capabilityId === link.capabilityId);
    assert.strictEqual(bobs.length, 1);
    assert.strictEqual(bobs[0].opened.status, 'failed-permanent');
    assert.strictEqual(bobs[0].opened.lastFailureReason, 'cmc-capability-consumed');
    assert.strictEqual(bobs[0].opened.lastFailureDetail?.relationshipEnded, true, JSON.stringify(bobs[0].opened.lastFailureDetail));
    // The requester: carol's relationship only, bob's record ended.
    const rels = await aliceRelationships(link.capabilityId);
    assert.deepStrictEqual(rels.map((a) => a.clientData.cmc.counterparty.username), [carol.username]);
    const records = await aliceRecords('resumed-4');
    assert.strictEqual(records[bob.username]?.state, 'ended', JSON.stringify(records));
    assert.strictEqual(records[bob.username]?.endedBy, 'self');
    assert.strictEqual(records[carol.username]?.state, 'live');
    const invited = await eventOf(alice, link.requestEventId);
    assert.strictEqual(invited.content.status, 'accepted');
    assert.strictEqual(invited.content.acceptedBy?.username, carol.username);
    // The accepter: told through its unpaired grant, which is gone.
    assert.strictEqual(await grantsGone(bob, [bobGrant]), true, 'bob\'s grant deleted');
    assert.strictEqual((await withdrawalOf(bob, bobAcceptId))?.by, 'peer-revoke');
    assert.strictEqual((await inboxRevokesOf(bob)).filter((e) => e.content?.from?.username === alice.username).length, 1);
    // The winner untouched.
    const carolGrant = await grantOf(carol, carolTrigger.dataGrantAccessId);
    assert.ok(typeof carolGrant?.clientData?.cmc?.backChannelApiEndpoint === 'string', 'carol paired: ' + JSON.stringify(carolGrant?.clientData?.cmc));
    const ref = require('node:crypto').createHash('sha256').update('cmc-consumed-by:' + rels[0].id).digest('hex').slice(0, 32);
    assert.strictEqual((await capabilityOf(link.capabilityUrl)).consumedBy, ref, 'the link names carol\'s relationship, by the id GET /accesses lists');
  });

  it('[CAR5] healed in place: bob paired through a first invite, his accept of a second invite on the same scope cut after the heal, carol taking that link: no relationship left between alice and bob on the scope, on either side', async function () {
    const first = await invite('resumed-5');
    const t1 = await settledTrigger(bob, await accept(bob, first.capabilityUrl, 'resumed-5'));
    assert.strictEqual(t1.status, 'completed', JSON.stringify(t1));
    const g0 = t1.dataGrantAccessId;
    assert.ok(typeof (await grantOf(bob, g0))?.clientData?.cmc?.backChannelApiEndpoint === 'string', 'paired through the first invite');
    const [r0] = await aliceRelationships(first.capabilityId);
    assert.ok(r0 != null);

    const second = await invite('resumed-5');
    watchUpdateOf = r0.id;
    let cut;
    try {
      cut = await acceptCutBeforeConsume(bob, second, 'resumed-5');
    } finally {
      watchUpdateOf = null;
    }
    assert.strictEqual(cut.trigger.status, 'completed', JSON.stringify(cut.trigger));
    const g1 = cut.trigger.dataGrantAccessId;
    // Healed in place: the same access, re-pointed to the second link; its
    // update returns the id the accesses list carries.
    assert.ok(updateReturnedIds.length >= 1, 'the relationship was healed');
    assert.deepStrictEqual([...new Set(updateReturnedIds)], [r0.id], 'mall.accesses.update returns the listed id');
    assert.deepStrictEqual((await aliceRelationships(second.capabilityId)).map((a) => a.id), [r0.id]);
    assert.strictEqual((await eventOf(alice, first.requestEventId)).content.status, 'revoked', 'the former invite closed out at the heal');
    await releaseClaim(second.capabilityId);
    const carolTrigger = await settledTrigger(carol, await accept(carol, second.capabilityUrl, 'resumed-5'));
    assert.strictEqual(carolTrigger.status, 'completed', JSON.stringify(carolTrigger));

    const pass = await runAliceLoop();
    assert.strictEqual(pass.failedPermanent, 1, JSON.stringify(pass));
    const res = await coreRequest.get('/' + alice.username + '/accesses').set('Authorization', alice.token);
    const withBob = (res.body?.accesses || []).filter((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData?.cmc?.counterparty?.username === bob.username && a.clientData?.cmc?.scopeStreamId === ':_cmc:apps:my-app:resumed-5');
    assert.deepStrictEqual(withBob, [], 'alice holds no relationship with bob on the scope');
    assert.strictEqual((await aliceRecords('resumed-5'))[bob.username]?.state, 'ended');
    assert.strictEqual(await grantsGone(bob, [g0, g1]), true, 'both of bob\'s grants deleted');
    assert.ok((await withdrawalOf(bob, cut.acceptEventId)) != null, 'the second accept withdrawn');
    const firstAccept = (await coreRequest.get(bob.eventsPath).query({ types: ['consent/accept-cmc'], limit: 100 }).set('Authorization', bob.token)).body?.events?.find((e) => e.content?.dataGrantAccessId === g0);
    assert.ok(firstAccept != null, 'the first accept found');
    assert.ok((await withdrawalOf(bob, firstAccept.id)) != null, 'the first accept withdrawn');
    assert.strictEqual((await eventOf(alice, first.requestEventId)).content.status, 'revoked');
    const taken = await eventOf(alice, second.requestEventId);
    assert.strictEqual(taken.content.status, 'accepted');
    assert.strictEqual(taken.content.acceptedBy?.username, carol.username);
    const carolGrant = await grantOf(carol, carolTrigger.dataGrantAccessId);
    assert.ok(typeof carolGrant?.clientData?.cmc?.backChannelApiEndpoint === 'string', 'carol paired');
  });

  it('[CAR6] the accepter unreachable when its relationship is ended: the requester\'s side ends at once, the notice queued; the next pass delivers it', async function () {
    const link = await invite('resumed-6');
    const { trigger: bobTrigger } = await acceptCutBeforeConsume(bob, link, 'resumed-6');
    assert.strictEqual(bobTrigger.status, 'completed', JSON.stringify(bobTrigger));
    const bobGrant = bobTrigger.dataGrantAccessId;
    await releaseClaim(link.capabilityId);
    assert.strictEqual((await settledTrigger(carol, await accept(carol, link.capabilityUrl, 'resumed-6'))).status, 'completed');

    failWhen = (path, body, method) => method === 'POST' && path === bob.eventsPath && body?.type === 'consent/revoke-cmc';
    let pass;
    try {
      pass = await runAliceLoop();
    } finally {
      failWhen = null;
    }
    assert.strictEqual(pass.failedPermanent, 1, JSON.stringify(pass));
    assert.deepStrictEqual((await aliceRelationships(link.capabilityId)).map((a) => a.clientData.cmc.counterparty.username), [carol.username], 'ended at once on the requester');
    assert.strictEqual((await aliceRecords('resumed-6'))[bob.username]?.state, 'ended');
    const queued = (await aliceRetryRecords()).filter((r) => r.opened.status === 'pending' && r.opened.originalType === 'consent/revoke-cmc' && r.opened.delivery?.body?.content?.scopeStreamId === ':_cmc:apps:my-app:resumed-6');
    assert.strictEqual(queued.length, 1, 'one notice queued');
    assert.ok((await grantOf(bob, bobGrant)) != null, 'not told yet');

    await runLoopOf(alice, 10 * 60_000);
    assert.strictEqual((await aliceRetryRecords()).filter((r) => r.opened.status === 'pending' && r.opened.originalType === 'consent/revoke-cmc').length, 0, 'the notice delivered');
    assert.strictEqual(await grantsGone(bob, [bobGrant]), true, 'bob\'s grant deleted once the notice lands');
  });

  it('[CAR7] the delete of the losing relationship throws once: retried, the next pass ends it; the accepter told once', async function () {
    const link = await invite('resumed-7');
    const { trigger: bobTrigger, acceptEventId: bobAcceptId } = await acceptCutBeforeConsume(bob, link, 'resumed-7');
    assert.strictEqual(bobTrigger.status, 'completed', JSON.stringify(bobTrigger));
    const bobGrant = bobTrigger.dataGrantAccessId;
    const [bobRel] = await aliceRelationships(link.capabilityId);
    assert.strictEqual(bobRel?.clientData?.cmc?.counterparty?.username, bob.username);
    await releaseClaim(link.capabilityId);
    assert.strictEqual((await settledTrigger(carol, await accept(carol, link.capabilityUrl, 'resumed-7'))).status, 'completed');

    failDeleteOnceOf = bobRel.id;
    let first;
    try {
      first = await runAliceLoop();
    } finally {
      const reached = failDeleteOnceOf == null;
      failDeleteOnceOf = null;
      assert.ok(reached, 'the delete was attempted');
    }
    assert.strictEqual(first.rescheduled, 1, JSON.stringify(first));
    const pendingRecord = (await aliceRetryRecords()).filter((r) => r.opened.status === 'pending' && r.opened.originalContent?.from?.username === bob.username && r.opened.originalContent?.capabilityId === link.capabilityId);
    assert.strictEqual(pendingRecord.length, 1);
    assert.strictEqual(pendingRecord[0].opened.lastFailureReason, 'cmc-revoke-delete-failed');
    assert.ok((await aliceRelationships(link.capabilityId)).some((a) => a.id === bobRel.id), 'the access survived its delete');
    // Nothing posted while the access survives: the grant stays alive for the next run's grant check.
    assert.strictEqual((await aliceRetryRecords()).filter((r) => r.opened.originalType === 'consent/revoke-cmc' && r.opened.delivery?.body?.content?.scopeStreamId === ':_cmc:apps:my-app:resumed-7').length, 0, 'no notice queued');
    assert.strictEqual((await inboxRevokesOf(bob)).filter((e) => e.content?.scopeStreamId === ':_cmc:apps:my-app:resumed-7').length, 0, 'bob not told yet');
    assert.ok((await grantOf(bob, bobGrant)) != null, 'bob\'s grant alive');

    const second = await runLoopOf(alice, 60 * 60_000);
    assert.strictEqual(second.failedPermanent, 1, JSON.stringify(second));
    const settled = (await aliceRetryRecords()).filter((r) => r.opened.originalContent?.from?.username === bob.username && r.opened.originalContent?.capabilityId === link.capabilityId);
    assert.strictEqual(settled.length, 1);
    assert.strictEqual(settled[0].opened.lastFailureReason, 'cmc-capability-consumed', JSON.stringify(settled[0].opened.lastFailureDetail));
    assert.strictEqual(settled[0].opened.lastFailureDetail?.relationshipEnded, true);
    assert.deepStrictEqual((await aliceRelationships(link.capabilityId)).map((a) => a.clientData.cmc.counterparty.username), [carol.username], 'bob\'s relationship gone');
    assert.strictEqual((await aliceRecords('resumed-7'))[bob.username]?.state, 'ended');
    assert.strictEqual(await grantsGone(bob, [bobGrant]), true, 'bob\'s grant deleted');
    assert.strictEqual((await withdrawalOf(bob, bobAcceptId))?.by, 'peer-revoke');
    const notices = (await inboxRevokesOf(bob)).filter((e) => e.content?.scopeStreamId === ':_cmc:apps:my-app:resumed-7');
    assert.strictEqual(notices.length, 1, 'told once');
  });
});
