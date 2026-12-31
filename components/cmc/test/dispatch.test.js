/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — orchestration dispatch loop tests.
 *
 * [CMCDISP] covers dispatch() + createDispatchMiddleware() against fake
 * mall + fetch.
 */

const assert = require('node:assert/strict');
const dispatchMod = require('../src/dispatch.ts');
const { assertEventUpdateShape, assertOutboundUrl, fakeUpdateWithMerge } = require('./_fake-assertions.cjs');
const { openedContent } = require('./_seal.js');

// The status stamps merge onto the trigger as stored, so the fake mall keeps a
// store, seeded with the dispatched event (as the api writes the row before
// dispatch runs). Every test below dispatches through these two shims.
function dispatch (params) {
  params?.deps?.mall?.seed?.(params.event);
  return dispatchMod.dispatch(params);
}
function createDispatchMiddleware (deps, build) {
  const mw = dispatchMod.createDispatchMiddleware(deps, build);
  return (ctx, p, result, next) => {
    deps?.mall?.seed?.(result?.event);
    return mw(ctx, p, result, next);
  };
}

function fakeMall () {
  const calls = { eventsUpdated: [], accessesCreated: [], accessesDeleted: [] };
  const eventsById = new Map();
  return {
    calls,
    seed (event) { if (event?.id != null) eventsById.set(event.id, structuredClone(event)); },
    accesses: {
      async create (userId, params) {
        calls.accessesCreated.push({ userId, ...params });
        return {
          id: 'acc-' + (calls.accessesCreated.length),
          token: 'tok',
          apiEndpoint: 'https://tok-grant@recipient.example.com/',
          ...params,
        };
      },
      async delete (userId, params) { calls.accessesDeleted.push({ userId, ...params }); },
      // The account's accesses (the slug conflict check reads them).
      async get () { return []; },
    },
    events: {
      // Reads the store first, then a `getOne` a test installs (an invite it
      // holds outside the store).
      async updateWithMerge (userId, eventId, merge, transaction, opts) {
        const events = this;
        const reader = {
          async getOne (u, id) { return eventsById.get(id) ?? (events.getOne != null ? await events.getOne(u, id) : null); },
          update: (...a) => events.update(...a),
        };
        return fakeUpdateWithMerge(reader, userId, eventId, merge, transaction, opts);
      },
      async update (userId, params, _transaction, opts) {
        assertEventUpdateShape(params);
        calls.eventsUpdated.push({ userId, ...params, _opts: opts });
        if (eventsById.has(params.id)) eventsById.set(params.id, structuredClone(params));
      },
      // Keeps nothing: the record of a received accept (written before its
      // handling) cannot be read back, so these tests run the "record could not
      // be written" branch; the guarded path is covered by acceptResume.test.js.
      async create () { return { event: { id: 'ne' } }; },
    },
    streams: {
      async create () { return { id: 's' }; },
    },
  };
}

function fakeFetch (responses) {
  const calls = [];
  let idx = 0;
  return {
    fetch (url, init) {
      assertOutboundUrl(url, init);
      calls.push({ url, init });
      const spec = Array.isArray(responses) ? responses[idx++] : responses;
      if (spec instanceof Error) return Promise.reject(spec);
      return Promise.resolve({
        status: spec.status,
        ok: spec.status >= 200 && spec.status < 300,
        async json () { return spec.body; },
        async text () { return JSON.stringify(spec.body); },
      });
    },
    calls,
  };
}

const SELF = { username: 'alice', host: 'recipient.example.com' };
const VALID_OFFER = {
  id: 'evt-offer',
  type: 'consent/request-cmc',
  streamIds: [':_cmc:_internal:offer:cap-x'],
  content: {
    request: {
      title: { en: 'Example' },
      description: { en: 'desc' },
      consent: { en: 'I agree' },
      permissions: [{ streamId: 'fertility', level: 'read' }],
    },
    requesterMeta: { username: 'provider-a', appId: 'example-app' },
    capabilityId: 'cap-x',
  },
};

describe('[CMCDISP] cmc/dispatch', () => {
  // The accept and the scope update apply the account-stream rules, which
  // read the account-stream config.
  before(async () => {
    require('test-helpers/src/api-server-tests-config.ts');
    await require('business/src/system-streams/index.ts').init();
  });

  describe('[CMCDISP-D] dispatch() type-routing', () => {
    it('[CD01] skips events without a cmc/ type prefix', async () => {
      const r = await dispatch({
        userId: 'u1',
        event: { id: 'e1', type: 'note/txt', content: 'x' },
        deps: makeDeps({}),
      });
      assert.equal(r.handled, false);
      assert.equal(r.status, 'skipped');
      assert.equal(r.reason, 'not-cmc-event');
    });

    it('[CD02] skips consent/request-cmc (handled by capability-mint hook elsewhere)', async () => {
      const r = await dispatch({
        userId: 'u1',
        event: { id: 'e1', type: 'consent/request-cmc', content: { capabilityRequested: true } },
        deps: makeDeps({}),
      });
      assert.equal(r.handled, false);
      assert.equal(r.status, 'skipped');
      assert.equal(r.reason, 'request-handled-elsewhere');
    });

    it('[CD03] returns skipped for non-CMC event types', async () => {
      // After the class/format rename, types are looked up against the
      // exact ALL_EVENT_TYPES set (not by prefix), so any unrecognised
      // type lands in the same "not-cmc-event" branch — including
      // app-defined types under our shared classes (`consent/foo`,
      // `notification/bar`).
      const r = await dispatch({
        userId: 'u1',
        event: { id: 'e1', type: 'consent/never-defined-v9', content: {} },
        deps: makeDeps({}),
      });
      assert.equal(r.handled, false);
      assert.equal(r.status, 'skipped');
      assert.equal(r.reason, 'not-cmc-event');
    });
  });

  describe('[CMCDISP-A] dispatch routes consent/accept-cmc → handleAccept', () => {
    it('[CD04] happy path: stamps delivered then completed', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-accept',
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/' },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.handled, true);
      assert.equal(r.status, 'completed');
      // Mall: 2 events.update — one to 'delivered', one to 'completed'
      assert.equal(mall.calls.eventsUpdated.length, 2);
      assert.equal(mall.calls.eventsUpdated[0].content.status, 'delivered');
      assert.equal(mall.calls.eventsUpdated[1].content.status, 'completed');
      assert.equal(mall.calls.eventsUpdated[1].content.dataGrantAccessId, 'acc-1');
      // Dispatch must stamp the resolved REQUESTER identity (returned by
      // handleAccept as `requesterIdentity`) onto `content.from` of the
      // completed-update. listAcceptedRelationships on the accepter side
      // reads this to identify the counterparty for each row — without
      // it the mapper falls back to `content.acceptedBy` (the accepter's
      // own data-grant apiEndpoint).
      assert.deepEqual(mall.calls.eventsUpdated[1].content.from, { username: 'provider-a', host: 'example.com' });
    });

    it('[CD33] every status stamp records the change: modified = write time, modifiedBy = system', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const before = Date.now() / 1000;
      await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-accept',
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/' },
          modified: 1,
          modifiedBy: 'app-access',
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(mall.calls.eventsUpdated.length, 2);
      for (const u of mall.calls.eventsUpdated) {
        assert.ok(u.modified >= before, u.content.status + ': modified is the write time');
        assert.equal(u.modifiedBy, 'system', u.content.status + ': modifiedBy');
      }
    });

    it('[CD28] the completed accept carries the resolved features, not the ones the client wrote', async () => {
      const mall = fakeMall();
      const offer = structuredClone(VALID_OFFER);
      offer.content.request.features = { chat: false };
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [offer] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-accept',
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/', features: { chat: true, systemMessaging: true, video: true } },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.status, 'completed');
      const completed = mall.calls.eventsUpdated.at(-1);
      assert.equal(completed.content.status, 'completed');
      assert.deepEqual(completed.content.features, { chat: false, systemMessaging: true, reach: false });
    });

    it('[CD31] every stamp lands on the trigger as stored, keeping an update made after dispatch read it', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const event = { id: 'evt-accept', type: 'consent/accept-cmc', content: { capabilityUrl: 'https://Tok@example.com/' } };
      // A client update landed after the copy dispatch holds was read.
      mall.seed({ ...event, content: { ...event.content, note: 'edited' } });
      const r = await dispatchMod.dispatch({ userId: 'u1', event, deps: makeDeps({ mall, fetch }) });
      assert.equal(r.status, 'completed');
      assert.equal(mall.calls.eventsUpdated.length, 2);
      for (const u of mall.calls.eventsUpdated) assert.equal(u.content.note, 'edited', JSON.stringify(u.content));
      assert.equal(mall.calls.eventsUpdated.at(-1).content.status, 'completed');
      assert.equal(JSON.stringify(mall.calls.eventsUpdated).includes('Tok@'), false, 'no write carries the token');
    });

    it('[CD32] a stamp other than failed drops the failure a previous attempt left on the row', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const event = { id: 'evt-accept', type: 'consent/accept-cmc', content: { capabilityUrl: 'https://Tok@example.com/' } };
      mall.seed({ ...event, content: { capabilityUrl: 'https://example.com/', status: 'failed', failure: { reason: 'cmc-x', detail: null } } });
      const r = await dispatchMod.dispatch({ userId: 'u1', event, deps: makeDeps({ mall, fetch }) });
      assert.equal(r.status, 'completed');
      for (const u of mall.calls.eventsUpdated) assert.equal('failure' in u.content, false, JSON.stringify(u.content));
    });

    it('[CD05] failed delivery → stamps failed with reason + detail', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 400, body: { error: 'bad' } }, // 4xx delivery → handler rolls back
      ]);
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-accept',
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/' },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.handled, true);
      assert.equal(r.status, 'failed');
      assert.equal(r.reason, 'cmc-handler-delivery-rejected');
      const updates = mall.calls.eventsUpdated;
      assert.equal(updates[updates.length - 1].content.status, 'failed');
      assert.equal(updates[updates.length - 1].content.failure.reason, 'cmc-handler-delivery-rejected');
      // Rollback triggered
      assert.equal(mall.calls.accessesDeleted.length, 1);
    });

    it('[CD06] handler throws → caught and surfaced as failed', async () => {
      const mall = fakeMall();
      mall.accesses.create = async () => { throw new Error('mall-down'); };
      const { fetch } = fakeFetch([{ status: 200, body: { events: [VALID_OFFER] } }]);
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-accept',
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/' },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.status, 'failed');
      assert.equal(r.reason, 'cmc-handler-data-grant-create-failed');
    });

    it('[CDFS1] a failure whose detail the store refuses is stamped again without it, so the trigger settles', async () => {
      const mall = fakeMall();
      const update = mall.events.update;
      let refused = 0;
      mall.events.update = async function (userId, params, ...rest) {
        // Stands for PostgreSQL refusing text a peer sent (a NUL in jsonb).
        if (params.content?.failure?.detail != null) { refused++; throw new Error('unsupported Unicode escape sequence'); }
        return update.call(this, userId, params, ...rest);
      };
      const { fetch } = fakeFetch([{ status: 200, body: { events: [] } }]);
      const r = await dispatch({
        userId: 'u1',
        event: { id: 'evt-accept', type: 'consent/accept-cmc', content: { capabilityUrl: 'https://Tok@example.com/' } },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.status, 'failed');
      assert.equal(r.reason, 'cmc-capability-empty');
      assert.equal(refused, 1);
      const last = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1];
      assert.equal(last.content.status, 'failed');
      assert.deepEqual(last.content.failure, { reason: 'cmc-capability-empty', detail: null });
    });
  });

  describe('[CMCDISP-INB] dispatch routes consent/accept-cmc on :_cmc:inbox → handleIncomingAccept', () => {
    it('[CD11] a delivered accept (responses stream) routes to handleIncomingAccept (mints back-channel + provisions anchors)', async () => {
      const mall = fakeMall();
      // Stub events.getOne so handleIncomingAccept's resolveRequestScope
      // can find the request event by id.
      mall.events.getOne = async (_userId, id) => (id === 'orig-req-1'
        ? { id: 'orig-req-1', type: 'consent/request-cmc', streamIds: [':_cmc:apps:my-app:campaign-2026'] }
        : null);
      const { fetch } = fakeFetch({ status: 200, body: {} });
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-incoming-accept',
          type: 'consent/accept-cmc',
          streamIds: [':_cmc:_internal:responses:cap-1'],
          content: {
            grantedAccess: { apiEndpoint: 'https://granted-tok@accepter.pryv.me/' },
            from: { username: 'alice', host: 'pryv.me' },
            originalEventId: 'orig-req-1',
          },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.handled, true);
      assert.equal(r.status, 'completed');
      // Back-channel access minted (mall.accesses.create called once)
      assert.equal(mall.calls.accessesCreated.length, 1);
      const acc = mall.calls.accessesCreated[0];
      assert.equal(acc.clientData.cmc.role, 'counterparty');
      assert.equal(acc.clientData.cmc.appCode, 'my-app');
      // Trigger's content gets the backChannelAccessId stamped on completion
      const completedUpdate = mall.calls.eventsUpdated.find((u) => u.content.status === 'completed');
      assert.ok(completedUpdate != null);
      assert.equal(completedUpdate.content.backChannelAccessId, 'acc-1');
      assert.ok(Array.isArray(completedUpdate.content.anchorStreamIds));
    });

    it('[CD12] app-stream direction still routes to handleAccept', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-local-accept',
          type: 'consent/accept-cmc',
          streamIds: [':_cmc:apps:my-app:campaign-2026'],
          content: { capabilityUrl: 'https://Tok@example.com/' },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.status, 'completed');
      // handleAccept ran (data-grant created, NOT a back-channel)
      assert.equal(mall.calls.accessesCreated.length, 1);
      // dataGrantAccessId field (handleAccept shape) — confirms routing.
      const completedUpdate = mall.calls.eventsUpdated.find((u) => u.content.status === 'completed');
      assert.ok(completedUpdate != null);
      assert.equal(completedUpdate.content.dataGrantAccessId, 'acc-1');
    });
  });

  describe('[CMCDISP-R] dispatch routes consent/refuse-cmc → handleRefuse', () => {
    it('[CD07] happy path: refuse completes', async () => {
      const mall = fakeMall();
      // handleRefuse now reads the offer first for capabilityId,
      // then POSTs the refuse — so two fetch responses.
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: {} },
      ]);
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-refuse',
          type: 'consent/refuse-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/', reason: { en: 'no' } },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.status, 'completed');
    });

    it('[CD07B] a refuse on a consumed or invalidated capability fails with the typed id and is not queued for retry', async () => {
      for (const id of ['cmc-capability-consumed', 'cmc-capability-invalidated']) {
        const mall = fakeMall();
        const created = [];
        const baseCreate = mall.events.create;
        mall.events.create = async (userId, params) => {
          created.push(params);
          return baseCreate(userId, params);
        };
        const body = { error: { id: 'invalid-operation', data: { id } } };
        const { fetch } = fakeFetch([
          { status: 200, body: { events: [VALID_OFFER] } },
          { status: 400, body },
        ]);
        const r = await dispatch({
          userId: 'u1',
          event: {
            id: 'evt-refuse',
            type: 'consent/refuse-cmc',
            content: { capabilityUrl: 'https://Tok@example.com/', reason: { en: 'no' } },
          },
          deps: makeDeps({ mall, fetch }),
        });
        assert.equal(r.status, 'failed');
        assert.equal(r.reason, id);
        const failed = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1].content;
        assert.equal(failed.status, 'failed');
        assert.equal(failed.failure.reason, id);
        const retry = created.find((e) => e.streamIds?.includes(':_cmc:_internal:retries'));
        assert.equal(retry, undefined, 'the capability\'s refusal is permanent, no retry: ' + JSON.stringify(retry));
      }
    });
  });

  describe('[CMCDISP-CRED] the completed trigger carries no usable credential', () => {
    // The trigger lives in the user's own `:_cmc:apps:<app-code>` stream:
    // an app (typically the requester's) can hold `read` on it, and every
    // export of the account carries it. Neither the data-grant endpoint nor
    // the invite URL may be stored there with its token.
    it('[CD17] accept: acceptedBy keeps the host, drops the token, and capabilityUrl is stripped', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-accept',
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/' },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.status, 'completed');
      const completed = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1].content;
      assert.equal(completed.status, 'completed');
      // The access the fake mall minted is
      // `https://tok-grant@recipient.example.com/` — the host survives, the
      // token does not.
      assert.deepEqual(completed.acceptedBy, { apiEndpoint: 'https://recipient.example.com/' });
      assert.equal(completed.capabilityUrl, 'https://example.com/');
      // The bookkeeping the record actually needs is still there.
      assert.equal(completed.dataGrantAccessId, 'acc-1');
      assert.equal(JSON.stringify(completed).includes('tok-grant'), false);
      assert.equal(JSON.stringify(completed).includes('Tok@'), false);
    });

    it('[CD21] back-channel: the inbox record keeps its routing fields but not the peer token', async () => {
      // The requester POSTs this into the ACCEPTER's :_cmc:inbox, which apps
      // poll by design and an export includes. `apiEndpoint` is the
      // REQUESTER's back-channel token; the handler has already copied it onto
      // the data-grant access clientData, which is the copy everything uses.
      const mall = fakeMall();
      // handleIncomingBackChannel looks up the data-grant access by
      // counterparty, then updates its clientData.
      mall.accesses.get = async () => [{
        id: 'grant-1',
        clientData: {
          cmc: {
            role: 'counterparty',
            counterparty: { username: 'provider-a', host: 'example.com' },
          },
        },
      }];
      const accessUpdates = [];
      mall.accesses.update = async (userId, params) => {
        accessUpdates.push(params);
        return { id: 'grant-1' };
      };

      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-bc',
          type: 'consent/back-channel-cmc',
          streamIds: [':_cmc:inbox'],
          content: {
            from: { username: 'provider-a', host: 'example.com' },
            apiEndpoint: 'https://BackChanTok@provider.example.com/',
            remoteChatStreamId: ':_cmc:apps:my-app:chats:provider-a',
            remoteCollectorStreamId: ':_cmc:apps:my-app:collectors:provider-a',
            appCode: 'my-app',
          },
        },
        deps: makeDeps({ mall }),
      });
      assert.equal(r.status, 'completed', JSON.stringify(r));

      const stored = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1].content;
      assert.equal(stored.apiEndpoint, 'https://provider.example.com/');
      assert.equal(JSON.stringify(stored).includes('BackChanTok'), false,
        'the peer back-channel token leaked into the inbox record: ' + JSON.stringify(stored));
      // The fields the record is actually read for survive.
      assert.equal(stored.remoteChatStreamId, ':_cmc:apps:my-app:chats:provider-a');
      assert.equal(stored.remoteCollectorStreamId, ':_cmc:apps:my-app:collectors:provider-a');
      assert.deepEqual(stored.from, { username: 'provider-a', host: 'example.com' });

      // The ordering this fix depends on: the HANDLER still received the usable
      // token and put it on the data-grant access (its server-only peer
      // endpoints), which is where chat, system and revoke read it from. Only
      // the stored EVENT loses it.
      const grantUpdate = accessUpdates.find((u) => u.id === 'grant-1');
      assert.ok(grantUpdate != null, 'the handler must update the data-grant access');
      assert.equal(
        grantUpdate.update.peerEndpoints.counterparty,
        'https://BackChanTok@provider.example.com/',
        'the access must keep the usable endpoint: ' + JSON.stringify(grantUpdate.update));
      assert.equal(grantUpdate.update.clientData.cmc.counterparty.apiEndpoint, 'https://provider.example.com/');

      // No write of this event, at ANY status, may carry the token — the
      // 'delivered' stamp is immediately followed by a change notification.
      for (const u of mall.calls.eventsUpdated) {
        assert.equal(JSON.stringify(u.content).includes('BackChanTok'), false,
          'a status stamp stored the peer token: ' + JSON.stringify(u.content));
      }
    });

    it('[CD20] every status stamp skips versioning, so no history row keeps what was scrubbed', async () => {
      // Under versioning.forceKeepHistory a version row snapshots the
      // PRE-update content. Without skipVersioning the 'delivered' stamp
      // would archive the token the app posted, and the 'completed' stamp
      // would archive it again, putting it back within reach of
      // events.getOne?includeHistory=true.
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-accept',
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/' },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.ok(mall.calls.eventsUpdated.length >= 2);
      for (const u of mall.calls.eventsUpdated) {
        assert.equal(u._opts?.skipVersioning, true,
          'trigger status stamp must skip versioning, got: ' + JSON.stringify(u._opts));
      }
    });

    it('[CD18] refuse: the spent capabilityUrl is stripped too', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: {} },
      ]);
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-refuse',
          type: 'consent/refuse-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/', reason: { en: 'no' } },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.status, 'completed');
      const completed = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1].content;
      assert.equal(completed.capabilityUrl, 'https://example.com/');
    });

    it('[CD19] a FAILED trigger is scrubbed too, while the retry keeps the full URL in its own snapshot', async () => {
      // A failure is not a reason to keep the token: a failed single-use
      // accept leaves the requester's capability UNCONSUMED, so the invite URL
      // stored on the trigger is still live. The retry path is unaffected
      // because it re-dispatches from `originalContent` in
      // :_cmc:_internal:retries, snapshotted before this write, never from
      // the stored trigger.
      const mall = fakeMall();
      // Record what the retry queue snapshots (fakeMall's create is generic).
      const created = [];
      const baseCreate = mall.events.create;
      mall.events.create = async (userId, params) => {
        created.push(params);
        return baseCreate(userId, params);
      };
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 500, body: { error: 'peer down' } }, // retryable → enqueues
      ]);
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-accept',
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://Tok@example.com/' },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.status, 'failed');

      const failed = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1].content;
      assert.equal(failed.status, 'failed');
      assert.equal(failed.capabilityUrl, 'https://example.com/');
      assert.equal(JSON.stringify(failed).includes('Tok@'), false);

      const retry = created.find((e) => e.streamIds?.includes(':_cmc:_internal:retries'));
      assert.ok(retry != null, 'a retryable failure must enqueue a retry: ' + JSON.stringify(created));
      assert.equal(JSON.stringify(retry).includes('Tok@'), false, 'the snapshot is stored sealed');
      assert.equal(openedContent('u1', retry).originalContent.capabilityUrl, 'https://Tok@example.com/',
        'the retry re-dispatches from this snapshot, so it must keep the usable URL');
    });
  });

  describe('[CMCDISP-LOOP] loop-avoidance via createdBy → counterparty access check', () => {
    function mallWithCounterpartyAccess (accessId) {
      const m = fakeMall();
      m.accesses.get = async () => [{
        id: accessId,
        clientData: { cmc: { role: 'counterparty' } },
      }];
      return m;
    }
    function mallWithUserAccess (accessId) {
      const m = fakeMall();
      m.accesses.get = async () => [{
        id: accessId,
        type: 'app',
        clientData: {}, // no cmc role
      }];
      return m;
    }

    for (const { type, label } of [
      { type: 'message/chat-cmc', label: 'chat' },
      { type: 'notification/alert-cmc', label: 'alert' },
      { type: 'notification/ack-cmc', label: 'ack' },
      { type: 'consent/scope-request-cmc', label: 'scope-request' },
      { type: 'consent/scope-update-cmc', label: 'scope-update' },
      { type: 'consent/revoke-cmc', label: 'revoke' },
    ]) {
      it('[CDL01-' + label + '] skips ' + type + ' when createdBy resolves to a counterparty access', async () => {
        const mall = mallWithCounterpartyAccess('acc-peer');
        const r = await dispatch({
          userId: 'u1',
          event: {
            id: 'e-' + label,
            type,
            content: { from: { username: 'peer', host: 'peer.example.com' } },
            streamIds: [':_cmc:apps:my-app:chats:peer--peer-example-com'],
            createdBy: 'acc-peer',
          },
          deps: makeDeps({ mall }),
        });
        assert.equal(r.handled, true);
        assert.equal(r.status, 'skipped');
        assert.equal(r.reason, 'cmc-incoming-from-peer');
      });
    }

    it('[CDL01-callerid] skips when createdBy carries a callerId suffix', async () => {
      // MethodContext stamps `<accessId> <callerId>` whenever the caller
      // supplied a callerId. Comparing the whole string against the access id
      // never matches, so the loop-avoidance guard would wave the event
      // through and the two accounts would ping-pong it.
      const mall = mallWithCounterpartyAccess('acc-peer');
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'e-callerid',
          type: 'message/chat-cmc',
          content: { from: { username: 'peer', host: 'peer.example.com' } },
          streamIds: [':_cmc:apps:my-app:chats:peer--peer-example-com'],
          createdBy: 'acc-peer some-caller-id',
        },
        deps: makeDeps({ mall }),
      });
      assert.equal(r.status, 'skipped');
      assert.equal(r.reason, 'cmc-incoming-from-peer');
    });

    it('[CDL02] does NOT skip when createdBy resolves to a non-counterparty (user-originated) access', async () => {
      const mall = mallWithUserAccess('acc-app');
      // We're not really exercising the handler here — just verifying the
      // dispatch DOES proceed past the loop-avoidance guard. Use a refuse
      // event with no capabilityUrl so the handler returns ok:false on a
      // shape error rather than POSTing.
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'e-x',
          type: 'consent/refuse-cmc',
          content: {},
          streamIds: [':_cmc:apps:my-app'],
          createdBy: 'acc-app',
        },
        deps: makeDeps({ mall }),
      });
      // Refuse with no capabilityUrl hits the handler's shape check;
      // dispatch marks failed. The point: status is NOT 'skipped' with
      // reason 'cmc-incoming-from-peer'.
      assert.notEqual(r.reason, 'cmc-incoming-from-peer');
    });

    it('[CDL03] does NOT skip when event lacks createdBy (defensive)', async () => {
      const mall = fakeMall();
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'e-no-creator',
          type: 'message/chat-cmc',
          content: { content: 'hi' },
          streamIds: [':_cmc:apps:my-app:chats:peer--peer-com'],
          // no createdBy
        },
        deps: makeDeps({ mall }),
      });
      // Falls into handleChat which fails on missing access lookup —
      // point is reason isn't the loop-avoidance one.
      assert.notEqual(r.reason, 'cmc-incoming-from-peer');
    });

    it('[CDL04] lifecycle types (accept/refuse/back-channel/request) are exempt from the guard (their dispatch is direction-aware via isOnInbox)', async () => {
      const mall = mallWithCounterpartyAccess('acc-peer');
      // ET_REQUEST is handled-elsewhere; ET_BACK_CHANNEL is incoming-only;
      // ET_ACCEPT routes via isOnInbox. None should hit the loop guard.
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'e-req',
          type: 'consent/request-cmc',
          content: {},
          streamIds: [':_cmc:apps:my-app'],
          createdBy: 'acc-peer',
        },
        deps: makeDeps({ mall }),
      });
      assert.equal(r.reason, 'request-handled-elsewhere');
    });
  });

  describe('[CMCDISP-IREV] incoming peer revoke: skipped AND the invite marked revoked', () => {
    // A peer-delivered consent/revoke-cmc must stay a no-outbound skip
    // (loop-safety), but still run the LOCAL work: delete the peer's access
    // and, on the requester side, mark the single-use invite revoked.
    const SUBJECT = { username: 'peer', host: 'peer.example.com' };

    function mallForIncomingRevoke (capId) {
      const m = fakeMall();
      const cpAccess = {
        id: 'acc-peer',
        clientData: { cmc: { role: 'counterparty', capabilityId: capId, inviteEventId: 'invite-' + capId, counterparty: SUBJECT } },
      };
      const list = [cpAccess];
      const invite = { id: 'invite-' + capId, type: 'consent/request-cmc', content: { status: 'accepted' } };
      m.accesses.get = async () => list;
      m.accesses.delete = async (userId, params) => {
        const i = list.findIndex((x) => x.id === params.id);
        if (i >= 0) list.splice(i, 1);
        m.calls.accessesDeleted.push(params.id);
      };
      m.events.getOne = async (userId, id) => (id === invite.id ? invite : null);
      const update = m.events.update;
      m.events.update = async (userId, params) => {
        if (params.id === invite.id) Object.assign(invite, params);
        return update(userId, params);
      };
      m.calls.accessesDeleted = [];
      m._invite = () => invite;
      m._accessIds = () => list.map((a) => a.id);
      return m;
    }

    it('[CD15] still returns skipped:cmc-incoming-from-peer AND marks the invite revoked', async () => {
      const mall = mallForIncomingRevoke('cap-d');
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'e-incoming-revoke',
          type: 'consent/revoke-cmc',
          content: { from: SUBJECT },
          streamIds: [':_cmc:inbox'],
          createdBy: 'acc-peer',
        },
        deps: makeDeps({ mall }),
      });
      assert.equal(r.handled, true);
      assert.equal(r.status, 'skipped');
      assert.equal(r.reason, 'cmc-incoming-from-peer');
      assert.equal(mall._invite().content.status, 'revoked');
      // ... and the peer's access on this account is gone, which is what
      // actually enforces the withdrawal.
      assert.deepEqual(mall.calls.accessesDeleted, ['acc-peer']);
      assert.equal(mall._accessIds().includes('acc-peer'), false);
    });

    it('[CDL06] an inbox revoke keeps taking the incoming path once its createdBy access is gone', async () => {
      // Re-dispatch of the same inbox event after the teardown (retry loop,
      // operator re-processing). `createdBy` no longer resolves, so the
      // peer-delivered test alone would let it fall through to handleRevoke
      // with the peer's foreign content.accessId and mark the withdrawal
      // 'failed' — which an app reads as "the revocation did not work".
      const mall = mallForIncomingRevoke('cap-e');
      await mall.accesses.delete('u1', { id: 'acc-peer' });
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'e-incoming-revoke-again',
          type: 'consent/revoke-cmc',
          content: { from: SUBJECT, accessId: 'peer-side-id-we-do-not-hold' },
          streamIds: [':_cmc:inbox'],
          createdBy: 'acc-peer',
        },
        deps: makeDeps({ mall }),
      });
      assert.equal(r.status, 'skipped');
      assert.equal(r.reason, 'cmc-incoming-from-peer');
      assert.notEqual(r.status, 'failed');
    });

    it('[ZKIR1] a teardown that left a sibling grant in place fails the arrival and is retried; the retry deletes the sibling once the arrival access is gone', async () => {
      const { processRetryEvent } = require('../src/retryQueue.ts');
      const SCOPE = ':_cmc:apps:my-app:study-a';
      const mall = fakeMall();
      const relationship = (id) => ({ id, clientData: { cmc: { role: 'counterparty', scopeStreamId: SCOPE, counterparty: SUBJECT } } });
      const list = [relationship('acc-peer'), relationship('acc-sibling'), { id: 'acc-other-app', type: 'app', clientData: {} }];
      mall.accesses.get = async () => list.slice();
      let storageDown = true;
      const deleted = [];
      mall.accesses.delete = async (userId, params) => {
        if (params.id === 'acc-sibling' && storageDown) throw new Error('storage down');
        const i = list.findIndex((x) => x.id === params.id);
        if (i >= 0) list.splice(i, 1);
        deleted.push(params.id);
      };
      const created = [];
      mall.events.create = async (userId, params) => { const ev = { id: 'retry-' + created.length, ...params }; created.push(ev); return ev; };
      const deps = { ...makeDeps({ mall }), enqueueRetries: true };
      const arrival = { id: 'e-rev-sib', type: 'consent/revoke-cmc', content: { from: SUBJECT }, streamIds: [':_cmc:inbox'], createdBy: 'acc-peer' };
      const first = await dispatch({ userId: 'u1', event: arrival, deps });
      assert.equal(first.status, 'failed', JSON.stringify(first));
      assert.equal(first.reason, 'cmc-revoke-delete-failed');
      assert.deepEqual(first.detail.failedAccessIds, ['acc-sibling']);
      assert.deepEqual(deleted, ['acc-peer']);
      const stamped = mall.calls.eventsUpdated.filter((u) => u.id === arrival.id).at(-1);
      assert.equal(stamped.content.status, 'failed');
      assert.equal(stamped.content.failure.reason, 'cmc-revoke-delete-failed');
      const record = created.find((e) => e.type === 'cmc-internal/retry-cmc');
      assert.ok(record != null, 'a retry is queued');

      storageDown = false;
      const retried = await processRetryEvent({
        userId: 'u1',
        retryEvent: { ...record, content: { ...record.content, nextAttemptAfter: 0 } },
        deps: { mall, dispatch: dispatchMod.dispatch, dispatchDeps: { ...deps, enqueueRetries: false }, now: () => Date.now() },
      });
      assert.equal(retried.outcome, 'succeeded');
      assert.deepEqual(deleted, ['acc-peer', 'acc-sibling']);
      assert.deepEqual(list.map((a) => a.id), ['acc-other-app'], 'only the relationship accesses are deleted');
      const last = mall.calls.eventsUpdated.filter((u) => u.id === arrival.id).at(-1);
      assert.equal(last.content.status, 'delivered');
      assert.equal(last.content.failure, undefined);
    });

    // A relationship access whose `clientData` cannot be read: the handler
    // throws past its own catches.
    const throwingAccess = (id) => ({ id, get clientData () { throw new Error('unreadable row'); } });

    function revokeRetryFixture ({ arrivalStreamIds }) {
      const SCOPE = ':_cmc:apps:my-app:study-a';
      const mall = fakeMall();
      const relationship = (id) => ({ id, clientData: { cmc: { role: 'counterparty', scopeStreamId: SCOPE, counterparty: SUBJECT } } });
      const list = [relationship('acc-peer'), relationship('acc-sibling'), { id: 'acc-other-app', type: 'app', clientData: {} }];
      mall.accesses.get = async () => list.slice();
      const state = { storageDown: true };
      const deleted = [];
      mall.accesses.delete = async (userId, params) => {
        if (params.id === 'acc-sibling' && state.storageDown) throw new Error('storage down');
        const i = list.findIndex((x) => x.id === params.id);
        if (i >= 0) list.splice(i, 1);
        deleted.push(params.id);
      };
      const created = [];
      mall.events.create = async (userId, params) => { const ev = { id: 'retry-' + created.length, ...params }; created.push(ev); return ev; };
      const writes = [];
      const deps = { ...makeDeps({ mall }), enqueueRetries: true };
      const arrival = { id: 'e-rev-' + arrivalStreamIds.length, type: 'consent/revoke-cmc', content: { from: SUBJECT }, streamIds: arrivalStreamIds, createdBy: 'acc-peer' };
      const run = async (record) => {
        const { processRetryEvent } = require('../src/retryQueue.ts');
        const retryDeps = { mall, dispatch: dispatchMod.dispatch, dispatchDeps: { ...deps, enqueueRetries: false }, now: () => Date.now() };
        const update = mall.events.update;
        mall.events.update = async (userId, ev, ...rest) => { if (ev.id === record.id) writes.push(ev); return update(userId, ev, ...rest); };
        try {
          return await processRetryEvent({ userId: 'u1', retryEvent: { ...record, content: { ...record.content, nextAttemptAfter: 0 } }, deps: retryDeps });
        } finally { mall.events.update = update; }
      };
      return { mall, list, state, deleted, created, deps, arrival, run, writes, relationship };
    }

    it('[ZRVM2] a throw of the incoming handler fails the arrival and is retried, keeping what an earlier attempt left over; a re-run that throws is rescheduled, not done', async () => {
      const f = revokeRetryFixture({ arrivalStreamIds: [':_cmc:inbox'] });
      const first = await dispatch({ userId: 'u1', event: f.arrival, deps: f.deps });
      assert.equal(first.status, 'failed', JSON.stringify(first));
      const record = f.created.find((e) => e.type === 'cmc-internal/retry-cmc');
      assert.ok(record != null);

      // Re-run: the left-over's row cannot be read, the handler throws.
      f.state.storageDown = false;
      const i = f.list.findIndex((a) => a.id === 'acc-sibling');
      f.list[i] = throwingAccess('acc-sibling');
      const second = await f.run(record);
      assert.equal(second.outcome, 'rescheduled', JSON.stringify(second));
      const rescheduled = f.writes.at(-1);
      assert.equal(rescheduled.content.lastFailureReason, 'cmc-dispatch-handler-threw');
      assert.deepEqual(rescheduled.content.lastFailureDetail.failedAccessIds, ['acc-sibling']);
      assert.equal(f.list.some((a) => a.id === 'acc-sibling'), true);

      // Next run with the row readable again: deleted, done.
      f.list[i] = f.relationship('acc-sibling');
      const third = await f.run({ ...record, content: rescheduled.content });
      assert.equal(third.outcome, 'succeeded', JSON.stringify(third));
      assert.deepEqual(f.deleted, ['acc-peer', 'acc-sibling']);

      // Live path: a throw fails the arrival too (it used to read 'delivered').
      const g = revokeRetryFixture({ arrivalStreamIds: [':_cmc:inbox'] });
      g.list[0] = throwingAccess('acc-peer');
      const live = await dispatch({ userId: 'u1', event: g.arrival, deps: { ...g.deps, enqueueRetries: false } });
      assert.equal(live.status, 'failed', JSON.stringify(live));
      assert.equal(live.reason, 'cmc-dispatch-handler-threw');
      assert.equal(live.detail.incomingRevoke, true);
    });

    it('[ZRVS2] a peer revoke written by its relationship access off the inbox keeps the incoming route on its replay, once that access is deleted', async () => {
      const f = revokeRetryFixture({ arrivalStreamIds: [':_cmc:apps:my-app:study-a:collectors:alice--pryv-me'] });
      const first = await dispatch({ userId: 'u1', event: f.arrival, deps: f.deps });
      assert.equal(first.status, 'failed', JSON.stringify(first));
      assert.equal(first.reason, 'cmc-revoke-delete-failed');
      assert.deepEqual(f.deleted, ['acc-peer']);
      const record = f.created.find((e) => e.type === 'cmc-internal/retry-cmc');
      assert.ok(record != null);
      f.state.storageDown = false;
      const retried = await f.run(record);
      assert.equal(retried.outcome, 'succeeded', JSON.stringify(retried) + ' ' + JSON.stringify(f.writes.at(-1)?.content));
      assert.deepEqual(f.deleted, ['acc-peer', 'acc-sibling']);
      assert.deepEqual(f.list.map((a) => a.id), ['acc-other-app']);
    });

    it('[CDL07] a user-originated revoke on an app-scope stream still reaches handleRevoke', async () => {
      // Regression guard for the inbox routing above: it must not swallow the
      // ordinary case where the account holder revokes through the helper.
      const mall = fakeMall();
      mall.accesses.get = async () => [{ id: 'acc-app', type: 'app', clientData: {} }];
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'e-user-revoke',
          type: 'consent/revoke-cmc',
          content: {},
          streamIds: [':_cmc:apps:my-app:study-a:collectors:peer--peer-com'],
          createdBy: 'acc-app',
        },
        deps: makeDeps({ mall }),
      });
      assert.notEqual(r.reason, 'cmc-incoming-from-peer');
    });
  });

  describe('[CMCDISP-REQ] a request trigger is never written by dispatch', () => {
    it('[CD16] no delivered stamp, so an outcome written on the invite cannot be overwritten', async () => {
      const mall = fakeMall();
      const r = await dispatch({
        userId: 'u1',
        event: { id: 'inv-9', type: 'consent/request-cmc', streamIds: [':_cmc:apps:my-app'], content: { status: 'accepted' } },
        deps: makeDeps({ mall }),
      });
      assert.equal(r.reason, 'request-handled-elsewhere');
      assert.deepEqual(mall.calls.eventsUpdated, []);
    });
  });

  describe('[CMCDISP-IREF] incoming refuse is recorded on the invite', () => {
    function mallWithCapability (mode) {
      const m = fakeMall();
      const invite = { id: 'invite-r', type: 'consent/request-cmc', content: { status: 'delivered', ...(mode ? { capability: { mode } } : {}) } };
      m.accesses.get = async () => [{
        id: 'cap-acc-r',
        clientData: { cmc: { kind: 'capability', capabilityId: 'cap-r', requestEventId: 'invite-r', capability: { mode: mode || 'single-use', state: 'open' } } },
      }];
      m.events.getOne = async (userId, id) => (id === invite.id ? invite : null);
      const update = m.events.update;
      m.events.update = async (userId, params) => {
        if (params.id === invite.id) Object.assign(invite, params);
        return update(userId, params);
      };
      m._invite = () => invite;
      return m;
    }
    const arrival = (content) => ({
      id: 'evt-refuse-in',
      type: 'consent/refuse-cmc',
      streamIds: [':_cmc:_internal:responses:cap-r'],
      createdBy: 'cap-acc-r',
      content: { from: { username: 'bob', host: 'b.example.com' }, capabilityId: 'cap-r', capabilityUrl: 'https://example.com/', ...content },
    });

    it('[CD13] a refuse on a responses stream completes and marks the single-use invite refused', async () => {
      const mall = mallWithCapability();
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await dispatch({ userId: 'u1', event: arrival({ reason: { en: 'no' } }), deps: makeDeps({ mall, fetch }) });
      assert.equal(r.status, 'completed');
      assert.equal(calls.length, 0, 'an incoming refuse issues no outbound call');
      const invite = mall._invite();
      assert.equal(invite.content.status, 'refused');
      assert.equal(invite.content.refusedBy.username, 'bob');
      assert.deepEqual(invite.content.reason, { en: 'no' });
    });

    it('[CD14] an open-link invite is not changed by one refusal; a refuse without capabilityId fails', async () => {
      const mall = mallWithCapability('open-link');
      const r = await dispatch({ userId: 'u1', event: arrival({}), deps: makeDeps({ mall }) });
      assert.equal(r.status, 'completed');
      assert.equal(mall._invite().content.status, 'delivered');

      const bad = await dispatch({
        userId: 'u1', event: arrival({ capabilityId: undefined }), deps: { ...makeDeps({ mall }), enqueueRetries: false },
      });
      assert.equal(bad.status, 'failed');
      assert.equal(bad.reason, 'cmc-incoming-refuse-missing-capability-id');
    });
  });

  describe('[CMCDISP-SR] scope request: the completed trigger carries the id the request got on the peer', () => {
    const STREAM = ':_cmc:apps:my-app:collectors:bob--recipient-example-com';
    function mallWithGrant () {
      const mall = fakeMall();
      mall.accesses.get = async () => [{
        id: 'acc-cp',
        type: 'shared',
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            counterparty: {
              username: 'bob',
              host: 'recipient.example.com',
              apiEndpoint: 'https://tok@recipient.example.com/',
              remoteCollectorStreamId: ':_cmc:apps:my-app:collectors:alice--recipient-example-com',
            },
          },
        },
      }];
      return mall;
    }

    it('[CDSR1] stamps content.remoteEventId from the peer response on completion', async () => {
      const mall = mallWithGrant();
      const { fetch } = fakeFetch({ status: 201, body: { event: { id: 'remote-req-1' } } });
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'req-local',
          type: 'consent/scope-request-cmc',
          streamIds: [STREAM],
          content: { newPermissions: [{ streamId: 'steps', level: 'read' }] },
        },
        deps: makeDeps({ mall, fetch }),
      });
      assert.equal(r.status, 'completed');
      const last = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1];
      assert.equal(last.content.status, 'completed');
      assert.equal(last.content.remoteEventId, 'remote-req-1');
    });

    it('[CDSR3] a scope update applied but not delivered is persisted failed with its applied record', async () => {
      const STREAM_A = STREAM;
      const mall = mallWithGrant();
      const grants = await mall.accesses.get();
      grants[0].permissions = [{ streamId: STREAM_A, level: 'contribute' }];
      mall.accesses.get = async () => grants;
      mall.accesses.update = async () => ({});
      const { fetch } = fakeFetch({ status: 400, body: { error: { id: 'nope' } } });
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'su-1',
          type: 'consent/scope-update-cmc',
          streamIds: [STREAM_A],
          content: { accessId: 'acc-cp', newPermissions: [{ streamId: 'steps', level: 'read' }] },
        },
        deps: Object.assign(makeDeps({ mall, fetch }), { enqueueRetries: false }),
      });
      assert.equal(r.status, 'failed');
      const last = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1];
      assert.equal(last.content.status, 'failed');
      assert.equal(last.content.applied, true);
      assert.equal(last.content.accessId, 'acc-cp');
      assert.deepEqual(last.content.newPermissions, [{ streamId: 'steps', level: 'read' }]);
    });

    it('[CDSR2] other system events do not get remoteEventId stamped', async () => {
      const mall = mallWithGrant();
      const { fetch } = fakeFetch({ status: 201, body: { event: { id: 'remote-alert-1' } } });
      await dispatch({
        userId: 'u1',
        event: { id: 'al', type: 'notification/alert-cmc', streamIds: [STREAM], content: { code: 'x' } },
        deps: makeDeps({ mall, fetch }),
      });
      const last = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1];
      assert.equal(last.content.status, 'completed');
      assert.equal(last.content.remoteEventId, undefined);
    });
  });

  describe('[CMCDISP-MW] createDispatchMiddleware (fire-and-forget)', () => {
    it('[CD08] kicks off dispatch without awaiting; calls next() immediately', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const mw = createDispatchMiddleware(makeDeps({ mall, fetch }));
      let nextCalled = false;
      mw(
        { user: { id: 'u1' } },
        {},
        { event: { id: 'evt-refuse', type: 'consent/refuse-cmc', content: { capabilityUrl: 'https://Tok@example.com/' } } },
        () => { nextCalled = true; }
      );
      assert.equal(nextCalled, true);
      // Wait for the async dispatch to settle.
      await new Promise((resolve) => setTimeout(resolve, 10));
      // Should have stamped delivered + completed
      assert.ok(mall.calls.eventsUpdated.length >= 1);
    });

    it('[CD22] re-hydrates the stashed token: the handler gets it, no stored write does', async () => {
      // The live shape after the pre-persist stash hook: result.event is the
      // STRIPPED row that was persisted, and the usable endpoint travels on
      // context.cmc.credentials.
      const mall = fakeMall();
      mall.accesses.get = async () => [{
        id: 'grant-1',
        clientData: {
          cmc: {
            role: 'counterparty',
            counterparty: { username: 'provider-a', host: 'example.com' },
          },
        },
      }];
      const accessUpdates = [];
      mall.accesses.update = async (userId, params) => {
        accessUpdates.push(params);
        return { id: 'grant-1' };
      };
      const mw = createDispatchMiddleware(makeDeps({ mall }));
      const storedEvent = {
        id: 'evt-bc',
        type: 'consent/back-channel-cmc',
        streamIds: [':_cmc:inbox'],
        content: {
          from: { username: 'provider-a', host: 'example.com' },
          apiEndpoint: 'https://provider.example.com/', // persisted WITHOUT the token
          remoteChatStreamId: ':_cmc:apps:my-app:chats:provider-a',
          remoteCollectorStreamId: ':_cmc:apps:my-app:collectors:provider-a',
          appCode: 'my-app',
        },
      };
      const result = { event: storedEvent };
      await new Promise((resolve) => {
        mw(
          {
            user: { id: 'u1' },
            cmc: { credentials: { apiEndpoint: 'https://BackChanTok@provider.example.com/' } },
          },
          {},
          result,
          resolve
        );
      });

      // The handler received the USABLE endpoint and put it on the access.
      const grantUpdate = accessUpdates.find((u) => u.id === 'grant-1');
      assert.ok(grantUpdate != null, 'the handler must update the data-grant access');
      assert.equal(
        grantUpdate.update.peerEndpoints.counterparty,
        'https://BackChanTok@provider.example.com/');
      assert.equal(grantUpdate.update.clientData.cmc.counterparty.apiEndpoint, 'https://provider.example.com/');

      // No write to storage carried it, at any status.
      assert.ok(mall.calls.eventsUpdated.length >= 1);
      for (const u of mall.calls.eventsUpdated) {
        assert.equal(JSON.stringify(u.content).includes('BackChanTok'), false,
          'a status stamp stored the re-hydrated token: ' + JSON.stringify(u.content));
      }
    });

    it('[CD23] never mutates result.event — it is the response body', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const mw = createDispatchMiddleware(makeDeps({ mall, fetch }));
      const result = {
        event: {
          id: 'evt-refuse',
          type: 'consent/refuse-cmc',
          content: { capabilityUrl: 'https://example.com/' },
        },
      };
      const before = JSON.stringify(result.event);
      await new Promise((resolve) => { mw({ user: { id: 'u1' } }, {}, result, resolve); });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(JSON.stringify(result.event), before,
        'the middleware mutated the create response');
    });

    it('[CD24] a retryable failure snapshots the RE-HYDRATED url, so the retry can still work', async () => {
      const mall = fakeMall();
      const created = [];
      const baseCreate = mall.events.create;
      mall.events.create = async (userId, params) => {
        created.push(params);
        return baseCreate(userId, params);
      };
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 500, body: { error: 'peer down' } },
      ]);
      const mw = createDispatchMiddleware(makeDeps({ mall, fetch }));
      await new Promise((resolve) => {
        mw(
          {
            user: { id: 'u1' },
            cmc: { credentials: { capabilityUrl: 'https://Tok@example.com/' } },
          },
          {},
          {
            event: {
              id: 'evt-accept',
              type: 'consent/accept-cmc',
              content: { capabilityUrl: 'https://example.com/' }, // stripped, as persisted
            },
          },
          resolve
        );
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const retry = created.find((e) => e.streamIds?.includes(':_cmc:_internal:retries'));
      assert.ok(retry != null, 'a retryable failure must enqueue a retry: ' + JSON.stringify(created));
      assert.equal(openedContent('u1', retry).originalContent.capabilityUrl, 'https://Tok@example.com/',
        'the retry snapshot must carry the usable URL, not the stripped one');
    });

    it('[CD09] passes through non-cmc events without firing dispatch', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const mw = createDispatchMiddleware(makeDeps({ mall, fetch }));
      let nextCalled = false;
      mw(
        { user: { id: 'u1' } },
        {},
        { event: { id: 'e1', type: 'note/txt', content: 'x' } },
        () => { nextCalled = true; }
      );
      assert.equal(nextCalled, true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(mall.calls.eventsUpdated.length, 0);
    });

    // An accept delivered through an invite link (on a responses stream):
    // answered once handled, within a budget. Its handler is made slow by a
    // slow `selfIdentityFor` (the first thing dispatch awaits), and fails for
    // want of a granted access, which stamps `failed` on the event.
    function incomingAccept (id) {
      return {
        id,
        type: 'consent/accept-cmc',
        streamIds: [':_cmc:_internal:responses:cap-x'],
        content: { from: { username: 'bob', host: 'example.com' } },
      };
    }
    function slowDeps (mall, delayMs, extra = {}) {
      return { ...makeDeps({ mall }), selfIdentityFor: () => new Promise((resolve) => setTimeout(() => resolve(SELF), delayMs)), ...extra };
    }
    const failedStamp = (mall, id) => mall.calls.eventsUpdated.some((u) => u.id === id && u.content?.status === 'failed');

    it('[CD34] an accept on a responses stream is answered once its handler settled, with the event as written', async () => {
      const mall = fakeMall();
      // The row as stored afterwards, which must not become the answer.
      mall.events.getOne = async (_u, id) => ({ ...incomingAccept(id), content: { status: 'failed', failure: { reason: 'stored-outcome' } } });
      const mw = createDispatchMiddleware(slowDeps(mall, 80));
      const result = { event: incomingAccept('evt-in-1') };
      const before = JSON.stringify(result.event);
      let calls = 0;
      let settledAtAnswer = null;
      const answered = new Promise((resolve) => {
        mw({ user: { id: 'u1' } }, {}, result, (err) => {
          calls++;
          assert.equal(err, undefined);
          settledAtAnswer = failedStamp(mall, 'evt-in-1');
          resolve();
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(calls, 0, 'answered before its handler settled');
      await answered;
      assert.equal(settledAtAnswer, true, 'the handler had not settled when the answer went: ' + JSON.stringify(mall.calls.eventsUpdated));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(calls, 1);
      assert.equal(JSON.stringify(result.event), before, 'the answer carries the event as written');
    });

    it('[CD35] an accept the account writes on its own app stream is still answered at once', async () => {
      const mall = fakeMall();
      const mw = createDispatchMiddleware(slowDeps(mall, 80));
      let calls = 0;
      mw({ user: { id: 'u1' } }, {},
        { event: { id: 'evt-own', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:my-app'], content: { capabilityUrl: 'https://Tok@example.com/' } } },
        () => { calls++; });
      assert.equal(calls, 1);
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(calls, 1);
    });

    it('[CD36] past its budget the answer goes once, and the handling finishes in the background', async () => {
      const mall = fakeMall();
      const mw = createDispatchMiddleware(slowDeps(mall, 200, { incomingAcceptSyncBudgetMs: 30 }));
      let calls = 0;
      const t0 = Date.now();
      let answeredAfter = null;
      mw({ user: { id: 'u1' } }, {}, { event: incomingAccept('evt-in-2') }, () => {
        calls++;
        answeredAfter ??= Date.now() - t0;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(calls, 1, 'not answered at the budget');
      assert.ok(answeredAfter < 150, 'answered after ' + answeredAfter + ' ms');
      assert.equal(failedStamp(mall, 'evt-in-2'), false, 'fixture: the handler is still running');
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(failedStamp(mall, 'evt-in-2'), true, 'the handling did not finish in the background');
      assert.equal(calls, 1, 'answered twice');
    });

    it('[CD37] a dispatch that rejects still ends in one answer, without an error; a throwing answer is logged, not thrown', async () => {
      // A mall without `events` makes dispatch itself reject (outside its own try).
      const warnings = [];
      const logger = { debug: () => {}, info: () => {}, warn: (msg) => warnings.push(msg) };
      const mw = createDispatchMiddleware({ ...makeDeps({ mall: { accesses: {} } }), logger });
      const args = [];
      await new Promise((resolve) => {
        mw({ user: { id: 'u1' } }, {}, { event: incomingAccept('evt-in-3') }, (...a) => { args.push(a); resolve(); });
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(args.length, 1);
      assert.equal(args[0][0], undefined);
      assert.ok(warnings.some((w) => w.includes('unexpected uncaught error')), 'the rejection went through the middleware\'s catch: ' + JSON.stringify(warnings));
      // The rest of the chain throwing from the answer.
      const mw2 = createDispatchMiddleware({ ...makeDeps({ mall: fakeMall() }), logger });
      let unhandled = null;
      const onUnhandled = (err) => { unhandled = err; };
      process.once('unhandledRejection', onUnhandled);
      mw2({ user: { id: 'u1' } }, {}, { event: incomingAccept('evt-in-4') }, () => { throw new Error('chain failed'); });
      await new Promise((resolve) => setTimeout(resolve, 50));
      process.removeListener('unhandledRejection', onUnhandled);
      assert.equal(unhandled, null, 'the throw escaped: ' + unhandled);
      assert.ok(warnings.some((w) => w.includes('the answer to a delivered accept failed')), JSON.stringify(warnings));
    });

    it('[CD38] at most MAX_WAITING_ACCEPTS_PER_ACCOUNT deliveries of one account wait; above it the answer goes at once; places come back on answer', async () => {
      const cap = dispatchMod.MAX_WAITING_ACCEPTS_PER_ACCOUNT;
      assert.ok(cap >= 4 && cap <= 8, 'cap ' + cap);
      const mall = fakeMall();
      const mw = createDispatchMiddleware(slowDeps(mall, 150));
      const answers = new Map();
      const deliver = (userId, id) => {
        answers.set(id, 0);
        mw({ user: { id: userId } }, {}, { event: incomingAccept(id) }, () => answers.set(id, answers.get(id) + 1));
      };
      for (let i = 0; i < cap; i++) deliver('u-cap', 'w' + i);
      deliver('u-cap', 'over');
      deliver('u-other', 'other');
      assert.equal(answers.get('over'), 1, 'above the cap: answered at once');
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (let i = 0; i < cap; i++) assert.equal(answers.get('w' + i), 0, 'w' + i + ' did not wait');
      assert.equal(answers.get('other'), 0, 'another account has its own places');
      await new Promise((resolve) => setTimeout(resolve, 250));
      for (const [id, n] of answers) assert.equal(n, 1, id + ' answered ' + n + ' times');
      // Places back after the handling settled.
      deliver('u-cap', 'again');
      assert.equal(answers.get('again'), 0, 'places were not given back after the handling');
      await new Promise((resolve) => setTimeout(resolve, 250));
      // Places back after the budget too (the handling still running).
      const mwBudget = createDispatchMiddleware(slowDeps(mall, 200, { incomingAcceptSyncBudgetMs: 20 }));
      for (let i = 0; i < cap; i++) mwBudget({ user: { id: 'u-budget' } }, {}, { event: incomingAccept('b' + i) }, () => {});
      await new Promise((resolve) => setTimeout(resolve, 60));
      let late = 0;
      mwBudget({ user: { id: 'u-budget' } }, {}, { event: incomingAccept('b-late') }, () => { late++; });
      assert.equal(late, 0, 'places were not given back at the budget');
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(late, 1);
    });

    it('[CD39] the budget stays well under the delivery timeout of an accepting core', () => {
      const outbound = require('../src/outbound.ts');
      assert.ok(dispatchMod.INCOMING_ACCEPT_SYNC_BUDGET_MS * 2 <= outbound.DEFAULT_TIMEOUT_MS,
        dispatchMod.INCOMING_ACCEPT_SYNC_BUDGET_MS + ' ms against ' + outbound.DEFAULT_TIMEOUT_MS + ' ms');
    });

    it('[CD10] notifyEventChanged fires per status-flip (delivered + completed)', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 201, body: {} }, // refuse delivery (no offer-read needed)
      ]);
      const notifies = [];
      const baseDeps = makeDeps({ mall, fetch });
      const mw = createDispatchMiddleware(baseDeps, (_ctx) => ({
        notifyEventChanged: (userId, event) => notifies.push({ userId, eventId: event.id }),
      }));
      mw(
        { user: { id: 'u1', username: 'alice' } },
        {},
        { event: { id: 'evt-refuse', type: 'consent/refuse-cmc', content: { capabilityUrl: 'https://Tok@example.com/' } } },
        () => {}
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      // delivered + completed → 2 notifies
      assert.equal(notifies.length >= 2, true);
      for (const n of notifies) {
        assert.equal(n.userId, 'u1');
        assert.equal(n.eventId, 'evt-refuse');
      }
    });
  });

  describe('[CMCDISP-RVF] a revoke whose local delete fails', () => {
    it('[CD25] ends failed with cmc-revoke-delete-failed, and a retry is queued', async () => {
      const mall = fakeMall();
      const grant = {
        id: 'acc-grant',
        type: 'shared',
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            counterparty: { username: 'provider-a', host: 'example.com', apiEndpoint: 'https://peer-tok@example.com/' },
          },
        },
      };
      mall.accesses.get = async () => [grant];
      mall.accesses.delete = async () => { throw new Error('storage down'); };
      const created = [];
      mall.events.create = async (userId, params) => { created.push(params); return { id: 'retry-1', ...params }; };
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const r = await dispatch({
        userId: 'u1',
        event: {
          id: 'evt-revoke',
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app'],
          content: { accessId: 'acc-grant' },
        },
        deps: { ...makeDeps({ mall, fetch }), triggerAccess: { canDeleteAccess: () => true } },
      });
      assert.equal(r.status, 'failed');
      assert.equal(r.reason, 'cmc-revoke-delete-failed');
      const last = mall.calls.eventsUpdated[mall.calls.eventsUpdated.length - 1];
      assert.equal(last.content.status, 'failed');
      assert.equal(last.content.failure.reason, 'cmc-revoke-delete-failed');
      assert.deepEqual(last.content.failure.detail.accessIds, ['acc-grant']);
      assert.equal(created.filter((e) => e.type === 'cmc-internal/retry-cmc').length, 1, 'retryable: a retry is queued');
    });

    // The first attempt delivers, then fails to delete; the retry must delete
    // without delivering again (the peer already tore down the token the
    // endpoint carries), and report the peer as told.
    async function firstAttemptThenRetry ({ firstDelivery }) {
      const { processRetryEvent } = require('../src/retryQueue.ts');
      const mall = fakeMall();
      const grant = {
        id: 'acc-grant',
        type: 'shared',
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            counterparty: { username: 'provider-a', host: 'example.com', apiEndpoint: 'https://peer-tok@example.com/' },
          },
        },
      };
      // The writer: the personal access, on the account for the replay to
      // judge (the retry loop dispatches without the live request).
      const personal = { id: 'acc-personal', type: 'personal', name: 'p' };
      let present = true;
      mall.accesses.get = async () => (present ? [grant, personal] : [personal]);
      let failDelete = true;
      mall.accesses.delete = async () => {
        if (failDelete) throw new Error('storage down');
        present = false;
      };
      const created = [];
      mall.events.create = async (userId, params) => { const ev = { id: 'retry-' + created.length, ...params }; created.push(ev); return ev; };
      const { fetch, calls } = fakeFetch([firstDelivery, { status: 403, body: { error: 'gone' } }, { status: 403, body: {} }, { status: 403, body: {} }]);
      const deps = makeDeps({ mall, fetch });
      const first = await dispatch({
        userId: 'u1',
        event: { id: 'evt-revoke', type: 'consent/revoke-cmc', streamIds: [':_cmc:apps:my-app'], content: { accessId: 'acc-grant' }, createdBy: 'acc-personal' },
        deps: { ...deps, triggerAccess: { canDeleteAccess: () => true } },
      });
      assert.equal(first.status, 'failed');
      const retryEvent = created.find((e) => e.type === 'cmc-internal/retry-cmc');
      assert.ok(retryEvent != null, 'a retry is queued');
      const deliveriesBeforeRetry = calls.length;

      failDelete = false;
      const retried = await processRetryEvent({
        userId: 'u1',
        retryEvent: { ...retryEvent, content: { ...retryEvent.content, nextAttemptAfter: 0 } },
        deps: { mall, dispatch, dispatchDeps: deps, now: () => Date.now() },
      });
      const last = mall.calls.eventsUpdated.filter((u) => u.id === 'evt-revoke').at(-1);
      return { retried, last, deliveriesBeforeRetry, deliveriesTotal: calls.length };
    }

    it('[CD26] a retry after a delivered first attempt deletes without delivering again and reports the peer as told', async () => {
      const { retried, last, deliveriesBeforeRetry, deliveriesTotal } = await firstAttemptThenRetry({ firstDelivery: { status: 201, body: {} } });
      assert.equal(deliveriesBeforeRetry, 1);
      assert.equal(deliveriesTotal, 1, 'no second delivery');
      assert.equal(retried.outcome, 'succeeded');
      assert.equal(last.content.status, 'completed');
      assert.equal(last.content.peerNotified, true);
      assert.equal(last.content.deliveryFailure, undefined);
    });

    it('[CD27] a retry after an undelivered first attempt delivers again', async () => {
      const { retried, deliveriesBeforeRetry, deliveriesTotal } = await firstAttemptThenRetry({ firstDelivery: { status: 400, body: { error: 'nope' } } });
      assert.equal(deliveriesBeforeRetry, 1);
      assert.equal(deliveriesTotal, 2, 'the retry tries the peer again');
      assert.equal(retried.outcome, 'succeeded');
    });

    it('[RQSU1] a scope update a retry applied is not applied again by the next one: its delivery failed, the grant changed since, only the delivery is made again', async () => {
      const { processRetryEvent } = require('../src/retryQueue.ts');
      const COLLECTOR = ':_cmc:apps:my-app:collectors:provider-a--example-com';
      const channel = [{ streamId: COLLECTOR, level: 'contribute' }];
      const grant = {
        id: 'acc-grant',
        type: 'shared',
        permissions: [{ streamId: 'fertility', level: 'read' }, ...channel],
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            scopeStreamId: ':_cmc:apps:my-app',
            counterparty: { username: 'provider-a', host: 'example.com', apiEndpoint: 'https://peer-tok@example.com/', remoteCollectorStreamId: ':_cmc:apps:my-app:collectors:alice--example-com' },
          },
        },
      };
      const mall = fakeMall();
      mall.accesses.get = async () => [structuredClone(grant), { id: 'acc-personal', type: 'personal', name: 'p' }];
      let storageDown = true;
      const applied = [];
      mall.accesses.update = async (userId, params) => {
        if (storageDown) throw new Error('storage down');
        applied.push(params.update.permissions);
        grant.permissions = params.update.permissions;
        grant.serial = (grant.serial ?? 0) + 1;
        return structuredClone(grant);
      };
      const created = [];
      mall.events.create = async (userId, params) => { const ev = { id: 'retry-' + created.length, ...params }; created.push(ev); return ev; };
      const { fetch, calls } = fakeFetch([{ status: 503, body: {} }, { status: 201, body: { event: { id: 'r' } } }]);
      const deps = makeDeps({ mall, fetch });
      const first = await dispatch({
        userId: 'u1',
        event: { id: 'evt-su', type: 'consent/scope-update-cmc', streamIds: [COLLECTOR], content: { accessId: 'acc-grant', newPermissions: [{ streamId: 'steps', level: 'read' }] }, createdBy: 'acc-personal' },
        deps,
      });
      assert.equal(first.reason, 'cmc-scope-update-local-apply-failed');
      let record = created.find((e) => e.type === 'cmc-internal/retry-cmc');
      assert.ok(record != null, 'a retry is queued');
      const retry = async () => {
        const out = await processRetryEvent({
          userId: 'u1',
          retryEvent: { ...record, content: { ...record.content, nextAttemptAfter: 0 } },
          deps: { mall, dispatch: dispatchMod.dispatch, dispatchDeps: { ...deps, enqueueRetries: false }, now: () => Date.now() },
        });
        record = mall.calls.eventsUpdated.filter((u) => u.id === record.id).at(-1);
        return out;
      };
      storageDown = false;
      assert.equal((await retry()).outcome, 'rescheduled');
      assert.equal(applied.length, 1, 'applied by the retry');
      assert.equal(calls.length, 1, 'its delivery failed');
      // The owner narrows the grant meanwhile.
      const owned = [{ streamId: 'sleep', level: 'read' }, ...channel];
      grant.permissions = owned;
      grant.serial = 2;
      assert.equal((await retry()).outcome, 'succeeded');
      assert.deepEqual(grant.permissions, owned, 'the owner\'s change stands');
      assert.equal(applied.length, 1, 'not applied again');
      const sent = JSON.parse(calls[1].init.body).content;
      assert.deepEqual([sent.applied, sent.accessId, sent.accessRef, sent.newPermissions], [true, 'acc-grant', 'acc-grant:1', [{ streamId: 'steps', level: 'read' }]]);
    });

    it('[ZKFS3] a scope update re-dispatched by the retry loop (no live writer) keeps the grant\'s forcedStreams entry, judged against its stored personal writer', async () => {
      require('test-helpers/src/api-server-tests-config.ts');
      await require('business/src/system-streams/index.ts').init();
      const COLLECTOR = ':_cmc:apps:my-app:collectors:provider-a--example-com';
      const FORCED = { feature: 'forcedStreams', streams: ['diary'] };
      const grant = {
        id: 'acc-grant',
        type: 'shared',
        permissions: [{ streamId: 'fertility', level: 'read' }, { streamId: COLLECTOR, level: 'contribute' }, FORCED],
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            scopeStreamId: ':_cmc:apps:my-app',
            counterparty: { username: 'provider-a', host: 'example.com', apiEndpoint: 'https://peer-tok@example.com/', remoteCollectorStreamId: ':_cmc:apps:my-app:collectors:alice--example-com' },
          },
        },
      };
      const mall = fakeMall();
      mall.accesses.get = async () => [structuredClone(grant), { id: 'acc-personal', type: 'personal', name: 'p' }];
      const written = [];
      mall.accesses.update = async (userId, params) => { written.push(params.update.permissions); return { ...grant, permissions: params.update.permissions, serial: 1 }; };
      const { fetch } = fakeFetch({ status: 201, body: { event: { id: 'r' } } });
      const r = await dispatch({
        userId: 'u1',
        event: { id: 'evt-su-f', type: 'consent/scope-update-cmc', streamIds: [COLLECTOR], content: { accessId: 'acc-grant', newPermissions: [{ streamId: 'steps', level: 'read' }] }, createdBy: 'acc-personal' },
        deps: { ...makeDeps({ mall, fetch }), enqueueRetries: false, retryContext: { attempts: 1, lastFailureReason: 'cmc-scope-update-local-apply-failed', lastFailureDetail: null } },
      });
      assert.equal(r.status, 'completed', JSON.stringify(r));
      assert.equal(written.length, 1);
      assert.deepEqual(written[0].filter((p) => p.feature === 'forcedStreams'), [FORCED]);
      assert.deepEqual(written[0].filter((p) => p.streamId === 'steps'), [{ streamId: 'steps', level: 'read' }]);
    });

    it('[RQRF1] a revoke the writer may not carry out is not retryable: no retry is queued, nothing deleted', async () => {
      const { isRetryableReason } = require('../src/retryQueue.ts');
      assert.equal(isRetryableReason('cmc-revoke-forbidden'), false);
      const mall = fakeMall();
      const backChannel = {
        id: 'acc-back-channel',
        type: 'shared',
        createdBy: 'system',
        clientData: { cmc: { role: 'counterparty', appCode: 'my-app', counterparty: { username: 'provider-a', host: 'example.com' } } },
      };
      mall.accesses.get = async () => [backChannel];
      const deleted = [];
      mall.accesses.delete = async (userId, params) => { deleted.push(params.id); };
      const created = [];
      mall.events.create = async (userId, params) => { created.push(params); return { id: 'retry-1', ...params }; };
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await dispatch({
        userId: 'u1',
        event: { id: 'evt-revoke', type: 'consent/revoke-cmc', streamIds: [':_cmc:apps:my-app'], content: { accessId: 'acc-back-channel' }, createdBy: 'acc-app' },
        // An app token: it may delete only the shared accesses it created.
        deps: { ...makeDeps({ mall, fetch }), enqueueRetries: true, triggerAccess: { canDeleteAccess: async (t) => t.createdBy === 'acc-app' } },
      });
      assert.equal(r.status, 'failed');
      assert.equal(r.reason, 'cmc-revoke-forbidden');
      assert.equal(created.filter((e) => e.type === 'cmc-internal/retry-cmc').length, 0, 'no retry is queued');
      assert.deepEqual(deleted, []);
      assert.equal(calls.length, 0);
    });

    // The retry loop dispatches without the live request: the writer is
    // rebuilt from its stored row and judged by AccessLogic itself.
    it('[CD29] a replayed revoke is judged by the real AccessLogic: an app writer that did not create the access is refused, one that did passes', async () => {
      require('test-helpers/src/api-server-tests-config.ts');
      await require('business/src/system-streams/index.ts').init();
      const appRow = { id: 'acc-app', type: 'app', name: 'a', permissions: [{ streamId: ':_cmc:apps:my-app', level: 'manage' }] };
      const target = (createdBy) => ({
        id: 'acc-back-channel',
        type: 'shared',
        createdBy,
        clientData: { cmc: { role: 'counterparty', appCode: 'my-app', counterparty: { username: 'provider-a', host: 'example.com', apiEndpoint: 'https://peer-tok@example.com/' } } },
      });
      const retryContext = { attempts: 1, lastFailureReason: 'cmc-dispatch-self-identity-failed', lastFailureDetail: null };
      for (const [createdBy, expected] of [['system', 'failed'], ['acc-other', 'failed'], ['acc-app caller-x', 'completed']]) {
        const mall = fakeMall();
        mall.accesses.get = async () => [target(createdBy), appRow];
        const deleted = [];
        mall.accesses.delete = async (userId, params) => { deleted.push(params.id); };
        const { fetch } = fakeFetch({ status: 201, body: {} });
        const r = await dispatch({
          userId: 'u1',
          event: { id: 'evt-revoke', type: 'consent/revoke-cmc', streamIds: [':_cmc:apps:my-app'], content: { accessId: 'acc-back-channel' }, createdBy: 'acc-app' },
          deps: { ...makeDeps({ mall, fetch }), retryContext },
        });
        assert.equal(r.status, expected, createdBy + ': ' + JSON.stringify(r));
        if (expected === 'failed') {
          assert.equal(r.reason, 'cmc-revoke-forbidden', createdBy);
          assert.deepEqual(deleted, [], createdBy);
        } else {
          assert.deepEqual(deleted, ['acc-back-channel']);
        }
      }
    });
  });
});

function makeDeps ({ mall, fetch }) {
  return {
    mall: mall || fakeMall(),
    fetch: fetch || fakeFetch({ status: 200, body: {} }).fetch,
    selfIdentityFor: () => SELF,
    logger: { debug: () => {}, warn: () => {}, info: () => {} },
  };
}
