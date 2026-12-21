/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — handleIncomingAccept tests.
 *
 * [CMCIA] covers the requester-side flow when a `consent/accept-cmc` lands
 * on :_cmc:inbox: anchor-stream auto-creation + back-channel access mint.
 */

const assert = require('node:assert/strict');
const { fakeUpdateWithMerge } = require('./_fake-assertions.cjs');
const { openedContent } = require('./_seal.js');
const { handleIncomingAccept, resolveRequestScope } = require('../src/handleIncomingAccept.ts');

function fakeMall (opts = {}) {
  const calls = { streamsCreated: [], accessesCreated: [], eventsGot: 0, eventsCreated: [] };
  const requestEvent = opts.requestEvent;
  // Optional fake capability access — when `opts.capabilityAccess` is supplied,
  // `mall.accesses.get` returns it, so findCapabilityAccess can resolve
  // `clientData.cmc.requestEventId` for the inbox-mirror `inviteEventId`
  // enrichment + capability state-flip.
  const capabilityAccess = opts.capabilityAccess;
  return {
    calls,
    accesses: {
      async create (_userId, params) {
        calls.accessesCreated.push(params);
        if (opts.failAccessCreate) throw new Error('access-fail');
        return {
          id: 'acc-back-' + calls.accessesCreated.length,
          apiEndpoint: 'https://back-tok@requester.example.com/',
          ...params,
        };
      },
      async get (_userId, _params) {
        return [...(capabilityAccess != null ? [capabilityAccess] : []), ...(opts.existingAccesses ?? [])];
      },
      // Present only with existing relationship accesses, so the reuse path
      // stays off for the other tests.
      ...(opts.existingAccesses != null
        ? {
            async update (_userId, params) {
              (calls.accessesUpdated ??= []).push(params);
              const acc = opts.existingAccesses.find((a) => a.id === params.id);
              return acc != null ? { ...acc, ...params.update } : null;
            },
          }
        : {}),
    },
    events: {
      async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); },
      // Like the real mall: `get` does not filter on `id` (newest first, here
      // an unrelated event under another app), `getOne` looks the id up.
      // A stream query (`{ any: [...] }`) filters on streamIds.
      async get (_userId, params) {
        calls.eventsGot += 1;
        const all = [NEWEST_UNRELATED_EVENT, ...(requestEvent ? [requestEvent] : []), ...(opts.storedEvents ?? [])];
        const any = params?.streams?.[0]?.any;
        if (Array.isArray(any)) return all.filter((e) => e.streamIds.some((s) => any.includes(s)));
        return all;
      },
      async getOne (_userId, id) {
        calls.eventsGot += 1;
        return requestEvent != null && requestEvent.id === id ? requestEvent : null;
      },
      async create (_userId, params) {
        calls.eventsCreated.push(params);
        return { id: 'mirror-' + calls.eventsCreated.length, ...params };
      },
    },
    streams: {
      async create (_userId, params) {
        calls.streamsCreated.push(params);
        if (opts.alreadyExists && opts.alreadyExists.includes(params.id)) {
          const e = new Error('stream-already-exists');
          e.id = 'stream-already-exists';
          throw e;
        }
        if (opts.failStreamCreate && opts.failStreamCreate === params.id) {
          throw new Error('stream-create-fail');
        }
        return { id: params.id };
      },
    },
  };
}

const SELF = { username: 'requester', host: 'example.com' };

const ACCEPT_FROM_INBOX = {
  id: 'evt-accept-in',
  type: 'consent/accept-cmc',
  streamIds: [':_cmc:inbox'],
  content: {
    grantedAccess: { apiEndpoint: 'https://granted-tok@accepter.pryv.me/' },
    from: { username: 'alice', host: 'pryv.me' },
    originalEventId: 'orig-req-1',
  },
};

const ORIGINAL_REQUEST_EVENT = {
  id: 'orig-req-1',
  type: 'consent/request-cmc',
  streamIds: [':_cmc:apps:my-app:campaign-2026'],
  content: { request: {} },
};

const NEWEST_UNRELATED_EVENT = {
  id: 'newest-1',
  type: 'message/chat-cmc',
  streamIds: [':_cmc:apps:other-app:chats:bob--example-com'],
  content: { content: 'hi' },
};

describe('[CMCIA] cmc/handleIncomingAccept', () => {
  describe('[CMCIA-ID] the accept\'s `from` is verified against the granted endpoint', () => {
    const { CmcErrorIds } = require('../src/errorIds.ts');
    const { isRetryableReason } = require('../src/retryQueue.ts');
    const { setVerifierForTests } = require('../src/counterpartyIdentity.ts');
    const run = (verifyCounterparty, mall = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT })) => handleIncomingAccept({
      userId: 'u1', acceptEvent: ACCEPT_FROM_INBOX, selfIdentity: SELF, deps: { mall, ...(verifyCounterparty != null ? { verifyCounterparty } : {}) },
    }).then((r) => ({ r, mall }));
    const nothingMade = (mall) => assert.deepEqual([mall.calls.streamsCreated.length, mall.calls.accessesCreated.length, mall.calls.eventsCreated.length], [0, 0, 0]);

    it('[CIAV1] refused or unavailable: no stream, access or mirror; the verifier gets `from` and the granted endpoint', async () => {
      const seen = [];
      let { r, mall } = await run(async (p) => { seen.push(p); return { ok: false, reason: 'unverified', cause: 'endpoint-mismatch' }; });
      assert.equal(r.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED);
      assert.equal(isRetryableReason(r.reason, r.detail), false, 'permanent, not queued');
      assert.deepEqual(seen, [{ claimed: { username: 'alice', host: 'pryv.me' }, endpoint: 'https://granted-tok@accepter.pryv.me/' }]);
      nothingMade(mall);
      ({ r, mall } = await run(async () => ({ ok: false, reason: 'unavailable', cause: 'service-info-unreachable' })));
      assert.equal(r.reason, CmcErrorIds.COUNTERPARTY_VERIFICATION_UNAVAILABLE);
      assert.equal(isRetryableReason(r.reason, r.detail), true, 'the retry loop re-dispatches it');
      nothingMade(mall);
    });

    it('[CIAV3] the granted access must be the one minted for this account: refused (permanent) or unreadable (retried) before anything is made; the check gets this account, the accepter and the role', async () => {
      const seen = [];
      const runWith = (confirmGrant, mall = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT })) => handleIncomingAccept({
        userId: 'u1', acceptEvent: ACCEPT_FROM_INBOX, selfIdentity: SELF, deps: { mall, confirmGrant },
      }).then((r) => ({ r, mall }));
      let { r, mall } = await runWith(async (p) => { seen.push(p); return { ok: false, reason: 'mismatch', cause: 'not-for-this-account' }; });
      assert.equal(r.reason, CmcErrorIds.INCOMING_ACCEPT_GRANT_MISMATCH);
      assert.equal(r.detail.cause, 'not-for-this-account');
      assert.equal(isRetryableReason(r.reason, r.detail), false);
      assert.deepEqual(seen, [{ grantedApiEndpoint: 'https://granted-tok@accepter.pryv.me/', requester: SELF, accepter: { username: 'alice', host: 'pryv.me' }, role: 'counterparty', scopeStreamId: null }]);
      nothingMade(mall);
      ({ r, mall } = await runWith(async () => ({ ok: false, reason: 'unavailable', cause: 'http-503' })));
      assert.equal(r.reason, CmcErrorIds.INCOMING_ACCEPT_GRANT_UNREADABLE);
      assert.equal(isRetryableReason(r.reason, r.detail), true);
      nothingMade(mall);
      // An existing relationship of the same counterparty and scope is not touched.
      const existing = { id: 'rel-1', type: 'shared', clientData: { cmc: { role: 'counterparty', scopeStreamId: ':_cmc:apps:my-app:campaign-2026', counterparty: { username: 'alice', host: 'pryv.me', apiEndpoint: 'https://accepter.pryv.me/' } } }, peerEndpoints: { counterparty: 'https://old-tok@accepter.pryv.me/' } };
      const withRel = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT, existingAccesses: [existing] });
      ({ r } = await runWith(async () => ({ ok: false, reason: 'mismatch', cause: 'not-for-this-account' }), withRel));
      assert.equal(r.reason, CmcErrorIds.INCOMING_ACCEPT_GRANT_MISMATCH);
      assert.equal(withRel.calls.accessesUpdated, undefined, 'the existing pairing is untouched');
      // No confirmer wired: refused (fail closed).
      const { setGrantConfirmerForTests } = require('../src/counterpartyIdentity.ts');
      setGrantConfirmerForTests(null);
      try {
        ({ r, mall } = await runWith(undefined));
        assert.equal(r.reason, CmcErrorIds.INCOMING_ACCEPT_GRANT_MISMATCH);
        assert.equal(r.detail.cause, 'no-confirmer');
        nothingMade(mall);
      } finally {
        (await import('./_verifier.js')).configureTestVerifier();
      }
    });

    it('[CAPH7] from a host that is not allowed: refused before any lookup, nothing made; the granted endpoint is judged too', async () => {
      const { peerPolicyOf } = require('./_peerPolicy.cjs');
      const counted = async (list, content = ACCEPT_FROM_INBOX.content) => {
        const mall = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT });
        const seen = { verified: 0, confirmed: 0, fetched: 0 };
        const r = await handleIncomingAccept({
          userId: 'u1',
          acceptEvent: { ...ACCEPT_FROM_INBOX, content },
          selfIdentity: SELF,
          deps: {
            mall,
            peerPolicy: peerPolicyOf(list, SELF.host),
            verifyCounterparty: async ({ claimed }) => { seen.verified += 1; return { ok: true, identity: { username: claimed.username, host: claimed.host }, endpointIdentity: 'https://accepter.pryv.me', via: 'service-info' }; },
            confirmGrant: async () => { seen.confirmed += 1; return { ok: true }; },
            fetch: async () => { seen.fetched += 1; return { status: 201, ok: true, async json () { return {}; }, async text () { return '{}'; } }; },
          },
        });
        return { r, mall, seen };
      };
      for (const list of [[], ['other.example', 'accepter.pryv.me']]) {
        const { r, mall, seen } = await counted(list);
        assert.equal(r.reason, CmcErrorIds.PEER_HOST_NOT_ALLOWED, JSON.stringify(r));
        assert.deepEqual(r.detail, { host: 'pryv.me', stage: 'claimed-identity' });
        assert.equal(isRetryableReason(r.reason, r.detail), false);
        assert.deepEqual(seen, { verified: 0, confirmed: 0, fetched: 0 });
        nothingMade(mall);
      }
      const elsewhere = await counted(['pryv.me'], { ...ACCEPT_FROM_INBOX.content, grantedAccess: { apiEndpoint: 'https://granted-tok@evil.example/alice/' } });
      assert.equal(elsewhere.r.reason, CmcErrorIds.PEER_HOST_NOT_ALLOWED);
      assert.deepEqual(elsewhere.r.detail, { host: 'evil.example', stage: 'granted-endpoint' });
      assert.deepEqual(elsewhere.seen, { verified: 0, confirmed: 0, fetched: 0 });
      nothingMade(elsewhere.mall);
      const listed = await counted(['pryv.me']);
      assert.equal(listed.r.ok, true, JSON.stringify(listed.r));
      assert.deepEqual(listed.seen, { verified: 1, confirmed: 1, fetched: 1 }, 'the back-channel is delivered');
    });

    it('[CIAV4] createGrantConfirmer reads access-info with the granted token and compares role, counterparty and account', async () => {
      const { createGrantConfirmer } = require('../src/counterpartyIdentity.ts');
      const answer = (status, body) => async (url, init) => {
        assert.equal(url, 'https://accepter.pryv.me/access-info');
        assert.equal(init.headers.authorization, 'granted-tok');
        return { status, json: async () => body };
      };
      const grant = (cmc, username = 'alice') => ({ id: 'g', clientData: { cmc }, user: { username } });
      const params = { grantedApiEndpoint: 'https://granted-tok@accepter.pryv.me/', requester: { username: 'Requester', host: 'Example.com' }, accepter: { username: 'alice', host: 'pryv.me' }, role: 'counterparty' };
      const check = async (fetch, p = params) => await createGrantConfirmer({ fetch })(p);
      const ours = { role: 'counterparty', counterparty: { username: 'requester', host: 'example.com' } };
      assert.deepEqual(await check(answer(200, grant(ours))), { ok: true });
      assert.equal((await check(answer(200, grant({ ...ours, role: 'member' })))).cause, 'role');
      assert.deepEqual(await check(answer(200, grant({ role: 'member', counterparty: ours.counterparty })), { ...params, role: 'member' }), { ok: true });
      assert.equal((await check(answer(200, grant({ ...ours, counterparty: { username: 'mallory', host: 'example.com' } })))).cause, 'not-for-this-account');
      assert.equal((await check(answer(200, grant(ours, 'bob')))).cause, 'other-account');
      assert.equal((await check(answer(200, { id: 'g' }))).cause, 'role', 'not a consent grant');
      for (const status of [401, 403, 400]) assert.equal((await check(answer(status, {}))).cause, 'token-invalid');
      for (const status of [404, 500, 503, 408, 429]) assert.equal((await check(answer(status, {}))).reason, 'unavailable', String(status));
      // Exact identities, not slugs: colliding hosts and a port are other accounts.
      const on = (host, cp) => check(answer(200, grant({ role: 'counterparty', counterparty: cp })), { ...params, requester: { username: 'bob', host } });
      assert.equal((await on('ex-ample.com', { username: 'bob', host: 'ex.ample-com' })).cause, 'not-for-this-account');
      assert.equal((await on('clinic.example.com', { username: 'bob', host: 'clinic-example.com' })).cause, 'not-for-this-account');
      assert.equal((await on('example.com', { username: 'bob', host: 'example.com:8443' })).cause, 'not-for-this-account');
      assert.deepEqual(await on('Example.COM.', { username: 'BOB', host: 'example.com' }), { ok: true }, 'case and one trailing dot do not count');
      // The invite's scope against the grant's, when both are known.
      const scoped = (grantScope, inviteScope) => check(answer(200, grant({ ...ours, ...(grantScope != null ? { scopeStreamId: grantScope } : {}) })), { ...params, scopeStreamId: inviteScope });
      assert.equal((await scoped(':_cmc:apps:a:s1', ':_cmc:apps:a:s2')).cause, 'other-scope');
      assert.deepEqual(await scoped(':_cmc:apps:a:s1', ':_cmc:apps:a:s1'), { ok: true });
      assert.deepEqual(await scoped(null, ':_cmc:apps:a:s1'), { ok: true }, 'a grant of an earlier release names no scope');
      assert.deepEqual(await scoped(':_cmc:apps:a:s1', null), { ok: true }, 'no offer copy: no scope to compare');
      assert.equal((await check(async () => { throw new Error('ECONNRESET'); })).reason, 'unavailable');
      const refused = await check(async () => { throw Object.assign(new Error('refused'), { code: 'EPEERREFUSED', kind: 'address' }); });
      assert.deepEqual([refused.reason, refused.cause], ['mismatch', 'destination-refused']);
    });

    it('[CIAV2] without a verifier wired the accept is refused (fail closed)', async () => {
      setVerifierForTests(null);
      try {
        const { r, mall } = await run();
        assert.equal(r.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED);
        assert.equal(r.detail.cause, 'no-verifier');
        nothingMade(mall);
      } finally {
        (await import('./_verifier.js')).configureTestVerifier();
      }
    });
  });

  describe('[CMCIA-OK] happy path', () => {
    it('[IA01] mints a back-channel access + creates 4 anchor streams', async () => {
      const mall = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT });
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: ACCEPT_FROM_INBOX,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(r.ok, true);
      assert.equal(r.backChannelAccessId, 'acc-back-1');
      assert.equal(r.appCode, 'my-app');
      assert.deepEqual(r.counterparty, { username: 'alice', host: 'pryv.me' });
      assert.equal(r.anchorStreamIds.length, 4);
      const streamIds = r.anchorStreamIds;
      assert.ok(streamIds.includes(':_cmc:apps:my-app:campaign-2026:chats'));
      assert.ok(streamIds.includes(':_cmc:apps:my-app:campaign-2026:collectors'));
      assert.ok(streamIds.includes(':_cmc:apps:my-app:campaign-2026:chats:alice--pryv-me'));
      assert.ok(streamIds.includes(':_cmc:apps:my-app:campaign-2026:collectors:alice--pryv-me'));
      // Created access carries the right shape
      const acc = mall.calls.accessesCreated[0];
      assert.equal(acc.type, 'shared');
      assert.equal(acc.clientData.cmc.role, 'counterparty');
      assert.equal(acc.clientData.cmc.appCode, 'my-app');
      assert.deepEqual(acc.clientData.cmc.counterparty, {
        username: 'alice',
        host: 'pryv.me',
        // Which endpoint, without its token (the token is server-only).
        apiEndpoint: 'https://accepter.pryv.me/',
        // Peer mirrors the structure: their chats/collectors stream-ids
        // for OUR slug under the same scope.
        remoteChatStreamId: ':_cmc:apps:my-app:campaign-2026:chats:requester--example-com',
        remoteCollectorStreamId: ':_cmc:apps:my-app:campaign-2026:collectors:requester--example-com',
        // The endpoint the identity was verified on.
        verifiedEndpoint: 'https://accepter.pryv.me',
      });
      assert.deepEqual(acc.peerEndpoints, { counterparty: 'https://granted-tok@accepter.pryv.me/' });
      // Permissions
      const streamPerms = acc.permissions.map((p) => p.streamId);
      assert.ok(streamPerms.includes(':_cmc:inbox'));
      assert.ok(streamPerms.includes(':_cmc:apps:my-app:campaign-2026:chats:alice--pryv-me'));
      assert.ok(streamPerms.includes(':_cmc:apps:my-app:campaign-2026:collectors:alice--pryv-me'));
    });

    it('[IA02] is idempotent under stream-already-exists', async () => {
      const mall = fakeMall({
        requestEvent: ORIGINAL_REQUEST_EVENT,
        alreadyExists: [
          ':_cmc:apps:my-app:campaign-2026:chats',
          ':_cmc:apps:my-app:campaign-2026:collectors',
        ],
      });
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: ACCEPT_FROM_INBOX,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(r.ok, true);
      assert.equal(r.anchorStreamIds.length, 4);
    });

    it('[IA02M] mirrors the accept onto :_cmc:inbox with backChannelAccessId + inviteEventId + time when arriving from non-inbox stream', async () => {
      // When the accept lands on the per-capability responses stream
      // (`:_cmc:_internal:responses:<capId>` — the path that
      // `deliverAcceptViaCapability` POSTs to from the accepter side),
      // handleIncomingAccept mirrors it onto :_cmc:inbox so the
      // doctor's app sees the accept via the standard inbox
      // subscription. The mirror MUST include:
      //   (a) `backChannelAccessId` — only the requester's plugin
      //       knows this value (it just minted the access). Without
      //       it the doctor's app has no handle to call
      //       `cmc.revokeRelationship({accessId, scopeStreamId})` or
      //       `requestScopeUpdate` later on.
      //   (b) `inviteEventId` — the original `consent/request-cmc`
      //       trigger event id, read from the capability access's
      //       `clientData.cmc.requestEventId`. Without it the
      //       convenience revoke path
      //       `cmc.revokeRelationship({inviteEventId})` can't find
      //       the inbox accept event.
      //   (c) `time` — `mall.events.create` does NOT default time the
      //       way the api-server's events.create method does. An
      //       event with `time: undefined` disappears from
      //       time-ordered queries — including the `sinceTime`
      //       filter `cmc.waitForAccept` uses to find recent accepts.
      const mall = fakeMall({
        requestEvent: ORIGINAL_REQUEST_EVENT,
        // Capability access carries `requestEventId` — the original
        // invite trigger id the requester wrote at createInvite time.
        capabilityAccess: {
          id: 'cap-access-1',
          clientData: {
            cmc: {
              kind: 'capability',
              capabilityId: 'cap-xyz',
              requestEventId: 'orig-invite-trigger-1',
              capability: { mode: 'single-use', state: 'open' },
            },
          },
        },
      });
      const acceptFromResponses = {
        ...ACCEPT_FROM_INBOX,
        streamIds: [':_cmc:_internal:responses:cap-xyz'],
        content: {
          ...ACCEPT_FROM_INBOX.content,
          capabilityId: 'cap-xyz',
        },
      };
      const beforeS = Math.floor(Date.now() / 1000) - 1;
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: acceptFromResponses,
        selfIdentity: SELF,
        deps: { mall },
      });
      const afterS = Math.ceil(Date.now() / 1000) + 1;
      assert.equal(r.ok, true);
      assert.equal(mall.calls.eventsCreated.length, 1);
      const mirror = mall.calls.eventsCreated[0];
      assert.deepEqual(mirror.streamIds, [':_cmc:inbox']);
      assert.equal(mirror.type, 'consent/accept-cmc');
      assert.equal(mirror.content.backChannelAccessId, 'acc-back-1');
      // inviteEventId stamped from capability access clientData
      assert.equal(mirror.content.inviteEventId, 'orig-invite-trigger-1');
      // Original content carried through (grantedAccess, from, …)
      assert.deepEqual(mirror.content.from, { username: 'alice', host: 'pryv.me' });
      assert.equal(mirror.content.grantedAccess.apiEndpoint, 'https://granted-tok@accepter.pryv.me/');
      // time is stamped (unix seconds, within a generous window)
      assert.equal(typeof mirror.time, 'number');
      assert.ok(mirror.time >= beforeS && mirror.time <= afterS,
        'mirror.time outside expected window: ' + mirror.time);
    });

    it('[IA02F] back-channel access carries the resolved `features` (requester-side gating)', async () => {
      // Features gating works symmetrically on both sides
      // of the relationship. The accepter's data-grant already
      // carries features via buildDataGrantPayload. The requester's
      // back-channel access (minted here) carries the value resolved
      // against its own offer copy (here: an offer without features, so
      // the delivered narrowing stands) so handleChat / handleSystem on
      // the requester side can enforce the contract too.
      const mall = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT });
      const acceptWithFeatures = {
        ...ACCEPT_FROM_INBOX,
        content: {
          ...ACCEPT_FROM_INBOX.content,
          features: { chat: true, systemMessaging: false },
        },
      };
      await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: acceptWithFeatures,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(mall.calls.accessesCreated.length, 1);
      const access = mall.calls.accessesCreated[0];
      assert.deepEqual(access.clientData.cmc.features, { chat: true, systemMessaging: false, reach: false });
    });

    it('[IA02P] mirror omits inviteEventId when capability access is not findable (degraded but non-fatal)', async () => {
      // Defensive: if the capability access has been gc'd / can't be
      // looked up, the mirror still writes with the other handles
      // (backChannelAccessId, from, time) but `inviteEventId` is
      // omitted. The {accessId, scopeStreamId} power-user revoke path
      // still works; only the {inviteEventId} convenience path is
      // unavailable for this orphan relationship.
      const mall = fakeMall({
        requestEvent: ORIGINAL_REQUEST_EVENT,
        // No capabilityAccess opt → accesses.get returns []
      });
      const acceptFromResponses = {
        ...ACCEPT_FROM_INBOX,
        streamIds: [':_cmc:_internal:responses:cap-xyz'],
        content: { ...ACCEPT_FROM_INBOX.content, capabilityId: 'cap-xyz' },
      };
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: acceptFromResponses,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(r.ok, true);
      assert.equal(mall.calls.eventsCreated.length, 1);
      const mirror = mall.calls.eventsCreated[0];
      assert.equal(mirror.content.backChannelAccessId, 'acc-back-1');
      assert.equal(mirror.content.inviteEventId, undefined,
        'inviteEventId must be omitted when capability access not findable');
    });

    it('[IA02N] does NOT write the mirror when accept already arrives on :_cmc:inbox (e.g. handed off by the inbox write-hook)', async () => {
      const mall = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT });
      await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: ACCEPT_FROM_INBOX,
        selfIdentity: SELF,
        deps: { mall },
      });
      // The relationship record only: no mirror.
      assert.deepEqual(mall.calls.eventsCreated.map((e) => e.type), ['consent/relationship-cmc']);
    });

    it('[IA03] falls back to a synthetic scope when request lookup fails', async () => {
      const mall = fakeMall({ requestEvent: null }); // can't find request
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: ACCEPT_FROM_INBOX,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(r.ok, true);
      assert.equal(r.appCode, 'unknown');
    });
  });

  describe('[CMCIA-FAIL] failure paths', () => {
    it('[IA04] rejects wrong trigger type', async () => {
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: { type: 'message/chat-cmc', content: {}, streamIds: [':_cmc:inbox'] },
        selfIdentity: SELF,
        deps: { mall: fakeMall() },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-incoming-accept-wrong-type');
    });

    it('[IA05] rejects when grantedAccess.apiEndpoint is missing', async () => {
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: { ...ACCEPT_FROM_INBOX, content: { ...ACCEPT_FROM_INBOX.content, grantedAccess: {} } },
        selfIdentity: SELF,
        deps: { mall: fakeMall() },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-incoming-accept-no-granted-apiendpoint');
    });

    it('[IA06] rejects when content.from is missing (would-be-unforgeable identity)', async () => {
      const noFrom = {
        ...ACCEPT_FROM_INBOX,
        content: { grantedAccess: { apiEndpoint: 'https://x@host/' } },
      };
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: noFrom,
        selfIdentity: SELF,
        deps: { mall: fakeMall() },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-incoming-accept-from-missing');
    });

    it('[IA07] surfaces back-channel-create failure', async () => {
      const mall = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT, failAccessCreate: true });
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: ACCEPT_FROM_INBOX,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(r.ok, false);
      // The documented id (errorIds.ts, IMPLEMENTERS-GUIDE.md, @pryv/cmc).
      assert.equal(r.reason, 'cmc-back-channel-create-failed');
    });

    it('[IA08] surfaces anchor-stream-create failure (non-already-exists)', async () => {
      const mall = fakeMall({
        requestEvent: ORIGINAL_REQUEST_EVENT,
        failStreamCreate: ':_cmc:apps:my-app:campaign-2026:chats',
      });
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: ACCEPT_FROM_INBOX,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-incoming-accept-anchor-stream-create-failed');
    });
  });

  describe('[CMCIA-RS] resolveRequestScope', () => {
    it('[IA09] returns appCode + scopeStreamId from the request event', async () => {
      const mall = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT });
      const r = await resolveRequestScope({
        userId: 'u1',
        acceptEvent: ACCEPT_FROM_INBOX,
        mall,
      });
      assert.equal(r.appCode, 'my-app');
      assert.equal(r.scopeStreamId, ':_cmc:apps:my-app:campaign-2026');
    });

    it('[IA09B] resolves the scope from a capability offer (which sits on an internal stream)', async () => {
      const offer = {
        id: 'orig-req-1',
        type: 'consent/request-cmc',
        streamIds: [':_cmc:_internal:offer:cap-1'],
        content: { originStreamId: ':_cmc:apps:my-app:campaign-2026', requesterMeta: { appId: 'my-app' } },
      };
      const mall = fakeMall({ requestEvent: offer });
      const r = await resolveRequestScope({ userId: 'u1', acceptEvent: ACCEPT_FROM_INBOX, mall });
      assert.equal(r.appCode, 'my-app');
      assert.equal(r.scopeStreamId, ':_cmc:apps:my-app:campaign-2026');
    });

    it('[IA10] returns nulls when the request event is not findable', async () => {
      const mall = fakeMall({ requestEvent: null });
      const r = await resolveRequestScope({
        userId: 'u1',
        acceptEvent: ACCEPT_FROM_INBOX,
        mall,
      });
      assert.equal(r.appCode, null);
      assert.equal(r.scopeStreamId, null);
    });
  });

  describe('[CMCIA-CORR] correlation ids stamped on the back-channel access', () => {
    // A revoke forwarded from this side names OUR access id, which the peer
    // has never seen. These stamps are what let the forwarded revoke also
    // carry ids the peer can match against the invite it already holds.
    const CAP_ACCESS = {
      id: 'cap-access-1',
      clientData: {
        cmc: {
          kind: 'capability',
          capabilityId: 'cap-xyz',
          requestEventId: 'orig-invite-trigger-1',
          capability: { mode: 'open-link', state: 'open' },
        },
      },
    };
    const ACCEPT_WITH_CAP = {
      ...ACCEPT_FROM_INBOX,
      streamIds: [':_cmc:_internal:responses:cap-xyz'],
      content: { ...ACCEPT_FROM_INBOX.content, capabilityId: 'cap-xyz' },
    };
    // This side's copy of the offer, on the capability's offer stream (the only
    // place an accept on a responses stream is resolved from).
    const OFFER_COPY_CAP = {
      ...ORIGINAL_REQUEST_EVENT,
      streamIds: [':_cmc:_internal:offer:cap-xyz'],
      content: { ...ORIGINAL_REQUEST_EVENT.content, originStreamId: ':_cmc:apps:my-app:campaign-2026' },
    };

    it('[IA11] a new back-channel access carries offerEventId + inviteEventId', async () => {
      const mall = fakeMall({
        requestEvent: OFFER_COPY_CAP,
        capabilityAccess: CAP_ACCESS,
      });
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: ACCEPT_WITH_CAP,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(r.ok, true);
      const cmc = mall.calls.accessesCreated[0].clientData.cmc;
      // The offer copy this accept answers, as the accepter sent it.
      assert.equal(cmc.offerEventId, 'orig-req-1');
      // The invite the relationship descends from, read from the capability.
      assert.equal(cmc.inviteEventId, 'orig-invite-trigger-1');
    });

    it('[IA13] heal-in-place refreshes the stamps on a relationship minted without them', async () => {
      // A re-accept heals the existing access rather than minting a second one.
      // It must rewrite these stamps, or a legacy relationship would never
      // acquire them and its forwarded revokes would stay unmatchable.
      const legacy = {
        id: 'acc-legacy',
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            // The peer identity the selector keys on (and the endpoint it was
            // made with); no offerEventId / inviteEventId / capabilityId, as a
            // pre-stamp relationship.
            counterparty: { username: 'alice', host: 'pryv.me', apiEndpoint: 'https://old@accepter.pryv.me/' },
          },
        },
        permissions: [{ streamId: ':_cmc:apps:my-app:campaign-2026:chats:alice--pryv-me', level: 'contribute' }],
      };
      const mall = fakeMall({
        requestEvent: OFFER_COPY_CAP,
        capabilityAccess: CAP_ACCESS,
      });
      const updated = [];
      const baseGet = mall.accesses.get;
      mall.accesses.get = async (u, p) => [legacy, ...(await baseGet(u, p))];
      mall.accesses.update = async (_userId, params) => {
        updated.push(params);
        return { ...legacy, ...params.update };
      };
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: ACCEPT_WITH_CAP,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(r.ok, true);
      assert.equal(mall.calls.accessesCreated.length, 0,
        'the existing access must be healed, not duplicated');
      // The capability state-flip also updates, so pick the heal by its target.
      const heal = updated.find((u) => u.id === 'acc-legacy');
      assert.ok(heal != null, 'the legacy access must be the one healed');
      const cmc = heal.update.clientData.cmc;
      assert.equal(cmc.offerEventId, 'orig-req-1');
      assert.equal(cmc.inviteEventId, 'orig-invite-trigger-1');
    });

    it('[IA12] both ids are null rather than absent when nothing resolves them', async () => {
      // No capability on the accept and no originalEventId: the relationship
      // simply has no invite-level ids to carry. They must still be written,
      // so the heal-in-place path can overwrite a stale value later.
      const mall = fakeMall({ requestEvent: ORIGINAL_REQUEST_EVENT });
      const bare = {
        ...ACCEPT_FROM_INBOX,
        content: {
          grantedAccess: ACCEPT_FROM_INBOX.content.grantedAccess,
          from: ACCEPT_FROM_INBOX.content.from,
          requesterOriginStreamId: ':_cmc:apps:my-app:campaign-2026',
        },
      };
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: bare,
        selfIdentity: SELF,
        deps: { mall },
      });
      assert.equal(r.ok, true);
      const cmc = mall.calls.accessesCreated[0].clientData.cmc;
      assert.equal(cmc.offerEventId, null);
      assert.equal(cmc.inviteEventId, null);
    });
  });
  describe('[CMCIA-INV] the invite trigger records the outcome', () => {
    // A requester-side mall where the capability access and the invite trigger
    // both exist, with the calls needed to observe reads and writes.
    function inviteMall (mode) {
      const capability = {
        id: 'cap-acc-1',
        clientData: {
          cmc: {
            kind: 'capability',
            capabilityId: 'cap-xyz',
            requestEventId: 'invite-1',
            capability: { mode, state: 'open', stateChangedAt: 1 },
          },
        },
      };
      const minted = structuredClone(capability);
      const invite = { id: 'invite-1', type: 'consent/request-cmc', content: { status: 'delivered', ...(mode === 'open-link' ? { capability: { mode } } : {}) } };
      const calls = { getOne: [], gets: 0, accessesUpdated: [], eventsUpdated: [], notified: [] };
      const mall = {
        calls,
        capability,
        minted,
        invite,
        accesses: {
          async create (_userId, params) { return { id: 'acc-back-1', apiEndpoint: 'https://back-tok@requester.example.com/', ...params }; },
          async get () { calls.gets++; return [capability]; },
          async getOne (_userId, { id }) { calls.getOne.push(id); return id === capability.id ? capability : null; },
          async update (_userId, params) { calls.accessesUpdated.push(params.id); if (params.id === capability.id) Object.assign(capability, params.update); },
        },
        events: {
          async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); },
          async getOne (_userId, id) { return id === invite.id ? invite : null; },
          async create (_userId, params) { return { id: 'mirror-1', ...params }; },
          async update (_userId, event) {
            calls.eventsUpdated.push(event.id);
            if (event.id === invite.id) Object.assign(invite, event);
            return event;
          },
        },
        streams: { async create (_userId, params) { return { id: params.id }; } },
      };
      return mall;
    }
    const acceptThroughCapability = {
      ...ACCEPT_FROM_INBOX,
      streamIds: [':_cmc:_internal:responses:cap-xyz'],
      createdBy: 'cap-acc-1 caller-1',
      content: { ...ACCEPT_FROM_INBOX.content, capabilityId: 'cap-xyz' },
    };

    it('[IA14] a single-use accept marks the invite accepted and notifies', async () => {
      const mall = inviteMall('single-use');
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: acceptThroughCapability,
        selfIdentity: SELF,
        deps: { mall, notifyEventChanged: (u, e) => mall.calls.notified.push(e.id) },
      });
      assert.equal(r.ok, true);
      assert.equal(mall.invite.content.status, 'accepted');
      assert.deepEqual(mall.invite.content.acceptedBy, { username: 'alice', host: 'pryv.me' });
      assert.equal(typeof mall.invite.content.acceptedAt, 'number');
      assert.equal(mall.invite.content.backChannelAccessId, 'acc-back-1');
      // The invite stamp, then the inbox copy.
      assert.deepEqual(mall.calls.notified, ['invite-1', 'mirror-1']);
      assert.equal(mall.capability.clientData.cmc.capability.state, 'consumed');
    });

    it('[HIAN1] the inbox copy the core writes is notified once, by the id it was stored under; a copy that could not be written is not', async () => {
      const mall = inviteMall('open-link');
      const notified = [];
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: acceptThroughCapability,
        selfIdentity: SELF,
        deps: { mall, notifyEventChanged: (u, e) => notified.push([u, e.id]) },
      });
      assert.equal(r.ok, true);
      assert.deepEqual(notified, [['u1', 'mirror-1']]);

      const failing = inviteMall('open-link');
      failing.events.create = async () => { throw new Error('mirror-fail'); };
      const notifiedOnFailure = [];
      const r2 = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: acceptThroughCapability,
        selfIdentity: SELF,
        deps: { mall: failing, notifyEventChanged: (u, e) => notifiedOnFailure.push(e.id) },
      });
      assert.equal(r2.ok, true, 'the copy is best-effort');
      assert.deepEqual(notifiedOnFailure, []);
    });

    it('[IA14B] a single-use link is consumed before the invite reads accepted, so an answer sent on seeing accepted meets a consumed link', async () => {
      const mall = inviteMall('single-use');
      const stateWhenNotified = [];
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: acceptThroughCapability,
        selfIdentity: SELF,
        deps: {
          mall,
          notifyEventChanged: (u, e) => {
            if (e.id === 'invite-1') stateWhenNotified.push([mall.invite.content.status, mall.capability.clientData.cmc.capability.state]);
          },
        },
      });
      assert.equal(r.ok, true);
      assert.deepEqual(stateWhenNotified, [['accepted', 'consumed']]);
    });

    it('[IA15] an open-link accept writes neither the invite nor the capability access', async () => {
      const mall = inviteMall('open-link');
      const r = await handleIncomingAccept({
        userId: 'u1', acceptEvent: acceptThroughCapability, selfIdentity: SELF, deps: { mall },
      });
      assert.equal(r.ok, true);
      assert.deepEqual(mall.calls.eventsUpdated, []);
      assert.equal(mall.calls.accessesUpdated.includes('cap-acc-1'), false);
      assert.deepEqual(mall.capability, mall.minted);
    });

    it('[IA16] the capability access is read by id from createdBy, never by a scan: once for the enrichment, once again from storage right before the mint', async () => {
      const mall = inviteMall('open-link');
      await handleIncomingAccept({
        userId: 'u1', acceptEvent: acceptThroughCapability, selfIdentity: SELF, deps: { mall },
      });
      assert.deepEqual(mall.calls.getOne, ['cap-acc-1', 'cap-acc-1']);
    });

    it('[IA24] a capability access deleted between the first read and the re-read refuses the accept: nothing is minted', async () => {
      const mall = inviteMall('open-link');
      const created = [];
      mall.accesses.create = async (_userId, params) => { created.push(params); return { id: 'acc-back-1', ...params }; };
      // Deleted after the first read: neither the by-id read nor the scan
      // sees it any more, as with a real storage deletion.
      const baseGetOne = mall.accesses.getOne;
      mall.accesses.getOne = async (userId, params) => {
        if (mall.calls.getOne.length === 0) return baseGetOne(userId, params);
        mall.calls.getOne.push(params.id);
        return null;
      };
      mall.accesses.get = async () => { mall.calls.gets++; return mall.calls.getOne.length === 0 ? [mall.capability] : []; };
      const r = await handleIncomingAccept({
        userId: 'u1', acceptEvent: acceptThroughCapability, selfIdentity: SELF, deps: { mall },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-capability-invalidated');
      assert.deepEqual(mall.calls.getOne, ['cap-acc-1', 'cap-acc-1']);
      assert.deepEqual(created, []);
    });

    it('[IA25] a re-read that fails on storage is logged and the accept goes on with the write hook\'s check', async () => {
      const mall = inviteMall('open-link');
      const baseGetOne = mall.accesses.getOne;
      mall.accesses.getOne = async (userId, params) => {
        if (mall.calls.getOne.length === 0) return baseGetOne(userId, params);
        mall.calls.getOne.push(params.id);
        throw new Error('storage down');
      };
      const warns = [];
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: acceptThroughCapability,
        selfIdentity: SELF,
        deps: { mall, logger: { warn: (m) => warns.push(m), debug: () => {} } },
      });
      assert.equal(r.ok, true);
      assert.deepEqual(mall.calls.getOne, ['cap-acc-1', 'cap-acc-1']);
      assert.ok(warns.some((m) => String(m).includes('re-read before the mint failed')), JSON.stringify(warns));
    });

    it('[IA26] an accept leaving capabilityId out still takes its capability from the responses stream: link consumed, invite stamped, the peer\'s inviteEventId replaced on the mirror', async () => {
      const mall = inviteMall('single-use');
      const mirrors = [];
      mall.events.create = async (_userId, params) => { mirrors.push(params); return { id: 'mirror-1', ...params }; };
      const forged = structuredClone(acceptThroughCapability);
      delete forged.content.capabilityId;
      forged.content.inviteEventId = 'invite-B';
      const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: forged, selfIdentity: SELF, deps: { mall } });
      assert.equal(r.ok, true);
      assert.equal(mall.capability.clientData.cmc.capability.state, 'consumed');
      assert.equal(mall.invite.content.status, 'accepted');
      assert.equal(mirrors.length, 1);
      assert.equal(mirrors[0].content.inviteEventId, 'invite-1');
    });

    it('[IA27] an accept whose capabilityId names another capability than its responses stream is refused: nothing is minted', async () => {
      const mall = inviteMall('single-use');
      const created = [];
      const mirrors = [];
      mall.accesses.create = async (_userId, params) => { created.push(params); return { id: 'acc-back-1', ...params }; };
      mall.events.create = async (_userId, params) => { mirrors.push(params); return { id: 'mirror-1', ...params }; };
      const forged = structuredClone(acceptThroughCapability);
      forged.content.capabilityId = 'cap-other';
      const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: forged, selfIdentity: SELF, deps: { mall } });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-incoming-accept-capability-mismatch');
      assert.deepEqual(created, []);
      assert.deepEqual(mirrors, []);
      assert.equal(mall.capability.clientData.cmc.capability.state, 'open');
      assert.equal(mall.invite.content.status, 'delivered');
    });

    it('[IA28] off a responses stream the content capabilityId is ignored and a peer-supplied inviteEventId never reaches the mirror', async () => {
      const mall = inviteMall('single-use');
      const mirrors = [];
      mall.events.create = async (_userId, params) => { mirrors.push(params); return { id: 'mirror-1', ...params }; };
      const offStream = structuredClone(acceptThroughCapability);
      offStream.streamIds = [':_cmc:apps:my-app'];
      offStream.content.inviteEventId = 'invite-B';
      const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: offStream, selfIdentity: SELF, deps: { mall } });
      assert.equal(r.ok, true);
      assert.deepEqual(mall.calls.getOne, []);
      assert.equal(mall.capability.clientData.cmc.capability.state, 'open');
      assert.equal(mirrors.length, 1);
      assert.equal('inviteEventId' in mirrors[0].content, false);
    });

    it('[IA17] a failing invite write is logged and the accept still succeeds', async () => {
      const mall = inviteMall('single-use');
      mall.events.update = async () => { throw new Error('storage down'); };
      const warns = [];
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: acceptThroughCapability,
        selfIdentity: SELF,
        deps: { mall, logger: { warn: (m) => warns.push(m), debug: () => {} } },
      });
      assert.equal(r.ok, true);
      assert.ok(warns.some((m) => String(m).includes('could not stamp the invite')), JSON.stringify(warns));
    });
  });

  describe('[CMCIA-FEAT] features resolved against this side\'s own offer copy', () => {
    const SCOPE = ':_cmc:apps:my-app:campaign-2026';
    // where the copy lives: the capability's offer stream, scope stamped at mint
    function offerCopy (features) {
      return {
        id: 'orig-req-1',
        type: 'consent/request-cmc',
        streamIds: [':_cmc:_internal:offer:cap-xyz'],
        content: { originStreamId: SCOPE, request: { features } },
      };
    }
    async function incoming ({
      requestEvent, features, originalEventId = 'orig-req-1', storedEvents, logger, existingAccesses,
      streamIds = [':_cmc:_internal:responses:cap-xyz'], extraContent = {},
    }) {
      const mall = fakeMall({ requestEvent, storedEvents, existingAccesses });
      const posted = [];
      const fetch = async (url, init) => {
        posted.push(JSON.parse(init.body));
        return { status: 201, ok: true, async json () { return {}; }, async text () { return '{}'; } };
      };
      const content = { ...ACCEPT_FROM_INBOX.content, originalEventId, features, ...extraContent };
      if (originalEventId == null) delete content.originalEventId;
      const r = await handleIncomingAccept({
        userId: 'u1',
        acceptEvent: { ...ACCEPT_FROM_INBOX, streamIds, content },
        selfIdentity: SELF,
        deps: { mall, fetch, logger: logger ?? { debug: () => {}, warn: () => {} } },
      });
      return { r, mall, posted };
    }
    const chatPermissions = (acc) => acc.permissions.filter((p) => /:chats/.test(p.streamId));

    it('[IA18] an offer copy without chat wins over a delivered chat:true: no chat leaf, no chat permission, resolved value everywhere', async () => {
      const { r, mall, posted } = await incoming({ requestEvent: offerCopy({ chat: false }), features: { chat: true, systemMessaging: true } });
      assert.equal(r.ok, true);
      const created = mall.calls.streamsCreated.map((s) => s.id);
      assert.ok(created.includes(SCOPE + ':chats'), 'the chats parent is kept');
      assert.ok(!created.includes(SCOPE + ':chats:alice--pryv-me'), 'no chat leaf');
      assert.ok(created.includes(SCOPE + ':collectors:alice--pryv-me'));
      const acc = mall.calls.accessesCreated[0];
      assert.deepEqual(chatPermissions(acc), []);
      assert.ok(acc.permissions.some((p) => p.streamId === SCOPE + ':collectors:alice--pryv-me'));
      const expected = { chat: false, systemMessaging: true, reach: false };
      assert.deepEqual(acc.clientData.cmc.features, expected);
      assert.equal(acc.clientData.cmc.counterparty.remoteChatStreamId, null);
      const mirror = mall.calls.eventsCreated.find((e) => e.type === 'consent/accept-cmc');
      assert.deepEqual(mirror.content.features, expected);
      const backChannel = posted.find((b) => b.type === 'consent/back-channel-cmc');
      assert.ok(!('remoteChatStreamId' in backChannel.content), 'no chat stream named to the peer');
      assert.equal(backChannel.content.remoteCollectorStreamId, SCOPE + ':collectors:alice--pryv-me');
    });

    it('[IA19] a delivered null resolves from the offer copy alone', async () => {
      const { r, mall } = await incoming({ requestEvent: offerCopy({ chat: false }), features: null });
      assert.equal(r.ok, true);
      const acc = mall.calls.accessesCreated[0];
      assert.deepEqual(acc.clientData.cmc.features, { chat: false, systemMessaging: true, reach: false });
      assert.deepEqual(chatPermissions(acc), []);
    });

    it('[IA20] an unreadable offer copy falls back to the delivered value, which can still narrow, with a warning', async () => {
      const warns = [];
      const { r, mall } = await incoming({
        requestEvent: undefined,
        originalEventId: null,
        features: { chat: false },
        logger: { debug: () => {}, warn: (m) => warns.push(m) },
      });
      assert.equal(r.ok, true);
      const acc = mall.calls.accessesCreated[0];
      assert.deepEqual(acc.clientData.cmc.features, { chat: false, systemMessaging: true, reach: false });
      assert.deepEqual(chatPermissions(acc), []);
      assert.ok(!mall.calls.streamsCreated.some((s) => /:chats:/.test(s.id)));
      assert.ok(warns.some((m) => String(m).includes('offer copy not found')), JSON.stringify(warns));
    });

    it('[IA21] the offer copy is found by the responses stream first, whatever id the accept names', async () => {
      // the copy in the capability's offer stream turns chat off
      const streamCopy = {
        id: 'offer-copy-cap-xyz',
        type: 'consent/request-cmc',
        streamIds: [':_cmc:_internal:offer:cap-xyz'],
        content: { originStreamId: SCOPE, request: { features: { chat: false } } },
      };
      // a bogus id, then an id naming another request (on its app stream) that allows chat
      const otherRequest = { ...ORIGINAL_REQUEST_EVENT, content: { request: { features: { chat: true } } } };
      for (const [originalEventId, requestEvent] of [['bogus-id', undefined], ['orig-req-1', otherRequest]]) {
        const { r, mall, posted } = await incoming({
          requestEvent, storedEvents: [streamCopy], originalEventId, features: { chat: true, systemMessaging: true },
        });
        assert.equal(r.ok, true, originalEventId);
        const acc = mall.calls.accessesCreated[0];
        assert.deepEqual(acc.clientData.cmc.features, { chat: false, systemMessaging: true, reach: false }, originalEventId);
        assert.deepEqual(chatPermissions(acc), [], originalEventId);
        assert.ok(!mall.calls.streamsCreated.some((s) => /:chats:/.test(s.id)), originalEventId);
        const backChannel = posted.find((b) => b.type === 'consent/back-channel-cmc');
        assert.ok(!('remoteChatStreamId' in backChannel.content), originalEventId);
      }
    });

    it('[IA29] on a responses stream the offer copy decides the scope: an accept naming another scope of this account anchors nothing there', async () => {
      const OTHER = ':_cmc:apps:other-app:study-9';
      const { r, mall } = await incoming({
        requestEvent: offerCopy({ chat: true }),
        features: { chat: true, systemMessaging: true },
        extraContent: { requesterOriginStreamId: OTHER, requesterAppCode: 'other-app' },
      });
      assert.equal(r.ok, true);
      assert.equal(r.appCode, 'my-app');
      const acc = mall.calls.accessesCreated[0];
      assert.equal(acc.clientData.cmc.scopeStreamId, SCOPE);
      assert.ok(acc.permissions.every((p) => !p.streamId.startsWith(':_cmc:apps:other-app')), JSON.stringify(acc.permissions));
      assert.ok(mall.calls.streamsCreated.every((s) => !s.id.startsWith(':_cmc:apps:other-app')),
        JSON.stringify(mall.calls.streamsCreated.map((s) => s.id)));
    });

    it('[ZRVS3] an offer copy without an origin stream: an accept naming a scope cannot move the relationship there, it anchors under unknown', async () => {
      const OTHER = ':_cmc:apps:other-app:study-9';
      const copy = { ...offerCopy({ chat: true }), content: { request: { features: { chat: true } }, requesterMeta: { appId: 'other-app' } } };
      for (const extraContent of [{ requesterOriginStreamId: OTHER, requesterAppCode: 'other-app' }, { requesterAppCode: 'other-app' }]) {
        const { r, mall } = await incoming({ requestEvent: copy, features: { chat: true, systemMessaging: true }, extraContent });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.appCode, 'unknown', JSON.stringify(extraContent));
        const acc = mall.calls.accessesCreated[0];
        assert.equal(acc.clientData.cmc.scopeStreamId, ':_cmc:apps:unknown');
        assert.ok(acc.permissions.every((p) => !p.streamId.startsWith(':_cmc:apps:other-app')), JSON.stringify(acc.permissions));
        assert.ok(mall.calls.streamsCreated.every((s) => !s.id.startsWith(':_cmc:apps:other-app')),
          JSON.stringify(mall.calls.streamsCreated.map((s) => s.id)));
      }
    });

    it('[IA22] an accept posted on the inbox can only narrow the relationship this side holds, never widen it', async () => {
      const existing = (features) => [{
        id: 'acc-existing',
        apiEndpoint: 'https://existing-tok@requester.example.com/',
        permissions: [{ streamId: SCOPE + ':collectors:alice--pryv-me', level: 'contribute' }],
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            scopeStreamId: SCOPE,
            features,
            // the accepter's account (ACCEPT_FROM_INBOX), an older token
            counterparty: { username: 'alice', host: 'pryv.me', apiEndpoint: 'https://old@accepter.pryv.me/' },
          },
        },
      }];
      const inbox = (existingFeatures, delivered) => incoming({
        requestEvent: undefined,
        originalEventId: null,
        streamIds: [':_cmc:inbox'],
        extraContent: { requesterOriginStreamId: SCOPE },
        existingAccesses: existing(existingFeatures),
        features: delivered,
      });
      for (const [existingFeatures, delivered, expected] of [
        [{ chat: false, systemMessaging: true }, { chat: true, systemMessaging: true }, { chat: false, systemMessaging: true, reach: false }],
        [{ chat: true, systemMessaging: true }, { chat: false }, { chat: false, systemMessaging: true, reach: false }],
        [null, { chat: true, systemMessaging: true }, { chat: true, systemMessaging: true, reach: false }],
      ]) {
        const label = JSON.stringify([existingFeatures, delivered]);
        const { r, mall, posted } = await inbox(existingFeatures, delivered);
        assert.equal(r.ok, true, label);
        assert.equal(mall.calls.accessesCreated.length, 0, label + ': healed in place');
        const update = mall.calls.accessesUpdated[0];
        assert.equal(update.id, 'acc-existing', label);
        assert.deepEqual(update.update.clientData.cmc.features, expected, label);
        assert.equal(chatPermissions(update.update).length, expected.chat ? 1 : 0, label);
        assert.equal(mall.calls.streamsCreated.some((s) => /:chats:/.test(s.id)), expected.chat, label);
        const backChannel = posted.find((b) => b.type === 'consent/back-channel-cmc');
        assert.equal('remoteChatStreamId' in backChannel.content, expected.chat, label);
      }
    });

    it('[IA23] a relationship recorded without features takes its ceiling from its invite, this side\'s own request', async () => {
      const invite = { id: 'invite-legacy', type: 'consent/request-cmc', streamIds: [SCOPE], content: { request: { features: { chat: false } } } };
      const { r, mall } = await incoming({
        requestEvent: invite,
        originalEventId: null,
        streamIds: [':_cmc:inbox'],
        extraContent: { requesterOriginStreamId: SCOPE },
        existingAccesses: [{
          id: 'acc-legacy',
          apiEndpoint: 'https://legacy-tok@requester.example.com/',
          permissions: [{ streamId: SCOPE + ':collectors:alice--pryv-me', level: 'contribute' }],
          clientData: {
            cmc: {
              role: 'counterparty',
              appCode: 'my-app',
              scopeStreamId: SCOPE,
              inviteEventId: 'invite-legacy',
              counterparty: { username: 'alice', host: 'pryv.me', apiEndpoint: 'https://old@accepter.pryv.me/' },
            },
          },
        }],
        features: { chat: true, systemMessaging: true },
      });
      assert.equal(r.ok, true);
      const update = mall.calls.accessesUpdated[0];
      assert.deepEqual(update.update.clientData.cmc.features, { chat: false, systemMessaging: true, reach: false });
      assert.equal(chatPermissions(update.update).length, 0);
    });
  });

  describe('[CMCIA-HEAL] an existing relationship is only healed by the account it was made with', () => {
    const SCOPE = ':_cmc:apps:my-app:campaign-2026';
    const OFFER = {
      id: 'orig-req-1',
      type: 'consent/request-cmc',
      streamIds: [':_cmc:_internal:offer:cap-xyz'],
      content: { originStreamId: SCOPE, request: { features: { chat: true } } },
    };
    // alice's relationship in the scope; the accept below comes from accepter.pryv.me
    function relationship (cmcExtra = {}, counterpartyExtra = { apiEndpoint: 'https://victim-tok@alice.pryv.me/' }) {
      return {
        id: 'acc-victim',
        apiEndpoint: 'https://victim-back@requester.example.com/',
        permissions: [{ streamId: SCOPE + ':collectors:alice--pryv-me', level: 'contribute' }],
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            scopeStreamId: SCOPE,
            counterparty: { username: 'alice', host: 'pryv.me', ...counterpartyExtra },
            ...cmcExtra,
          },
        },
      };
    }
    const ACCEPT = {
      ...ACCEPT_FROM_INBOX,
      streamIds: [':_cmc:_internal:responses:cap-xyz'],
      content: { ...ACCEPT_FROM_INBOX.content, capabilityId: 'cap-xyz' },
    };
    async function run (mall) {
      const posted = [];
      const fetch = async (_url, init) => {
        posted.push(JSON.parse(init.body));
        return { status: 201, ok: true, async json () { return {}; }, async text () { return '{}'; } };
      };
      const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: ACCEPT, selfIdentity: SELF, deps: { mall, fetch } });
      return { r, posted };
    }

    it('[IA30] an accept naming a counterparty whose relationship has another endpoint is refused before anything is written', async () => {
      const mall = fakeMall({ requestEvent: OFFER, existingAccesses: [relationship()] });
      const { r, posted } = await run(mall);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-incoming-accept-counterparty-endpoint-mismatch');
      assert.equal(mall.calls.accessesUpdated, undefined);
      assert.deepEqual(mall.calls.accessesCreated, []);
      assert.deepEqual(mall.calls.streamsCreated, []);
      assert.deepEqual(mall.calls.eventsCreated, []);
      assert.deepEqual(posted, []);
    });

    it('[IA31] a relationship recorded without an endpoint is healed only through the capability it was made with', async () => {
      const same = fakeMall({ requestEvent: OFFER, existingAccesses: [relationship({ capabilityId: 'cap-xyz' }, {})] });
      const ok = await run(same);
      assert.equal(ok.r.ok, true);
      assert.equal(same.calls.accessesUpdated[0].id, 'acc-victim');
      const other = fakeMall({ requestEvent: OFFER, existingAccesses: [relationship({ capabilityId: 'cap-other' }, {})] });
      const refused = await run(other);
      assert.equal(refused.r.reason, 'cmc-incoming-accept-counterparty-endpoint-mismatch');
      assert.equal(other.calls.accessesUpdated, undefined);
    });

    it('[IA33] a case variant of the counterparty username resolves to the same relationship and is refused', async () => {
      const mall = fakeMall({ requestEvent: OFFER, existingAccesses: [relationship()] });
      const posted = [];
      const fetch = async (_url, init) => { posted.push(JSON.parse(init.body)); return { status: 201, ok: true, async json () { return {}; }, async text () { return '{}'; } }; };
      const acceptEvent = { ...ACCEPT, content: { ...ACCEPT.content, from: { username: 'Alice', host: 'pryv.me' } } };
      const r = await handleIncomingAccept({ userId: 'u1', acceptEvent, selfIdentity: SELF, deps: { mall, fetch } });
      assert.equal(r.reason, 'cmc-incoming-accept-counterparty-endpoint-mismatch');
      assert.deepEqual(mall.calls.accessesCreated, []);
      assert.deepEqual(posted, []);
    });

    it('[IA34] the same account with a new token heals in place', async () => {
      const mall = fakeMall({ requestEvent: OFFER, existingAccesses: [relationship({}, { apiEndpoint: 'https://old-tok@Accepter.pryv.me:443' })] });
      const { r } = await run(mall);
      assert.equal(r.ok, true);
      assert.equal(mall.calls.accessesUpdated[0].id, 'acc-victim');
      assert.deepEqual(mall.calls.accessesCreated, []);
    });

    it('[IA32] the duplicate-name heal path applies the same check', async () => {
      const victim = relationship();
      const mall = fakeMall({ requestEvent: OFFER, existingAccesses: [] });
      let gets = 0;
      // the reuse lookup fails, so the mint runs into the existing name
      mall.accesses.get = async () => { if (++gets === 1) throw new Error('storage down'); return [victim]; };
      mall.accesses.create = async (_userId, params) => {
        victim.name = params.name;
        const e = new Error('item-already-exists');
        e.id = 'item-already-exists';
        throw e;
      };
      const { r, posted } = await run(mall);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-incoming-accept-counterparty-endpoint-mismatch');
      assert.equal(mall.calls.accessesUpdated, undefined);
      assert.deepEqual(mall.calls.eventsCreated, []);
      assert.deepEqual(posted, []);
    });

    it('[HIAH1] a duplicate-name heal whose update fails is a retryable failure: nothing recorded, consumed or posted on the stale access', async () => {
      const { isRetryableReason } = require('../src/retryQueue.ts');
      // Same account, former token: a heal the check allows.
      const stale = relationship({ capabilityId: 'cap-xyz' }, { apiEndpoint: 'https://old-tok@accepter.pryv.me/' });
      const mall = fakeMall({ requestEvent: OFFER, existingAccesses: [] });
      let gets = 0;
      // The reuse lookup fails, so the mint runs into the existing name.
      mall.accesses.get = async () => { if (++gets === 1) throw new Error('storage down'); return [stale]; };
      mall.accesses.create = async (_userId, params) => {
        stale.name = params.name;
        const e = new Error('item-already-exists');
        e.id = 'item-already-exists';
        throw e;
      };
      const updates = [];
      mall.accesses.update = async (_userId, params) => { updates.push(params.id); throw new Error('storage down'); };
      const { r, posted } = await run(mall);
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(r.reason, 'cmc-incoming-accept-back-channel-update-failed');
      assert.deepEqual(r.detail, { accessId: 'acc-victim' });
      assert.equal(isRetryableReason(r.reason, r.detail), true);
      assert.deepEqual(updates, ['acc-victim'], 'only the heal was tried: the link is not consumed');
      assert.deepEqual(mall.calls.eventsCreated, [], 'no relationship record, no mirror');
      assert.deepEqual(posted, [], 'no back-channel posted');
    });
  });

  describe('[CMCIA-REPAIR] a second accept of the same account on the same scope replaces the first', () => {
    const C = require('../src/constants.ts');
    const { isRetryableReason } = require('../src/retryQueue.ts');
    const SCOPE = ':_cmc:apps:my-app:campaign-2026';
    const FORMER = 'https://former-tok@accepter.pryv.me/';
    const GRANTED = 'https://granted-tok@accepter.pryv.me/';

    // The requester side after invite 1 was accepted (relationship `acc-rel`,
    // paired with grant FORMER), with invite 2 on the same scope pending.
    function repairMall (opts = {}) {
      const relationship = {
        id: 'acc-rel',
        created: 100,
        apiEndpoint: 'https://back-tok@requester.example.com/',
        permissions: [{ streamId: SCOPE + ':collectors:alice--pryv-me', level: 'contribute' }],
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            scopeStreamId: SCOPE,
            capabilityId: 'cap-1',
            inviteEventId: opts.formerInvite ?? 'invite-1',
            peerAcceptEventId: 'peer-accept-1',
            ...(opts.pairedAt != null ? { peerAcceptReceivedAt: opts.pairedAt } : {}),
            counterparty: { username: 'alice', host: 'pryv.me', apiEndpoint: opts.formerEndpoint ?? FORMER },
          },
        },
      };
      const capability = { id: 'cap-acc-2', clientData: { cmc: { kind: 'capability', capabilityId: 'cap-2', requestEventId: 'invite-2', capability: { mode: 'single-use', state: 'open' } } } };
      const events = new Map([
        ['invite-1', { id: 'invite-1', type: 'consent/request-cmc', streamIds: [SCOPE], content: { status: 'accepted', backChannelAccessId: 'acc-rel' } }],
        ['invite-2', { id: 'invite-2', type: 'consent/request-cmc', streamIds: [SCOPE], content: { status: 'delivered' } }],
        ['offer-2', { id: 'offer-2', type: 'consent/request-cmc', streamIds: [':_cmc:_internal:offer:cap-2'], content: { originStreamId: SCOPE, request: {} } }],
        ...(opts.storedAccept != null ? [[opts.storedAccept.id, opts.storedAccept]] : []),
      ]);
      const calls = { accessesUpdated: [], accessesCreated: [], streamsCreated: [], eventsCreated: [], eventsUpdated: [] };
      return {
        calls,
        relationship,
        store: events,
        accesses: {
          async get () { return [relationship, capability]; },
          async getOne (_u, { id }) { return [relationship, capability].find((a) => a.id === id) ?? null; },
          async create (_u, params) { calls.accessesCreated.push(params); return { id: 'acc-new', apiEndpoint: 'https://new-back@requester.example.com/', ...params }; },
          async update (_u, params) {
            calls.accessesUpdated.push(params);
            const acc = [relationship, capability].find((a) => a.id === params.id);
            return acc != null ? { ...acc, ...params.update, id: acc.id, apiEndpoint: acc.apiEndpoint } : null;
          },
        },
        events: {
          async get (_u, params) {
            const any = params?.streams?.[0]?.any;
            return [...events.values()].filter((e) => !Array.isArray(any) || (e.streamIds ?? []).some((s) => any.includes(s)));
          },
          async getOne (_u, id) { return events.get(id) ?? null; },
          async create (_u, params) { calls.eventsCreated.push(params); return { id: 'ev-' + calls.eventsCreated.length, ...params }; },
          async update (_u, event) { calls.eventsUpdated.push(event.id); events.set(event.id, event); return event; },
          async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); },
        },
        streams: { async create (_u, params) { calls.streamsCreated.push(params.id); return { id: params.id }; } },
      };
    }
    function acceptOf (over = {}) {
      return {
        id: 'acc-evt-2',
        type: 'consent/accept-cmc',
        streamIds: [':_cmc:_internal:responses:cap-2'],
        createdBy: 'cap-acc-2',
        created: 2000,
        content: { grantedAccess: { apiEndpoint: GRANTED }, from: { username: 'alice', host: 'pryv.me' }, capabilityId: 'cap-2', originalEventId: 'offer-2', acceptEventId: 'peer-accept-2' },
        ...over,
      };
    }
    // `seen` is read when the sweep runs (the order of the steps).
    function sweepSpy (seen = () => null) {
      const swept = [];
      const at = [];
      return { swept, at, async sweepRelationship (_u, access) { swept.push(structuredClone(access)); at.push(seen()); return { records: 0, residuals: 0 }; } };
    }
    function okFetch (posted, status = 201) {
      return async (url, init) => {
        posted.push({ url, body: JSON.parse(init.body) });
        return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, async json () { return {}; }, async text () { return '{}'; } };
      };
    }

    it('[CSA28] a re-pairing (same account, another token): the former grant\'s member accesses swept through the FORMER endpoint, the former invite revoked with replacedBy, the new one accepted, the receipt time stamped', async () => {
      const mall = repairMall();
      const posted = [];
      const memberSweep = sweepSpy(() => ({ posted: posted.length, invite2: mall.store.get('invite-2').content.status, healed: mall.calls.accessesUpdated.some((u) => u.id === 'acc-rel') }));
      const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptOf(), selfIdentity: SELF, deps: { mall, fetch: okFetch(posted), memberSweep } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.rePaired, true);
      assert.deepEqual(memberSweep.at, [{ posted: 0, invite2: 'delivered', healed: true }], 'swept right after the heal, before the invite stamp and the back-channel post');
      assert.equal(r.backChannelAccessId, 'acc-rel', 'healed in place');
      assert.deepEqual(memberSweep.swept.map((a) => [a.id, a.clientData.cmc.counterparty.apiEndpoint]), [['acc-rel', FORMER]]);
      const invite1 = mall.store.get('invite-1').content;
      assert.equal(invite1.status, 'revoked');
      assert.deepEqual(invite1.replacedBy, { inviteEventId: 'invite-2' });
      assert.equal(typeof invite1.revokedAt, 'number');
      const invite2 = mall.store.get('invite-2').content;
      assert.deepEqual([invite2.status, invite2.backChannelAccessId], ['accepted', 'acc-rel']);
      const healUpdate = mall.calls.accessesUpdated.find((u) => u.id === 'acc-rel').update;
      const healed = healUpdate.clientData.cmc;
      assert.deepEqual([healUpdate.peerEndpoints.counterparty, healed.inviteEventId, healed.peerAcceptEventId, healed.peerAcceptReceivedAt], [GRANTED, 'invite-2', 'peer-accept-2', 2000]);
      assert.equal(healed.counterparty.apiEndpoint, 'https://accepter.pryv.me/', 'clientData names the grant without its token');
      assert.equal(posted.length, 1, 'the back-channel goes to the new grant');
      assert.equal(r.backChannelDelivery, 'delivered');
    });

    it('[CSA29] the same accept delivered again (same token) closes nothing out; a former invite id equal to the new one is swept but not stamped', async () => {
      let mall = repairMall({ formerEndpoint: GRANTED });
      let memberSweep = sweepSpy();
      let r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptOf(), selfIdentity: SELF, deps: { mall, fetch: okFetch([]), memberSweep } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.rePaired, undefined);
      assert.deepEqual(memberSweep.swept, []);
      assert.equal(mall.store.get('invite-1').content.status, 'accepted', 'untouched');
      mall = repairMall({ formerInvite: 'invite-2' });
      memberSweep = sweepSpy();
      r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptOf(), selfIdentity: SELF, deps: { mall, fetch: okFetch([]), memberSweep } });
      assert.equal(r.rePaired, true);
      assert.equal(memberSweep.swept.length, 1);
      assert.equal(mall.store.get('invite-1').content.status, 'accepted', 'not the former invite of this relationship');
      assert.equal(mall.store.get('invite-2').content.status, 'accepted');
      assert.equal(mall.store.get('invite-2').content.replacedBy, undefined);
    });

    it('[CSA30] an accept received before the one the relationship is paired with is refused before anything is written, also on a retry without `created`; without the stamp the relationship is healed as before', async () => {
      for (const acceptEvent of [acceptOf(), acceptOf({ created: undefined })]) {
        const mall = repairMall({ pairedAt: 3000, storedAccept: { ...acceptOf(), created: 2000 } });
        const memberSweep = sweepSpy();
        const posted = [];
        const r = await handleIncomingAccept({ userId: 'u1', acceptEvent, selfIdentity: SELF, deps: { mall, fetch: okFetch(posted), memberSweep } });
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'cmc-incoming-accept-superseded');
        assert.deepEqual([mall.calls.accessesUpdated, mall.calls.accessesCreated, mall.calls.streamsCreated, mall.calls.eventsCreated, mall.calls.eventsUpdated], [[], [], [], [], []], 'nothing written');
        assert.deepEqual([posted, memberSweep.swept], [[], []]);
      }
      assert.equal(isRetryableReason('cmc-incoming-accept-superseded'), false, 'never retried');
      // The age cannot be read on a retry: never a pass on a stamped relationship, retried.
      {
        const mall = repairMall({ pairedAt: 3000 });
        mall.events.getOne = async (_u, id) => { if (id === 'acc-evt-2') throw new Error('storage down'); return mall.store.get(id) ?? null; };
        const posted = [];
        const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptOf({ created: undefined }), selfIdentity: SELF, deps: { mall, fetch: okFetch(posted), memberSweep: sweepSpy() } });
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'cmc-incoming-accept-age-unreadable');
        assert.equal(isRetryableReason(r.reason, r.detail), true);
        assert.deepEqual([mall.calls.accessesUpdated, posted], [[], []]);
      }
      // The duplicate-name heal path applies the same guard.
      {
        const mall = repairMall({ pairedAt: 3000 });
        let gets = 0;
        const get = mall.accesses.get;
        mall.accesses.get = async (...a) => { if (++gets === 1) throw new Error('storage down'); return get(...a); };
        mall.accesses.create = async (_u, params) => { mall.relationship.name = params.name; throw Object.assign(new Error('item-already-exists'), { id: 'item-already-exists' }); };
        const posted = [];
        const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptOf(), selfIdentity: SELF, deps: { mall, fetch: okFetch(posted), memberSweep: sweepSpy() } });
        assert.equal(r.reason, 'cmc-incoming-accept-superseded');
        assert.equal(mall.calls.accessesUpdated.some((u) => u.id === 'acc-rel'), false, 'not healed');
        assert.equal(mall.store.get('invite-1').content.status, 'accepted');
        assert.deepEqual(posted, []);
      }
      // The duplicate-name heal path with an unreadable age: retried, not healed.
      {
        const mall = repairMall({ pairedAt: 3000 });
        let gets = 0;
        const get = mall.accesses.get;
        mall.accesses.get = async (...a) => { if (++gets === 1) throw new Error('storage down'); return get(...a); };
        mall.accesses.create = async (_u, params) => { mall.relationship.name = params.name; throw Object.assign(new Error('item-already-exists'), { id: 'item-already-exists' }); };
        mall.events.getOne = async (_u, id) => { if (id === 'acc-evt-2') throw new Error('storage down'); return mall.store.get(id) ?? null; };
        const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptOf({ created: undefined }), selfIdentity: SELF, deps: { mall, fetch: okFetch([]), memberSweep: sweepSpy() } });
        assert.equal(r.reason, 'cmc-incoming-accept-age-unreadable');
        assert.equal(mall.calls.accessesUpdated.some((u) => u.id === 'acc-rel'), false, 'not healed');
      }
      // A later accept, or the same moment (the same accept delivered again), passes and moves the stamp; a relationship without one is healed as before.
      for (const pairedAt of [1000, 2000, undefined]) {
        const mall = repairMall({ pairedAt });
        const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptOf(), selfIdentity: SELF, deps: { mall, fetch: okFetch([]), memberSweep: sweepSpy() } });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(mall.calls.accessesUpdated.find((u) => u.id === 'acc-rel').update.clientData.cmc.peerAcceptReceivedAt, 2000);
      }
    });

    it('[CSA37] a back-channel delivery that fails retryably is queued for the retry loop; a 4xx is not; a success is reported delivered', async () => {
      let mall = repairMall();
      let r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptOf(), selfIdentity: SELF, deps: { mall, fetch: okFetch([], 503), memberSweep: sweepSpy() } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.backChannelDelivery, 'queued');
      const queued = mall.calls.eventsCreated.filter((e) => (e.streamIds ?? []).includes(C.NS_INTERNAL_RETRIES));
      assert.equal(queued.length, 1);
      assert.equal(queued[0].type, C.ET_RETRY);
      assert.deepEqual([queued[0].content.originalType, queued[0].content.originalEventId, queued[0].content.status], [C.ET_BACK_CHANNEL, 'acc-evt-2', 'pending']);
      assert.equal(/tok@/.test(JSON.stringify(queued[0])), false, 'stored sealed while pending: ' + JSON.stringify(queued[0].content.delivery));
      const qc = openedContent('u1', queued[0]);
      assert.deepEqual([qc.delivery.apiEndpoint, qc.delivery.path, qc.delivery.body.type], [GRANTED, 'events', C.ET_BACK_CHANNEL]);
      assert.equal(qc.delivery.body.content.scopeStreamId, SCOPE);
      // Once the record is terminal, neither the accepter's token nor this
      // account's own back-channel credential stays at rest in it.
      const retryQueue = require('../src/retryQueue.ts');
      const updates = [];
      const qmall = { events: { async update (_u, e) { updates.push(e); return e; }, async create () { return {}; }, async get () { return []; } } };
      await retryQueue.processRetryEvent({
        userId: 'u1',
        retryEvent: { id: 'rq-1', type: C.ET_RETRY, time: Date.now() / 1000, ...queued[0], content: { ...queued[0].content, nextAttemptAfter: 0 } },
        deps: { mall: qmall, dispatch: async () => ({}), dispatchDeps: { fetch: okFetch([], 400) } },
      });
      const terminal = updates.at(-1).content;
      assert.equal(terminal.status, 'failed-permanent');
      assert.equal(terminal.delivery.body.content.apiEndpoint, undefined);
      assert.equal(/tok@/.test(JSON.stringify(terminal)), false, 'no credential left: ' + JSON.stringify(terminal.delivery));
      mall = repairMall();
      r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptOf(), selfIdentity: SELF, deps: { mall, fetch: okFetch([], 400), memberSweep: sweepSpy() } });
      assert.equal(r.backChannelDelivery, 'failed');
      assert.equal(mall.calls.eventsCreated.filter((e) => (e.streamIds ?? []).includes(C.NS_INTERNAL_RETRIES)).length, 0);
    });
  });

  describe('[CMCIA-SLUG] one counterparty per slug', () => {
    const C = require('../src/constants.ts');
    const RR = require('../src/relationshipRecord.ts');
    const { CmcErrorIds } = require('../src/errorIds.ts');
    const SCOPE = ':_cmc:apps:my-app:study-s';
    const FIRST = { username: 'accepter', host: 'ex.ample-com' };
    const LOOKALIKE = { username: 'accepter', host: 'ex-ample.com' };
    const COLLECTOR = SCOPE + ':collectors:accepter--ex-ample-com';

    /** A requester-side mall over stores: capabilities with offer copies, accesses, events, streams. */
    function storeMall (capabilityIds) {
      const accesses = capabilityIds.map((capId) => ({
        id: 'cap-acc-' + capId,
        clientData: { cmc: { kind: 'capability', capabilityId: capId, requestEventId: 'invite-' + capId, capability: { mode: 'single-use', state: 'open' } } },
      }));
      const offers = capabilityIds.map((capId) => ({
        id: 'offer-' + capId, type: C.ET_REQUEST, streamIds: [C.offerStreamIdFor(capId)], content: { originStreamId: SCOPE, request: { features: { chat: true, systemMessaging: true } } },
      }));
      const events = new Map();
      const streams = new Map();
      let minted = 0;
      return {
        accesses: {
          list: accesses,
          async create (_u, params) {
            const a = { id: 'acc-back-' + (++minted), type: 'shared', apiEndpoint: 'https://back-tok@requester.example.com/', ...structuredClone(params) };
            accesses.push(a);
            return a;
          },
          async get () { return [...accesses]; },
          async getOne (_u, { id }) { return accesses.find((a) => a.id === id) ?? null; },
          async update (_u, params) {
            const a = accesses.find((x) => x.id === params.id);
            if (a == null) return null;
            Object.assign(a, structuredClone(params.update));
            return a;
          },
          async delete (_u, { id }) { const i = accesses.findIndex((a) => a.id === id); if (i >= 0) accesses.splice(i, 1); },
        },
        events: {
          rows: events,
          async getOne (_u, id) { return events.has(id) ? structuredClone(events.get(id)) : null; },
          async get (_u, params) {
            const any = params?.streams?.[0]?.any ?? [];
            return offers.filter((o) => o.streamIds.some((s) => any.includes(s)));
          },
          async create (_u, params) {
            if (params.id != null && events.has(params.id)) { const e = new Error('exists'); e.id = 'item-already-exists'; throw e; }
            const id = params.id ?? 'ev-' + Math.random();
            events.set(id, { ...structuredClone(params), id });
            return { ...params, id };
          },
          async updateWithMerge (_u, id, merge) {
            const next = merge(structuredClone(events.get(id)));
            if (next != null) events.set(id, { ...next, id });
            return next;
          },
        },
        streams: {
          rows: streams,
          async create (_u, params) {
            if (streams.has(params.id)) { const e = new Error('exists'); e.id = 'item-already-exists'; throw e; }
            streams.set(params.id, structuredClone(params));
            return { id: params.id };
          },
          async getOneWithNoChildren (_u, id) { return streams.has(id) ? structuredClone(streams.get(id)) : null; },
          async update (_u, params) { streams.set(params.id, { ...streams.get(params.id), ...structuredClone(params) }); return streams.get(params.id); },
        },
      };
    }
    let seq = 0;
    const acceptFrom = (mall, capId, from) => handleIncomingAccept({
      userId: 'u1',
      acceptEvent: {
        id: 'accept-slug-' + (++seq),
        type: 'consent/accept-cmc',
        streamIds: [':_cmc:_internal:responses:' + capId],
        createdBy: 'cap-acc-' + capId + ' caller-1',
        created: Date.now() / 1000 + seq / 1000,
        content: { grantedAccess: { apiEndpoint: 'https://grant-' + seq + '@' + from.username + '.' + from.host + '/' }, from, capabilityId: capId },
      },
      selfIdentity: SELF,
      deps: { mall },
    });

    it('[SLGCE] a lookalike of an ended relationship is refused on its stamped streams; the first identity comes back', async () => {
      const mall = storeMall(['cap-1', 'cap-2', 'cap-3']);
      const first = await acceptFrom(mall, 'cap-1', FIRST);
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.deepEqual(mall.streams.rows.get(COLLECTOR).clientData.cmc.counterparty, FIRST);
      // The relationship ends (its access deleted, the record ended), the owner trashes the leaf.
      const backChannel = mall.accesses.list.find((a) => a.id === first.backChannelAccessId);
      await RR.recordEnd({ userId: 'u1', access: backChannel, endedBy: 'self', deps: { mall } });
      await mall.accesses.delete('u1', { id: backChannel.id });
      mall.streams.rows.get(COLLECTOR).trashed = true;
      const recordBefore = structuredClone([...mall.events.rows.values()].filter((e) => e.type === C.ET_RELATIONSHIP));

      const accessesBefore = mall.accesses.list.length;
      const refused = await acceptFrom(mall, 'cap-2', LOOKALIKE);
      assert.equal(refused.ok, false);
      assert.equal(refused.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
      assert.equal(refused.detail.cause, 'anchor-stream');
      assert.equal(mall.accesses.list.length, accessesBefore, 'no access minted');
      assert.deepEqual([...mall.events.rows.values()].filter((e) => e.type === C.ET_RELATIONSHIP), recordBefore, 'the record is untouched');
      assert.equal(mall.accesses.list.find((a) => a.id === 'cap-acc-cap-2').clientData.cmc.capability.state, 'open', 'the capability is not consumed');
      assert.equal(mall.streams.rows.get(COLLECTOR).trashed, true, 'the leaf is untouched');

      const back = await acceptFrom(mall, 'cap-3', FIRST);
      assert.equal(back.ok, true, JSON.stringify(back));
      assert.equal(mall.streams.rows.get(COLLECTOR).trashed, false, 'untrashed');
      assert.equal(mall.events.rows.get(RR.recordIdOf(SCOPE, FIRST)).content.state, 'live');
    });

    it('[SLGCL] a live relationship of the first identity refuses the lookalike in any scope', async () => {
      const mall = storeMall(['cap-1', 'cap-2']);
      assert.equal((await acceptFrom(mall, 'cap-1', FIRST)).ok, true);
      const r = await acceptFrom(mall, 'cap-2', LOOKALIKE);
      assert.equal(r.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
      assert.equal(r.detail.cause, 'live-relationship');
      assert.equal(mall.accesses.list.filter((a) => a.clientData?.cmc?.role === 'counterparty').length, 1);
    });
  });

  describe('[CMCIA-RESUME] an accept run again on a single-use link', () => {
    const C = require('../src/constants.ts');
    const { CmcErrorIds } = require('../src/errorIds.ts');
    const { isRetryableReason } = require('../src/retryQueue.ts');
    const { consumedByRef } = require('../src/capability.ts');
    const SCOPE = ':_cmc:apps:my-app:campaign-2026';
    const GRANTED = 'https://granted-tok@accepter.pryv.me/';
    // What the retry loop hands a re-dispatched accept.
    const RETRY = { attempts: 1, lastFailureReason: 'cmc-incoming-accept-unfinished', lastFailureDetail: null };

    /**
     * A requester-side store: the capability access (single-use unless said),
     * its offer copy, the invite, relationship accesses, events and streams.
     */
    function resumeStore (opts = {}) {
      const capability = {
        id: 'cap-acc-1',
        clientData: {
          cmc: {
            kind: 'capability',
            capabilityId: 'cap-xyz',
            requestEventId: 'invite-1',
            capability: { mode: opts.mode ?? 'single-use', state: opts.state ?? 'open', stateChangedAt: 1, ...(opts.consumedBy != null ? { consumedBy: opts.consumedBy } : {}) },
          },
        },
      };
      const accesses = [capability, ...(opts.relationships ?? []).map((a) => structuredClone(a))];
      const offer = { id: 'orig-req-1', type: C.ET_REQUEST, streamIds: [C.offerStreamIdFor('cap-xyz')], content: { originStreamId: SCOPE, request: {} } };
      const events = new Map([['invite-1', { id: 'invite-1', type: C.ET_REQUEST, streamIds: [SCOPE], content: { status: 'delivered' } }]]);
      const streams = new Map();
      const calls = { created: [], updated: [], deleted: [], eventsCreated: [], eventsGot: [] };
      let minted = 0;
      return {
        calls,
        capability,
        accesses: {
          list: accesses,
          async delete (_u, { id }) {
            calls.deleted.push(id);
            const i = accesses.findIndex((x) => x.id === id);
            if (i === -1) { const e = new Error('unknown'); e.id = 'unknown-resource'; throw e; }
            accesses.splice(i, 1);
            return { id };
          },
          async create (_u, params) {
            calls.created.push(params);
            const a = { id: 'acc-new-' + (++minted), type: 'shared', apiEndpoint: 'https://back-tok@requester.example.com/', ...structuredClone(params) };
            accesses.push(a);
            return a;
          },
          async get () { return accesses.map((a) => structuredClone(a)); },
          async getOne (_u, { id }) { const a = accesses.find((x) => x.id === id); return a == null ? null : structuredClone(a); },
          async update (_u, params) {
            calls.updated.push(params.id);
            const a = accesses.find((x) => x.id === params.id);
            if (a == null) return null;
            Object.assign(a, structuredClone(params.update));
            return structuredClone(a);
          },
        },
        events: {
          rows: events,
          async getOne (_u, id) { return events.has(id) ? structuredClone(events.get(id)) : null; },
          async get (_u, params) {
            calls.eventsGot.push(params);
            const any = params?.streams?.[0]?.any ?? [];
            const types = params?.types;
            const all = [offer, ...events.values()];
            return structuredClone(all.filter((e) => e.streamIds.some((s) => any.includes(s)) && (types == null || types.includes(e.type))));
          },
          async create (_u, params) {
            calls.eventsCreated.push(params);
            const id = params.id ?? 'ev-' + (events.size + 1);
            events.set(id, { ...structuredClone(params), id });
            return { ...params, id };
          },
          async update (_u, event) { events.set(event.id, structuredClone(event)); return event; },
          async updateWithMerge (_u, id, merge) {
            const next = merge(structuredClone(events.get(id)));
            if (next != null) events.set(id, { ...next, id });
            return next;
          },
        },
        streams: {
          rows: streams,
          async create (_u, params) {
            if (streams.has(params.id)) { const e = new Error('exists'); e.id = 'item-already-exists'; throw e; }
            streams.set(params.id, structuredClone(params));
            return { id: params.id };
          },
          async getOneWithNoChildren (_u, id) { return streams.has(id) ? structuredClone(streams.get(id)) : null; },
          async update (_u, params) { streams.set(params.id, { ...streams.get(params.id), ...structuredClone(params) }); return streams.get(params.id); },
        },
      };
    }
    /** A relationship this account holds with `username`@pryv.me through the link (as a run that minted it left it). */
    function relationshipOf (id, username, endpoint, grant) {
      const slug = username + '--pryv-me';
      return {
        id,
        type: 'shared',
        name: 'cmc-back-channel-' + id,
        apiEndpoint: 'https://' + id + '-tok@requester.example.com/',
        permissions: [{ streamId: C.NS_INBOX, level: 'create-only' }, { streamId: SCOPE + ':collectors:' + slug, level: 'contribute' }],
        clientData: {
          cmc: {
            role: 'counterparty',
            appCode: 'my-app',
            scopeStreamId: SCOPE,
            capabilityId: 'cap-xyz',
            inviteEventId: 'invite-1',
            counterparty: { username, host: 'pryv.me', apiEndpoint: endpoint },
          },
        },
        // The grant, token included (server-only).
        peerEndpoints: { counterparty: grant },
      };
    }
    const ALICE_OWN = () => relationshipOf('acc-alice', 'alice', 'https://accepter.pryv.me/', GRANTED);
    const BOB_REL = () => relationshipOf('acc-bob', 'bob', 'https://bob.pryv.me/', 'https://bob-tok@bob.pryv.me/');
    const RR = require('../src/relationshipRecord.ts');
    /** The `live` relationship record of `username` on the scope, as an accept left it. */
    function seedRecord (mall, username) {
      const id = RR.recordIdOf(SCOPE, { username, host: 'pryv.me' });
      mall.events.rows.set(id, { id, type: C.ET_RELATIONSHIP, streamIds: [SCOPE], content: { counterparty: { username, host: 'pryv.me' }, scopeStreamId: SCOPE, appCode: 'my-app', inviteEventId: 'invite-1', state: 'live', acceptedAt: 1 } });
      return id;
    }
    const recordOf = (mall, username) => mall.events.rows.get(RR.recordIdOf(SCOPE, { username, host: 'pryv.me' }))?.content;
    /** A fetch answering every post with `status` (and `body`), recording what was posted. */
    function answering (status, body = {}) {
      const posted = [];
      const fetch = async (url, init) => {
        posted.push({ url, auth: init.headers?.authorization, body: JSON.parse(init.body) });
        return { status, ok: status >= 200 && status < 300, headers: new Headers(), async json () { return body; }, async text () { return JSON.stringify(body); } };
      };
      return { fetch, posted };
    }
    const revokesIn = (posted) => posted.filter((p) => p.body.type === C.ET_REVOKE);
    const retryRecordsIn = (mall) => mall.calls.eventsCreated.filter((e) => e.type === C.ET_RETRY);
    function acceptEvent () {
      return {
        id: 'accept-1',
        type: C.ET_ACCEPT,
        streamIds: [':_cmc:_internal:responses:cap-xyz'],
        createdBy: 'cap-acc-1 caller-1',
        created: 1000,
        content: { grantedAccess: { apiEndpoint: GRANTED }, from: { username: 'alice', host: 'pryv.me' }, capabilityId: 'cap-xyz', originalEventId: 'orig-req-1', acceptEventId: 'alice-accept-1' },
      };
    }
    async function run (mall, extraDeps = {}) {
      const posted = [];
      const fetch = async (url, init) => {
        posted.push({ url, auth: init.headers?.authorization, body: JSON.parse(init.body) });
        return { status: 201, ok: true, headers: new Headers(), async json () { return {}; }, async text () { return '{}'; } };
      };
      const r = await handleIncomingAccept({ userId: 'u1', acceptEvent: acceptEvent(), selfIdentity: SELF, deps: { mall, fetch, ...extraDeps } });
      return { r, posted };
    }
    const mirrorsOf = (mall) => [...mall.events.rows.values()].filter((e) => e.type === C.ET_ACCEPT && e.streamIds.includes(C.NS_INBOX));

    for (const [label, extra] of [['live', {}], ['retry', { retryContext: RETRY }]]) {
      it('[IA36] a consumed link with no relationship of this accepter is refused as consumed, nothing minted, written or posted (' + label + ')', async () => {
        const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [BOB_REL()] });
        const before = structuredClone(mall.accesses.list);
        const { r, posted } = await run(mall, extra);
        assert.equal(r.ok, false);
        assert.equal(r.reason, CmcErrorIds.CAPABILITY_CONSUMED);
        assert.equal(isRetryableReason(r.reason), false);
        assert.deepEqual(mall.calls.created, []);
        assert.deepEqual(mall.calls.updated, []);
        assert.deepEqual(mall.accesses.list, before);
        assert.deepEqual(mall.calls.eventsCreated, []);
        assert.equal(mall.streams.rows.size, 0, 'no anchor stream');
        assert.deepEqual(posted, []);
      });
    }

    /** The end state of a losing accept ended at the refusal (alice the loser, bob the consumer). */
    function assertAliceEnded (mall, r, posted, before, label = '') {
      assert.equal(r.ok, false, label + ' ' + JSON.stringify(r));
      assert.equal(r.reason, CmcErrorIds.CAPABILITY_CONSUMED, label);
      assert.equal(isRetryableReason(r.reason, r.detail), false, label);
      assert.equal(r.detail.cause, 'consumed-by-another', label);
      assert.equal(r.detail.backChannelAccessId, 'acc-alice', label);
      assert.equal(r.detail.relationshipEnded, true, label);
      assert.deepEqual(mall.calls.deleted, ['acc-alice'], label);
      assert.deepEqual(mall.accesses.list.map((a) => a.id), ['cap-acc-1', 'acc-bob'], label);
      assert.deepEqual(mall.accesses.list.find((a) => a.id === 'acc-bob'), before.bob, label + ' the winner untouched');
      assert.deepEqual(mall.capability, before.capability, label + ' the link untouched');
      assert.deepEqual(mall.events.rows.get('invite-1'), before.invite, label + ' the invite untouched');
      // One notice, a revoke through alice's grant; nothing else.
      assert.equal(posted.length, 1, label + ' ' + JSON.stringify(posted));
      assert.equal(posted[0].url, 'https://accepter.pryv.me/events', label);
      assert.equal(posted[0].auth, 'granted-tok', label);
      assert.equal(posted[0].body.type, C.ET_REVOKE, label);
      assert.deepEqual(posted[0].body.streamIds, [C.NS_INBOX], label);
      const notice = posted[0].body.content;
      assert.equal(notice.accessId, 'acc-alice', label);
      assert.equal(notice.scopeStreamId, SCOPE, label);
      assert.equal(typeof notice.revokedAt, 'number', label);
      assert.equal('reason' in notice, false, label);
      assert.deepEqual(notice.from, SELF, label);
      assert.equal(require('../src/validators.ts').validateRevoke(notice).valid, true, label);
      assert.equal(recordOf(mall, 'alice').state, 'ended', label);
      assert.equal(recordOf(mall, 'alice').endedBy, 'self', label);
      assert.equal(recordOf(mall, 'bob').state, 'live', label);
      assert.deepEqual(mall.calls.created, [], label + ' nothing minted');
      assert.equal(mirrorsOf(mall).length, 0, label + ' no inbox copy');
    }
    function snapshot (mall) {
      return {
        bob: structuredClone(mall.accesses.list.find((a) => a.id === 'acc-bob')),
        capability: structuredClone(mall.capability),
        invite: structuredClone(mall.events.rows.get('invite-1')),
      };
    }

    for (const [label, extra] of [['live', {}], ['retry', { retryContext: RETRY }]]) {
      it('[IA37] the accepter\'s own relationship through this link exists, the link consumed by another relationship: refused as consumed, its relationship ended (' + label + ')', async () => {
        // A's run was cut after its mint and before its consume; B took and
        // consumed the link meanwhile.
        const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN(), BOB_REL()] });
        seedRecord(mall, 'alice');
        seedRecord(mall, 'bob');
        const before = snapshot(mall);
        const { r, posted } = await run(mall, extra);
        assertAliceEnded(mall, r, posted, before, label);
        assert.deepEqual(mall.calls.updated, [], 'no heal: refused at the first read');
        assert.equal(mall.streams.rows.size, 0, 'no anchor stream');
        assert.equal(r.detail.notice, 'delivered');
      });
    }

    it('[IA38] the link consumed by this very accept: the re-run completes (mirror, invite, back-channel); a link consumed without a reference is refused', async () => {
      const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice'), relationships: [ALICE_OWN()] });
      const { r, posted } = await run(mall, { retryContext: RETRY });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.backChannelAccessId, 'acc-alice');
      assert.deepEqual(mall.calls.created, [], 'healed in place, no second access');
      assert.equal(mall.capability.clientData.cmc.capability.consumedBy, consumedByRef('acc-alice'));
      assert.equal(mall.capability.clientData.cmc.capability.stateChangedAt, 1, 'the consume is not rewritten');
      assert.equal(mall.events.rows.get('invite-1').content.status, 'accepted');
      assert.equal(mirrorsOf(mall).length, 1);
      assert.equal(posted.length, 1);
      assert.equal(posted[0].body.type, C.ET_BACK_CHANNEL);

      // Consumed by a release that did not record the consumer: nothing tells
      // whose consume it was.
      const legacy = resumeStore({ state: 'consumed', relationships: [ALICE_OWN()] });
      const again = await run(legacy, { retryContext: RETRY });
      assert.equal(again.r.ok, false);
      assert.equal(again.r.reason, CmcErrorIds.CAPABILITY_CONSUMED);
      assert.deepEqual(legacy.calls.updated, []);
      assert.deepEqual(again.posted, []);
    });

    for (const [label, extra] of [['live', {}], ['retry', { retryContext: RETRY }]]) {
      it('[IA43] the link consumed by another accept between the re-read and this accept\'s consume: not paired, no invite stamp, no inbox copy, no back-channel; its relationship ended (' + label + ')', async () => {
        // A's handling has its relationship (healed in place); while it runs,
        // B's accept consumes the link (A's handling outlived its claim).
        const mall = resumeStore({ relationships: [ALICE_OWN(), BOB_REL()] });
        seedRecord(mall, 'bob');
        const update = mall.accesses.update;
        mall.accesses.update = async (u, params) => {
          const r = await update(u, params);
          if (params.id === 'acc-alice') {
            Object.assign(mall.capability.clientData.cmc.capability, { state: 'consumed', consumedBy: consumedByRef('acc-bob'), stateChangedAt: 2 });
          }
          return r;
        };
        const { r, posted } = await run(mall, extra);
        assert.equal(r.ok, false, JSON.stringify(r));
        assert.equal(r.reason, CmcErrorIds.CAPABILITY_CONSUMED);
        assert.equal(isRetryableReason(r.reason), false);
        assert.equal(r.detail.relationshipEnded, true, JSON.stringify(r));
        assert.equal(posted.filter((p) => p.body.type === C.ET_BACK_CHANNEL).length, 0, 'no back-channel to A');
        assert.equal(posted.length, 1, 'one notice to A: ' + JSON.stringify(posted));
        assert.equal(posted[0].body.type, C.ET_REVOKE);
        assert.equal(posted[0].auth, 'granted-tok');
        assert.equal(posted[0].body.content.accessId, 'acc-alice');
        assert.deepEqual(mall.calls.deleted, ['acc-alice'], 'A\'s relationship deleted');
        assert.equal(mall.accesses.list.some((a) => a.id === 'acc-alice'), false);
        assert.equal(recordOf(mall, 'alice').state, 'ended', 'A\'s record ended');
        assert.equal(recordOf(mall, 'bob').state, 'live');
        assert.equal(mirrorsOf(mall).length, 0, 'no inbox copy');
        assert.equal(mall.events.rows.get('invite-1').content.status, 'delivered', 'the invite is not stamped for A');
        assert.equal(mall.capability.clientData.cmc.capability.consumedBy, consumedByRef('acc-bob'), 'B stays the consumer');
        assert.equal(mall.capability.clientData.cmc.capability.stateChangedAt, 2);
      });
    }

    it('[IA44] a link withdrawn while a cut accept waits: the re-run whose relationship through this link exists is finished; live, or without that relationship, refused as invalidated', async () => {
      // Open link: the earlier run was cut after its mint, then the link withdrawn.
      const mall = resumeStore({ mode: 'open-link', state: 'invalidated', relationships: [ALICE_OWN()] });
      const { r, posted } = await run(mall, { retryContext: RETRY });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.backChannelAccessId, 'acc-alice');
      assert.deepEqual(mall.calls.created, [], 'healed in place');
      assert.equal(mirrorsOf(mall).length, 1);
      assert.equal(posted.length, 1);
      assert.equal(posted[0].body.type, C.ET_BACK_CHANNEL);
      assert.equal(mall.capability.clientData.cmc.capability.state, 'invalidated', 'the link stays withdrawn');

      // Single-use, cut before its consume: finished as well, the link left withdrawn.
      const single = resumeStore({ state: 'invalidated', relationships: [ALICE_OWN()] });
      const s = await run(single, { retryContext: RETRY });
      assert.equal(s.r.ok, true, JSON.stringify(s.r));
      assert.equal(s.posted.length, 1);
      assert.equal(single.capability.clientData.cmc.capability.state, 'invalidated');

      // Refused: live; a re-run without a relationship; a re-run whose
      // relationship with this accepter came through another link.
      const otherLink = ALICE_OWN();
      otherLink.clientData.cmc.capabilityId = 'cap-other';
      for (const [label, relationships, extra] of [
        ['live', [ALICE_OWN()], {}],
        ['no relationship', [], { retryContext: RETRY }],
        ['another link', [otherLink], { retryContext: RETRY }],
      ]) {
        const refused = resumeStore({ mode: 'open-link', state: 'invalidated', relationships });
        const before = structuredClone(refused.accesses.list);
        const out = await run(refused, extra);
        assert.equal(out.r.ok, false, label);
        assert.equal(out.r.reason, CmcErrorIds.CAPABILITY_INVALIDATED, label);
        assert.deepEqual(refused.calls.created, [], label);
        assert.deepEqual(refused.accesses.list, before, label);
        assert.deepEqual(out.posted, [], label);
      }

      // Withdrawn between the first read and the re-read before the mint: the same rule.
      for (const [label, relationships, ok] of [['own join', [ALICE_OWN()], true], ['no relationship', [], false]]) {
        const late = resumeStore({ mode: 'open-link', relationships });
        let reads = 0;
        const getOne = late.accesses.getOne;
        late.accesses.getOne = async (u, p) => {
          if (p.id === 'cap-acc-1' && ++reads === 2) late.capability.clientData.cmc.capability.state = 'invalidated';
          return getOne(u, p);
        };
        const out = await run(late, { retryContext: RETRY });
        assert.equal(out.r.ok, ok, label + ' ' + JSON.stringify(out.r));
        if (!ok) assert.equal(out.r.reason, CmcErrorIds.CAPABILITY_INVALIDATED, label);
      }
    });

    it('[IA45] a consumed link whose accept\'s relationship could not be looked up (the lookup threw) is a retryable failure, not a refusal: nothing written', async () => {
      for (const [label, extra] of [['live', {}], ['retry', { retryContext: RETRY }]]) {
        // Consumed by this very accept's relationship, which the lookup could
        // not find: two candidates on the scope, one of them unreadable (its
        // `created` throws when the lookup orders them).
        const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice'), relationships: [ALICE_OWN()] });
        const broken = { ...ALICE_OWN(), id: 'acc-alice-2', name: 'cmc-back-channel-acc-alice-2' };
        Object.defineProperty(broken, 'created', { enumerable: true, get () { throw new Error('unreadable row'); } });
        const get = mall.accesses.get;
        mall.accesses.get = async (u, p) => [...(await get(u, p)), broken];
        const before = structuredClone(mall.accesses.list);
        const { r, posted } = await run(mall, extra);
        assert.equal(r.ok, false, label);
        assert.equal(r.reason, CmcErrorIds.INCOMING_ACCEPT_CAPABILITY_UNREADABLE, label + ' ' + JSON.stringify(r));
        assert.equal(r.detail.cause, 'relationships-unreadable', label);
        assert.equal(isRetryableReason(r.reason), true, label);
        assert.deepEqual(mall.calls.created, [], label);
        assert.deepEqual(mall.calls.updated, [], label);
        assert.deepEqual(mall.accesses.list, before, label);
        assert.deepEqual(mall.calls.eventsCreated, [], label);
        assert.deepEqual(posted, [], label);
      }
    });

    it('[IA39] a retry takes the single-use link\'s claim with the write hook\'s key; refused or throwing, nothing is written and it is retried; live and open links ask nothing', async () => {
      const { accepterClaimKey } = require('../src/capabilityResponseHook.ts');
      // Taken: the re-run goes on in the claim's name.
      const asked = [];
      const taken = resumeStore({ relationships: [] });
      const ok = await run(taken, { retryContext: RETRY, claimAccept: async (...a) => { asked.push(a); return true; } });
      assert.equal(ok.r.ok, true, JSON.stringify(ok.r));
      assert.deepEqual(asked, [['u1', 'cap-xyz', accepterClaimKey({ username: 'alice', host: 'pryv.me' })]]);
      assert.equal(accepterClaimKey({ username: 'Alice', host: 'Pryv.ME' }), 'alice|pryv.me');
      for (const claimAccept of [async () => false, async () => { throw new Error('kv down'); }]) {
        const mall = resumeStore({ relationships: [] });
        const { r, posted } = await run(mall, { retryContext: RETRY, claimAccept });
        assert.equal(r.ok, false);
        assert.equal(r.reason, CmcErrorIds.INCOMING_ACCEPT_LINK_CLAIMED);
        assert.equal(isRetryableReason(r.reason), true);
        assert.deepEqual(mall.calls.created, []);
        assert.deepEqual(mall.calls.eventsCreated, []);
        assert.equal(mall.streams.rows.size, 0, 'no anchor stream');
        assert.deepEqual(posted, []);
        assert.equal(mall.capability.clientData.cmc.capability.state, 'open');
      }
      // Live (the write hook took it) and an open link (no claim): not asked.
      const notAsked = async () => { throw new Error('asked'); };
      assert.equal((await run(resumeStore({ relationships: [] }), { claimAccept: notAsked })).r.ok, true);
      assert.equal((await run(resumeStore({ mode: 'open-link', relationships: [] }), { retryContext: RETRY, claimAccept: notAsked })).r.ok, true);
    });

    it('[IA40] a retry writes the inbox mirror once: kept when an earlier run wrote it, written when absent or when the inbox cannot be read; live reads nothing', async () => {
      // An earlier run of this accept was cut after its mirror (and its consume).
      const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice'), relationships: [ALICE_OWN()] });
      mall.events.rows.set('mirror-0', { id: 'mirror-0', type: C.ET_ACCEPT, streamIds: [C.NS_INBOX], content: { backChannelAccessId: 'acc-alice', acceptEventId: 'alice-accept-1' } });
      // Another accept's mirror on the same relationship (an older accept): not this one's.
      mall.events.rows.set('mirror-old', { id: 'mirror-old', type: C.ET_ACCEPT, streamIds: [C.NS_INBOX], content: { backChannelAccessId: 'acc-alice', acceptEventId: 'alice-accept-0' } });
      const first = await run(mall, { retryContext: RETRY });
      assert.equal(first.r.ok, true, JSON.stringify(first.r));
      assert.equal(mirrorsOf(mall).length, 2, 'no second mirror of this accept');
      assert.equal(first.posted.length, 1, 'the back-channel is still posted');
      const read = mall.calls.eventsGot.find((p) => p.types != null);
      assert.deepEqual(read.streams, [{ any: [C.NS_INBOX] }]);
      assert.deepEqual(read.types, [C.ET_ACCEPT]);

      // Only the older accept's mirror: this one's is written.
      const absent = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice'), relationships: [ALICE_OWN()] });
      absent.events.rows.set('mirror-old', { id: 'mirror-old', type: C.ET_ACCEPT, streamIds: [C.NS_INBOX], content: { backChannelAccessId: 'acc-alice', acceptEventId: 'alice-accept-0' } });
      assert.equal((await run(absent, { retryContext: RETRY })).r.ok, true);
      assert.equal(mirrorsOf(absent).length, 2);
      assert.equal(mirrorsOf(absent).filter((m) => m.content.acceptEventId === 'alice-accept-1').length, 1);

      // The inbox cannot be read: written (a duplicate is the lesser fault).
      const unreadable = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice'), relationships: [ALICE_OWN()] });
      unreadable.events.rows.set('mirror-0', { id: 'mirror-0', type: C.ET_ACCEPT, streamIds: [C.NS_INBOX], content: { backChannelAccessId: 'acc-alice', acceptEventId: 'alice-accept-1' } });
      const get = unreadable.events.get;
      unreadable.events.get = async (u, p) => { if (p?.types != null) throw new Error('storage down'); return get(u, p); };
      assert.equal((await run(unreadable, { retryContext: RETRY })).r.ok, true);
      assert.equal(mirrorsOf(unreadable).length, 2);

      // Live: no inbox read.
      const live = resumeStore({ relationships: [] });
      assert.equal((await run(live, {})).r.ok, true);
      assert.equal(live.calls.eventsGot.some((p) => p.types != null), false);
      assert.equal(mirrorsOf(live).length, 1);
    });

    it('[HIAN2] a retry that keeps the inbox copy an earlier run wrote does not notify it again; one that writes the copy notifies it', async () => {
      const inboxIds = (mall) => new Set(mirrorsOf(mall).map((m) => m.id));
      const kept = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice'), relationships: [ALICE_OWN()] });
      kept.events.rows.set('mirror-0', { id: 'mirror-0', type: C.ET_ACCEPT, streamIds: [C.NS_INBOX], content: { backChannelAccessId: 'acc-alice', acceptEventId: 'alice-accept-1' } });
      const notifiedKept = [];
      const first = await run(kept, { retryContext: RETRY, notifyEventChanged: (_u, e) => notifiedKept.push(e?.id) });
      assert.equal(first.r.ok, true, JSON.stringify(first.r));
      assert.equal(mirrorsOf(kept).length, 1, 'the earlier copy is kept, no second one');
      assert.deepEqual(notifiedKept.filter((id) => inboxIds(kept).has(id)), [], 'the kept copy is not notified: ' + JSON.stringify(notifiedKept));

      const absent = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice'), relationships: [ALICE_OWN()] });
      const notifiedAbsent = [];
      assert.equal((await run(absent, { retryContext: RETRY, notifyEventChanged: (_u, e) => notifiedAbsent.push(e?.id) })).r.ok, true);
      const [written] = mirrorsOf(absent);
      assert.ok(written != null, 'the copy is written');
      assert.deepEqual(notifiedAbsent.filter((id) => inboxIds(absent).has(id)), [written.id], 'notified once, by its stored id');
    });

    it('[IA41] on a retry a capability that cannot be read is a retryable failure, nothing written; live, the re-read failure is only logged', async () => {
      for (const failing of ['first', 'second']) {
        const mall = resumeStore({ relationships: [] });
        let reads = 0;
        const getOne = mall.accesses.getOne;
        mall.accesses.getOne = async (u, p) => {
          if (p.id === 'cap-acc-1') {
            reads++;
            if ((failing === 'first' && reads === 1) || (failing === 'second' && reads === 2)) throw new Error('storage down');
          }
          return getOne(u, p);
        };
        const { r, posted } = await run(mall, { retryContext: RETRY });
        assert.equal(r.ok, false, failing);
        assert.equal(r.reason, CmcErrorIds.INCOMING_ACCEPT_CAPABILITY_UNREADABLE, failing);
        assert.equal(isRetryableReason(r.reason), true);
        assert.deepEqual(mall.calls.created, [], failing);
        assert.deepEqual(posted, [], failing);
        assert.equal(mall.capability.clientData.cmc.capability.state, 'open', failing);
      }
      const live = resumeStore({ relationships: [] });
      let reads = 0;
      const getOne = live.accesses.getOne;
      live.accesses.getOne = async (u, p) => { if (p.id === 'cap-acc-1' && ++reads === 2) throw new Error('storage down'); return getOne(u, p); };
      const { r } = await run(live, {});
      assert.equal(r.ok, true, JSON.stringify(r));
    });

    it('[IA42] on a retry a capability access that is gone (the link deleted) refuses the accept: nothing minted', async () => {
      const mall = resumeStore({ relationships: [] });
      mall.accesses.list.splice(0, 1);
      const { r, posted } = await run(mall, { retryContext: RETRY });
      assert.equal(r.ok, false);
      assert.equal(r.reason, CmcErrorIds.CAPABILITY_INVALIDATED);
      assert.deepEqual(mall.calls.created, []);
      assert.deepEqual(posted, []);
      assert.equal(mall.streams.rows.size, 0, 'no anchor stream');
    });

    it('[IA46] the link consumed between the first read and the re-read before the mint: its relationship ended, as at the first read', async () => {
      for (const [label, extra] of [['live', {}], ['retry', { retryContext: RETRY }]]) {
        const mall = resumeStore({ relationships: [ALICE_OWN(), BOB_REL()] });
        seedRecord(mall, 'alice');
        seedRecord(mall, 'bob');
        let reads = 0;
        const getOne = mall.accesses.getOne;
        mall.accesses.getOne = async (u, p) => {
          if (p.id === 'cap-acc-1' && ++reads === 2) Object.assign(mall.capability.clientData.cmc.capability, { state: 'consumed', consumedBy: consumedByRef('acc-bob') });
          return getOne(u, p);
        };
        const before = snapshot(mall);
        before.capability.clientData.cmc.capability.state = 'consumed';
        before.capability.clientData.cmc.capability.consumedBy = consumedByRef('acc-bob');
        const { r, posted } = await run(mall, extra);
        assertAliceEnded(mall, r, posted, before, label);
        assert.equal(reads >= 2, true, label + ' refused at the re-read');
        assert.deepEqual(mall.calls.updated, [], label + ' no heal');
      }
    });

    it('[IA47] the guards: a relationship through another link, a link consumed without a reference, a consumer no relationship and no invite names, the link\'s own consumer: nothing ended', async () => {
      const warns = [];
      const logger = { warn: (msg, ctx) => warns.push({ msg, ctx }), info () {}, debug () {} };
      const otherLink = ALICE_OWN();
      otherLink.clientData.cmc.capabilityId = 'cap-other';
      for (const [label, opts, notEnded] of [
        ['another link', { state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [otherLink, BOB_REL()] }, 'not-this-link'],
        ['no reference', { state: 'consumed', relationships: [ALICE_OWN(), BOB_REL()] }, 'no-consumer-reference'],
        ['consumer not identified', { state: 'consumed', consumedBy: consumedByRef('acc-gone'), relationships: [ALICE_OWN()] }, 'consumer-not-identified'],
      ]) {
        warns.length = 0;
        const mall = resumeStore(opts);
        seedRecord(mall, 'alice');
        const before = structuredClone(mall.accesses.list);
        const { r, posted } = await run(mall, { retryContext: RETRY, logger });
        assert.equal(r.ok, false, label);
        assert.equal(r.reason, CmcErrorIds.CAPABILITY_CONSUMED, label);
        assert.equal(r.detail.relationshipEnded, false, label + ' ' + JSON.stringify(r));
        assert.equal(r.detail.notEnded, notEnded, label);
        assert.deepEqual(mall.calls.deleted, [], label);
        assert.deepEqual(mall.accesses.list, before, label);
        assert.deepEqual(posted, [], label);
        assert.equal(recordOf(mall, 'alice').state, 'live', label);
        if (notEnded === 'consumer-not-identified') {
          assert.equal(warns.some((w) => /could not be identified/.test(w.msg)), true, label + ' warned');
        }
      }
      // The link's own consumer is never ended (the handler never asks: the
      // re-run completes, [IA38]); asked directly, nothing is done.
      const { endLosingRelationship } = require('../src/losingAccept.ts');
      const own = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice'), relationships: [ALICE_OWN(), BOB_REL()] });
      const { fetch, posted } = answering(201);
      const out = await endLosingRelationship({
        userId: 'u1',
        loserAccessId: 'acc-alice',
        capabilityId: 'cap-xyz',
        consumedBy: consumedByRef('acc-alice'),
        grantedApiEndpoint: GRANTED,
        inviteEventId: 'invite-1',
        acceptEvent: { id: 'accept-1' },
        selfIdentity: SELF,
        deps: { mall: own, fetch },
      });
      assert.deepEqual(out, { ended: false, cause: 'own-consume' });
      assert.deepEqual(own.calls.deleted, []);
      assert.deepEqual(posted, []);
    });

    it('[IA48] the winner revoked since (its access gone), the invite still naming it: the loser is ended', async () => {
      const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN()] });
      seedRecord(mall, 'alice');
      Object.assign(mall.events.rows.get('invite-1').content, { status: 'revoked', backChannelAccessId: 'acc-bob', acceptedBy: { username: 'bob', host: 'pryv.me' } });
      const inviteBefore = structuredClone(mall.events.rows.get('invite-1'));
      const { r, posted } = await run(mall, { retryContext: RETRY });
      assert.equal(r.reason, CmcErrorIds.CAPABILITY_CONSUMED, JSON.stringify(r));
      assert.equal(r.detail.relationshipEnded, true, JSON.stringify(r));
      assert.deepEqual(mall.calls.deleted, ['acc-alice']);
      assert.equal(revokesIn(posted).length, 1);
      assert.equal(recordOf(mall, 'alice').state, 'ended');
      assert.deepEqual(mall.events.rows.get('invite-1'), inviteBefore, 'the invite untouched');
      // An invite naming the loser itself is no proof.
      const self = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN()] });
      Object.assign(self.events.rows.get('invite-1').content, { status: 'accepted', backChannelAccessId: 'acc-alice' });
      const again = await run(self, { retryContext: RETRY });
      assert.equal(again.r.detail.notEnded, 'consumer-not-identified');
      assert.deepEqual(self.calls.deleted, []);
      // Nor one naming a versioned form of the loser's id, whose reference the link holds.
      const versioned = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice:2'), relationships: [ALICE_OWN()] });
      Object.assign(versioned.events.rows.get('invite-1').content, { status: 'accepted', backChannelAccessId: 'acc-alice:2' });
      const v = await run(versioned, { retryContext: RETRY });
      assert.equal(v.r.detail.notEnded, 'consumer-not-identified', JSON.stringify(v.r));
      assert.deepEqual(versioned.calls.deleted, []);
      assert.deepEqual(v.posted, []);
      // The link's own consumer named by its base id while the access is read in a versioned form: never ended.
      const { endLosingRelationship } = require('../src/losingAccept.ts');
      const own = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-alice'), relationships: [{ ...ALICE_OWN(), id: 'acc-alice:2' }] });
      const out = await endLosingRelationship({
        userId: 'u1',
        loserAccessId: 'acc-alice:2',
        capabilityId: 'cap-xyz',
        consumedBy: consumedByRef('acc-alice'),
        grantedApiEndpoint: GRANTED,
        inviteEventId: 'invite-1',
        acceptEvent: { id: 'accept-1' },
        selfIdentity: SELF,
        deps: { mall: own },
      });
      assert.deepEqual(out, { ended: false, cause: 'own-consume' });
      assert.deepEqual(own.calls.deleted, []);
    });

    it('[IA49] healed in place: the relationship existed through another link with an older grant; the cut accept re-pointed it, then lost the link: ended, the notice through the new grant only, the invites as they were', async () => {
      const G0 = 'https://g0-tok@accepter.pryv.me/';
      const former = ALICE_OWN();
      Object.assign(former.clientData.cmc, { capabilityId: 'cap-old', inviteEventId: 'invite-0' });
      former.peerEndpoints = { counterparty: G0 };
      const mall = resumeStore({ relationships: [former, BOB_REL()] });
      seedRecord(mall, 'alice');
      seedRecord(mall, 'bob');
      mall.events.rows.set('invite-0', { id: 'invite-0', type: C.ET_REQUEST, streamIds: [SCOPE], content: { status: 'accepted', backChannelAccessId: 'acc-alice' } });
      // While the re-pointed handling runs, B's accept takes the link and stamps the invite.
      const update = mall.accesses.update;
      mall.accesses.update = async (u, params) => {
        const r = await update(u, params);
        if (params.id === 'acc-alice') {
          Object.assign(mall.capability.clientData.cmc.capability, { state: 'consumed', consumedBy: consumedByRef('acc-bob'), stateChangedAt: 2 });
          Object.assign(mall.events.rows.get('invite-1').content, { status: 'accepted', backChannelAccessId: 'acc-bob', acceptedBy: { username: 'bob', host: 'pryv.me' } });
        }
        return r;
      };
      const { r, posted } = await run(mall, {});
      assert.equal(r.reason, CmcErrorIds.CAPABILITY_CONSUMED, JSON.stringify(r));
      assert.equal(r.detail.relationshipEnded, true, JSON.stringify(r));
      assert.equal(posted.length, 1, JSON.stringify(posted));
      assert.equal(posted[0].body.type, C.ET_REVOKE);
      assert.equal(posted[0].auth, 'granted-tok', 'through the new grant');
      assert.equal(posted.some((p) => p.auth === 'g0-tok'), false, 'nothing through the former grant');
      assert.deepEqual(mall.calls.deleted, ['acc-alice']);
      assert.equal(recordOf(mall, 'alice').state, 'ended');
      assert.equal(mall.events.rows.get('invite-0').content.status, 'revoked', 'the former invite stays revoked (closed out at the heal)');
      assert.equal(mall.events.rows.get('invite-1').content.status, 'accepted', 'the taken invite stays the winner\'s');
      assert.equal(mall.events.rows.get('invite-1').content.backChannelAccessId, 'acc-bob');
    });

    it('[IA50] the notice cannot be delivered: queued when the loop runs (503), not for a 4xx; a 401 invalid-access-token counts as told; ended in every case', async () => {
      for (const [label, status, body, extra, queued, notice] of [
        ['503, retry context', 503, {}, { retryContext: RETRY }, 1, 'queued'],
        ['503, loop on', 503, {}, { enqueueRetries: true }, 1, 'queued'],
        ['503, no loop', 503, {}, {}, 0, 'failed'],
        ['400, loop on', 400, { error: { id: 'invalid-parameters-format' } }, { retryContext: RETRY }, 0, 'failed'],
        ['401 access gone', 401, { error: { id: 'invalid-access-token' } }, { retryContext: RETRY }, 0, 'delivered'],
      ]) {
        const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN(), BOB_REL()] });
        seedRecord(mall, 'alice');
        const { fetch, posted } = answering(status, body);
        const { r } = await run(mall, { ...extra, fetch });
        assert.equal(r.reason, CmcErrorIds.CAPABILITY_CONSUMED, label + ' ' + JSON.stringify(r));
        assert.equal(r.detail.relationshipEnded, true, label);
        assert.equal(r.detail.notice, notice, label);
        assert.equal(posted.length, 1, label + ' one attempt');
        assert.deepEqual(mall.calls.deleted, ['acc-alice'], label);
        assert.equal(recordOf(mall, 'alice').state, 'ended', label);
        const records = retryRecordsIn(mall);
        assert.equal(records.length, queued, label);
        if (queued === 1) {
          const q = openedContent('u1', records[0]);
          assert.equal(q.originalType, C.ET_REVOKE, label);
          assert.equal(q.originalEventId, 'accept-1', label);
          assert.equal(q.delivery.apiEndpoint, GRANTED, label);
          assert.equal(q.delivery.body.content.accessId, 'acc-alice', label);
        }
      }
    });

    it('[IA51] the delete throws and the access survives: retried (`cmc-revoke-delete-failed`) with nothing posted, the record already ended; the next run ends it and tells the accepter once; a delete answered unknown-resource ends it', async () => {
      const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN(), BOB_REL()] });
      seedRecord(mall, 'alice');
      const del = mall.accesses.delete;
      mall.accesses.delete = async () => { throw new Error('storage down'); };
      const first = await run(mall, { retryContext: RETRY });
      assert.equal(first.r.reason, CmcErrorIds.REVOKE_DELETE_FAILED, JSON.stringify(first.r));
      assert.equal(isRetryableReason(first.r.reason, first.r.detail), true);
      assert.deepEqual(first.r.detail.accessIds, ['acc-alice']);
      assert.equal(first.r.detail.cause, 'losing-accept');
      assert.equal('notice' in first.r.detail, false);
      assert.deepEqual(first.posted, [], 'nothing posted: the grant stays alive for the next run');
      assert.equal(recordOf(mall, 'alice').state, 'ended', 'the record is ended before the delete');
      assert.equal(mall.accesses.list.some((a) => a.id === 'acc-alice'), true);

      mall.accesses.delete = del;
      const { fetch, posted } = answering(201);
      const second = await run(mall, { retryContext: RETRY, fetch });
      assert.equal(second.r.reason, CmcErrorIds.CAPABILITY_CONSUMED, JSON.stringify(second.r));
      assert.equal(second.r.detail.relationshipEnded, true);
      assert.equal(second.r.detail.notice, 'delivered');
      assert.equal(revokesIn(posted).length, 1, 'told once');
      assert.equal(mall.accesses.list.some((a) => a.id === 'acc-alice'), false);
      assert.equal(recordOf(mall, 'alice').state, 'ended');

      const gone = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN(), BOB_REL()] });
      gone.accesses.delete = async () => { const e = new Error('unknown'); e.id = 'unknown-resource'; throw e; };
      const third = await run(gone, { retryContext: RETRY });
      assert.equal(third.r.reason, CmcErrorIds.CAPABILITY_CONSUMED, JSON.stringify(third.r));
      assert.equal(third.r.detail.relationshipEnded, true);
    });

    it('[IA52] run again after the end: nothing left of the loser, refused as consumed with nothing written or posted', async () => {
      const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN(), BOB_REL()] });
      seedRecord(mall, 'alice');
      const first = await run(mall, { retryContext: RETRY });
      assert.equal(first.r.detail.relationshipEnded, true);
      const accessesAfter = structuredClone(mall.accesses.list);
      const eventsAfter = structuredClone([...mall.events.rows.entries()]);
      const createdAfter = mall.calls.eventsCreated.length;
      const second = await run(mall, { retryContext: RETRY });
      assert.equal(second.r.reason, CmcErrorIds.CAPABILITY_CONSUMED);
      assert.equal(second.r.detail, undefined, 'the no-relationship refusal');
      assert.deepEqual(second.posted, []);
      assert.deepEqual(mall.calls.deleted, ['acc-alice']);
      assert.deepEqual(mall.accesses.list, accessesAfter);
      assert.deepEqual([...mall.events.rows.entries()], eventsAfter);
      assert.equal(mall.calls.eventsCreated.length, createdAfter);
    });

    it('[IA53] group account: the member accesses made through the loser\'s grant are swept before the notice; a sweep that throws does not stop the end', async () => {
      for (const throws of [false, true]) {
        const mall = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN(), BOB_REL()] });
        seedRecord(mall, 'alice');
        const order = [];
        const memberSweep = {
          async sweepRelationship (_u, access) {
            order.push('sweep:' + access.id);
            if (throws) throw new Error('patient core down');
            return { records: 1, residuals: 0 };
          },
        };
        const { fetch, posted } = answering(201);
        const tracked = async (url, init) => { order.push('post:' + JSON.parse(init.body).type); return fetch(url, init); };
        const { r } = await run(mall, { retryContext: RETRY, memberSweep, fetch: tracked });
        assert.equal(r.detail.relationshipEnded, true, String(throws));
        assert.deepEqual(order, ['sweep:acc-alice', 'post:' + C.ET_REVOKE], String(throws));
        assert.equal(posted.length, 1);
        assert.deepEqual(mall.calls.deleted, ['acc-alice']);
      }
    });

    it('[IA54] what the guards are judged on cannot be read (the fresh accesses read, the invite read): retried, nothing ended or posted; the next run ends it', async () => {
      for (const row of ['accesses read', 'invite read']) {
        const mall = row === 'accesses read'
          ? resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN(), BOB_REL()] })
          // The winner's access gone: only the invite names it.
          : resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN()] });
        seedRecord(mall, 'alice');
        Object.assign(mall.events.rows.get('invite-1').content, { status: 'accepted', backChannelAccessId: 'acc-bob' });
        let failing = true;
        if (row === 'accesses read') {
          const get = mall.accesses.get;
          let calls = 0;
          // The handler's own list is the first read; the helper's fresh read the second.
          mall.accesses.get = async (u, p) => { if (failing && ++calls === 2) throw new Error('storage down'); return get(u, p); };
        } else {
          const getOne = mall.events.getOne;
          mall.events.getOne = async (u, id) => { if (failing && id === 'invite-1') throw new Error('storage down'); return getOne(u, id); };
        }
        const first = await run(mall, { retryContext: RETRY });
        assert.equal(first.r.reason, CmcErrorIds.INCOMING_ACCEPT_CAPABILITY_UNREADABLE, row + ' ' + JSON.stringify(first.r));
        assert.equal(first.r.detail.cause, 'losing-accept-unreadable', row);
        assert.equal(isRetryableReason(first.r.reason, first.r.detail), true, row);
        assert.deepEqual(mall.calls.deleted, [], row);
        assert.deepEqual(first.posted, [], row);
        assert.equal(recordOf(mall, 'alice').state, 'live', row);

        failing = false;
        const second = await run(mall, { retryContext: RETRY });
        assert.equal(second.r.reason, CmcErrorIds.CAPABILITY_CONSUMED, row + ' ' + JSON.stringify(second.r));
        assert.equal(second.r.detail.relationshipEnded, true, row);
        assert.deepEqual(mall.calls.deleted, ['acc-alice'], row);
        assert.equal(revokesIn(second.posted).length, 1, row);
        assert.equal(recordOf(mall, 'alice').state, 'ended', row);
      }
    });

    it('[IA55] small branches: a delete that throws once the access is gone ends it; a notice that cannot be queued is failed, the relationship still ended; an invite of another type is no proof; a malformed endpoint is never queued', async () => {
      // The delete throws something else, but the access is no longer listed.
      const thrown = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN(), BOB_REL()] });
      const del = thrown.accesses.delete;
      thrown.accesses.delete = async (u, p) => { await del(u, p); throw new Error('timeout after the write'); };
      const t = await run(thrown, { retryContext: RETRY });
      assert.equal(t.r.reason, CmcErrorIds.CAPABILITY_CONSUMED, JSON.stringify(t.r));
      assert.equal(t.r.detail.relationshipEnded, true);
      assert.equal(revokesIn(t.posted).length, 1);

      // The accepter's core is down and the queue write fails.
      const noQueue = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN(), BOB_REL()] });
      const create = noQueue.events.create;
      noQueue.events.create = async (u, p) => { if (p.type === C.ET_RETRY) throw new Error('storage down'); return create(u, p); };
      const { fetch } = answering(503);
      const q = await run(noQueue, { retryContext: RETRY, fetch });
      assert.equal(q.r.detail.relationshipEnded, true, JSON.stringify(q.r));
      assert.equal(q.r.detail.notice, 'failed');
      assert.deepEqual(noQueue.calls.deleted, ['acc-alice']);

      // The invite id names an event that is not an invite.
      const other = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [ALICE_OWN()] });
      Object.assign(other.events.rows.get('invite-1'), { type: C.ET_ACCEPT, content: { backChannelAccessId: 'acc-bob' } });
      const o = await run(other, { retryContext: RETRY });
      assert.equal(o.r.detail.notEnded, 'consumer-not-identified', JSON.stringify(o.r));
      assert.deepEqual(other.calls.deleted, []);

      // An endpoint the post cannot parse (no token): failed, never queued, the relationship still ended.
      const { endLosingRelationship } = require('../src/losingAccept.ts');
      const malformed = resumeStore({ state: 'consumed', consumedBy: consumedByRef('acc-bob'), relationships: [{ ...ALICE_OWN(), peerEndpoints: null }, BOB_REL()] });
      const sent = answering(201);
      const out = await endLosingRelationship({
        userId: 'u1',
        loserAccessId: 'acc-alice',
        capabilityId: 'cap-xyz',
        consumedBy: consumedByRef('acc-bob'),
        grantedApiEndpoint: 'https://accepter.pryv.me/',
        inviteEventId: 'invite-1',
        acceptEvent: { id: 'accept-1' },
        selfIdentity: SELF,
        deps: { mall: malformed, fetch: sent.fetch, retryContext: RETRY },
      });
      assert.deepEqual(out, { ended: true, notice: 'failed' });
      assert.deepEqual(sent.posted, []);
      assert.equal(retryRecordsIn(malformed).length, 0, 'not queued');
      assert.deepEqual(malformed.calls.deleted, ['acc-alice']);
    });
  });
});
