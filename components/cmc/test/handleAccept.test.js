/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — handleAccept / handleRefuse entry-point tests.
 *
 * [CMCHA] covers the full end-to-end accept / refuse handler flows
 * with fake mall + fake fetch.
 */

const assert = require('node:assert/strict');
const { handleAccept, handleRefuse, counterpartyClaim, pickScopeFromTrigger } = require('../src/handleAccept.ts');
const { assertEventUpdateShape, assertOutboundUrl, fakeUpdateWithMerge } = require('./_fake-assertions.cjs');

function fakeMall (opts = {}) {
  const calls = { accessesCreated: [], accessesDeleted: [], eventsUpdated: [], streamsCreated: [] };
  return {
    calls,
    accesses: {
      async create (userId, params) {
        calls.accessesCreated.push({ userId, ...params });
        if (opts.failAccessCreate) throw new Error('mall-down');
        return {
          id: 'acc-' + (calls.accessesCreated.length),
          token: 'tok',
          apiEndpoint: opts.noApiEndpoint
            ? undefined
            : 'https://tok-grant@recipient.example.com/',
          ...params,
        };
      },
      async delete (userId, params) {
        calls.accessesDeleted.push({ userId, ...params });
      },
      // The account's accesses (the slug conflict check reads them).
      async get () { return opts.accesses ?? []; },
    },
    events: {
      async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); },
      async update (userId, params) {
        assertEventUpdateShape(params);
        calls.eventsUpdated.push({ userId, ...params });
      },
    },
    streams: {
      async create (userId, params) {
        calls.streamsCreated.push({ userId, ...params });
        return { id: params.id };
      },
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
        headers: { get: (name) => spec.headers?.[name.toLowerCase()] ?? null },
        ok: spec.status >= 200 && spec.status < 300,
        async json () { return spec.body; },
        async text () { return JSON.stringify(spec.body); },
      });
    },
    calls,
  };
}

const VALID_OFFER = {
  id: 'evt-offer',
  type: 'consent/request-cmc',
  streamIds: [':_cmc:_internal:offer:cap-xyz'],
  content: {
    request: {
      title: { en: 'Example' },
      description: { en: 'desc' },
      consent: { en: 'I agree' },
      permissions: [{ streamId: 'fertility', level: 'read' }],
    },
    requesterMeta: { displayName: 'Provider A', appId: 'example-app', username: 'provider-a' },
    capabilityId: 'cap-xyz',
  },
};

const ACCEPT_TRIGGER = {
  id: 'evt-accept',
  type: 'consent/accept-cmc',
  content: { capabilityUrl: 'https://Tok@example.com/', extra: { chat: true } },
};

const REFUSE_TRIGGER = {
  id: 'evt-refuse',
  type: 'consent/refuse-cmc',
  content: { capabilityUrl: 'https://Tok@example.com/', reason: { en: 'no thanks' } },
};

describe('[CMCHA] cmc/handleAccept', () => {
  // The accept validates account-stream permissions, which needs the
  // account-stream schema a live server loads at start.
  before(async () => {
    require('test-helpers/src/api-server-tests-config.ts');
    await require('business/src/system-streams/index.ts').init();
  });

  describe('[CMCHA-OK] handleAccept happy path', () => {
    it('[HACVO] entries the chain check appends to the payload are the ones created', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const carveOut = { streamId: 'excluded-under-granted', level: 'none' };
      const triggerAccess = {
        canCreateAccess: async (payload) => { payload.permissions.push(carveOut); return true; },
      };
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch, triggerAccess },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(mall.calls.accessesCreated[0].permissions.find((p) => p.streamId === carveOut.streamId), carveOut);
    });

    it('[HA01] reads offer, creates data-grant, delivers accept; returns ok with handles', async () => {
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },        // GET offer
        { status: 201, body: { event: { id: 'r1' } } },           // POST accept
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.equal(r.dataGrantAccessId, 'acc-1');
      assert.equal(r.dataGrantApiEndpoint, 'https://tok-grant@recipient.example.com/');
      assert.equal(r.offerEventId, 'evt-offer');
      assert.equal(r.capabilityId, 'cap-xyz');
      // requesterIdentity is returned so dispatch can stamp it as
      // `content.from = {username, host}` on the local accept trigger
      // event. Without this, listAcceptedRelationships's mapper on the
      // accepter side falls through to `content.acceptedBy` (the
      // accepter's OWN data-grant apiEndpoint, not the requester's
      // identity), and the patient app can't tell WHICH doctor each
      // relationship row belongs to.
      assert.deepEqual(r.requesterIdentity, { username: 'provider-a', host: 'example.com' });
      // Mall: one access created
      assert.equal(mall.calls.accessesCreated.length, 1);
      const acc = mall.calls.accessesCreated[0];
      assert.equal(acc.type, 'shared');
      assert.equal(acc.clientData.cmc.role, 'counterparty');
      assert.deepEqual(acc.clientData.cmc.counterparty, { username: 'provider-a', host: 'example.com', verifiedEndpoint: 'https://example.com' });
      // No rollback delete
      assert.equal(mall.calls.accessesDeleted.length, 0);
      // Fetch: one GET (offer), one POST (accept)
      assert.equal(calls.length, 2);
      assert.equal(calls[0].init.method, 'GET');
      assert.equal(calls[1].init.method, 'POST');
      const sentBody = JSON.parse(calls[1].init.body);
      assert.equal(sentBody.type, 'consent/accept-cmc');
      assert.equal(sentBody.content.grantedAccess.apiEndpoint, 'https://tok-grant@recipient.example.com/');
      assert.deepEqual(sentBody.content.from, { username: 'alice', host: 'recipient.example.com' });
    });

    it('[HAAC1] the grant and the delivered accept carry the app-code of the offer\'s origin stream, not requesterMeta.appId', async () => {
      const mall = fakeMall();
      const offer = { ...VALID_OFFER, content: { ...VALID_OFFER.content, originStreamId: ':_cmc:apps:my-app:study-A' } };
      const { fetch, calls } = fakeFetch([
        { status: 200, body: { events: [offer] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      const cmc = mall.calls.accessesCreated[0].clientData.cmc;
      assert.equal(cmc.appCode, 'my-app');
      assert.equal(cmc.scopeStreamId, ':_cmc:apps:my-app:study-A');
      assert.equal(mall.calls.accessesCreated[0].name, 'cmc:my-app:provider-a@example.com');
      const sent = JSON.parse(calls[1].init.body).content;
      assert.equal(sent.requesterAppCode, 'my-app');
      assert.equal(sent.requesterOriginStreamId, ':_cmc:apps:my-app:study-A');
    });

    it('[HA01F] reads negotiated features from triggerEvent.content.features (NOT content.extra) and stamps them on the data-grant', async () => {
      // README "Features negotiation": SDK persists offer-resolved
      // features into content.features at acceptInvite time; plugin
      // forwards them onto the data-grant access's clientData.cmc.features.
      //
      // Bug history (2026-05-21, implementer report):
      // plugin used to read content.extra (the user-supplied pass-through),
      // so the negotiation never reached the data-grant — accepter-side
      // ended up with clientData.cmc.features = null even when the offer
      // specified explicit values. content.extra MUST NOT influence
      // features stamping.
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const triggerWithFeatures = {
        id: 'evt-accept-f',
        type: 'consent/accept-cmc',
        content: {
          capabilityUrl: 'https://Tok@example.com/',
          features: { chat: false, systemMessaging: true },
          extra: { chat: true, systemMessaging: true } // decoy — must NOT be read
        }
      };
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: triggerWithFeatures,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.equal(mall.calls.accessesCreated.length, 1);
      const acc = mall.calls.accessesCreated[0];
      assert.deepEqual(acc.clientData.cmc.features, { chat: false, systemMessaging: true, reach: false });
    });

    it('[HA01G] data-grant features are the offer\'s when triggerEvent omits content.features (decoy content.extra MUST NOT leak through)', async () => {
      // Companion of [HA01F]: when the SDK doesn't write content.features
      // (legacy SDK pre-fix, or third-party callers), the plugin must NOT
      // fall back to content.extra. The server resolves the features from
      // the offer alone (each one true when the offer does not set it), so
      // the extra's `false` values have no effect.
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const triggerExtraOnly = {
        id: 'evt-accept-extra-only',
        type: 'consent/accept-cmc',
        content: {
          capabilityUrl: 'https://Tok@example.com/',
          extra: { chat: false, systemMessaging: false } // MUST NOT influence features
        }
      };
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: triggerExtraOnly,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, true);
      const acc = mall.calls.accessesCreated[0];
      assert.deepEqual(acc.clientData.cmc.features, { chat: true, systemMessaging: true, reach: false });
    });
  });

  describe('[CMCHA-FAIL] handleAccept failure paths', () => {
    it('[HA02] rejects wrong trigger type', async () => {
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: { type: 'message/chat-cmc', content: {} },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall: fakeMall(), fetch: fakeFetch({}).fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-wrong-type');
    });

    it('[HA03] rejects when capabilityUrl is missing', async () => {
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: { id: 'x', type: 'consent/accept-cmc', content: {} },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall: fakeMall(), fetch: fakeFetch({}).fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-missing-capability-url');
    });

    it('[HA3R] mints nothing under an accessName of the reserved shapes (a trigger stored before the write refusal)', async () => {
      for (const accessName of ['cmc-back-channel-app--bob--example-com', 'cmc:app:bob@example.com', 'cmc-member:app:bob@example.com']) {
        const mall = fakeMall();
        const { fetch, calls } = fakeFetch({});
        const r = await handleAccept({
          userId: 'u1',
          triggerEvent: { id: 'x', type: 'consent/accept-cmc', content: { capabilityUrl: 'https://cap@requester.example.com/', accessName } },
          selfIdentity: { username: 'alice', host: 'recipient.example.com' },
          deps: { mall, fetch },
        });
        assert.equal(r.ok, false, accessName);
        assert.equal(r.reason, 'cmc-reserved-access-name', accessName);
        assert.equal(calls.length, 0, 'the offer is not even read: ' + accessName);
      }
    });

    it('[HA04] surfaces capability HTTP error from offer-read (403 = unknown/expired capability)', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch({ status: 403, body: { error: 'forbidden' } });
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-capability-invalid');
      // No data-grant created
      assert.equal(mall.calls.accessesCreated.length, 0);
    });

    it('[HA05] surfaces counterparty-unknown when offer lacks requesterMeta.username', async () => {
      const mall = fakeMall();
      const offerNoUsername = {
        ...VALID_OFFER,
        content: { ...VALID_OFFER.content, requesterMeta: { displayName: 'X' } },
      };
      const { fetch } = fakeFetch({ status: 200, body: { events: [offerNoUsername] } });
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-counterparty-unknown');
      assert.equal(mall.calls.accessesCreated.length, 0);
    });

    it('[HA06] surfaces empty-permissions when offer.request.permissions is missing', async () => {
      const mall = fakeMall();
      const offerNoPerms = {
        ...VALID_OFFER,
        content: { ...VALID_OFFER.content, request: { ...VALID_OFFER.content.request, permissions: [] } },
      };
      const { fetch } = fakeFetch({ status: 200, body: { events: [offerNoPerms] } });
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-offer-empty-permissions');
    });

    it('[HA07] rolls back data-grant when delivery rejects 4xx', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },                      // offer
        { status: 400, body: { error: 'bad' } },                                // accept rejected
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-delivery-rejected');
      // Rollback: data-grant deleted
      assert.equal(mall.calls.accessesDeleted.length, 1);
      assert.equal(mall.calls.accessesDeleted[0].id, 'acc-1');
    });

    it('[HA07B] a capability refusal on delivery is reported with its typed id, detail kept, grant rolled back', async () => {
      for (const id of ['cmc-capability-invalidated', 'cmc-capability-consumed', 'cmc-capability-already-accepted-by-you']) {
        const mall = fakeMall();
        const body = { error: { id: 'invalid-operation', data: { id } } };
        const { fetch } = fakeFetch([
          { status: 200, body: { events: [VALID_OFFER] } },
          { status: 400, body },
        ]);
        const r = await handleAccept({
          userId: 'u1',
          triggerEvent: ACCEPT_TRIGGER,
          selfIdentity: { username: 'alice', host: 'recipient.example.com' },
          deps: { mall, fetch },
        });
        assert.equal(r.ok, false);
        assert.equal(r.reason, id);
        assert.deepEqual(r.detail.body, body);
        assert.equal(mall.calls.accessesDeleted.length, 1);
      }
    });

    it('[HA07C] any other 4xx keeps the generic delivery-rejected reason', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 400, body: { error: { id: 'invalid-operation', data: { id: 'cmc-something-else' } } } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.reason, 'cmc-handler-delivery-rejected');
    });

    it('[HA08] does NOT roll back data-grant on 5xx (retryable; orchestration loop will retry)', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 503, body: { error: 'down' } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-delivery-failed');
      // No rollback — access stays for retry
      assert.equal(mall.calls.accessesDeleted.length, 0);
    });

    it('[CRL20] a 429 or 408 on the accept delivery is retryable like a 5xx: grant kept, Retry-After carried; a typed 400 stays permanent', async () => {
      const { isRetryableReason } = require('../src/retryQueue.ts');
      for (const status of [429, 408]) {
        const mall = fakeMall();
        const { fetch } = fakeFetch([
          { status: 200, body: { events: [VALID_OFFER] } },
          { status, body: { error: 'later' }, headers: { 'retry-after': '30' } },
        ]);
        const r = await handleAccept({ userId: 'u1', triggerEvent: ACCEPT_TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch } });
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'cmc-handler-delivery-failed', String(status));
        assert.deepEqual(r.detail, { status, reason: 'http-retry-later', retryAfterMs: 30_000 });
        assert.equal(isRetryableReason(r.reason, r.detail), true);
        assert.equal(mall.calls.accessesDeleted.length, 0, 'the data grant stays for the retry');
      }
      const mall = fakeMall();
      const body = { error: { id: 'invalid-operation', data: { id: 'cmc-capability-invalidated' } } };
      const { fetch } = fakeFetch([{ status: 200, body: { events: [VALID_OFFER] } }, { status: 400, body }]);
      const r = await handleAccept({ userId: 'u1', triggerEvent: ACCEPT_TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch } });
      assert.equal(r.reason, 'cmc-capability-invalidated');
      assert.equal(isRetryableReason(r.reason, r.detail), false);
      assert.equal(mall.calls.accessesDeleted.length, 1);
    });

    it('[HA08b] rolls back the data-grant when the accept destination is refused (permanent)', async () => {
      const mall = fakeMall();
      const refusal = Object.assign(new Error('peer call refused'), { code: 'EPEERREFUSED', kind: 'redirect', host: 'peer.example.com' });
      let call = 0;
      const fetch = () => (++call === 1
        ? Promise.resolve({ status: 200, ok: true, async json () { return { events: [VALID_OFFER] }; }, async text () { return JSON.stringify({ events: [VALID_OFFER] }); } })
        : Promise.reject(refusal));
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-destination-refused');
      assert.equal(r.detail.kind, 'redirect');
      assert.equal(mall.calls.accessesDeleted.length, 1);
    });

    it('[HA08c] reports capability-destination-refused when the offer read is refused', async () => {
      const refusal = Object.assign(new Error('peer call refused'), { code: 'EPEERREFUSED', kind: 'address', host: '10.0.0.1' });
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall: fakeMall(), fetch: () => Promise.reject(refusal) },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-capability-destination-refused');
    });

    it('[HA09] surfaces mall.accesses.create failure', async () => {
      const mall = fakeMall({ failAccessCreate: true });
      const { fetch } = fakeFetch([{ status: 200, body: { events: [VALID_OFFER] } }]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-data-grant-create-failed');
    });

    it('[HA10] surfaces missing apiEndpoint on the created data-grant', async () => {
      const mall = fakeMall({ noApiEndpoint: true });
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: {} },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-data-grant-no-apiendpoint');
    });

    it('[HAAS1] an account field above read is refused without triggerAccess too (retry replay), nothing minted', async () => {
      const mall = fakeMall();
      const offer = {
        ...VALID_OFFER,
        content: {
          ...VALID_OFFER.content,
          request: {
            ...VALID_OFFER.content.request,
            permissions: [{ streamId: 'fertility', level: 'read' }, { streamId: ':_system:language', level: 'contribute' }],
          },
        },
      };
      const { fetch, calls } = fakeFetch([{ status: 200, body: { events: [offer] } }]);
      // The retry loop dispatches with deps that carry no triggerAccess.
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(r.reason, 'cmc-offer-invalid-permissions');
      assert.equal(mall.calls.accessesCreated.length, 0);
      assert.equal(calls.length, 1, 'only the offer read: no accept delivered');
    });
  });

  describe('[CMCHA-RF] handleRefuse', () => {
    it('[HA11] delivers consent/refuse-cmc with reason; returns ok', async () => {
      // handleRefuse reads the offer first (to recover capabilityId
      // for the per-capability responses streamId) — so fakeFetch
      // returns two responses: offer GET + refuse POST.
      const { fetch, calls } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } }, // offer read
        { status: 201, body: {} },                          // refuse POST
      ]);
      const r = await handleRefuse({
        userId: 'u1',
        triggerEvent: REFUSE_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { fetch },
      });
      assert.equal(r.ok, true);
      // Last call is the POST.
      const sent = JSON.parse(calls[calls.length - 1].init.body);
      assert.equal(sent.type, 'consent/refuse-cmc');
      assert.deepEqual(sent.content.reason, { en: 'no thanks' });
      assert.deepEqual(sent.streamIds, [':_cmc:_internal:responses:cap-xyz']);
    });

    it('[HA12] surfaces non-2xx delivery as failure', async () => {
      // Offer read succeeds; refuse POST returns 500.
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 500, body: { error: 'down' } },
      ]);
      const r = await handleRefuse({
        userId: 'u1',
        triggerEvent: REFUSE_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-delivery-failed');
    });

    it('[HA12B] a capability refusal of the refuse delivery is reported with its typed id, detail kept, as for an accept', async () => {
      for (const id of ['cmc-capability-consumed', 'cmc-capability-invalidated', 'cmc-capability-already-accepted-by-you']) {
        const body = { error: { id: 'invalid-operation', data: { id } } };
        const { fetch } = fakeFetch([
          { status: 200, body: { events: [VALID_OFFER] } },
          { status: 400, body },
        ]);
        const r = await handleRefuse({
          userId: 'u1',
          triggerEvent: REFUSE_TRIGGER,
          selfIdentity: { username: 'alice', host: 'recipient.example.com' },
          deps: { fetch },
        });
        assert.equal(r.ok, false);
        assert.equal(r.reason, id);
        assert.deepEqual(r.detail, { status: 400, body });
      }
    });

    it('[HA12C] any other 4xx on the refuse delivery is the generic delivery-rejected reason', async () => {
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 400, body: { error: { id: 'invalid-operation', data: { id: 'cmc-something-else' } } } },
      ]);
      const r = await handleRefuse({
        userId: 'u1',
        triggerEvent: REFUSE_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-delivery-rejected');
    });

    it('[CRL21] a 429 or 408 on the refuse delivery is a retryable delivery failure carrying the Retry-After; a typed 400 stays permanent', async () => {
      const { isRetryableReason } = require('../src/retryQueue.ts');
      for (const status of [429, 408]) {
        const { fetch } = fakeFetch([
          { status: 200, body: { events: [VALID_OFFER] } },
          { status, body: { error: 'later' }, headers: { 'retry-after': '45' } },
        ]);
        const r = await handleRefuse({ userId: 'u1', triggerEvent: REFUSE_TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { fetch } });
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'cmc-handler-delivery-failed', String(status));
        assert.deepEqual(r.detail, { status, reason: 'http-retry-later', retryAfterMs: 45_000 });
        assert.equal(isRetryableReason(r.reason, r.detail), true);
      }
      const body = { error: { id: 'invalid-operation', data: { id: 'cmc-capability-consumed' } } };
      const { fetch } = fakeFetch([{ status: 200, body: { events: [VALID_OFFER] } }, { status: 400, body }]);
      const r = await handleRefuse({ userId: 'u1', triggerEvent: REFUSE_TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { fetch } });
      assert.equal(r.reason, 'cmc-capability-consumed');
      assert.equal(isRetryableReason(r.reason, r.detail), false);
    });

    it('[HA13] rejects wrong trigger type', async () => {
      const r = await handleRefuse({
        userId: 'u1',
        triggerEvent: { type: 'consent/accept-cmc', content: {} },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { fetch: fakeFetch({}).fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-wrong-type');
    });
  });

  describe('[CMCHA-ID] the requester identity is verified against the capability URL before anything is made', () => {
    const { CmcErrorIds } = require('../src/errorIds.ts');
    const { isRetryableReason } = require('../src/retryQueue.ts');
    const { setVerifierForTests } = require('../src/counterpartyIdentity.ts');
    async function accept (offer, verifyCounterparty) {
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch([{ status: 200, body: { events: [offer] } }, { status: 201, body: { event: { id: 'r1' } } }]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch, ...(verifyCounterparty != null ? { verifyCounterparty } : {}) },
      });
      return { r, mall, calls };
    }
    const nothingMade = ({ mall, calls }) => {
      assert.deepEqual([mall.calls.streamsCreated.length, mall.calls.accessesCreated.length, calls.length], [0, 0, 1], 'only the offer read');
    };

    it('[CHID1] an identity the verifier refuses (or cannot check) fails the accept: no stream, grant or delivery; the claim reaches the verifier with the capability URL', async () => {
      const seen = [];
      const stamped = { ...VALID_OFFER, content: { ...VALID_OFFER.content, requesterUsername: 'Provider-A', requesterHost: 'example.com' } };
      let out = await accept(stamped, async (p) => { seen.push(p); return { ok: false, reason: 'unverified', cause: 'endpoint-mismatch', detail: { cause: 'endpoint-mismatch' } }; });
      assert.equal(out.r.ok, false);
      assert.equal(out.r.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED);
      assert.equal(out.r.detail.cause, 'endpoint-mismatch');
      assert.equal(isRetryableReason(out.r.reason, out.r.detail), false);
      assert.deepEqual(seen, [{ claimed: { username: 'Provider-A', host: 'example.com' }, endpoint: ACCEPT_TRIGGER.content.capabilityUrl, hostCandidates: undefined }]);
      nothingMade(out);
      out = await accept(stamped, async () => ({ ok: false, reason: 'unavailable', cause: 'service-info-unreachable' }));
      assert.equal(out.r.reason, CmcErrorIds.COUNTERPARTY_VERIFICATION_UNAVAILABLE);
      assert.equal(isRetryableReason(out.r.reason, out.r.detail), true);
      nothingMade(out);
      out = await accept(stamped, async () => { throw new Error('boom'); });
      assert.equal(out.r.reason, CmcErrorIds.COUNTERPARTY_VERIFICATION_UNAVAILABLE, 'a verifier that throws is no pass');
      nothingMade(out);
    });

    it('[CHID2] the verified identity (not the claim as written) is the counterparty; without a stamped host the URL suggests the candidates', async () => {
      const seen = [];
      const legacy = { ...VALID_OFFER, content: { ...VALID_OFFER.content, requesterMeta: { username: 'Provider-A', appId: 'example-app' } } };
      const { r, mall } = await accept(legacy, async (p) => { seen.push(p); return { ok: true, identity: { username: 'provider-a', host: 'example.com' }, endpointIdentity: 'https://example.com', via: 'service-info' }; });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(seen[0].hostCandidates, ['example.com']);
      assert.deepEqual(r.requesterIdentity, { username: 'provider-a', host: 'example.com' });
      assert.equal(mall.calls.accessesCreated[0].clientData.cmc.counterparty.verifiedEndpoint, 'https://example.com');
    });

    it('[CHID3] without a verifier wired the accept is refused (fail closed)', async () => {
      setVerifierForTests(null);
      try {
        const out = await accept(VALID_OFFER);
        assert.equal(out.r.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED);
        assert.equal(out.r.detail.cause, 'no-verifier');
        nothingMade(out);
      } finally {
        (await import('./_verifier.js')).configureTestVerifier();
      }
    });

    it('[CHID4] an offer outside the offer stream of its own capability was not minted by the requester\'s core: refused before the identity is looked at', async () => {
      for (const streamIds of [undefined, [':_cmc:apps:example-app'], [':_cmc:_internal:offer:other-cap'], [':_cmc:_internal:offer:cap-xyz', 'extra']]) {
        const offer = { ...VALID_OFFER, streamIds };
        if (streamIds === undefined) delete offer.streamIds;
        const out = await accept(offer, async () => { throw new Error('not reached'); });
        assert.equal(out.r.reason, CmcErrorIds.CAPABILITY_OFFER_NOT_MINTED, JSON.stringify(streamIds));
        assert.equal(isRetryableReason(out.r.reason, out.r.detail), false);
        nothingMade(out);
      }
      const noCap = { ...VALID_OFFER, content: { ...VALID_OFFER.content, capabilityId: undefined } };
      assert.equal((await accept(noCap)).r.reason, CmcErrorIds.CAPABILITY_OFFER_NOT_MINTED);
    });
  });

  describe('[CMCHA-PH] cmc.allowedPeerHosts: refused before anything is read, looked up or made', () => {
    const { CmcErrorIds } = require('../src/errorIds.ts');
    const { isRetryableReason } = require('../src/retryQueue.ts');
    const { setPeerPolicyForTests } = require('../src/peerHostGate.ts');
    const { peerPolicyOf } = require('./_peerPolicy.cjs');
    async function accept ({ list, offer = VALID_OFFER, capabilityUrl = ACCEPT_TRIGGER.content.capabilityUrl, deps = {} }) {
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch([{ status: 200, body: { events: [offer] } }, { status: 201, body: { event: { id: 'r1' } } }]);
      const verified = [];
      const verifyCounterparty = async (p) => {
        verified.push(p);
        const host = p.claimed.host ?? p.hostCandidates[0];
        return { ok: true, identity: { username: p.claimed.username, host }, endpointIdentity: 'https://' + host, via: 'service-info' };
      };
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: { ...ACCEPT_TRIGGER, content: { ...ACCEPT_TRIGGER.content, capabilityUrl } },
        selfIdentity: { username: 'alice', host: 'own.example.net' },
        deps: { mall, fetch, verifyCounterparty, peerPolicy: peerPolicyOf(list), ...deps },
      });
      return { r, mall, calls, verified };
    }
    const stampedFor = (requesterHost) => ({ ...VALID_OFFER, content: { ...VALID_OFFER.content, requesterUsername: 'provider-a', requesterHost } });
    const madeNothing = ({ mall }) => assert.deepEqual([mall.calls.streamsCreated.length, mall.calls.accessesCreated.length], [0, 0]);

    it('[CAPH5] the invite of a host that is not allowed is not even read (accept and refuse); permanent', async () => {
      for (const list of [[], ['partner.example']]) {
        const out = await accept({ list });
        assert.equal(out.r.ok, false);
        assert.equal(out.r.reason, CmcErrorIds.PEER_HOST_NOT_ALLOWED);
        assert.deepEqual(out.r.detail, { host: 'example.com', stage: 'capability-url' });
        assert.equal(isRetryableReason(out.r.reason, out.r.detail), false);
        assert.equal(out.calls.length, 0, 'no call');
        assert.equal(out.verified.length, 0);
        madeNothing(out);
        const { fetch, calls } = fakeFetch([]);
        const refuse = await handleRefuse({ userId: 'u1', triggerEvent: REFUSE_TRIGGER, selfIdentity: { username: 'alice', host: 'own.example.net' }, deps: { fetch, peerPolicy: peerPolicyOf(list) } });
        assert.equal(refuse.reason, CmcErrorIds.PEER_HOST_NOT_ALLOWED);
        assert.equal(calls.length, 0);
      }
      assert.equal(JSON.stringify((await accept({ list: [] })).r).includes('Tok'), false, 'no token in the failure');
      // Listed, or no list: accepted.
      for (const list of [['example.com'], null]) {
        const out = await accept({ list, offer: stampedFor('example.com') });
        assert.equal(out.r.ok, true, JSON.stringify(out.r));
      }
      // This platform's own host is always allowed.
      const own = await accept({ list: [], offer: stampedFor('own.example.net'), capabilityUrl: 'https://Tok@own.example.net/' });
      assert.equal(own.r.ok, true, JSON.stringify(own.r));
    });

    it('[CAPH6] a host under an allowed domain claiming another identity is refused before any lookup; an offer naming no host only tries allowed candidates', async () => {
      for (const claimed of ['evil.example', 'sub.example.com', 'example.com:8443']) {
        const out = await accept({ list: ['example.com'], offer: stampedFor(claimed), capabilityUrl: 'https://Tok@sub.example.com/' });
        assert.equal(out.r.reason, CmcErrorIds.PEER_HOST_NOT_ALLOWED, claimed);
        assert.deepEqual(out.r.detail, { host: claimed, stage: 'claimed-identity' });
        assert.equal(out.calls.length, 1, 'only the offer read');
        assert.equal(out.verified.length, 0, 'no verifier call');
        madeNothing(out);
      }
      // No host named: `bob.example.com` is not tried, `example.com` is.
      const legacy = await accept({ list: ['example.com'], capabilityUrl: 'https://Tok@bob.example.com/' });
      assert.equal(legacy.r.ok, true, JSON.stringify(legacy.r));
      assert.deepEqual(legacy.verified[0].hostCandidates, ['example.com']);
      // `x.example.com` listed: its users' hosts may be read, none is an identity.
      const none = await accept({ list: ['x.example.com'], capabilityUrl: 'https://Tok@bob.example.com/' });
      assert.equal(none.r.reason, CmcErrorIds.PEER_HOST_NOT_ALLOWED);
      assert.equal(none.verified.length, 0);
      // A verifier answering another identity than the one claimed is judged too.
      const other = await accept({
        list: ['example.com'], offer: stampedFor('example.com'), deps: { verifyCounterparty: async () => ({ ok: true, identity: { username: 'provider-a', host: 'evil.example' }, endpointIdentity: 'https://example.com', via: 'service-info' }) },
      });
      assert.equal(other.r.reason, CmcErrorIds.PEER_HOST_NOT_ALLOWED);
      madeNothing(other);
    });

    it('[CAPHJ] without a policy wired the accept is refused (fail closed)', async () => {
      setPeerPolicyForTests(null);
      try {
        const out = await accept({ list: null, deps: { peerPolicy: undefined } });
        assert.equal(out.r.reason, CmcErrorIds.PEER_HOST_NOT_ALLOWED);
        assert.equal(out.calls.length, 0);
      } finally {
        (await import('./_verifier.js')).configureTestVerifier();
      }
    });
  });

  describe('[CMCHA-IC] counterpartyClaim', () => {
    it('[HA14] the stamped identity first; without a stamped host, the URL host then its parent are candidates', () => {
      assert.deepEqual(
        counterpartyClaim({ content: { requesterUsername: 'provider-a', requesterHost: 'example.com', requesterMeta: { username: 'other' } } }, 'https://Tok@x.example.org/'),
        { claimed: { username: 'provider-a', host: 'example.com' } }
      );
      assert.deepEqual(
        counterpartyClaim({ content: { requesterMeta: { username: 'provider-a' } } }, 'https://Tok@provider-a.example.com:8443/'),
        { claimed: { username: 'provider-a' }, hostCandidates: ['provider-a.example.com:8443', 'example.com:8443'] }
      );
      assert.deepEqual(
        counterpartyClaim({ content: { requesterMeta: { from: { username: 'provider-a' } } } }, 'https://Tok@example.com/'),
        { claimed: { username: 'provider-a' }, hostCandidates: ['example.com'] }
      );
    });

    it('[HA15] returns null when username can\'t be determined', () => {
      assert.equal(counterpartyClaim({ content: {} }, 'https://Tok@example.com/'), null);
    });
  });

  describe('[CMCHA-AN] anchor-stream auto-creation at acceptance', () => {
    it('[HA16] creates 4 anchor streams under the trigger scope on success', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: {
          ...ACCEPT_TRIGGER,
          streamIds: [':_cmc:apps:my-app:campaign-2026'],
        },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.equal(r.anchorStreamIds.length, 4);
      const created = mall.calls.streamsCreated.map((s) => s.id);
      assert.ok(created.includes(':_cmc:apps:my-app:campaign-2026:chats'));
      assert.ok(created.includes(':_cmc:apps:my-app:campaign-2026:collectors'));
      assert.ok(created.includes(':_cmc:apps:my-app:campaign-2026:chats:provider-a--example-com'));
      assert.ok(created.includes(':_cmc:apps:my-app:campaign-2026:collectors:provider-a--example-com'));
    });

    it('[HA17] no anchor streams created when trigger has no :_cmc:apps:* scope', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: ACCEPT_TRIGGER, // no streamIds
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.deepEqual(r.anchorStreamIds, []);
      assert.equal(mall.calls.streamsCreated.length, 0);
    });
  });

  describe('[CMCHA-FEAT] the relationship\'s features: resolved from the offer, decide the chat channel', () => {
    const SCOPE = ':_cmc:apps:my-app:campaign-2026';
    const CHAT_LEAF = SCOPE + ':chats:provider-a--example-com';
    function offerWith (features) {
      const offer = structuredClone(VALID_OFFER);
      if (features !== undefined) offer.content.request.features = features;
      return offer;
    }
    async function accept (offer, triggerFeatures) {
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch([
        { status: 200, body: { events: [offer] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const content = { capabilityUrl: 'https://Tok@example.com/' };
      if (triggerFeatures !== undefined) content.features = triggerFeatures;
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: { id: 'evt-accept-feat', type: 'consent/accept-cmc', streamIds: [SCOPE], content },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      return { r, mall, delivered: JSON.parse(calls[1].init.body).content };
    }
    const chatPermissions = (acc) => acc.permissions.filter((p) => /:chats/.test(p.streamId));

    it('[HA43] an offer without chat gives no chat leaf and no chat permission, whatever the accept asks', async () => {
      const { r, mall, delivered } = await accept(offerWith({ chat: false }), { chat: true, systemMessaging: true });
      assert.equal(r.ok, true);
      const created = mall.calls.streamsCreated.map((s) => s.id);
      assert.ok(created.includes(SCOPE + ':chats'), 'the chats parent is kept');
      assert.ok(!created.includes(CHAT_LEAF), 'no chat leaf');
      assert.ok(created.includes(SCOPE + ':collectors:provider-a--example-com'));
      assert.ok(!r.anchorStreamIds.includes(CHAT_LEAF));
      const acc = mall.calls.accessesCreated[0];
      assert.deepEqual(chatPermissions(acc), []);
      assert.ok(acc.permissions.some((p) => p.streamId === SCOPE + ':collectors:provider-a--example-com'));
      const expected = { chat: false, systemMessaging: true, reach: false };
      assert.deepEqual(acc.clientData.cmc.features, expected);
      assert.deepEqual(delivered.features, expected);
      assert.deepEqual(r.features, expected);
    });

    it('[HA44] the accept may narrow: an offer without features and an accept with chat false give no chat', async () => {
      const { r, mall, delivered } = await accept(offerWith(undefined), { chat: false });
      assert.equal(r.ok, true);
      assert.ok(!mall.calls.streamsCreated.map((s) => s.id).includes(CHAT_LEAF));
      assert.deepEqual(chatPermissions(mall.calls.accessesCreated[0]), []);
      assert.deepEqual(r.features, { chat: false, systemMessaging: true, reach: false });
      assert.deepEqual(delivered.features, { chat: false, systemMessaging: true, reach: false });
    });

    it('[HA45] an offer with chat and an accept without features keep the chat leaf and permission', async () => {
      const { r, mall } = await accept(offerWith({ chat: true }), undefined);
      assert.equal(r.ok, true);
      assert.ok(mall.calls.streamsCreated.map((s) => s.id).includes(CHAT_LEAF));
      assert.deepEqual(chatPermissions(mall.calls.accessesCreated[0]), [{ streamId: CHAT_LEAF, level: 'contribute' }]);
      assert.deepEqual(r.features, { chat: true, systemMessaging: true, reach: false });
    });
  });

  describe('[CMCHA-SELF] an account cannot accept its own offer', () => {
    async function acceptOfferFrom (requesterUsername, requesterHost) {
      const offer = structuredClone(VALID_OFFER);
      offer.content.requesterUsername = requesterUsername;
      offer.content.requesterHost = requesterHost;
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch([
        { status: 200, body: { events: [offer] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: { id: 'evt-accept-self', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:my-app'], content: { capabilityUrl: 'https://Tok@example.com/' } },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      return { r, mall, calls };
    }

    it('[HA46] the requester accepting its own offer is refused before any stream or access exists', async () => {
      for (const username of ['alice', 'Alice']) {
        const { r, mall, calls } = await acceptOfferFrom(username, 'recipient.example.com');
        assert.equal(r.ok, false, username);
        assert.equal(r.reason, 'cmc-self-accept-forbidden', username);
        assert.equal(mall.calls.streamsCreated.length, 0, username);
        assert.equal(mall.calls.accessesCreated.length, 0, username);
        assert.equal(calls.length, 1, username + ': only the offer read, nothing delivered');
      }
    });

    it('[HA48] a capability token that is one of the account\'s own accesses is refused before the offer is read, whatever the identity', async () => {
      const mall = fakeMall();
      mall.accesses.get = async () => [{ id: 'acc-cap', token: 'Tok' }, { id: 'acc-other', token: 'other' }];
      const { fetch, calls } = fakeFetch([{ status: 200, body: { events: [VALID_OFFER] } }]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: { id: 'evt-accept-own', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:my-app'], content: { capabilityUrl: 'https://Tok@example.com/' } },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-self-accept-forbidden');
      assert.equal(calls.length, 0, 'the offer is not even read');
      assert.equal(mall.calls.accessesCreated.length, 0);
      assert.equal(mall.calls.streamsCreated.length, 0);

      // another account's capability passes
      mall.accesses.get = async () => [{ id: 'acc-other', token: 'other' }];
      const { fetch: fetch2 } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const ok = await handleAccept({
        userId: 'u1',
        triggerEvent: { id: 'evt-accept-own-2', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:my-app'], content: { capabilityUrl: 'https://Tok@example.com/' } },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch: fetch2 },
      });
      assert.equal(ok.ok, true, JSON.stringify(ok));
    });

    it('[HA47] the same username on another platform is another account', async () => {
      const { r, mall } = await acceptOfferFrom('alice', 'other.example.org');
      assert.equal(r.ok, true);
      assert.equal(mall.calls.accessesCreated.length, 1);
    });
  });

  describe('[CMCHA-SLUG] one counterparty per slug', () => {
    const SCOPE = ':_cmc:apps:my-app';
    const LIVE = { username: 'requester', host: 'ex.ample-com' };
    const LOOKALIKE = { username: 'requester', host: 'ex-ample.com' };
    const LEAF_SLUG = 'requester--ex-ample-com';

    async function acceptFrom (who, mall) {
      const offer = structuredClone(VALID_OFFER);
      offer.content.requesterUsername = who.username;
      offer.content.requesterHost = who.host;
      const { fetch, calls } = fakeFetch([
        { status: 200, body: { events: [offer] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: { id: 'evt-accept-slug', type: 'consent/accept-cmc', streamIds: [SCOPE], content: { capabilityUrl: 'https://Tok@example.com/' } },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      return { r, calls };
    }

    it('[SLGCD] a live grant of an identity with the same slug refuses the accept before anything is made', async () => {
      const grant = { id: 'grant-live', clientData: { cmc: { role: 'counterparty', scopeStreamId: SCOPE, counterparty: { ...LIVE, verifiedEndpoint: 'https://ex.ample-com' } } } };
      const mall = fakeMall({ accesses: [grant] });
      const { r, calls } = await acceptFrom(LOOKALIKE, mall);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-counterparty-identity-conflict');
      assert.deepEqual(r.detail, { cause: 'live-relationship', counterparty: LOOKALIKE, scopeStreamId: SCOPE });
      assert.equal(mall.calls.streamsCreated.length, 0, 'no stream created');
      assert.equal(mall.calls.accessesCreated.length, 0, 'no access minted');
      assert.equal(calls.length, 1, 'only the offer read, nothing delivered');
      // The live identity itself accepts again (a replacement in its scope).
      const again = await acceptFrom(LIVE, fakeMall({ accesses: [grant] }));
      assert.equal(again.r.ok, true, JSON.stringify(again.r));
    });

    it('[SLGCM] the race loser: the leaf another identity just stamped refuses the accept, nothing minted', async () => {
      const mall = fakeMall();
      // The check finds no leaf; by the time the leaf is created, the other
      // identity's accept has stamped it.
      let raced = false;
      const baseCreate = mall.streams.create;
      mall.streams.create = async (userId, params) => {
        if (params.id.endsWith(':' + LEAF_SLUG)) {
          raced = true;
          const e = new Error('exists'); e.id = 'item-already-exists'; throw e;
        }
        return baseCreate(userId, params);
      };
      mall.streams.getOneWithNoChildren = async (_u, id) => (raced
        ? { id, clientData: { cmc: { kind: 'channel', counterparty: LIVE } } }
        : null);
      const { r, calls } = await acceptFrom(LOOKALIKE, mall);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-counterparty-identity-conflict');
      assert.equal(r.detail.cause, 'anchor-stream');
      assert.equal(mall.calls.accessesCreated.length, 0);
      assert.equal(calls.length, 1);
    });

    it('[SLGCT] a per-peer leaf that cannot be made or read for a new relationship: retried, no grant minted', async () => {
      for (const failure of ['read-null', 'read-throws', 'create-fails']) {
        const mall = fakeMall();
        const baseCreate = mall.streams.create;
        mall.streams.create = async (userId, params) => {
          if (params.id.endsWith(':' + LEAF_SLUG)) {
            if (failure === 'create-fails') throw new Error('storage down');
            const e = new Error('exists'); e.id = 'item-already-exists'; throw e;
          }
          return baseCreate(userId, params);
        };
        let reads = 0;
        mall.streams.getOneWithNoChildren = async () => {
          // The check's own reads (two leaves) find nothing; provisioning's read fails.
          if (++reads <= 2) return null;
          if (failure === 'read-throws') throw new Error('storage down');
          return null;
        };
        const { r, calls } = await acceptFrom(LOOKALIKE, mall);
        assert.equal(r.ok, false, failure);
        assert.equal(r.reason, 'cmc-counterparty-conflict-check-failed', failure);
        assert.equal(mall.calls.accessesCreated.length, 0, failure + ': no grant');
        assert.equal(calls.length, 1, failure + ': nothing delivered');
      }
    });
  });

  describe('[CMCHA-PS] pickScopeFromTrigger', () => {
    it('[HA18] picks the first :_cmc:apps:* stream-id', () => {
      assert.equal(
        pickScopeFromTrigger({ streamIds: [':_cmc:inbox', ':_cmc:apps:my-app'] }),
        ':_cmc:apps:my-app'
      );
    });
    it('[HA19] preserves nested path under the app scope', () => {
      assert.equal(
        pickScopeFromTrigger({ streamIds: [':_cmc:apps:my-app:campaign-2026'] }),
        ':_cmc:apps:my-app:campaign-2026'
      );
    });
    it('[HA20] strips :chats / :collectors suffix to yield the parent scope', () => {
      assert.equal(
        pickScopeFromTrigger({ streamIds: [':_cmc:apps:my-app:campaign-2026:chats'] }),
        ':_cmc:apps:my-app:campaign-2026'
      );
      assert.equal(
        pickScopeFromTrigger({ streamIds: [':_cmc:apps:my-app:collectors:alice--example-com'] }),
        ':_cmc:apps:my-app'
      );
    });
    it('[HA21] returns null when no :_cmc:apps:* is present', () => {
      assert.equal(pickScopeFromTrigger({ streamIds: [':_cmc:inbox', 'other-stream'] }), null);
      assert.equal(pickScopeFromTrigger({}), null);
    });
  });

  describe('[CMCHA-DUP] data-grant access-name collision handling', () => {
    // Accesses are unique on (name, type, deviceName); a fixed client-side
    // accessName collides with the access minted by a previous accept.
    const DUP_TRIGGER = {
      id: 'evt-accept',
      type: 'consent/accept-cmc',
      content: { capabilityUrl: 'https://Tok@example.com/', accessName: 'my-app' },
    };

    // fakeMall variant enforcing name uniqueness like the real engines.
    function fakeMallWithNames (takenNames, existingAccesses = []) {
      const mall = fakeMall();
      const taken = new Set(takenNames);
      const baseCreate = mall.accesses.create.bind(mall.accesses);
      mall.calls.createAttemptNames = [];
      mall.accesses.create = async (userId, params) => {
        mall.calls.createAttemptNames.push(params.name);
        if (taken.has(params.name)) {
          const err = new Error('duplicate key value violates unique constraint "idx_access_name_type_deviceName"');
          err.isDuplicate = true;
          throw err;
        }
        taken.add(params.name);
        return baseCreate(userId, params);
      };
      mall.accesses.get = async () => existingAccesses;
      return mall;
    }

    it('[HA40] retries once with a deterministic per-accept suffix when the name is taken', async () => {
      const mall = fakeMallWithNames(['my-app']);
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: DUP_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      // 'evt-accept'.slice(-8) === 't-accept'
      assert.deepEqual(mall.calls.createAttemptNames, ['my-app', 'my-app (t-accept)']);
      assert.equal(mall.calls.accessesCreated.length, 1);
      assert.equal(mall.calls.accessesCreated[0].name, 'my-app (t-accept)');
    });

    it('[HA41] fails permanently with a typed id (no raw DB text) when the suffixed name collides too', async () => {
      const mall = fakeMall();
      // Raw engine message without the isDuplicate flag — covers the
      // message-regex detection path.
      mall.accesses.create = async () => {
        throw new Error('duplicate key value violates unique constraint "idx_access_name_type_deviceName"');
      };
      mall.accesses.get = async () => [];
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: DUP_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-data-grant-name-conflict');
      assert.equal(r.detail.name, 'my-app');
      assert.doesNotMatch(String(r.detail.message), /constraint|duplicate key/i,
        'client-visible detail must not echo the raw DB error');
    });

    it('[HA42] reuses its own prior data-grant on re-dispatch (idempotent; no second create)', async () => {
      const existing = {
        id: 'acc-existing',
        token: 'tok-e',
        apiEndpoint: 'https://tok-e@recipient.example.com/',
        clientData: { cmc: { role: 'counterparty', acceptEventId: 'evt-accept' } },
      };
      const mall = fakeMallWithNames(['my-app'], [existing]);
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: DUP_TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.dataGrantAccessId, 'acc-existing');
      assert.equal(r.dataGrantApiEndpoint, 'https://tok-e@recipient.example.com/');
      assert.equal(mall.calls.accessesCreated.length, 0);
    });

    it('[HA42B] a re-dispatch the requester refuses as already used: completes when the back-channel arrived on the grant, rolls back otherwise', async () => {
      for (const id of ['cmc-capability-consumed', 'cmc-capability-already-accepted-by-you']) {
        for (const backChannel of [true, false]) {
          const existing = {
            id: 'acc-existing',
            token: 'tok-e',
            apiEndpoint: 'https://tok-e@recipient.example.com/',
            clientData: { cmc: { role: 'counterparty', acceptEventId: 'evt-accept', ...(backChannel ? { backChannelApiEndpoint: 'https://bc@requester.example.com/' } : {}) } },
          };
          const mall = fakeMallWithNames(['my-app'], [existing]);
          const { fetch } = fakeFetch([
            { status: 200, body: { events: [VALID_OFFER] } },
            { status: 400, body: { error: { id: 'invalid-operation', data: { id } } } },
          ]);
          const r = await handleAccept({
            userId: 'u1',
            triggerEvent: DUP_TRIGGER,
            selfIdentity: { username: 'alice', host: 'recipient.example.com' },
            deps: { mall, fetch },
          });
          const label = id + (backChannel ? ', back-channel' : ', no back-channel');
          if (backChannel) {
            assert.equal(r.ok, true, label + ': ' + JSON.stringify(r));
            assert.equal(r.dataGrantAccessId, 'acc-existing', label);
            assert.equal(mall.calls.accessesDeleted.length, 0, label + ': grant kept');
          } else {
            assert.equal(r.ok, false, label);
            assert.equal(r.reason, id, label);
            assert.equal(mall.calls.accessesDeleted.length, 1, label + ': grant rolled back');
          }
        }
      }
    });
  });

  describe('[CMCHA-DEL] accept given through an account delegation', () => {
    const DELEGATE = { username: 'parent', hostSlug: 'core-a' };
    const LINEAGE = { kind: 'delegated-child', relId: 'rel1', delegate: DELEGATE, viaAccessId: 'pat1' };
    const PAT_ROW = { id: 'pat1', type: 'personal', clientData: { delegation: { kind: 'delegate-pat', relId: 'rel1', delegate: DELEGATE } } };
    const OWNER_ROW = { id: 'own1', type: 'personal', clientData: null };
    const SELF = { username: 'kid', host: 'recipient.example.com' };

    // Same contract as the delegation plugin's lineageOf.
    function lineageOf (access) {
      const d = access?.clientData?.delegation;
      if (d == null || (d.kind !== 'delegate-pat' && d.kind !== 'delegated-child')) return null;
      return { kind: 'delegated-child', relId: d.relId, delegate: d.delegate, viaAccessId: access.id };
    }
    // AccessLogic stand-in: the stored row plus the chain check.
    const logicOf = (row) => ({ ...row, canCreateAccess: async () => true });

    // A mall whose accesses persist, so re-reads see creates and deletes.
    function storeMall (rows) {
      const mall = fakeMall();
      const list = rows.map((r) => ({ ...r }));
      const baseCreate = mall.accesses.create.bind(mall.accesses);
      mall.list = list;
      mall.calls.accessesUpdated = [];
      mall.accesses.create = async (userId, params) => {
        const a = await baseCreate(userId, params);
        a.id = 'grant-' + mall.calls.accessesCreated.length;
        list.push(a);
        return a;
      };
      mall.accesses.get = async () => list.slice();
      mall.accesses.getOne = async (_u, { id }) => list.find((a) => a.id === id) ?? null;
      mall.accesses.update = async (_u, { id, update }) => {
        mall.calls.accessesUpdated.push({ id, update });
        const a = list.find((x) => x.id === id);
        const { clientData, ...rest } = update;
        Object.assign(a, rest);
        // The storage contract for an object on a JSON field: merged one level
        // into the stored object, a null entry removes the key.
        if (clientData != null) {
          const merged = { ...(a.clientData ?? {}) };
          for (const [k, v] of Object.entries(clientData)) {
            if (v === null) delete merged[k]; else merged[k] = v;
          }
          a.clientData = merged;
        }
        return a;
      };
      mall.accesses.delete = async (userId, { id }) => {
        mall.calls.accessesDeleted.push({ userId, id });
        const i = list.findIndex((a) => a.id === id);
        if (i >= 0) list.splice(i, 1);
      };
      return mall;
    }

    function okFetch () {
      return fakeFetch([
        { status: 200, body: { events: [VALID_OFFER] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
    }

    function relationshipSpy (answers) {
      const calls = [];
      const seq = Array.isArray(answers) ? answers.slice() : null;
      const fn = async (userId, relId) => {
        calls.push({ userId, relId });
        return seq != null ? (seq.length > 1 ? seq.shift() : seq[0]) : answers;
      };
      fn.calls = calls;
      return fn;
    }

    const trigger = (content = {}, extra = {}) => ({
      ...ACCEPT_TRIGGER,
      ...extra,
      content: { ...ACCEPT_TRIGGER.content, ...content },
    });
    const APPROVED = { delegate: DELEGATE, relId: 'rel1' };

    it('[HAL01] the grant carries the lineage of the writing access, beside its cmc record', async () => {
      const mall = storeMall([PAT_ROW]);
      const relationshipExists = relationshipSpy(true);
      const { fetch, calls } = okFetch();
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }),
        selfIdentity: SELF,
        deps: { mall, fetch, triggerAccess: logicOf(PAT_ROW), lineageOf, relationshipExists },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      const created = mall.calls.accessesCreated[0];
      assert.deepEqual(created.clientData.delegation, LINEAGE);
      assert.equal(created.clientData.cmc.role, 'counterparty');
      assert.equal(created.clientData.cmc.acceptEventId, 'evt-accept');
      // checked before the mint and again after it
      assert.deepEqual(relationshipExists.calls, [{ userId: 'u1', relId: 'rel1' }, { userId: 'u1', relId: 'rel1' }]);
      assert.equal(calls.length, 2, 'offer read + accept delivered');
      assert.equal(mall.calls.accessesDeleted.length, 0);
    });

    it('[HAL02] an owner accept: no lineage on the grant, no relationship check', async () => {
      const mall = storeMall([OWNER_ROW]);
      const relationshipExists = relationshipSpy(true);
      const { fetch } = okFetch();
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger(),
        selfIdentity: SELF,
        deps: { mall, fetch, triggerAccess: logicOf(OWNER_ROW), lineageOf, relationshipExists },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal('delegation' in mall.calls.accessesCreated[0].clientData, false);
      assert.deepEqual(relationshipExists.calls, []);
    });

    it('[HAL03] the delegation ended before the accept is processed: no grant, nothing delivered', async () => {
      const mall = storeMall([PAT_ROW]);
      const { fetch, calls } = okFetch();
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }),
        selfIdentity: SELF,
        deps: { mall, fetch, triggerAccess: logicOf(PAT_ROW), lineageOf, relationshipExists: relationshipSpy(false) },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-delegation-ended');
      assert.equal(mall.calls.accessesCreated.length, 0);
      assert.equal(calls.length, 1, 'only the offer was read');
    });

    it('[HAL09] a failing relationship check keeps the storage error out of the failure detail', async () => {
      const mall = storeMall([PAT_ROW]);
      const { fetch } = okFetch();
      const warned = [];
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }),
        selfIdentity: SELF,
        deps: {
          mall,
          fetch,
          triggerAccess: logicOf(PAT_ROW),
          lineageOf,
          relationshipExists: async () => { throw new Error('storage-internal-detail 10.0.0.5'); },
          logger: { warn: (msg, meta) => warned.push({ msg, meta }) },
        },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-delegation-ended');
      assert.equal(JSON.stringify(r.detail).includes('storage-internal-detail'), false, JSON.stringify(r.detail));
      assert.equal(mall.calls.accessesCreated.length, 0);
      assert.ok(warned.some((w) => JSON.stringify(w.meta).includes('storage-internal-detail')), 'logged instead');
    });

    it('[HAL04] the delegation ends while the grant is minted: the grant is deleted, nothing delivered', async () => {
      // the relationship is there before the mint, gone right after
      const mall = storeMall([PAT_ROW]);
      const { fetch, calls } = okFetch();
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }),
        selfIdentity: SELF,
        deps: { mall, fetch, triggerAccess: logicOf(PAT_ROW), lineageOf, relationshipExists: relationshipSpy([true, false]) },
      });
      assert.equal(r.reason, 'cmc-handler-delegation-ended', JSON.stringify(r));
      assert.equal(mall.calls.accessesCreated.length, 1);
      assert.deepEqual(mall.calls.accessesDeleted.map((d) => d.id), ['grant-1']);
      assert.equal(mall.list.some((a) => a.id === 'grant-1'), false, 'no grant left');
      assert.equal(calls.length, 1, 'the accept is not delivered');

      // same when the approving access is deleted in that window (detach
      // deletes it first), the relationship anchor still being there
      const mall2 = storeMall([PAT_ROW]);
      const baseCreate = mall2.accesses.create;
      mall2.accesses.create = async (u, p) => {
        const a = await baseCreate(u, p);
        mall2.list.splice(mall2.list.findIndex((x) => x.id === 'pat1'), 1);
        return a;
      };
      const r2 = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }),
        selfIdentity: SELF,
        deps: { mall: mall2, fetch: okFetch().fetch, triggerAccess: logicOf(PAT_ROW), lineageOf, relationshipExists: relationshipSpy(true) },
      });
      assert.equal(r2.reason, 'cmc-handler-delegation-ended', JSON.stringify(r2));
      assert.equal(mall2.list.some((a) => a.id === 'grant-1'), false, 'no grant left');
    });

    it('[HAL05] the recorded approval must match the writing access: never minted unmarked or on the content\'s word', async () => {
      // approvedBy present, writer resolves to no delegation
      const mall = storeMall([OWNER_ROW]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }),
        selfIdentity: SELF,
        deps: { mall, fetch: okFetch().fetch, triggerAccess: logicOf(OWNER_ROW), lineageOf, relationshipExists: relationshipSpy(true) },
      });
      assert.equal(r.reason, 'cmc-handler-delegation-ended');
      assert.equal(mall.calls.accessesCreated.length, 0);
      // approvedBy naming another relationship than the writer's
      const mall2 = storeMall([PAT_ROW]);
      const r2 = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: { delegate: DELEGATE, relId: 'rel-other' } }),
        selfIdentity: SELF,
        deps: { mall: mall2, fetch: okFetch().fetch, triggerAccess: logicOf(PAT_ROW), lineageOf, relationshipExists: relationshipSpy(true) },
      });
      assert.equal(r2.reason, 'cmc-handler-delegation-ended');
      assert.equal(mall2.calls.accessesCreated.length, 0);
    });

    it('[HAL06] a retry (no request context) reads the writer back by createdBy', async () => {
      for (const createdBy of ['pat1', 'pat1 caller-x']) {
        const mall = storeMall([PAT_ROW]);
        const r = await handleAccept({
          userId: 'u1',
          triggerEvent: trigger({ approvedBy: APPROVED }, { createdBy }),
          selfIdentity: SELF,
          deps: { mall, fetch: okFetch().fetch, lineageOf, relationshipExists: relationshipSpy(true) },
        });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.deepEqual(mall.calls.accessesCreated[0].clientData.delegation, LINEAGE, createdBy);
      }
    });

    it('[HAL07] a retry whose approving access is gone fails, and an unwired check never mints', async () => {
      const mall = storeMall([]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }, { createdBy: 'pat1' }),
        selfIdentity: SELF,
        deps: { mall, fetch: okFetch().fetch, lineageOf, relationshipExists: relationshipSpy(true) },
      });
      assert.equal(r.reason, 'cmc-handler-delegation-ended');
      assert.equal(mall.calls.accessesCreated.length, 0);
      // no lineage reader wired at all, approval recorded: refused
      const mall2 = storeMall([PAT_ROW]);
      const r2 = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }),
        selfIdentity: SELF,
        deps: { mall: mall2, fetch: okFetch().fetch, triggerAccess: logicOf(PAT_ROW) },
      });
      assert.equal(r2.reason, 'cmc-handler-delegation-ended');
      // lineage readable, relationship check not wired: refused
      const mall3 = storeMall([PAT_ROW]);
      const r3 = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }),
        selfIdentity: SELF,
        deps: { mall: mall3, fetch: okFetch().fetch, triggerAccess: logicOf(PAT_ROW), lineageOf },
      });
      assert.equal(r3.reason, 'cmc-handler-delegation-ended');
      assert.equal(mall2.calls.accessesCreated.length + mall3.calls.accessesCreated.length, 0);
    });

    it('[HAL08] a grant reused from an earlier dispatch of the same accept is given the lineage', async () => {
      const prior = {
        id: 'grant-prior',
        token: 'tok-p',
        apiEndpoint: 'https://tok-p@recipient.example.com/',
        clientData: { cmc: { role: 'counterparty', acceptEventId: 'evt-accept' } },
      };
      const mall = storeMall([PAT_ROW, prior]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: trigger({ approvedBy: APPROVED }),
        selfIdentity: SELF,
        deps: { mall, fetch: okFetch().fetch, triggerAccess: logicOf(PAT_ROW), lineageOf, relationshipExists: relationshipSpy(true) },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.dataGrantAccessId, 'grant-prior');
      assert.equal(mall.calls.accessesCreated.length, 0);
      // only the marker is written: the stored cmc record is not re-sent
      assert.deepEqual(mall.calls.accessesUpdated, [{
        id: 'grant-prior',
        update: { clientData: { delegation: LINEAGE } },
      }]);
      assert.deepEqual((await mall.accesses.getOne('u1', { id: 'grant-prior' })).clientData,
        { cmc: { role: 'counterparty', acceptEventId: 'evt-accept' }, delegation: LINEAGE });
    });
  });

  describe('[CMCHA-VE] offer that requires a verified email', () => {
    const EMAIL_PERMS = [{ streamId: 'fertility', level: 'read' }, { streamId: ':system:email', level: 'read' }];
    const PRIOR_GRANT = {
      id: 'acc-existing',
      token: 'tok-e',
      apiEndpoint: 'https://tok-e@recipient.example.com/',
      clientData: { cmc: { role: 'counterparty', acceptEventId: 'evt-accept' } },
    };

    function emailOffer (request = {}) {
      return {
        ...VALID_OFFER,
        content: {
          ...VALID_OFFER.content,
          request: { ...VALID_OFFER.content.request, permissions: EMAIL_PERMS, requireVerifiedEmail: true, ...request },
        },
      };
    }

    async function run ({ offer = emailOffer(), mall = fakeMall(), ...deps } = {}) {
      const { fetch, calls } = fakeFetch([
        { status: 200, body: { events: [offer] } },
        { status: 201, body: { event: { id: 'r1' } } },
      ]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: { ...ACCEPT_TRIGGER, streamIds: [':_cmc:apps:my-app'] },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch, ...deps },
      });
      return { r, mall, calls };
    }

    function assertRefusedUntouched ({ r, mall, calls }) {
      assert.deepEqual(r, { ok: false, reason: 'cmc-verified-email-required' });
      assert.equal(mall.calls.streamsCreated.length, 0);
      assert.equal(mall.calls.accessesCreated.length, 0);
      assert.equal(calls.length, 1, 'only the offer was read');
    }

    it('[RVE6] proved: the accept proceeds, and the account asked about is the accepting one', async () => {
      const asked = [];
      const { r, mall } = await run({ primaryEmailProved: async (userId) => { asked.push(userId); return true; } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(mall.calls.accessesCreated.length, 1);
      assert.deepEqual(asked, ['u1', 'u1'], 'before anything is created, and once the grant exists');
    });

    it('[RVE7] not proved: refused without detail; nothing created, nothing delivered', async () => {
      assertRefusedUntouched(await run({ primaryEmailProved: () => false }));
    });

    it('[RVE8] no check wired, or a check that fails: refused', async () => {
      assertRefusedUntouched(await run());
      assertRefusedUntouched(await run({ primaryEmailProved: async () => { throw new Error('store down'); } }));
    });

    it('[RVE9] an offer that breaks the rule (an older requester core) is refused, proved or not', async () => {
      for (const request of [
        { requireVerifiedEmail: 'yes' },
        { permissions: [{ streamId: 'fertility', level: 'read' }] },
        { allowUserChoice: true },
      ]) {
        const { r, mall, calls } = await run({ offer: emailOffer(request), primaryEmailProved: () => true });
        assert.equal(r.reason, 'cmc-offer-invalid-permissions', JSON.stringify(request));
        assert.ok(r.detail.errors.every((e) => e.includes('requireVerifiedEmail')), JSON.stringify(r.detail));
        assert.equal(mall.calls.accessesCreated.length, 0);
        assert.equal(calls.length, 1);
      }
    });

    it('[RVEA] no longer proved once the grant exists: the grant is deleted and nothing is delivered', async () => {
      let checks = 0;
      const { r, mall, calls } = await run({ primaryEmailProved: () => ++checks === 1 });
      assert.deepEqual(r, { ok: false, reason: 'cmc-verified-email-required' });
      assert.equal(mall.calls.accessesCreated.length, 1);
      assert.deepEqual(mall.calls.accessesDeleted, [{ userId: 'u1', id: 'acc-1' }]);
      assert.equal(calls.length, 1);
    });

    it('[RVEB] an accept whose grant is looked up and not found is checked (a replay included: no trigger access)', async () => {
      const mall = fakeMall();
      mall.accesses.get = async () => [];
      assertRefusedUntouched(await run({ mall, primaryEmailProved: () => false }));
    });

    it('[RVO1] a replay that finds the grant of this accept delivers it again without a check', async () => {
      const mall = fakeMall();
      mall.accesses.get = async () => [PRIOR_GRANT];
      const { r, calls } = await run({ mall, primaryEmailProved: () => { throw new Error('must not be asked'); } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.dataGrantAccessId, 'acc-existing');
      assert.equal(mall.calls.accessesCreated.length, 0);
      assert.equal(calls.length, 2, 'offer read, accept delivered');
    });

    it('[RVO2] without the field, or with false, the address is not looked at', async () => {
      for (const requireVerifiedEmail of [undefined, null, false]) {
        const { r } = await run({
          offer: emailOffer({ requireVerifiedEmail }),
          primaryEmailProved: () => { throw new Error('must not be asked'); },
        });
        assert.equal(r.ok, true, JSON.stringify(r));
      }
    });
  });

  describe('[CMCHA-REPLAY] a replayed accept never restores an ended or replaced consent', () => {
    const { isRetryableReason } = require('../src/retryQueue.ts');
    const { CmcErrorIds } = require('../src/errorIds.ts');
    const SCOPE = ':_cmc:apps:example-app:s1';
    const OFFER = { ...VALID_OFFER, content: { ...VALID_OFFER.content, originStreamId: SCOPE } };
    const RETRY = { attempts: 1, lastFailureReason: 'cmc-handler-delivery-failed', lastFailureDetail: null };
    // A replay re-judges the access that wrote the accept (the person's own):
    // it must still be on the account.
    const WRITER = { id: 'acc-personal', type: 'personal', name: 'pryv-app' };
    const TRIGGER = { ...ACCEPT_TRIGGER, id: 'evt-accept-1', streamIds: [':_cmc:apps:example-app'], createdBy: WRITER.id };
    function grant (id, created, cmc = {}) {
      return {
        id,
        created,
        type: 'app',
        apiEndpoint: 'https://' + id + '-tok@recipient.example.com/',
        clientData: { cmc: { role: 'counterparty', acceptEventId: 'accept-of-' + id, scopeStreamId: SCOPE, counterparty: { username: 'provider-a', host: 'example.com', verifiedEndpoint: 'https://example.com' }, backChannelApiEndpoint: null, ...cmc } },
      };
    }
    function replayMall ({ stored, accesses = [], getOneThrows = false } = {}) {
      const mall = fakeMall();
      const events = new Map([[TRIGGER.id, { id: TRIGGER.id, type: 'consent/accept-cmc', created: 500, content: { status: 'failed', ...(stored ?? {}) } }]]);
      for (const a of accesses) events.set(a.clientData.cmc.acceptEventId, { id: a.clientData.cmc.acceptEventId, type: 'consent/accept-cmc', created: a.created, content: { status: 'completed' } });
      mall.store = events;
      mall.accesses.get = async () => [WRITER, ...accesses.filter((a) => !mall.calls.accessesDeleted.some((d) => d.id === a.id))];
      mall.events.getOne = async (_u, id) => { if (getOneThrows) throw new Error('storage down'); return events.get(id) ?? null; };
      mall.events.update = async (_u, e) => { mall.calls.eventsUpdated.push(e); events.set(e.id, e); return e; };
      return mall;
    }
    async function replay (mall, fetchSpec = [{ status: 200, body: { events: [OFFER] } }, { status: 201, body: { event: { id: 'r1' } } }]) {
      const { fetch, calls } = fakeFetch(fetchSpec);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch, retryContext: RETRY },
      });
      return { r, calls };
    }

    it('[CSA40] a replayed accept whose stored trigger carries `withdrawal` is refused before anything is read, minted or delivered, for good; a trigger that cannot be read is retried, never a pass', async () => {
      let mall = replayMall({ stored: { withdrawal: { at: 1, by: 'accesses.delete', accessId: 'g-1' } } });
      let { r, calls } = await replay(mall);
      assert.equal(r.ok, false);
      assert.equal(r.reason, CmcErrorIds.ACCEPT_WITHDRAWN);
      assert.equal(isRetryableReason(r.reason, r.detail), false, 'never retried');
      assert.deepEqual([calls.length, mall.calls.accessesCreated.length], [0, 0], 'no offer read, no grant, no delivery');
      mall = replayMall({ getOneThrows: true });
      ({ r, calls } = await replay(mall));
      assert.equal(r.ok, false);
      assert.equal(isRetryableReason(r.reason, r.detail), true);
      assert.deepEqual([calls.length, mall.calls.accessesCreated.length], [0, 0]);
      // A live dispatch (no retry context) is not read back.
      mall = replayMall({ getOneThrows: true });
      const { fetch } = fakeFetch([{ status: 200, body: { events: [OFFER] } }, { status: 201, body: { event: { id: 'r1' } } }]);
      r = await handleAccept({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch } });
      assert.equal(r.ok, true, JSON.stringify(r));
    });

    it('[CSAN1] the accept marked replaced notifies its listeners once, by its id', async () => {
      const own = grant('g-1', 1000, { acceptEventId: TRIGGER.id });
      const mall = replayMall({ accesses: [own, grant('g-2', 2000)] });
      const notified = [];
      const { fetch } = fakeFetch([{ status: 200, body: { events: [OFFER] } }, { status: 201, body: { event: { id: 'r1' } } }]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: TRIGGER,
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch, retryContext: RETRY, notifyEventChanged: (userId, event) => notified.push([userId, event?.id]) },
      });
      assert.equal(r.reason, CmcErrorIds.ACCEPT_WITHDRAWN);
      assert.equal(mall.store.get(TRIGGER.id).content.withdrawal?.by, 'replaced');
      assert.deepEqual(notified, [['u1', TRIGGER.id]]);
    });

    it('[CSA41] a replayed accept the person has replaced since (a newer grant of the same relationship) is refused; its own grant, never paired, is ended and its accept marked replaced; a paired one is left to the newer grant', async () => {
      // Own grant g-1 (made by this accept, never paired), a newer g-2 of the same relationship.
      const own = grant('g-1', 1000, { acceptEventId: TRIGGER.id });
      let mall = replayMall({ accesses: [own, grant('g-2', 2000)] });
      let { r, calls } = await replay(mall);
      assert.equal(r.ok, false);
      assert.equal(r.reason, CmcErrorIds.ACCEPT_WITHDRAWN);
      assert.deepEqual(r.detail, { replacedBy: { acceptEventId: 'accept-of-g-2', accessId: 'g-2' } });
      assert.deepEqual(mall.calls.accessesDeleted.map((d) => d.id), ['g-1']);
      assert.equal(mall.calls.accessesCreated.length, 0);
      assert.equal(calls.filter((c) => c.init.method === 'POST').length, 0, 'nothing delivered');
      const w = mall.store.get(TRIGGER.id).content.withdrawal;
      assert.deepEqual([w.by, w.accessId, w.replacedBy], ['replaced', 'g-1', { acceptEventId: 'accept-of-g-2', accessId: 'g-2' }]);
      // No own grant: compared with the accept itself (created 500).
      mall = replayMall({ accesses: [grant('g-2', 2000)] });
      ({ r } = await replay(mall));
      assert.equal(r.reason, CmcErrorIds.ACCEPT_WITHDRAWN);
      assert.equal(mall.calls.accessesCreated.length, 0, 'no grant minted over the newer one');
      // A paired own grant: the requester took this accept; it stands, the
      // replay completes without a new delivery (the newer grant's back-channel
      // ends it if that one is ever paired).
      mall = replayMall({ accesses: [grant('g-1', 1000, { acceptEventId: TRIGGER.id, backChannelApiEndpoint: 'https://bc@example.com/' }), grant('g-2', 2000)] });
      ({ r, calls } = await replay(mall));
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.dataGrantAccessId, 'g-1');
      assert.equal(calls.filter((c) => c.init.method === 'POST').length, 0, 'not delivered again');
      assert.deepEqual(mall.calls.accessesDeleted, []);
      assert.equal(mall.store.get(TRIGGER.id).content.withdrawal, undefined);
      // Not the same relationship (another scope, another requester, an older grant): the replay goes on.
      for (const other of [grant('g-3', 2000, { scopeStreamId: SCOPE + ':other' }), grant('g-4', 2000, { counterparty: { username: 'provider-b', host: 'example.com' } }), grant('g-5', 100)]) {
        mall = replayMall({ accesses: [own, other] });
        ({ r } = await replay(mall));
        assert.equal(r.ok, true, other.id + ': ' + JSON.stringify(r));
        assert.deepEqual(mall.calls.accessesDeleted, []);
      }
    });

    it('[CSA43] the pairing of the own grant is judged on the same read as the newer grant: a back-channel stamped after the first read keeps it', async () => {
      const unpaired = grant('g-1', 1000, { acceptEventId: TRIGGER.id });
      const paired = grant('g-1', 1000, { acceptEventId: TRIGGER.id, backChannelApiEndpoint: 'https://bc@example.com/' });
      const mall = replayMall({ accesses: [unpaired, grant('g-2', 2000)] });
      // The own grant is first found unpaired; the requester's back-channel lands before the list of 3d is read
      // (reads before it: the own-capability check, the counterparty conflict check, the replay's writer).
      let gets = 0;
      mall.accesses.get = async () => (++gets <= 3 ? [WRITER, unpaired, grant('g-2', 2000)] : [WRITER, paired, grant('g-2', 2000)]);
      const { r, calls } = await replay(mall);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(mall.calls.accessesDeleted, [], 'a paired grant is never deleted');
      assert.equal(calls.filter((c) => c.init.method === 'POST').length, 0);
    });

    it('[CSA44] the replaced marker is written only once the own grant is gone: a delete that fails is retried and marks nothing; one already gone (unknown-resource) is marked', async () => {
      let mall = replayMall({ accesses: [grant('g-1', 1000, { acceptEventId: TRIGGER.id }), grant('g-2', 2000)] });
      mall.accesses.delete = async () => { throw new Error('storage down'); };
      let { r } = await replay(mall);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-replaced-grant-delete-failed');
      assert.equal(isRetryableReason(r.reason, r.detail), true);
      assert.equal(mall.store.get(TRIGGER.id).content.withdrawal, undefined, 'nothing marked while the grant lives');
      mall = replayMall({ accesses: [grant('g-1', 1000, { acceptEventId: TRIGGER.id }), grant('g-2', 2000)] });
      mall.accesses.delete = async () => { throw Object.assign(new Error('gone'), { id: 'unknown-resource' }); };
      ({ r } = await replay(mall));
      assert.equal(r.reason, CmcErrorIds.ACCEPT_WITHDRAWN);
      assert.equal(mall.store.get(TRIGGER.id).content.withdrawal?.by, 'replaced');
    });

    it('[CSA45] the relationship is the one of the own grant\'s stored stamps, not of the offer as read now', async () => {
      // The offer now names another scope than the one the own grant was made for.
      const moved = { ...OFFER, content: { ...OFFER.content, originStreamId: SCOPE + ':moved' } };
      const mall = replayMall({ accesses: [grant('g-1', 1000, { acceptEventId: TRIGGER.id }), grant('g-2', 2000)] });
      const { r } = await replay(mall, [{ status: 200, body: { events: [moved] } }, { status: 201, body: { event: { id: 'r1' } } }]);
      assert.equal(r.reason, CmcErrorIds.ACCEPT_WITHDRAWN, JSON.stringify(r));
      assert.deepEqual(mall.calls.accessesDeleted.map((d) => d.id), ['g-1']);
    });

    it('[CRGE1] a newer grant under the same name on another endpoint (or with none recorded) is not this relationship: the replay goes on', async () => {
      for (const counterparty of [
        { username: 'provider-a', host: 'example.com', verifiedEndpoint: 'https://evil.example.net' },
        { username: 'provider-a', host: 'example.com', apiEndpoint: 'https://evil.example.net/' },
        { username: 'provider-a', host: 'example.com' },
      ]) {
        const mall = replayMall({ accesses: [grant('g-other', 2000, { counterparty })] });
        const { r } = await replay(mall);
        assert.equal(r.ok, true, JSON.stringify([counterparty, r]));
        assert.deepEqual(mall.calls.accessesDeleted, []);
      }
    });

    it('[CSA46] a replay whose accept trigger the person deleted is refused for good (nothing left to stand on)', async () => {
      for (const gone of [null, { id: TRIGGER.id, deleted: 1700 }]) {
        const mall = replayMall();
        mall.events.getOne = async () => gone;
        const { r, calls } = await replay(mall);
        assert.equal(r.reason, CmcErrorIds.ACCEPT_WITHDRAWN);
        assert.deepEqual(r.detail, { reason: 'trigger-gone' });
        assert.equal(isRetryableReason(r.reason, r.detail), false);
        assert.deepEqual([calls.length, mall.calls.accessesCreated.length], [0, 0]);
      }
    });

    it('[CSA48] a redelivery after a lost answer that meets a consumed link keeps its unpaired grant and retries; live, or after a refusal, the grant is rolled back', async () => {
      const consumed = { status: 400, body: { error: { id: 'invalid-operation', data: { id: CmcErrorIds.CAPABILITY_CONSUMED } } } };
      const spec = () => [{ status: 200, body: { events: [OFFER] } }, consumed];
      // After a lost answer (network, timeout, 5xx) and after an attempt already awaiting the pairing.
      for (const lastFailureReason of [CmcErrorIds.HANDLER_DELIVERY_FAILED, CmcErrorIds.HANDLER_DELIVERY_THREW, CmcErrorIds.HANDLER_ACCEPT_AWAITING_PAIRING]) {
        const mall = replayMall();
        const { fetch } = fakeFetch(spec());
        const r = await handleAccept({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch, retryContext: { attempts: 1, lastFailureReason, lastFailureDetail: null } } });
        assert.equal(r.reason, CmcErrorIds.HANDLER_ACCEPT_AWAITING_PAIRING, lastFailureReason + ': ' + JSON.stringify(r));
        assert.equal(isRetryableReason(r.reason, r.detail), true);
        assert.deepEqual(mall.calls.accessesDeleted, [], lastFailureReason + ': the grant is kept');
        assert.equal(mall.calls.accessesCreated.length, 1);
      }
      // Live (no earlier attempt) and after a refusal: the link was consumed by another accept.
      for (const retryContext of [undefined, { attempts: 1, lastFailureReason: CmcErrorIds.HANDLER_DELIVERY_REJECTED, lastFailureDetail: null }]) {
        const mall = replayMall();
        const { fetch } = fakeFetch(spec());
        const r = await handleAccept({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch, retryContext } });
        assert.equal(r.reason, CmcErrorIds.CAPABILITY_CONSUMED, JSON.stringify(r));
        assert.equal(mall.calls.accessesDeleted.length, 1, 'the unpaired grant is rolled back');
      }
    });

    it('[CSA49] on an open link a redelivery after a lost answer that meets already-accepted-by-you keeps its unpaired grant and awaits the pairing; live, or after a refusal, the grant is rolled back', async () => {
      // The requester's core made the relationship (the open link now answers
      // "already accepted by you") but its answer, and its back-channel, were lost.
      const already = { status: 400, body: { error: { id: 'invalid-operation', data: { id: CmcErrorIds.CAPABILITY_ALREADY_ACCEPTED_BY_YOU } } } };
      const spec = () => [{ status: 200, body: { events: [OFFER] } }, already];
      for (const lastFailureReason of [CmcErrorIds.HANDLER_DELIVERY_FAILED, CmcErrorIds.HANDLER_DELIVERY_THREW, CmcErrorIds.HANDLER_ACCEPT_AWAITING_PAIRING]) {
        const mall = replayMall();
        const { fetch } = fakeFetch(spec());
        const r = await handleAccept({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch, retryContext: { attempts: 1, lastFailureReason, lastFailureDetail: null } } });
        assert.equal(r.reason, CmcErrorIds.HANDLER_ACCEPT_AWAITING_PAIRING, lastFailureReason + ': ' + JSON.stringify(r));
        assert.equal(isRetryableReason(r.reason, r.detail), true);
        assert.deepEqual(mall.calls.accessesDeleted, [], lastFailureReason + ': the grant is kept');
        assert.equal(mall.calls.accessesCreated.length, 1);
      }
      for (const retryContext of [undefined, { attempts: 1, lastFailureReason: CmcErrorIds.HANDLER_DELIVERY_REJECTED, lastFailureDetail: null }]) {
        const mall = replayMall();
        const { fetch } = fakeFetch(spec());
        const r = await handleAccept({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch, retryContext } });
        assert.equal(r.reason, CmcErrorIds.CAPABILITY_ALREADY_ACCEPTED_BY_YOU, JSON.stringify(r));
        assert.equal(mall.calls.accessesDeleted.length, 1, 'the unpaired grant is rolled back');
      }
    });

    it('[HARP1] a replay after a failure before the mint refuses granted permissions that widen the offer under the stream tree, as the live accept does', async () => {
      const { assertGrantedWithinOffer } = require('business/src/accesses/consentEffectiveGuard.ts');
      // Offered: read on diary, create-only on its child diary-inbox. Granted:
      // read on diary only, which passes the entry-subset rule but re-inherits
      // read on diary-inbox (a fake tree stands for the account's).
      const masked = { ...OFFER, content: { ...OFFER.content, request: { ...OFFER.content.request, allowUserChoice: true, permissions: [{ streamId: 'diary', level: 'read' }, { streamId: 'diary-inbox', level: 'create-only' }] } } };
      const trigger = { ...TRIGGER, content: { ...TRIGGER.content, grantedPermissions: [{ streamId: 'diary', level: 'read' }] } };
      const guard = (p) => assertGrantedWithinOffer({ ...p, resolvers: { granted: async () => 'read', offered: async (s) => (s === 'diary-inbox' ? 'create-only' : 'read') } });
      // The first attempt timed out reading the offer: nothing minted yet.
      const afterTimeout = { attempts: 1, lastFailureReason: 'cmc-capability-timeout', lastFailureDetail: null };
      for (const deps of [{ retryContext: afterTimeout }, { triggerAccess: { canCreateAccess: async () => true } }]) {
        const mall = replayMall();
        const { fetch, calls } = fakeFetch([{ status: 200, body: { events: [masked] } }, { status: 201, body: { event: { id: 'r1' } } }]);
        const r = await handleAccept({ userId: 'u1', triggerEvent: trigger, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch, assertGrantedWithinOffer: guard, ...deps } });
        assert.equal(r.reason, CmcErrorIds.GRANTED_PERMISSIONS_NOT_SUBSET, Object.keys(deps)[0] + ': ' + JSON.stringify(r));
        assert.deepEqual(r.detail.violations.map((v) => v.streamId), ['diary-inbox']);
        assert.equal(isRetryableReason(r.reason, r.detail), false);
        assert.equal(mall.calls.accessesCreated.length, 0, 'nothing minted');
        assert.equal(calls.filter((c) => c.init.method === 'POST').length, 0, 'nothing delivered');
      }
    });

    it('[HARP2] a replay re-judges the access that wrote the accept, failing closed: gone, expired, server-written, refused or unknown is refused for good; an unreadable list is retried', async () => {
      const run = async ({ createdBy = WRITER.id, accessLogicFor, get } = {}) => {
        const mall = replayMall();
        if (get != null) mall.accesses.get = get;
        const { fetch } = fakeFetch([{ status: 200, body: { events: [OFFER] } }, { status: 201, body: { event: { id: 'r1' } } }]);
        const triggerEvent = { ...TRIGGER, createdBy: createdBy ?? undefined };
        const r = await handleAccept({ userId: 'u1', triggerEvent, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch, retryContext: RETRY, ...(accessLogicFor != null ? { accessLogicFor } : {}) } });
        return { r, mall };
      };
      const expired = { ...WRITER, id: 'acc-expired', expires: Date.now() / 1000 - 60 };
      const cases = [
        ['no createdBy', { createdBy: null }],
        ['server-written', { createdBy: 'system' }],
        ['writer gone', { createdBy: 'acc-deleted' }],
        ['writer expired', { createdBy: 'acc-expired', get: async () => [WRITER, expired] }],
        ['writer may not create it', { accessLogicFor: async () => ({ canCreateAccess: async () => false }) }],
        ['judge cannot be built', { accessLogicFor: async () => { throw new Error('load failed'); } }],
      ];
      for (const [label, opts] of cases) {
        const { r, mall } = await run(opts);
        assert.equal(r.reason, CmcErrorIds.INSUFFICIENT_PERMISSIONS, label + ': ' + JSON.stringify(r));
        assert.equal(isRetryableReason(r.reason, r.detail), false, label);
        assert.equal(mall.calls.accessesCreated.length, 0, label + ': nothing minted');
      }
      let gets = 0;
      // Reads before the writer lookup: the own-capability check, the counterparty conflict check.
      const { r, mall } = await run({ get: async () => { if (++gets === 3) throw new Error('storage down'); return [WRITER]; } });
      assert.equal(r.reason, 'cmc-handler-writer-unreadable', JSON.stringify(r));
      assert.equal(isRetryableReason(r.reason, r.detail), true);
      assert.equal(mall.calls.accessesCreated.length, 0);
      // The writer as stored, `<accessId> <callerId>` included: judged by AccessLogic, passes.
      const ok = await run({ createdBy: WRITER.id + ' caller-x' });
      assert.equal(ok.r.ok, true, JSON.stringify(ok.r));
    });

    it('[HARP3] a replay mints the grant with the forced streams the writing access hands on, as the live accept does', async () => {
      // An app access holding the feature (an access migrated from v1). Real
      // AccessLogic, rebuilt from the row the stored trigger names.
      const appRow = {
        id: 'acc-app-forced',
        type: 'app',
        name: 'migrated',
        permissions: [{ streamId: 'fertility', level: 'manage' }, { streamId: ':_cmc:inbox', level: 'manage' }, { feature: 'forcedStreams', streams: ['fertility'] }],
      };
      const mall = fakeMall();
      mall.events.getOne = async (_u, id) => ({ id, type: 'consent/accept-cmc', created: 500, content: { status: 'failed' } });
      mall.accesses.get = async () => [appRow];
      const { fetch } = fakeFetch([{ status: 200, body: { events: [VALID_OFFER] } }, { status: 201, body: { event: { id: 'r1' } } }]);
      const r = await handleAccept({
        userId: 'u1',
        triggerEvent: { ...ACCEPT_TRIGGER, createdBy: appRow.id },
        selfIdentity: { username: 'alice', host: 'recipient.example.com' },
        deps: { mall, fetch, retryContext: { attempts: 1, lastFailureReason: 'cmc-capability-timeout', lastFailureDetail: null } },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(mall.calls.accessesCreated[0].permissions.filter((p) => p.feature === 'forcedStreams'), [{ feature: 'forcedStreams', streams: ['fertility'] }]);
    });
  });

  describe('[CMCHA-KEEP] a grant the requester paired is never rolled back', () => {
    const PAIRED = {
      id: 'acc-paired',
      type: 'app',
      apiEndpoint: 'https://paired-tok@recipient.example.com/',
      clientData: { cmc: { role: 'counterparty', acceptEventId: 'evt-accept', counterparty: { username: 'provider-a', host: 'example.com' }, backChannelApiEndpoint: 'https://bc@example.com/' } },
    };

    it('[CSA47] a replayed delivery refused for good (link invalidated, token expired, destination refused) keeps a grant that carries the back-channel and completes; an unpaired one is still rolled back', async () => {
      const refusals = [
        { status: 400, body: { error: { id: 'invalid-operation', data: { id: 'cmc-capability-invalidated' } } } },
        { status: 403, body: { error: { id: 'invalid-access-token' } } },
        Object.assign(new Error('peer call refused'), { code: 'EPEERREFUSED', kind: 'address', host: '10.0.0.1' }),
      ];
      for (const refusal of refusals) {
        const mall = fakeMall();
        mall.accesses.get = async () => [PAIRED];
        const { fetch } = fakeFetch([{ status: 200, body: { events: [VALID_OFFER] } }, refusal]);
        const r = await handleAccept({ userId: 'u1', triggerEvent: ACCEPT_TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch } });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.dataGrantAccessId, 'acc-paired');
        assert.deepEqual(mall.calls.accessesDeleted, [], 'the paired grant is kept');
      }
      const mall = fakeMall();
      mall.accesses.get = async () => [{ ...PAIRED, clientData: { cmc: { ...PAIRED.clientData.cmc, backChannelApiEndpoint: null } } }];
      const { fetch } = fakeFetch([{ status: 200, body: { events: [VALID_OFFER] } }, refusals[0]]);
      const r = await handleAccept({ userId: 'u1', triggerEvent: ACCEPT_TRIGGER, selfIdentity: { username: 'alice', host: 'recipient.example.com' }, deps: { mall, fetch } });
      assert.equal(r.reason, 'cmc-capability-invalidated');
      assert.deepEqual(mall.calls.accessesDeleted.map((d) => d.id), ['acc-paired']);
    });
  });
});
