/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — retry queue tests.
 *
 * [CMCRQ] covers backoff math, enqueue policy (skip non-retryable),
 * processRetryEvent state-machine, and the full runRetryLoop pass.
 */

const assert = require('node:assert/strict');
const {
  MAX_ATTEMPTS,
  MAX_DELAY_MS,
  BACKOFF_BASE_MS,
  BACKOFF_MULTIPLIER,
  DELIVERY_MAX_ATTEMPTS,
  DELIVERY_MAX_DELAY_MS,
  DELIVERY_BACKOFF_BASE_MS,
  nextAttemptAt,
  nextDeliveryAttemptAt,
  isRetryableReason,
  enqueueRetry,
  enqueueDelivery,
  processRetryEvent,
  runRetryLoop,
} = require('../src/retryQueue.ts');
const { assertEventUpdateShape, fakeUpdateWithMerge } = require('./_fake-assertions.cjs');
const { openedContent } = require('./_seal.js');

function fakeMall () {
  const events = new Map();
  let seq = 0;
  return {
    events: {
      async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); },
      async create (_userId, params) {
        // The queue mints the id itself (the envelope context names it).
        const id = params.id ?? 'r-' + (++seq);
        const ev = { ...params, id };
        events.set(id, ev);
        return ev;
      },
      async update (_userId, params) {
        assertEventUpdateShape(params);
        const ev = events.get(params.id);
        if (ev == null) throw new Error('no event ' + params.id);
        Object.assign(ev, params);
        if (params.content != null) {
          ev.content = { ...params.content };
        }
        return ev;
      },
      async get (_userId, params) {
        // The real mall takes stream queries only: a bare id resolves no store.
        assert.ok(params?.streams == null || params.streams.every((q) => q != null && typeof q === 'object'),
          'mall.events.get needs stream queries ({ any: [...] }), got ' + JSON.stringify(params?.streams));
        return Array.from(events.values());
      },
    },
    _events: events,
  };
}

// A received accept, as the requester's core records it: on the capability's
// responses stream (an accept on `:_cmc:inbox` is the server's own mirror,
// never retried, see [RQ30]).
const RESPONSES_STREAM = ':_cmc:_internal:responses:cap-1';

function makeTrigger () {
  return {
    id: 'orig-1',
    type: 'consent/accept-cmc',
    streamIds: [RESPONSES_STREAM],
    content: { capabilityUrl: 'https://t@peer.example.com/' },
  };
}

describe('[CMCRQ] cmc/retryQueue', () => {
  describe('[CMCRQ-BO] backoff math', () => {
    it('[RQ01] nextAttemptAt grows geometrically and caps at MAX_DELAY_MS', () => {
      const now = 100000;
      assert.equal(nextAttemptAt({ attempts: 1, now }) - now, BACKOFF_BASE_MS);
      assert.equal(nextAttemptAt({ attempts: 2, now }) - now, BACKOFF_BASE_MS * BACKOFF_MULTIPLIER);
      assert.equal(nextAttemptAt({ attempts: 3, now }) - now, BACKOFF_BASE_MS * BACKOFF_MULTIPLIER * BACKOFF_MULTIPLIER);
      // High attempt count caps at MAX_DELAY_MS.
      assert.equal(nextAttemptAt({ attempts: 99, now }) - now, MAX_DELAY_MS);
    });
  });

  describe('[CMCRQ-RB] isRetryableReason', () => {
    it('[RQ02] non-retryable reasons are non-retryable', () => {
      assert.equal(isRetryableReason('cmc-handler-wrong-type'), false);
      assert.equal(isRetryableReason('cmc-handler-counterparty-unknown'), false);
      assert.equal(isRetryableReason('cmc-handler-delivery-rejected'), false);
      assert.equal(isRetryableReason('cmc-system-counterparty-access-not-found'), false);
      assert.equal(isRetryableReason('cmc-chat-no-remote-apiendpoint'), false);
      assert.equal(isRetryableReason('cmc-handler-data-grant-name-conflict'), false);
      assert.equal(isRetryableReason('cmc-capability-invalidated'), false);
      assert.equal(isRetryableReason('cmc-capability-invalid'), false);
      assert.equal(isRetryableReason('cmc-capability-consumed'), false);
      assert.equal(isRetryableReason('cmc-capability-already-accepted-by-you'), false);
    });
    it('[RQAS1] refused permission sets are non-retryable (a replay runs without the accepting access)', () => {
      assert.equal(isRetryableReason('cmc-offer-invalid-permissions'), false);
      assert.equal(isRetryableReason('cmc-offer-invalid-permissions', { message: 'm', data: { param: ':_system:language' } }), false);
      assert.equal(isRetryableReason('cmc-granted-permissions-not-subset'), false);
      assert.equal(isRetryableReason('cmc-insufficient-permissions'), false);
    });
    it('[RVEC] an accept refused for an unproved email is not retried (the person accepts again)', () => {
      assert.equal(isRetryableReason('cmc-verified-email-required'), false);
    });
    it('[SLGCF] a slug conflict is not retried; a conflict check that could not be made is', () => {
      assert.equal(isRetryableReason('cmc-counterparty-identity-conflict', { cause: 'live-relationship' }), false);
      assert.equal(isRetryableReason('cmc-counterparty-conflict-check-failed', { cause: 'accesses-unreadable' }), true);
    });
    it('[RQ03] delivery-failed with peer 5xx / network / timeout is retryable', () => {
      assert.equal(isRetryableReason('cmc-handler-delivery-failed', { peerReason: 'http-5xx' }), true);
      assert.equal(isRetryableReason('cmc-handler-delivery-failed', { peerReason: 'network' }), true);
      assert.equal(isRetryableReason('cmc-handler-delivery-failed', { peerReason: 'timeout' }), true);
    });
    it('[RQ04] delivery-failed with peer 4xx is non-retryable', () => {
      assert.equal(isRetryableReason('cmc-handler-delivery-failed', { peerReason: 'http-4xx' }), false);
    });
  });

  describe('[CMCRQ-EQ] enqueueRetry', () => {
    it('[RQ05] enqueues a retry event with attempts=1 + correct nextAttemptAfter', async () => {
      const mall = fakeMall();
      const now = 1_000_000;
      const ev = await enqueueRetry({
        userId: 'u1',
        trigger: makeTrigger(),
        failureReason: 'cmc-handler-delivery-failed',
        failureDetail: { peerReason: 'http-5xx' },
        deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => now },
      });
      assert.notEqual(ev, null);
      assert.equal(ev.type, 'cmc-internal/retry-cmc');
      assert.deepEqual(ev.streamIds, [':_cmc:_internal:retries']);
      assert.equal(ev.content.attempts, 1);
      assert.equal(ev.content.status, 'pending');
      assert.equal(ev.content.originalEventId, 'orig-1');
      assert.equal(ev.content.originalType, 'consent/accept-cmc');
      assert.equal(ev.content.nextAttemptAfter, now + BACKOFF_BASE_MS);
      // time stamped on the retry event itself (unix seconds = now ms / 1000)
      // — without it the retry-scheduler's time-ordered query
      // (runRetryLoop) would miss the event entirely.
      assert.equal(ev.time, now / 1000);
    });
    it('[RQ06] returns null + does NOT enqueue when reason is non-retryable', async () => {
      const mall = fakeMall();
      const ev = await enqueueRetry({
        userId: 'u1',
        trigger: makeTrigger(),
        failureReason: 'cmc-handler-counterparty-unknown',
        deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 },
      });
      assert.equal(ev, null);
      assert.equal(mall._events.size, 0);
    });
    it('[RQ07] returns null when 4xx delivery rejected is the reason', async () => {
      const mall = fakeMall();
      const ev = await enqueueRetry({
        userId: 'u1',
        trigger: makeTrigger(),
        failureReason: 'cmc-handler-delivery-failed',
        failureDetail: { peerReason: 'http-4xx' },
        deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 },
      });
      assert.equal(ev, null);
    });
    it('[RQ34] notBeforeMs holds the first attempt back, never brings it forward', async () => {
      const now = 1_000_000;
      const held = await enqueueRetry({
        userId: 'u1',
        trigger: makeTrigger(),
        failureReason: 'cmc-incoming-accept-unfinished',
        notBeforeMs: 120_000,
        deps: { mall: fakeMall(), dispatch: async () => ({}), dispatchDeps: {}, now: () => now },
      });
      assert.equal(held.content.nextAttemptAfter, now + 120_000);
      // A peer's Retry-After further out than notBeforeMs wins.
      const later = await enqueueRetry({
        userId: 'u1',
        trigger: makeTrigger(),
        failureReason: 'cmc-handler-delivery-failed',
        failureDetail: { peerReason: 'http-retry-later', retryAfterMs: 300_000 },
        notBeforeMs: 120_000,
        deps: { mall: fakeMall(), dispatch: async () => ({}), dispatchDeps: {}, now: () => now },
      });
      assert.equal(later.content.nextAttemptAfter, now + 300_000);
      const none = await enqueueRetry({
        userId: 'u1',
        trigger: makeTrigger(),
        failureReason: 'cmc-handler-delivery-failed',
        notBeforeMs: 0,
        deps: { mall: fakeMall(), dispatch: async () => ({}), dispatchDeps: {}, now: () => now },
      });
      assert.equal(none.content.nextAttemptAfter, now + BACKOFF_BASE_MS);
    });
    it('[RQ35] settleRecord marks a record handled live, credentials scrubbed; the next pass prunes it', async () => {
      const { settleRecord } = require('../src/retryQueue.ts');
      const mall = fakeMall();
      mall.events.delete = async (_u, ev) => { mall._events.delete(ev.id); };
      const ev = await enqueueRetry({
        userId: 'u1',
        trigger: makeTrigger(),
        failureReason: 'cmc-incoming-accept-unfinished',
        notBeforeMs: 120_000,
        deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 },
      });
      assert.equal(openedContent('u1', mall._events.get(ev.id)).originalContent.capabilityUrl, 'https://t@peer.example.com/', 'sealed while pending');
      await settleRecord({ userId: 'u1', record: ev, deps: { mall, now: () => 1000 } });
      const c = mall._events.get(ev.id).content;
      assert.equal(c.status, 'succeeded');
      assert.equal(c.settledReason, 'handled-live');
      assert.equal(JSON.stringify(c).includes('t@peer'), false, 'no credential left');
      assert.equal(JSON.stringify(c).includes('sealed:'), false, 'nothing sealed left either');
      const pass = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('never dispatched'); }, dispatchDeps: {}, now: () => 2000 } });
      assert.equal(pass.processed, 0);
      assert.equal(pass.pendingTotal, 0);
      assert.equal(mall._events.has(ev.id), false, 'pruned');
    });
    it('[RQ36] rearmRecord turns the record into the retry of a live failure: one record, the real reason, the normal schedule', async () => {
      const { rearmRecord } = require('../src/retryQueue.ts');
      const mall = fakeMall();
      const ev = await enqueueRetry({
        userId: 'u1',
        trigger: makeTrigger(),
        failureReason: 'cmc-incoming-accept-unfinished',
        notBeforeMs: 120_000,
        deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 },
      });
      await rearmRecord({ userId: 'u1', record: ev, failureReason: 'cmc-incoming-accept-grant-unreadable', failureDetail: { cause: 'http-503' }, deps: { mall, now: () => 10_000 } });
      assert.equal(mall._events.size, 1);
      const c = openedContent('u1', mall._events.get(ev.id));
      assert.equal(c.status, 'pending');
      assert.equal(c.attempts, 1);
      assert.equal(c.lastFailureReason, 'cmc-incoming-accept-grant-unreadable');
      assert.deepEqual(c.lastFailureDetail, { cause: 'http-503' });
      assert.equal(c.nextAttemptAfter, 10_000 + BACKOFF_BASE_MS);
      assert.equal(c.originalContent.capabilityUrl, 'https://t@peer.example.com/', 'still sealed and usable');
      assert.equal(JSON.stringify(mall._events.get(ev.id).content).includes('t@peer'), false, 'stored sealed');
      // A Retry-After is honoured as for an enqueue.
      await rearmRecord({ userId: 'u1', record: ev, failureReason: 'cmc-incoming-accept-grant-unreadable', failureDetail: { peerReason: 'http-retry-later', retryAfterMs: 60_000 }, deps: { mall, now: () => 10_000 } });
      assert.equal(openedContent('u1', mall._events.get(ev.id)).nextAttemptAfter, 70_000);
    });
  });

  describe('[CMCRQ-PR] processRetryEvent', () => {
    function makeRetryEvent (overrides = {}) {
      return {
        id: 'r-1',
        content: {
          originalEventId: 'orig-1',
          originalType: 'consent/accept-cmc',
          originalStreamIds: [RESPONSES_STREAM],
          originalContent: { capabilityUrl: 'https://t@peer.example.com/' },
          attempts: 1,
          nextAttemptAfter: 0,
          status: 'pending',
          ...overrides,
        },
      };
    }

    it('[RQ30] a retried accept authored by the server is refused, never dispatched: the inbox mirror of a received accept', async () => {
      const mall = fakeMall();
      const dispatched = [];
      const dispatch = async ({ event }) => { dispatched.push(event); return { handled: true, status: 'completed' }; };
      // The mirror as the mall stores it: on `:_cmc:inbox`, createdBy `system`.
      mall._events.set('r-1', makeRetryEvent({ originalStreamIds: [':_cmc:inbox'], originalCreatedBy: 'system' }));
      let r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000 } });
      assert.equal(r.outcome, 'failed-permanent');
      assert.equal(dispatched.length, 0, 'never dispatched');
      let stored = mall._events.get('r-1');
      assert.equal(stored.content.status, 'failed-permanent');
      assert.equal(stored.content.lastFailureReason, 'cmc-retry-system-authored');
      assert.equal(stored.modifiedBy, 'system');
      // A snapshot taken before `originalCreatedBy` existed: the stream says it.
      mall._events.set('r-2', { ...makeRetryEvent({ originalStreamIds: [':_cmc:inbox'] }), id: 'r-2' });
      r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-2'), deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000 } });
      assert.equal(r.outcome, 'failed-permanent');
      assert.equal(dispatched.length, 0);
      stored = mall._events.get('r-2');
      assert.equal(stored.content.lastFailureReason, 'cmc-retry-system-authored');
      assert.equal(isRetryableReason('cmc-retry-system-authored'), false);
      assert.equal(isRetryableReason('cmc-retry-stale'), false);
    });

    it('[RQ31] a retried accept on an app scope authored by the server is refused too; one a client wrote is dispatched', async () => {
      const mall = fakeMall();
      const dispatched = [];
      const dispatch = async ({ event }) => { dispatched.push(event); return { handled: true, status: 'completed' }; };
      // Written by the server on the owner's app scope: would read as the
      // owner's accept and mint a data grant.
      for (const [id, createdBy] of [['r-1', 'system'], ['r-2', 'system some-caller']]) {
        mall._events.set(id, { ...makeRetryEvent({ originalStreamIds: [':_cmc:apps:my-app:study-1'], originalCreatedBy: createdBy }), id });
        const r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(id), deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000 } });
        assert.equal(r.outcome, 'failed-permanent', createdBy);
        assert.equal(mall._events.get(id).content.lastFailureReason, 'cmc-retry-system-authored');
        assert.deepEqual(mall._events.get(id).content.lastFailureDetail, { originalCreatedBy: createdBy, originalStreamIds: [':_cmc:apps:my-app:study-1'] });
      }
      assert.equal(dispatched.length, 0, 'never dispatched');
      // The owner's own accept (createdBy its personal access), and a
      // received accept on the responses stream: dispatched as before.
      mall._events.set('r-3', { ...makeRetryEvent({ originalStreamIds: [':_cmc:apps:my-app:study-1'], originalCreatedBy: 'acc-personal caller' }), id: 'r-3' });
      mall._events.set('r-4', { ...makeRetryEvent({ originalCreatedBy: 'cap-acc-1' }), id: 'r-4' });
      for (const id of ['r-3', 'r-4']) {
        const r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(id), deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000 } });
        assert.equal(r.outcome, 'succeeded', id);
      }
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[0].createdBy, 'acc-personal caller');
      assert.equal(dispatched[1].streamIds[0], RESPONSES_STREAM);
      // Other types written by the server (a sweep record) are not accepts: dispatched.
      mall._events.set('r-5', { ...makeRetryEvent({ originalType: 'consent/member-revoke-cmc', originalStreamIds: [':_cmc:apps:my-app'], originalCreatedBy: 'system' }), id: 'r-5' });
      const r5 = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-5'), deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000 } });
      assert.equal(r5.outcome, 'succeeded');
      assert.equal(dispatched.length, 3);
    });

    it('[RQ08] succeeds when dispatch returns status=completed → marks succeeded', async () => {
      const mall = fakeMall();
      mall._events.set('r-1', makeRetryEvent());
      const dispatch = async () => ({ handled: true, status: 'completed' });
      const r = await processRetryEvent({
        userId: 'u1',
        retryEvent: mall._events.get('r-1'),
        deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000 },
      });
      assert.equal(r.outcome, 'succeeded');
      assert.equal(mall._events.get('r-1').content.status, 'succeeded');
    });

    it('[RQC01] the trigger\'s writer survives the retry: snapshot keeps createdBy, the re-dispatched trigger carries it', async () => {
      const mall = fakeMall();
      const ev = await enqueueRetry({
        userId: 'u1',
        trigger: { ...makeTrigger(), createdBy: 'pat1 caller' },
        failureReason: 'cmc-handler-delivery-failed',
        failureDetail: { peerReason: 'network' },
        deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 },
      });
      assert.equal(ev.content.originalCreatedBy, 'pat1 caller');
      const seen = [];
      await processRetryEvent({
        userId: 'u1',
        retryEvent: ev,
        deps: { mall, dispatch: async ({ event }) => { seen.push(event); return { handled: true, status: 'completed' }; }, dispatchDeps: {}, now: () => 1_000_000 },
      });
      assert.equal(seen[0].createdBy, 'pat1 caller');
      // a snapshot taken before the field existed re-dispatches without it
      const older = makeRetryEvent();
      mall._events.set('r-1', older);
      const seen2 = [];
      await processRetryEvent({
        userId: 'u1',
        retryEvent: older,
        deps: { mall, dispatch: async ({ event }) => { seen2.push(event); return { handled: true, status: 'completed' }; }, dispatchDeps: {}, now: () => 10_000 },
      });
      assert.equal('createdBy' in seen2[0], false);
      // an accept given through an ended delegation is not retried
      assert.equal(isRetryableReason('cmc-handler-delegation-ended'), false);
    });

    it('[RQ16] the re-dispatch carries the previous attempt as retryContext, beside the other deps', async () => {
      const mall = fakeMall();
      const detail = { accessIds: ['acc-1'], peerNotified: true };
      mall._events.set('r-1', makeRetryEvent({ attempts: 2, lastFailureReason: 'cmc-revoke-delete-failed', lastFailureDetail: detail }));
      const dispatchDeps = { marker: 'kept' };
      const seen = [];
      await processRetryEvent({
        userId: 'u1',
        retryEvent: mall._events.get('r-1'),
        deps: { mall, dispatch: async ({ deps }) => { seen.push(deps); return { handled: true, status: 'completed' }; }, dispatchDeps, now: () => 10_000_000 },
      });
      assert.equal(seen[0].marker, 'kept');
      assert.deepEqual(seen[0].retryContext, { attempts: 2, lastFailureReason: 'cmc-revoke-delete-failed', lastFailureDetail: detail });
      assert.equal('retryContext' in dispatchDeps, false, 'the shared deps are not mutated');
    });

    it('[RQ09] reschedules when dispatch still fails retryably', async () => {
      const mall = fakeMall();
      mall._events.set('r-1', makeRetryEvent());
      const dispatch = async () => ({
        handled: true,
        status: 'failed',
        reason: 'cmc-handler-delivery-failed',
        detail: { peerReason: 'http-5xx' },
      });
      const r = await processRetryEvent({
        userId: 'u1',
        retryEvent: mall._events.get('r-1'),
        deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000 },
      });
      assert.equal(r.outcome, 'rescheduled');
      assert.equal(r.attempts, 2);
      assert.equal(mall._events.get('r-1').content.attempts, 2);
      // Next attempt scheduled into the future.
      assert.equal(mall._events.get('r-1').content.nextAttemptAfter, 10_000 + BACKOFF_BASE_MS * BACKOFF_MULTIPLIER);
    });

    it('[RQ10] marks failed-permanent when reason becomes non-retryable mid-flight', async () => {
      const mall = fakeMall();
      mall._events.set('r-1', makeRetryEvent());
      const dispatch = async () => ({
        handled: true,
        status: 'failed',
        reason: 'cmc-handler-delivery-rejected', // non-retryable
      });
      const r = await processRetryEvent({
        userId: 'u1',
        retryEvent: mall._events.get('r-1'),
        deps: { mall, dispatch, dispatchDeps: {}, now: () => 0 },
      });
      assert.equal(r.outcome, 'failed-permanent');
      assert.equal(mall._events.get('r-1').content.status, 'failed-permanent');
    });

    it('[RQ11] marks failed-permanent after MAX_ATTEMPTS', async () => {
      const mall = fakeMall();
      mall._events.set('r-1', makeRetryEvent({ attempts: MAX_ATTEMPTS }));
      const dispatch = async () => ({
        handled: true,
        status: 'failed',
        reason: 'cmc-handler-delivery-failed',
        detail: { peerReason: 'http-5xx' },
      });
      const r = await processRetryEvent({
        userId: 'u1',
        retryEvent: mall._events.get('r-1'),
        deps: { mall, dispatch, dispatchDeps: {}, now: () => 0 },
      });
      assert.equal(r.outcome, 'failed-permanent');
      assert.equal(mall._events.get('r-1').content.status, 'failed-permanent');
    });

    it('[RQ12] skips events not yet due', async () => {
      const mall = fakeMall();
      mall._events.set('r-1', makeRetryEvent({ nextAttemptAfter: 100_000 }));
      const dispatch = async () => { throw new Error('should not be called'); };
      const r = await processRetryEvent({
        userId: 'u1',
        retryEvent: mall._events.get('r-1'),
        deps: { mall, dispatch, dispatchDeps: {}, now: () => 1_000 },
      });
      assert.equal(r.outcome, 'skipped-not-due');
    });

    it('[RQ13] skips events that are no longer pending', async () => {
      const mall = fakeMall();
      mall._events.set('r-1', makeRetryEvent({ status: 'succeeded' }));
      const dispatch = async () => { throw new Error('should not be called'); };
      const r = await processRetryEvent({
        userId: 'u1',
        retryEvent: mall._events.get('r-1'),
        deps: { mall, dispatch, dispatchDeps: {}, now: () => 0 },
      });
      assert.equal(r.outcome, 'skipped-non-pending');
    });

    it('[RQ17] each outcome stamps the retry event: modified = write time, modifiedBy = system', async () => {
      const outcomes = [
        ['succeeded', async () => ({ handled: true, status: 'completed' }), {}],
        ['rescheduled', async () => ({ handled: true, status: 'failed', reason: 'cmc-handler-delivery-failed', detail: { peerReason: 'http-5xx' } }), {}],
        ['failed-permanent', async () => ({ handled: true, status: 'failed', reason: 'cmc-handler-delivery-rejected' }), {}],
      ];
      for (const [outcome, dispatch, overrides] of outcomes) {
        const mall = fakeMall();
        mall._events.set('r-1', { ...makeRetryEvent(overrides), modified: 1, modifiedBy: 'system' });
        const r = await processRetryEvent({
          userId: 'u1',
          retryEvent: mall._events.get('r-1'),
          deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000_000 },
        });
        assert.equal(r.outcome, outcome);
        const stored = mall._events.get('r-1');
        assert.equal(stored.modified, 10_000, outcome + ': modified is the write time (s)');
        assert.equal(stored.modifiedBy, 'system', outcome + ': modifiedBy');
      }
    });

    describe('[RQGR] an accept that fails for good: the data grant it minted is deleted', () => {
      // The accept's data grant (matched by `clientData.cmc.acceptEventId`),
      // another relationship's grant, and the trigger as stored.
      function mallWithGrants (triggerStatus = 'failed') {
        const mall = fakeMall();
        const accesses = new Map([
          ['grant-1', { id: 'grant-1', clientData: { cmc: { role: 'counterparty', acceptEventId: 'orig-1' } } }],
          ['grant-other', { id: 'grant-other', clientData: { cmc: { role: 'counterparty', acceptEventId: 'orig-9' } } }],
        ]);
        mall.accesses = {
          async get () { return Array.from(accesses.values()); },
          async delete (_userId, { id }) { accesses.delete(id); },
        };
        mall._accesses = accesses;
        mall._events.set('orig-1', { id: 'orig-1', type: 'consent/accept-cmc', content: { status: triggerStatus } });
        mall.events.getOne = async (_userId, id) => mall._events.get(id) ?? null;
        return mall;
      }
      const failing = async () => ({ handled: true, status: 'failed', reason: 'cmc-handler-delivery-failed', detail: { peerReason: 'http-5xx' } });

      it('[RQGR1] after MAX_ATTEMPTS: the accept\'s grant is deleted, no other', async () => {
        const mall = mallWithGrants();
        mall._events.set('r-1', makeRetryEvent({ attempts: MAX_ATTEMPTS }));
        const r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch: failing, dispatchDeps: {}, now: () => 0 } });
        assert.equal(r.outcome, 'failed-permanent');
        assert.deepEqual([...mall._accesses.keys()], ['grant-other']);
      });

      it('[RQGR2] a record retired as stale: the accept\'s grant is deleted', async () => {
        const mall = mallWithGrants();
        mall._events.set('r-1', { ...makeRetryEvent(), time: 0 });
        const dispatch = async () => { throw new Error('a stale record is never dispatched'); };
        const r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch, dispatchDeps: {}, now: () => 3 * 60 * 60 * 1000 } });
        assert.equal(r.outcome, 'failed-permanent');
        assert.equal(mall._events.get('r-1').content.lastFailureReason, 'cmc-retry-stale');
        assert.deepEqual([...mall._accesses.keys()], ['grant-other']);
      });

      it('[RQGR3] kept: a rescheduled accept, an accept whose trigger completed, a server-authored accept, another type', async () => {
        // Rescheduled: the grant is what the next attempt re-delivers.
        let mall = mallWithGrants();
        mall._events.set('r-1', makeRetryEvent());
        let r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch: failing, dispatchDeps: {}, now: () => 0 } });
        assert.equal(r.outcome, 'rescheduled');
        assert.ok(mall._accesses.has('grant-1'), 'rescheduled');
        // The trigger says the accept completed: the relationship stands.
        mall = mallWithGrants('completed');
        mall._events.set('r-1', makeRetryEvent({ attempts: MAX_ATTEMPTS }));
        r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch: failing, dispatchDeps: {}, now: () => 0 } });
        assert.equal(r.outcome, 'failed-permanent');
        assert.ok(mall._accesses.has('grant-1'), 'completed trigger');
        // Server-authored: never dispatched, it minted nothing.
        mall = mallWithGrants();
        mall._events.set('r-1', makeRetryEvent({ originalCreatedBy: 'system' }));
        r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch: failing, dispatchDeps: {}, now: () => 0 } });
        assert.equal(r.outcome, 'failed-permanent');
        assert.ok(mall._accesses.has('grant-1'), 'server-authored');
        // The requester's back-channel arrived on the grant: an earlier
        // delivery went through, only its answer was lost.
        mall = mallWithGrants();
        mall._accesses.get('grant-1').clientData.cmc.backChannelApiEndpoint = 'https://bc@peer.example.com/';
        mall._events.set('r-1', makeRetryEvent({ attempts: MAX_ATTEMPTS }));
        r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch: failing, dispatchDeps: {}, now: () => 0 } });
        assert.equal(r.outcome, 'failed-permanent');
        assert.ok(mall._accesses.has('grant-1'), 'back-channel present');
        // A chat that fails for good has no grant to release.
        mall = mallWithGrants();
        mall._events.set('r-1', makeRetryEvent({ originalType: 'message/cmc-chat', attempts: MAX_ATTEMPTS }));
        r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch: failing, dispatchDeps: {}, now: () => 0 } });
        assert.equal(r.outcome, 'failed-permanent');
        assert.equal(mall._accesses.size, 2, 'another type');
      });

      it('[RQGR4] a failed delete is logged, the record stays failed-permanent', async () => {
        const mall = mallWithGrants();
        mall.accesses.delete = async () => { throw new Error('storage down'); };
        mall._events.set('r-1', makeRetryEvent({ attempts: MAX_ATTEMPTS }));
        const warnings = [];
        const logger = { warn: (msg) => warnings.push(msg), info: () => {}, debug: () => {} };
        const r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch: failing, dispatchDeps: {}, now: () => 0, logger } });
        assert.equal(r.outcome, 'failed-permanent');
        assert.equal(mall._events.get('r-1').content.status, 'failed-permanent');
        assert.ok(warnings.some((w) => /could not be deleted/.test(w)), JSON.stringify(warnings));
      });
    });
  });

  describe('[CMCRQ-LP] runRetryLoop', () => {
    it('[RQ14] processes all due pending events; non-pending counted as skipped', async () => {
      const mall = fakeMall();
      // Set up 3 pending events (2 due + 1 not yet due) + 1 already-succeeded.
      mall._events.set('r-1', { id: 'r-1', content: { originalEventId: 'a', originalType: 'message/chat-cmc', attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      mall._events.set('r-2', { id: 'r-2', content: { originalEventId: 'b', originalType: 'message/chat-cmc', attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      mall._events.set('r-3', { id: 'r-3', content: { originalEventId: 'c', originalType: 'message/chat-cmc', attempts: 1, nextAttemptAfter: 10_000_000, status: 'pending' } });
      mall._events.set('r-4', { id: 'r-4', content: { originalEventId: 'd', originalType: 'message/chat-cmc', attempts: 1, nextAttemptAfter: 0, status: 'succeeded' } });

      let calls = 0;
      const dispatch = async ({ event }) => {
        calls += 1;
        // r-1 succeeds, r-2 fails retryably, r-3 should not be called
        if (event.id === 'a') return { handled: true, status: 'completed' };
        return {
          handled: true,
          status: 'failed',
          reason: 'cmc-handler-delivery-failed',
          detail: { peerReason: 'http-5xx' },
        };
      };
      const summary = await runRetryLoop({
        userId: 'u1',
        deps: { mall, dispatch, dispatchDeps: {}, now: () => 1_000 },
      });
      assert.equal(summary.processed, 2); // r-1, r-2 (pending and due); r-3 is not due
      assert.equal(summary.succeeded, 1);
      assert.equal(summary.rescheduled, 1);
      assert.equal(summary.skipped, 2);   // r-3 not-due + r-4 already-succeeded
      assert.equal(summary.pendingTotal, 3);
      assert.equal(calls, 2);              // only r-1 + r-2 dispatched
    });

    it('[RQ15] swallows handler exceptions in the loop (no event crashes whole pass)', async () => {
      const mall = fakeMall();
      mall._events.set('r-1', { id: 'r-1', content: { originalEventId: 'a', originalType: 'message/chat-cmc', attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      mall._events.set('r-2', { id: 'r-2', content: { originalEventId: 'b', originalType: 'message/chat-cmc', attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      const dispatch = async ({ event }) => {
        if (event.id === 'a') throw new Error('boom');
        return { handled: true, status: 'completed' };
      };
      const summary = await runRetryLoop({
        userId: 'u1',
        deps: { mall, dispatch, dispatchDeps: {}, now: () => 1_000 },
      });
      assert.equal(summary.processed, 2);
      assert.equal(summary.succeeded, 1);
    });
  });

  describe('[CMCRQ-DV] delivery records: a notice re-sent as stored, minutes then hours apart', () => {
    const ENDPOINT = 'https://peer-tok@peer.example.com/';
    const BODY = { streamIds: [':_cmc:inbox'], type: 'consent/revoke-cmc', content: { accessId: 'acc-1' } };
    function peer (plan) {
      const calls = [];
      return {
        calls,
        async fetch (url, init) {
          calls.push({ url, init });
          const spec = typeof plan === 'function' ? plan(calls.length) : plan;
          if (spec instanceof Error) throw spec;
          return { status: spec.status, ok: spec.status < 300, async json () { return {}; }, async text () { return '{}'; } };
        },
      };
    }
    function depsOf (mall, p, now) { return { mall, dispatch: async () => { throw new Error('a delivery record is never dispatched'); }, dispatchDeps: { fetch: p.fetch }, now }; }

    it('[RQ20] the schedule runs from a minute to six hours; eight attempts in all', () => {
      const t = 1_000_000;
      assert.equal(nextDeliveryAttemptAt({ attempts: 1, now: t }), t + DELIVERY_BACKOFF_BASE_MS);
      assert.equal(nextDeliveryAttemptAt({ attempts: 2, now: t }), t + 5 * 60_000);
      assert.equal(nextDeliveryAttemptAt({ attempts: 3, now: t }), t + 25 * 60_000);
      assert.equal(nextDeliveryAttemptAt({ attempts: 5, now: t }), t + DELIVERY_MAX_DELAY_MS);
      assert.equal(DELIVERY_MAX_DELAY_MS, 6 * 60 * 60 * 1000);
      assert.equal(DELIVERY_MAX_ATTEMPTS, 8);
    });

    it('[CAPHA] cmc.allowedPeerHosts: a queued back-channel to a host that is not allowed is retired unsent, a queued revoke or account-deletion notice is sent', async () => {
      const { peerPolicyOf } = require('./_peerPolicy.cjs');
      const { runDeletionOutboxPass } = require('../src/retryQueue.ts');
      assert.equal(isRetryableReason('cmc-peer-host-not-allowed', { stage: 'relationship' }), false);
      const mall = fakeMall();
      const p = peer({ status: 201 });
      const deps = (list) => ({ ...depsOf(mall, p, () => 10 * 60_000), dispatchDeps: { fetch: p.fetch, peerPolicy: peerPolicyOf(list) } });
      const queue = (originalType) => enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType, failureReason: 'network', deps: { mall, now: () => 0 } });
      const held = await queue('consent/back-channel-cmc');
      const out = await processRetryEvent({ userId: 'u1', retryEvent: held, deps: deps([]) });
      assert.equal(out.outcome, 'failed-permanent');
      assert.equal(p.calls.length, 0);
      const stored = mall._events.get(held.id).content;
      assert.equal(stored.status, 'failed-permanent');
      assert.equal(stored.lastFailureReason, 'cmc-handler-destination-refused');
      assert.deepEqual(stored.lastFailureDetail, { peerReason: 'refused', status: 0, kind: 'peer-not-allowed' });
      assert.equal(JSON.stringify(stored).includes('peer-tok'), false);
      const revoke = await queue('consent/revoke-cmc');
      assert.equal((await processRetryEvent({ userId: 'u1', retryEvent: revoke, deps: deps([]) })).outcome, 'succeeded');
      assert.equal(p.calls.length, 1);
      const listed = await queue('consent/back-channel-cmc');
      assert.equal((await processRetryEvent({ userId: 'u1', retryEvent: listed, deps: deps(['peer.example.com']) })).outcome, 'succeeded');
      assert.equal(p.calls.length, 2);
      const rows = [{ id: 'n1', deletedUserId: 'u9', accessId: 'a', apiEndpoint: ENDPOINT, path: 'events', body: BODY, attempts: 1, nextAttemptAfter: 0, status: 'pending', createdAt: 0 }];
      const outbox = { async pruneFailedBefore () { return 0; }, async listDue () { return rows; }, async countPending () { return 0; }, async update () { return true; }, async delete () { return true; }, async insert () {} };
      const summary = await runDeletionOutboxPass({ outbox, deps: deps([]) });
      assert.equal(summary.succeeded, 1, JSON.stringify(summary));
      assert.equal(p.calls.length, 3);
    });

    it('[RQ21] queued with the endpoint and the body, due a minute later; the log names the host, never the token', async () => {
      const mall = fakeMall();
      const logged = [];
      const t = 5_000_000;
      const ev = await enqueueDelivery({
        userId: 'u1',
        delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY },
        originalEventId: 'rv-1',
        originalType: 'consent/revoke-cmc',
        failureReason: 'http-5xx',
        failureDetail: { status: 503 },
        deps: { mall, now: () => t, logger: { info: (m, d) => logged.push(JSON.stringify([m, d])) } },
      });
      assert.deepEqual(ev.streamIds, [':_cmc:_internal:retries']);
      assert.equal(ev.type, 'cmc-internal/retry-cmc');
      assert.deepEqual(ev.content.delivery, { apiEndpoint: ENDPOINT, path: 'events', body: BODY });
      assert.equal(ev.content.status, 'pending');
      assert.equal(ev.content.attempts, 1);
      assert.equal(ev.content.nextAttemptAfter, t + 60_000);
      assert.equal(ev.content.originalEventId, 'rv-1');
      assert.equal(logged.join('').includes('peer-tok'), false);
      assert.equal(logged.join('').includes('peer.example.com'), true);
    });

    it('[RQ22] once the peer is back the notice lands as stored (the token on the request, the body unchanged), the record is settled and keeps the host only', async () => {
      const mall = fakeMall();
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } });
      const p = peer({ status: 201 });
      const out = await processRetryEvent({ userId: 'u1', retryEvent: ev, deps: depsOf(mall, p, () => 10 * 60_000) });
      assert.equal(out.outcome, 'succeeded');
      assert.equal(p.calls.length, 1);
      assert.equal(p.calls[0].url, 'https://peer.example.com/events');
      assert.equal(p.calls[0].init.headers.authorization, 'peer-tok');
      assert.deepEqual(JSON.parse(p.calls[0].init.body), BODY);
      const stored = mall._events.get(ev.id).content;
      assert.equal(stored.status, 'succeeded');
      assert.equal(stored.delivery.apiEndpoint, 'https://peer.example.com/');
      assert.equal(JSON.stringify(stored).includes('peer-tok'), false, 'no credential on a settled record');
    });

    it('[RQ23] a peer still down reschedules on the delivery schedule, then failed-permanent after the last attempt; not due is skipped', async () => {
      const mall = fakeMall();
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } });
      const p = peer(new Error('ECONNREFUSED'));
      let out = await processRetryEvent({ userId: 'u1', retryEvent: ev, deps: depsOf(mall, p, () => 30_000) });
      assert.equal(out.outcome, 'skipped-not-due');
      assert.equal(p.calls.length, 0);
      let t = 60_000;
      for (let attempt = 2; attempt <= DELIVERY_MAX_ATTEMPTS; attempt++) {
        out = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(ev.id), deps: depsOf(mall, p, () => t) });
        assert.equal(out.outcome, 'rescheduled', 'attempt ' + attempt);
        const c = mall._events.get(ev.id).content;
        assert.equal(c.attempts, attempt);
        assert.equal(c.nextAttemptAfter, nextDeliveryAttemptAt({ attempts: attempt, now: t }));
        assert.equal(openedContent('u1', mall._events.get(ev.id)).delivery.apiEndpoint, ENDPOINT, 'the token stays while pending');
        assert.equal(JSON.stringify(c).includes('peer-tok'), false, 'sealed at rest');
        t = c.nextAttemptAfter;
      }
      out = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(ev.id), deps: depsOf(mall, p, () => t) });
      assert.equal(out.outcome, 'failed-permanent');
      const c = mall._events.get(ev.id).content;
      assert.equal(c.status, 'failed-permanent');
      assert.equal(c.attempts, DELIVERY_MAX_ATTEMPTS);
      assert.equal(c.lastFailureReason, 'network');
      assert.deepEqual(c.lastFailureDetail, { peerReason: 'network', status: 0 });
      assert.equal(JSON.stringify(c).includes('peer-tok'), false);
      assert.equal(p.calls.length, DELIVERY_MAX_ATTEMPTS);
    });

    it('[RQ24] a 4xx is the peer\'s answer: failed-permanent at once; the loop carries delivery and trigger records alike', async () => {
      const mall = fakeMall();
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'http-5xx', deps: { mall, now: () => 0 } });
      mall._events.set('r-t', { id: 'r-t', content: { originalEventId: 'a', originalType: 'message/chat-cmc', attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      const p = peer({ status: 400 });
      const dispatched = [];
      const summary = await runRetryLoop({
        userId: 'u1',
        deps: { mall, dispatch: async ({ event }) => { dispatched.push(event.type); return { handled: true, status: 'completed' }; }, dispatchDeps: { fetch: p.fetch }, now: () => 120_000 },
      });
      assert.deepEqual(summary, { processed: 2, succeeded: 1, rescheduled: 0, failedPermanent: 1, skipped: 0, pendingTotal: 2 });
      assert.deepEqual(dispatched, ['message/chat-cmc'], 'the delivery record never goes through the dispatch');
      assert.equal(mall._events.get(ev.id).content.status, 'failed-permanent');
      assert.equal(mall._events.get(ev.id).content.attempts, 1);
    });

    it('[RQ33] a refused destination is failed-permanent on the first pass, with no next attempt and no token kept', async () => {
      const mall = fakeMall();
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } });
      const p = peer(Object.assign(new Error("peer call refused: address, host '10.0.0.1'"), { code: 'EPEERREFUSED', kind: 'address', host: '10.0.0.1' }));
      const out = await processRetryEvent({ userId: 'u1', retryEvent: ev, deps: depsOf(mall, p, () => 120_000) });
      assert.equal(out.outcome, 'failed-permanent');
      assert.equal(p.calls.length, 1);
      const c = mall._events.get(ev.id).content;
      assert.equal(c.status, 'failed-permanent');
      assert.equal(c.attempts, 1);
      assert.equal(c.lastFailureReason, 'cmc-handler-destination-refused');
      assert.equal(c.lastFailureDetail.peerReason, 'refused');
      assert.equal(c.nextAttemptAfter, 60_000, 'not rescheduled');
      assert.equal(JSON.stringify(c).includes('peer-tok'), false);
    });

    it('[RQ25] a record older than its whole schedule is retired as cmc-retry-stale without a dispatch; a fresh one runs', async () => {
      const mall = fakeMall();
      const day = 24 * 60 * 60 * 1000;
      const now = 10 * day;
      mall._events.set('r-old', { id: 'r-old', time: (now - day) / 1000, content: { originalEventId: 'a', originalType: 'consent/accept-cmc', originalContent: { capabilityUrl: 'https://t@peer/' }, attempts: 2, nextAttemptAfter: 0, status: 'pending' } });
      mall._events.set('r-new', { id: 'r-new', time: (now - 60_000) / 1000, content: { originalEventId: 'b', originalType: 'message/chat-cmc', attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      const dv = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => now - 2 * day } });
      const dispatched = [];
      const p = peer({ status: 201 });
      const summary = await runRetryLoop({
        userId: 'u1',
        deps: { mall, dispatch: async ({ event }) => { dispatched.push(event.type); return { handled: true, status: 'completed' }; }, dispatchDeps: { fetch: p.fetch }, now: () => now },
      });
      assert.deepEqual(dispatched, ['message/chat-cmc'], 'the stale accept is never replayed');
      assert.equal(p.calls.length, 0, 'the stale delivery is never sent');
      assert.equal(summary.failedPermanent, 2);
      for (const id of ['r-old', dv.id]) {
        const c = mall._events.get(id).content;
        assert.equal(c.status, 'failed-permanent', id);
        assert.equal(c.lastFailureReason, 'cmc-retry-stale', id);
        assert.equal(c.lastFailureDetail.enqueuedAt, mall._events.get(id).time);
      }
      assert.equal(JSON.stringify(mall._events.get(dv.id).content).includes('peer-tok'), false, 'the token leaves a retired delivery');
      assert.equal(mall._events.get('r-new').content.status, 'succeeded');
    });

    it('[RQ26] every write on a retry record skips event versioning (the record holds a peer token)', async () => {
      const mall = fakeMall();
      const opts = [];
      const update = mall.events.update.bind(mall.events);
      mall.events.update = async (userId, params, transaction, o) => { opts.push(o); return update(userId, params); };
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } });
      const outcomes = {
        again: { handled: true, status: 'failed', reason: 'cmc-delivery-failed', detail: { peerReason: 'network' } },
        done: { handled: true, status: 'completed' },
        never: { handled: true, status: 'failed', reason: 'cmc-handler-wrong-type' },
      };
      for (const id of Object.keys(outcomes)) {
        mall._events.set('r-' + id, { id: 'r-' + id, time: 0, content: { originalEventId: id, originalType: 'message/chat-cmc', attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      }
      const p = peer(new Error('down'));
      const summary = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async ({ event }) => outcomes[event.id], dispatchDeps: { fetch: p.fetch }, now: () => 120_000 } });
      assert.deepEqual([summary.succeeded, summary.rescheduled, summary.failedPermanent], [1, 2, 1], JSON.stringify(summary));
      assert.equal(opts.length, 4, 'a reschedule, a success, a failed-permanent and the delivery reschedule');
      for (const o of opts) assert.deepEqual(o, { skipVersioning: true });
      assert.equal(mall._events.get(ev.id).content.attempts, 2);
    });

    // A paged read of the fake, newest first, like the real mall.
    function paged (mall) {
      const get = mall.events.get.bind(mall.events);
      mall.events.get = async (userId, params) => {
        const all = (await get(userId, params)).slice().reverse();
        return all.slice(params.skip ?? 0, (params.skip ?? 0) + (params.limit ?? all.length));
      };
    }

    it('[RQ27] the loop reads the whole stream in pages: a pending delivery behind 450 newer terminal records is processed; succeeded records and failed-permanent ones past their retention are pruned after the paging, so no page shifts under the read', async () => {
      const mall = fakeMall();
      const deleted = [];
      mall.events.delete = async (userId, ev) => { deleted.push(ev.id); mall._events.delete(ev.id); };
      paged(mall);
      const now = 100 * 24 * 60 * 60 * 1000;
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => now - 120_000 } });
      // 450 newer terminal records: three pages, prunable ones on every page.
      for (let i = 0; i < 450; i++) {
        const old = i % 3 === 0;
        mall._events.set('t-' + i, { id: 't-' + i, time: (now - (old ? 40 : 1) * 24 * 60 * 60 * 1000) / 1000, content: { originalType: 'message/chat-cmc', attempts: 1, status: i % 2 === 0 ? 'succeeded' : 'failed-permanent' } });
      }
      const p = peer({ status: 201 });
      const summary = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('no trigger here'); }, dispatchDeps: { fetch: p.fetch }, now: () => now }, limit: 100 });
      assert.equal(summary.succeeded, 1, JSON.stringify(summary));
      assert.equal(mall._events.get(ev.id).content.status, 'succeeded');
      const succeededCount = 225;
      const oldFailed = [...Array(450).keys()].filter((i) => i % 2 === 1 && i % 3 === 0).length;
      assert.equal(deleted.length, succeededCount + oldFailed, 'succeeded pruned at once, failed-permanent past 30 days pruned, none missed across the page boundaries');
      assert.equal(mall._events.has('t-1'), true, 'a recent failed-permanent record stays for the operator');
    });

    it('[RQ28] only due records fill the window: 150 newer pending records scheduled hours ahead do not hide one older due delivery', async () => {
      const mall = fakeMall();
      paged(mall);
      const now = 100 * 24 * 60 * 60 * 1000;
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => now - 120_000 } });
      for (let i = 0; i < 150; i++) {
        mall._events.set('d-' + i, { id: 'd-' + i, time: (now - 60_000) / 1000, content: { originalType: 'consent/revoke-cmc', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, attempts: 2, nextAttemptAfter: now + 5 * 60 * 60 * 1000, status: 'pending' } });
      }
      const p = peer({ status: 201 });
      const summary = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('no trigger here'); }, dispatchDeps: { fetch: p.fetch }, now: () => now }, limit: 100 });
      assert.equal(p.calls.length, 1, 'the one due delivery was sent');
      assert.equal(mall._events.get(ev.id).content.status, 'succeeded');
      assert.deepEqual([summary.processed, summary.succeeded, summary.skipped, summary.pendingTotal], [1, 1, 150, 151], JSON.stringify(summary));
    });

    it('[RQ29] due records are processed oldest first (the oldest are the closest to the stale threshold), whatever the read order', async () => {
      const mall = fakeMall();
      paged(mall);
      const now = 100 * 24 * 60 * 60 * 1000;
      // Inserted oldest first; the paged read returns them newest first.
      for (const [i, ageMin] of [[0, 300], [1, 120], [2, 10]]) {
        mall._events.set('o-' + i, { id: 'o-' + i, time: (now - ageMin * 60_000) / 1000, content: { originalType: 'consent/revoke-cmc', delivery: { apiEndpoint: 'https://tok@peer' + i + '.example.com/', path: 'events', body: BODY }, attempts: 2, nextAttemptAfter: now - 1_000, status: 'pending' } });
      }
      const p = peer({ status: 201 });
      const summary = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('no trigger here'); }, dispatchDeps: { fetch: p.fetch }, now: () => now } });
      assert.equal(summary.succeeded, 3, JSON.stringify(summary));
      assert.deepEqual(p.calls.map((c) => new URL(c.url).hostname), ['peer0.example.com', 'peer1.example.com', 'peer2.example.com']);
    });

    it('[RQ32] the loop dispatches only records the plugin wrote; a foreign-authored, foreign-type or foreign-stream record is retired, never run (S4)', async () => {
      const mall = fakeMall();
      const base = { originalType: 'consent/accept-cmc', originalStreamIds: [':_cmc:apps:x'], originalContent: { marker: 'x' }, attempts: 1, nextAttemptAfter: 0, status: 'pending' };
      // Plugin-written: createdBy system, exact stream, retry type.
      mall._events.set('legit', { id: 'legit', createdBy: 'system', type: 'cmc-internal/retry-cmc', streamIds: [':_cmc:_internal:retries'], time: 0, content: { ...base, originalContent: { marker: 'legit' } } });
      // Foreign author (a crafted API write stamps the writing access's id).
      mall._events.set('author', { id: 'author', createdBy: 'acc-attacker', type: 'cmc-internal/retry-cmc', streamIds: [':_cmc:_internal:retries'], time: 0, content: { ...base, originalContent: { marker: 'author' } } });
      // Foreign author with a callerId suffix.
      mall._events.set('author2', { id: 'author2', createdBy: 'acc-attacker some-caller', type: 'cmc-internal/retry-cmc', streamIds: [':_cmc:_internal:retries'], time: 0, content: { ...base, originalContent: { marker: 'author2' } } });
      // Foreign type parked in the retries stream.
      mall._events.set('type', { id: 'type', createdBy: 'system', type: 'note/txt', streamIds: [':_cmc:_internal:retries'], time: 0, content: { ...base, originalContent: { marker: 'type' } } });
      // A descendant stream parented inside the queue (legacy).
      mall._events.set('stream', { id: 'stream', createdBy: 'system', type: 'cmc-internal/retry-cmc', streamIds: [':_cmc:_internal:retries:legacy'], time: 0, content: { ...base, originalContent: { marker: 'stream' } } });
      const seen = [];
      const summary = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async ({ event }) => { seen.push(event?.content?.marker); return { handled: true, status: 'completed' }; }, dispatchDeps: {}, now: () => 10_000 } });
      assert.deepEqual(seen, ['legit'], 'only the plugin-authored record is dispatched: ' + JSON.stringify(seen));
      assert.equal(summary.succeeded, 1);
      for (const id of ['author', 'author2', 'type', 'stream']) {
        assert.equal(mall._events.get(id).content.status, 'failed-permanent', id + ' retired');
        assert.equal(mall._events.get(id).content.lastFailureReason, 'cmc-retry-foreign-record', id);
      }
    });
  });

  describe('[PCRQ] credentials of a queued record are stored sealed, never left on a terminal one', () => {
    const { configureTestSeal, testProtection } = require('./_seal.js');
    const { configureCredentialSeal, CREDENTIAL_UNREADABLE_REASON } = require('../src/retryQueue.ts');
    const ENDPOINT = 'https://peer-tok@peer.example.com/';
    const BODY = { streamIds: [':_cmc:inbox'], type: 'consent/revoke-cmc', content: { accessId: 'acc-1' } };
    function peer (status) {
      const calls = [];
      return { calls, async fetch (url, init) { calls.push({ url, init }); return { status, ok: status < 300, headers: { get: () => null }, async json () { return {}; }, async text () { return '{}'; } }; } };
    }
    const failing = async () => ({ handled: true, status: 'failed', reason: 'cmc-handler-delivery-failed', detail: { peerReason: 'http-5xx' } });
    const rawOf = (mall, id) => JSON.stringify(mall._events.get(id).content);

    it('[PCRQ1] enqueueDelivery: the stored record holds no token; the loop sends to the endpoint with its token', async () => {
      const mall = fakeMall();
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } });
      const raw = rawOf(mall, ev.id);
      assert.equal(raw.includes('peer-tok'), false, raw);
      assert.match(mall._events.get(ev.id).content.delivery.apiEndpoint, new RegExp('^sealed:' + testProtection.kid + '\\.'));
      assert.equal(ev.content.delivery.apiEndpoint, ENDPOINT, 'the caller gets the record in clear');
      const p = peer(201);
      const summary = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: { fetch: p.fetch }, now: () => 120_000 } });
      assert.equal(summary.succeeded, 1, JSON.stringify(summary));
      assert.equal(p.calls.length, 1);
      assert.equal(p.calls[0].url, 'https://peer.example.com/events');
      assert.equal(p.calls[0].init.headers.authorization, 'peer-tok');
      assert.deepEqual(JSON.parse(p.calls[0].init.body), BODY);
    });

    it('[PCRQ2] enqueueRetry of an accept: the capability URL is sealed at rest; the re-dispatch gets it in clear', async () => {
      const mall = fakeMall();
      const ev = await enqueueRetry({ userId: 'u1', trigger: makeTrigger(), failureReason: 'cmc-handler-delivery-failed', failureDetail: { peerReason: 'network' }, deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 } });
      assert.equal(rawOf(mall, ev.id).includes('t@peer'), false, rawOf(mall, ev.id));
      const seen = [];
      await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async ({ event }) => { seen.push(event); return { handled: true, status: 'completed' }; }, dispatchDeps: {}, now: () => 10_000 } });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].content.capabilityUrl, 'https://t@peer.example.com/');
    });

    it('[PCRQ3] a back-channel delivery: this account\'s own endpoint in the body is sealed while pending, absent once terminal', async () => {
      const mall = fakeMall();
      const body = { streamIds: ['bc'], type: 'consent/back-channel-cmc', content: { apiEndpoint: 'https://own-tok@me.example.com/', scopeStreamId: 's' } };
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body }, originalType: 'consent/back-channel-cmc', failureReason: 'network', deps: { mall, now: () => 0 } });
      assert.equal(rawOf(mall, ev.id).includes('own-tok'), false);
      assert.equal(openedContent('u1', mall._events.get(ev.id)).delivery.body.content.apiEndpoint, 'https://own-tok@me.example.com/');
      const p = peer(400);
      await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(ev.id), deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: { fetch: p.fetch }, now: () => 120_000 } });
      const c = mall._events.get(ev.id).content;
      assert.equal(c.status, 'failed-permanent');
      assert.equal(c.delivery.body.content.apiEndpoint, undefined);
      assert.equal(/tok@|sealed:/.test(JSON.stringify(c)), false, JSON.stringify(c));
    });

    it('[PCRQ4] a rescheduled record is still sealed after its update (delivery and trigger)', async () => {
      const mall = fakeMall();
      const dv = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } });
      const tr = await enqueueRetry({ userId: 'u1', trigger: makeTrigger(), failureReason: 'cmc-handler-delivery-failed', failureDetail: { peerReason: 'network' }, deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 } });
      const summary = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: failing, dispatchDeps: { fetch: peer(503).fetch }, now: () => 120_000 } });
      assert.equal(summary.rescheduled, 2, JSON.stringify(summary));
      for (const id of [dv.id, tr.id]) {
        assert.equal(mall._events.get(id).content.attempts, 2);
        assert.equal(/peer-tok|t@peer/.test(rawOf(mall, id)), false, rawOf(mall, id));
      }
      assert.equal(openedContent('u1', mall._events.get(dv.id)).delivery.apiEndpoint, ENDPOINT);
      assert.equal(openedContent('u1', mall._events.get(tr.id)).originalContent.capabilityUrl, 'https://t@peer.example.com/');
    });

    it('[PCRQ5] a trigger record that ends failed-permanent or succeeded keeps no credential URL', async () => {
      for (const [dispatch, status] of [[async () => ({ handled: true, status: 'failed', reason: 'cmc-handler-delivery-rejected' }), 'failed-permanent'], [async () => ({ handled: true, status: 'completed' }), 'succeeded']]) {
        const mall = fakeMall();
        const ev = await enqueueRetry({ userId: 'u1', trigger: makeTrigger(), failureReason: 'cmc-handler-delivery-failed', failureDetail: { peerReason: 'network' }, deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 } });
        const r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(ev.id), deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000 } });
        assert.equal(r.outcome, status);
        const c = mall._events.get(ev.id).content;
        assert.equal(c.status, status);
        assert.equal(c.originalContent.capabilityUrl, 'https://peer.example.com/', status + ': the host is kept');
        assert.equal(/t@peer|sealed:/.test(JSON.stringify(c)), false, status + ': ' + JSON.stringify(c));
      }
    });

    it('[PCRQ6] a record whose envelope does not open (tampered, moved under another event id) is retired unsent, its accept grant released', async () => {
      const mall = fakeMall();
      const accesses = new Map([['grant-1', { id: 'grant-1', clientData: { cmc: { role: 'counterparty', acceptEventId: 'orig-1' } } }]]);
      mall.accesses = { async get () { return Array.from(accesses.values()); }, async delete (_u, { id }) { accesses.delete(id); } };
      mall.events.getOne = async () => null;
      const dv = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } });
      const stored = mall._events.get(dv.id);
      stored.content.delivery.apiEndpoint = stored.content.delivery.apiEndpoint.slice(0, -4) + 'AAAA';
      const tr = await enqueueRetry({ userId: 'u1', trigger: makeTrigger(), failureReason: 'cmc-handler-delivery-failed', failureDetail: { peerReason: 'network' }, deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 } });
      // The same stored content under another event id.
      const moved = { ...mall._events.get(tr.id), id: 'moved-1', content: { ...mall._events.get(tr.id).content } };
      mall._events.delete(tr.id);
      mall._events.set('moved-1', moved);
      const p = peer(201);
      const dispatched = [];
      const warns = [];
      const logger = { warn: (m, d) => warns.push(JSON.stringify([m, d])), info () {}, debug () {} };
      const summary = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async ({ event }) => { dispatched.push(event); return { handled: true, status: 'completed' }; }, dispatchDeps: { fetch: p.fetch }, now: () => 120_000, logger } });
      assert.equal(summary.failedPermanent, 2, JSON.stringify(summary));
      assert.equal(p.calls.length, 0, 'never sent');
      assert.equal(dispatched.length, 0, 'never dispatched');
      for (const id of [dv.id, 'moved-1']) {
        const c = mall._events.get(id).content;
        assert.equal(c.status, 'failed-permanent', id);
        assert.equal(c.lastFailureReason, CREDENTIAL_UNREADABLE_REASON, id);
        assert.equal(/tok@|t@peer|sealed:/.test(JSON.stringify(c)), false, id + ': ' + JSON.stringify(c));
      }
      assert.equal(accesses.has('grant-1'), false, 'the accept\'s grant is released like any final failure');
      assert.equal(isRetryableReason(CREDENTIAL_UNREADABLE_REASON), false);
      assert.ok(warns.some((w) => w.includes('does not open')), warns.join('\n'));
      assert.equal(warns.join('').includes('peer-tok'), false, 'the log names no credential');
    });

    it('[PCRQ7] a record written in clear by an earlier release is processed, and sealed at its first reschedule', async () => {
      const mall = fakeMall();
      mall._events.set('old-1', { id: 'old-1', time: 0, content: { originalType: 'consent/revoke-cmc', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      const p = peer(503);
      const summary = await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: { fetch: p.fetch }, now: () => 120_000 } });
      assert.equal(summary.rescheduled, 1, JSON.stringify(summary));
      assert.equal(p.calls.length, 1);
      assert.equal(p.calls[0].init.headers.authorization, 'peer-tok', 'sent with its clear endpoint');
      assert.equal(rawOf(mall, 'old-1').includes('peer-tok'), false, 'sealed at its write');
      assert.equal(openedContent('u1', mall._events.get('old-1')).delivery.apiEndpoint, ENDPOINT);
    });

    it('[PCRQ8] without a configured seal, enqueueing throws and writes nothing', async () => {
      const mall = fakeMall();
      configureCredentialSeal(null);
      try {
        await assert.rejects(enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } }), /no credential seal/);
        await assert.rejects(enqueueRetry({ userId: 'u1', trigger: makeTrigger(), failureReason: 'cmc-handler-delivery-failed', failureDetail: { peerReason: 'network' }, deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => 0 } }), /no credential seal/);
        assert.equal(mall._events.size, 0);
      } finally {
        configureTestSeal();
      }
    });

    it('[PCRQ9] a process without a configured seal leaves a sealed pending record pending and sealed, never retires it', async () => {
      const mall = fakeMall();
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } });
      const before = rawOf(mall, ev.id);
      const p = peer(201);
      const warns = [];
      configureCredentialSeal(null);
      try {
        await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: { fetch: p.fetch }, now: () => 120_000, logger: { warn: (m, d) => warns.push(JSON.stringify([m, d])), info () {}, debug () {} } } });
      } finally {
        configureTestSeal();
      }
      const c = mall._events.get(ev.id).content;
      assert.equal(c.status, 'pending');
      assert.equal(rawOf(mall, ev.id), before, 'untouched, still sealed');
      assert.equal(p.calls.length, 0);
      assert.ok(warns.some((w) => w.includes('no credential seal')), warns.join('\n'));
      // The seal back, the record goes out.
      await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: { fetch: p.fetch }, now: () => 120_000 } });
      assert.equal(mall._events.get(ev.id).content.status, 'succeeded');
      assert.equal(p.calls.length, 1);
    });

    it('[PCRQ10] a terminal record an earlier release kept with a clear credential is scrubbed once by the loop', async () => {
      const mall = fakeMall();
      const now = 100 * 24 * 60 * 60 * 1000;
      const updates = [];
      const update = mall.events.update.bind(mall.events);
      mall.events.update = async (u, params, t, o) => { updates.push(params.id); return update(u, params, t, o); };
      mall._events.set('legacy-f', { id: 'legacy-f', time: (now - 24 * 3600_000) / 1000, content: { originalEventId: 'orig-1', originalType: 'consent/accept-cmc', originalContent: { capabilityUrl: 'https://t@peer.example.com/' }, attempts: 6, status: 'failed-permanent' } });
      mall._events.set('clean-f', { id: 'clean-f', time: (now - 24 * 3600_000) / 1000, content: { originalType: 'message/chat-cmc', attempts: 6, status: 'failed-permanent' } });
      await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: {}, now: () => now } });
      const c = mall._events.get('legacy-f').content;
      assert.equal(c.status, 'failed-permanent');
      assert.equal(c.originalContent.capabilityUrl, 'https://peer.example.com/', 'the host is kept');
      assert.equal(/t@peer|sealed:/.test(JSON.stringify(c)), false, JSON.stringify(c));
      assert.deepEqual(updates, ['legacy-f'], 'only the record that held a credential is written');
      await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: {}, now: () => now } });
      assert.deepEqual(updates, ['legacy-f'], 'the second pass writes nothing');
    });

    it('[PCRQ11] a foreign pending record is retired with no credential left: one in clear, one whose envelope does not open', async () => {
      const mall = fakeMall();
      const sealedElsewhere = testProtection.sealSecret('cmc-retry:u1:another-id', 'https://env-tok@peer.example.com/');
      const base = { originalType: 'consent/accept-cmc', originalStreamIds: [':_cmc:apps:x'], attempts: 1, nextAttemptAfter: 0, status: 'pending' };
      mall._events.set('f-clear', { id: 'f-clear', createdBy: 'acc-attacker', type: 'cmc-internal/retry-cmc', streamIds: [':_cmc:_internal:retries'], time: 0, content: { ...base, originalContent: { capabilityUrl: 'https://clear-tok@peer.example.com/' } } });
      mall._events.set('f-sealed', { id: 'f-sealed', createdBy: 'acc-attacker', type: 'cmc-internal/retry-cmc', streamIds: [':_cmc:_internal:retries'], time: 0, content: { ...base, originalContent: { capabilityUrl: sealedElsewhere } } });
      const dispatched = [];
      await runRetryLoop({ userId: 'u1', deps: { mall, dispatch: async ({ event }) => { dispatched.push(event); return { handled: true, status: 'completed' }; }, dispatchDeps: {}, now: () => 10_000 } });
      assert.equal(dispatched.length, 0, 'never dispatched');
      for (const id of ['f-clear', 'f-sealed']) {
        const c = mall._events.get(id).content;
        assert.equal(c.status, 'failed-permanent', id);
        assert.equal(c.lastFailureReason, 'cmc-retry-foreign-record', id);
        assert.equal(/tok@|sealed:/.test(JSON.stringify(c)), false, id + ': ' + JSON.stringify(c));
      }
    });

    it('[PCRQ12] a store that does not keep the minted id: enqueueing throws (the record could never be opened)', async () => {
      const mall = fakeMall();
      const create = mall.events.create.bind(mall.events);
      mall.events.create = async (u, params) => create(u, { ...params, id: 'store-chosen' });
      await assert.rejects(enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'network', deps: { mall, now: () => 0 } }), /did not keep the minted record id/);
    });
  });

  describe('[CRL1] a peer asking to come back later (408 / 429) is retried, no earlier than its Retry-After', () => {
    const { RETRY_AFTER_MAX_MS, DELIVERY_RETRY_AFTER_MAX_MS } = require('../src/retryQueue.ts');
    const ENDPOINT = 'https://peer-tok@peer.example.com/';
    const BODY = { streamIds: [':_cmc:inbox'], type: 'consent/revoke-cmc', content: { accessId: 'acc-1' } };
    function answering (spec) {
      return {
        async fetch () {
          return {
            status: spec.status,
            ok: spec.status < 300,
            headers: { get: (name) => (spec.headers ?? {})[name.toLowerCase()] ?? null },
            async json () { return {}; },
            async text () { return '{}'; },
          };
        },
      };
    }
    function enqueue (mall, failureDetail, now) {
      return enqueueRetry({
        userId: 'u1',
        trigger: makeTrigger(),
        failureReason: 'cmc-handler-delivery-failed',
        failureDetail,
        deps: { mall, dispatch: async () => ({}), dispatchDeps: {}, now: () => now },
      });
    }

    it('[CRL11] a 429 is enqueued: on the normal schedule without a hint, at the hint with one, the hint capped', async () => {
      const now = 1_000_000;
      let ev = await enqueue(fakeMall(), { reason: 'http-retry-later', status: 429 }, now);
      assert.notEqual(ev, null, 'a 429 is queued for retry');
      assert.equal(ev.content.nextAttemptAfter, now + BACKOFF_BASE_MS);
      ev = await enqueue(fakeMall(), { reason: 'http-retry-later', status: 429, retryAfterMs: 120_000 }, now);
      assert.equal(ev.content.nextAttemptAfter, now + 120_000, 'the Retry-After is the earliest next attempt');
      ev = await enqueue(fakeMall(), { peerReason: 'http-retry-later', status: 408, retryAfterMs: 24 * 3600_000 }, now);
      assert.equal(ev.content.nextAttemptAfter, now + RETRY_AFTER_MAX_MS, 'a day is capped');
      ev = await enqueue(fakeMall(), { reason: 'http-retry-later', status: 429, retryAfterMs: 10 }, now);
      assert.equal(ev.content.nextAttemptAfter, now + BACKOFF_BASE_MS, 'never below the normal backoff');
    });

    it('[CRL12] a 403 is not enqueued', async () => {
      const mall = fakeMall();
      assert.equal(await enqueue(mall, { peerReason: 'http-4xx', status: 403 }, 0), null);
      assert.equal(mall._events.size, 0);
    });

    it('[CRL13] a re-dispatch failing with a 429 again is rescheduled at max(normal backoff, Retry-After)', async () => {
      const mall = fakeMall();
      mall._events.set('r-1', { id: 'r-1', content: { originalEventId: 'orig-1', originalType: 'consent/accept-cmc', originalStreamIds: [RESPONSES_STREAM], originalContent: {}, attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      const dispatch = async () => ({ handled: true, status: 'failed', reason: 'cmc-handler-delivery-failed', detail: { status: 429, reason: 'http-retry-later', retryAfterMs: 300_000 } });
      const r = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-1'), deps: { mall, dispatch, dispatchDeps: {}, now: () => 10_000 } });
      assert.equal(r.outcome, 'rescheduled');
      assert.equal(mall._events.get('r-1').content.nextAttemptAfter, 10_000 + 300_000);
      const dispatch403 = async () => ({ handled: true, status: 'failed', reason: 'cmc-handler-delivery-failed', detail: { status: 403, peerReason: 'http-4xx' } });
      mall._events.set('r-2', { id: 'r-2', content: { originalEventId: 'orig-2', originalType: 'message/chat-cmc', originalContent: {}, attempts: 1, nextAttemptAfter: 0, status: 'pending' } });
      const r2 = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get('r-2'), deps: { mall, dispatch: dispatch403, dispatchDeps: {}, now: () => 10_000 } });
      assert.equal(r2.outcome, 'failed-permanent');
    });

    it('[CRL14] a delivery record answered 429 is rescheduled (Retry-After honoured, capped), a 403 retires it', async () => {
      const mall = fakeMall();
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'http-retry-later', failureDetail: { status: 429, retryAfterMs: 300_000 }, deps: { mall, now: () => 0 } });
      assert.equal(ev.content.nextAttemptAfter, 300_000, 'queued no earlier than the Retry-After (the normal first delay is a minute)');
      let t = 300_000;
      let out = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(ev.id), deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: answering({ status: 429, headers: { 'retry-after': '600' } }), now: () => t } });
      assert.equal(out.outcome, 'rescheduled');
      let c = mall._events.get(ev.id).content;
      assert.equal(c.nextAttemptAfter, t + 600_000, 'ten minutes asked, more than the normal five');
      assert.deepEqual(c.lastFailureDetail, { peerReason: 'http-retry-later', status: 429, retryAfterMs: 600_000 });
      t = c.nextAttemptAfter;
      out = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(ev.id), deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: answering({ status: 408, headers: { 'retry-after': '86400' } }), now: () => t } });
      assert.equal(out.outcome, 'rescheduled');
      c = mall._events.get(ev.id).content;
      assert.equal(c.nextAttemptAfter, t + DELIVERY_RETRY_AFTER_MAX_MS, 'a day is capped at 30 min (the normal 25 min is shorter)');
      t = c.nextAttemptAfter;
      out = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(ev.id), deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: answering({ status: 403 }), now: () => t } });
      assert.equal(out.outcome, 'failed-permanent');
      assert.equal(mall._events.get(ev.id).content.status, 'failed-permanent');
    });

    it('[CRL15] honourRetryAfter never shortens the normal delay and caps the hint', () => {
      const { honourRetryAfter } = require('../src/retryQueue.ts');
      assert.equal(honourRetryAfter({ scheduled: 5_000, now: 0, retryAfterMs: null, capMs: 60_000 }), 5_000);
      assert.equal(honourRetryAfter({ scheduled: 5_000, now: 0, retryAfterMs: 1_000, capMs: 60_000 }), 5_000);
      assert.equal(honourRetryAfter({ scheduled: 5_000, now: 0, retryAfterMs: 30_000, capMs: 60_000 }), 30_000);
      assert.equal(honourRetryAfter({ scheduled: 5_000, now: 0, retryAfterMs: 999_000, capMs: 60_000 }), 60_000);
      assert.equal(honourRetryAfter({ scheduled: 90_000, now: 0, retryAfterMs: 999_000, capMs: 60_000 }), 90_000);
    });

    it('[CRL29] a revoke delivery record answered 403 invalid-access-token is settled (the peer revoked first); a 403 forbidden still retires it', async () => {
      const goneAnswer = {
        async fetch () {
          return { status: 403, ok: false, headers: { get: () => null }, async json () { return { error: { id: 'invalid-access-token' } }; } };
        },
      };
      const mall = fakeMall();
      const warns = [];
      const logger = { warn: (m) => warns.push(m), info () {}, debug () {}, error () {} };
      const ev = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'http-5xx', failureDetail: { status: 503 }, deps: { mall, now: () => 0 } });
      const out = await processRetryEvent({ userId: 'u1', retryEvent: mall._events.get(ev.id), deps: { mall, dispatch: async () => { throw new Error('never'); }, dispatchDeps: goneAnswer, logger, now: () => ev.content.nextAttemptAfter } });
      assert.equal(out.outcome, 'succeeded');
      const c = mall._events.get(ev.id).content;
      assert.equal(c.status, 'succeeded');
      assert.equal(c.settledReason, 'peer-access-gone');
      assert.equal(c.delivery.apiEndpoint.includes('@'), false, 'the token leaves the settled record');
      assert.equal(warns.some((m) => m.includes('failed-permanent')), false, 'no false failure');

      const mall2 = fakeMall();
      const ev2 = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'consent/revoke-cmc', failureReason: 'http-5xx', failureDetail: { status: 503 }, deps: { mall: mall2, now: () => 0 } });
      const out2 = await processRetryEvent({ userId: 'u1', retryEvent: mall2._events.get(ev2.id), deps: { mall: mall2, dispatch: async () => { throw new Error('never'); }, dispatchDeps: answering({ status: 403 }), now: () => ev2.content.nextAttemptAfter } });
      assert.equal(out2.outcome, 'failed-permanent');

      const mall3 = fakeMall();
      const ev3 = await enqueueDelivery({ userId: 'u1', delivery: { apiEndpoint: ENDPOINT, path: 'events', body: BODY }, originalType: 'message/chat-cmc', failureReason: 'http-5xx', failureDetail: { status: 503 }, deps: { mall: mall3, now: () => 0 } });
      const out3 = await processRetryEvent({ userId: 'u1', retryEvent: mall3._events.get(ev3.id), deps: { mall: mall3, dispatch: async () => { throw new Error('never'); }, dispatchDeps: goneAnswer, now: () => ev3.content.nextAttemptAfter } });
      assert.equal(out3.outcome, 'failed-permanent', 'only a revoke notice is settled by it');
    });
  });
});
