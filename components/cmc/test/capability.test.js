/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — capability access mint + GC tests.
 *
 * [CMCCAP] covers mintCapability + gcCapability against a fake mall.
 */

const assert = require('node:assert/strict');
const {
  mintCapability,
  gcCapability,
  findCapabilityAccess,
  markCapabilityConsumed,
  findLiveRelationshipForCapability,
  setRequestEventIdOnAccess,
  buildApiEndpoint,
  maxTtlSecondsFor,
  defaultIdGen,
  DEFAULT_TTL_SECONDS,
  MAX_TTL_SECONDS,
} = require('../src/capability.ts');

function fakeMall () {
  const calls = { streamsCreated: [], eventsCreated: [], accessesCreated: [], accessesUpdated: [], deletes: [] };
  const accessesById = new Map();
  let nextAccessIdx = 0;
  return {
    calls,
    accessesById,
    streams: {
      async create (userId, params) {
        calls.streamsCreated.push({ userId, ...params });
        return { id: params.id };
      },
      // Takes the stream id itself, like the real mall does.
      async delete (userId, streamId) {
        calls.deletes.push({ kind: 'stream', userId, id: streamId });
      },
    },
    events: {
      async create (userId, params) {
        calls.eventsCreated.push({ userId, ...params });
        return { event: { id: 'evt-' + calls.eventsCreated.length, ...params } };
      },
    },
    accesses: {
      async create (userId, params) {
        const id = 'acc-' + (++nextAccessIdx);
        const access = {
          id,
          token: 'tok-' + id,
          apiEndpoint: 'https://tok-' + id + '@example.com/',
          ...params,
        };
        accessesById.set(id, access);
        calls.accessesCreated.push({ userId, ...params, id });
        return access;
      },
      async get (_userId, _params) {
        return Array.from(accessesById.values());
      },
      async update (_userId, params) {
        const existing = accessesById.get(params.id);
        if (existing == null) throw new Error('no access ' + params.id);
        const updated = { ...existing, ...(params.update || {}) };
        accessesById.set(params.id, updated);
        calls.accessesUpdated.push({ id: params.id, update: params.update });
        return updated;
      },
      async delete (userId, params) {
        accessesById.delete(params.id);
        calls.deletes.push({ kind: 'access', userId, id: params.id });
      },
    },
  };
}

const VALID_REQUEST_TRIGGER = {
  id: 'evt-trigger-1',
  type: 'consent/request-cmc',
  content: {
    to: null,
    capabilityRequested: true,
    request: {
      title: { en: 'Example consent' },
      description: { en: 'description' },
      consent: { en: 'I agree.' },
      permissions: [{ streamId: 'fertility', level: 'read' }],
    },
    requesterMeta: { displayName: 'Provider A' },
  },
};

describe('[CMCCAP] cmc/capability', () => {
  describe('[CMCCAP-MINT] mintCapability', () => {
    it('[CMIN2] the requester identity is required, and replaces the identity fields of the trigger', async () => {
      const { CmcErrorIds } = require('../src/errorIds.ts');
      for (const requesterIdentity of [undefined, null, { username: '', host: 'example.com' }, { username: 'requester1' }]) {
        const mall = fakeMall();
        await assert.rejects(
          mintCapability({ requesterIdentity, userId: 'u1', triggerEvent: VALID_REQUEST_TRIGGER, deps: { mall } }),
          (e) => e.id === CmcErrorIds.MINT_IDENTITY_UNAVAILABLE
        );
        assert.deepEqual([mall.calls.streamsCreated.length, mall.calls.eventsCreated.length], [0, 0], 'nothing minted');
      }
      const mall = fakeMall();
      const forged = { ...VALID_REQUEST_TRIGGER, content: { ...VALID_REQUEST_TRIGGER.content, requesterUsername: 'bob-real', requesterHost: 'bob.example', requesterUserId: 'bob-id' } };
      await mintCapability({ requesterIdentity: { username: 'requester1', host: 'example.com' }, userId: 'u1', triggerEvent: forged, deps: { mall } });
      const offer = mall.calls.eventsCreated[0].content;
      assert.deepEqual([offer.requesterUsername, offer.requesterHost, 'requesterUserId' in offer], ['requester1', 'example.com', false]);
    });

    it('[COSI1] the offer copy\'s originStreamId is the server\'s: a client value is dropped, and only an app-scope stream of the trigger sets it', async () => {
      const identity = { username: 'requester1', host: 'example.com' };
      const forged = (streamIds) => ({ ...VALID_REQUEST_TRIGGER, streamIds, content: { ...VALID_REQUEST_TRIGGER.content, originStreamId: ':_cmc:apps:other-app:study' } });
      // A request written on an ordinary stream: no scope at all.
      let mall = fakeMall();
      await mintCapability({ requesterIdentity: identity, userId: 'u1', triggerEvent: forged(['diary']), deps: { mall } });
      assert.equal('originStreamId' in mall.calls.eventsCreated[0].content, false, JSON.stringify(mall.calls.eventsCreated[0].content));
      // On an app scope: that stream, whatever the client wrote.
      mall = fakeMall();
      await mintCapability({ requesterIdentity: identity, userId: 'u1', triggerEvent: forged(['diary', ':_cmc:apps:my-app:study-1']), deps: { mall } });
      assert.equal(mall.calls.eventsCreated[0].content.originStreamId, ':_cmc:apps:my-app:study-1');
    });

    it('[CC01] creates two per-capability streams + one offer event + one shared access', async () => {
      const mall = fakeMall();
      const result = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap123', now: () => 1000 },
      });
      assert.equal(result.capabilityId, 'cap123');
      assert.equal(result.offerStreamId, ':_cmc:_internal:offer:cap123');
      assert.equal(result.responsesStreamId, ':_cmc:_internal:responses:cap123');
      assert.equal(result.expiresAt, 1000 + DEFAULT_TTL_SECONDS);
      assert.equal(result.accessId, 'acc-1');
      assert.equal(result.capabilityUrl, 'https://tok-acc-1@example.com/');
      // Streams: offer + responses, in that order
      assert.equal(mall.calls.streamsCreated.length, 2);
      assert.equal(mall.calls.streamsCreated[0].id, ':_cmc:_internal:offer:cap123');
      assert.equal(mall.calls.streamsCreated[1].id, ':_cmc:_internal:responses:cap123');
      // Both under :_cmc:_internal
      for (const s of mall.calls.streamsCreated) {
        assert.equal(s.parentId, ':_cmc:_internal');
      }
      // Offer event populated
      assert.equal(mall.calls.eventsCreated.length, 1);
      assert.deepEqual(mall.calls.eventsCreated[0].streamIds, [':_cmc:_internal:offer:cap123']);
      assert.equal(mall.calls.eventsCreated[0].type, 'consent/request-cmc');
      // time stamped (mall.events.create does NOT default it the way
      // api-server's events.create method does — plugin must do it
      // explicitly or the event disappears from time-ordered queries
      // such as `cmc.waitForAccept`'s `sinceTime` filter).
      assert.equal(mall.calls.eventsCreated[0].time, 1000);
      // Access shape
      assert.equal(mall.calls.accessesCreated.length, 1);
      const acc = mall.calls.accessesCreated[0];
      assert.equal(acc.type, 'shared');
      assert.ok(acc.name.startsWith('__cmc-cap-'));
      assert.deepEqual(acc.permissions, [
        { streamId: ':_cmc:_internal:offer:cap123', level: 'read' },
        { streamId: ':_cmc:_internal:responses:cap123', level: 'create-only' },
      ]);
      assert.equal(acc.clientData.cmc.kind, 'capability');
      assert.equal(acc.clientData.cmc.capabilityId, 'cap123');
      assert.equal(acc.clientData.cmc.requestEventId, 'evt-trigger-1');
      assert.equal(acc.clientData.cmc.singleUse, true);
      assert.equal(acc.expires, 1000 + DEFAULT_TTL_SECONDS);
    });

    it('[CC27] ttlSeconds null mints an open-link access without expires; undefined still means the default', async () => {
      const mall = fakeMall();
      const result = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        ttlSeconds: null,
        mode: 'open-link',
        deps: { mall, idGen: () => 'capNull', now: () => 1000 },
      });
      assert.equal(result.expiresAt, null);
      assert.equal('expires' in mall.calls.accessesCreated[0], false);

      const mall2 = fakeMall();
      const result2 = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        ttlSeconds: undefined,
        mode: 'open-link',
        deps: { mall: mall2, idGen: () => 'capUndef', now: () => 1000 },
      });
      assert.equal(result2.expiresAt, 1000 + DEFAULT_TTL_SECONDS);
      assert.equal(mall2.calls.accessesCreated[0].expires, 1000 + DEFAULT_TTL_SECONDS);
    });

    it('[CC28] ttlSeconds null on a single-use capability throws before anything is created', async () => {
      const mall = fakeMall();
      await assert.rejects(
        mintCapability({
          requesterIdentity: { username: 'requester1', host: 'example.com' },
          userId: 'u1',
          triggerEvent: VALID_REQUEST_TRIGGER,
          ttlSeconds: null,
          deps: { mall, idGen: () => 'capBad', now: () => 1000 },
        }),
        /no-expiry capability requires open-link mode/
      );
      assert.equal(mall.calls.streamsCreated.length, 0);
      assert.equal(mall.calls.accessesCreated.length, 0);
    });

    it('[CC29] maxTtlSecondsFor: single-use is capped, open-link has no upper bound', () => {
      assert.equal(maxTtlSecondsFor('single-use'), MAX_TTL_SECONDS);
      assert.equal(maxTtlSecondsFor('open-link'), null);
    });

    it('[CC02] strips capabilityRequested + plugin-stamped fields from the offer event content', async () => {
      const mall = fakeMall();
      await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: {
          ...VALID_REQUEST_TRIGGER,
          content: {
            ...VALID_REQUEST_TRIGGER.content,
            capabilityRequested: true,
            capabilityUrl: 'should-not-leak',
            capabilityExpiresAt: 1234,
            status: 'pending',
            failure: { reason: 'should-not-leak' },
          },
        },
        deps: { mall, idGen: () => 'cap2', now: () => 1000 },
      });
      const offer = mall.calls.eventsCreated[0];
      assert.equal(offer.content.capabilityRequested, undefined);
      assert.equal(offer.content.capabilityUrl, undefined);
      assert.equal(offer.content.capabilityExpiresAt, undefined);
      assert.equal(offer.content.status, undefined);
      assert.equal(offer.content.failure, undefined);
      // But the actual request payload survives
      assert.deepEqual(offer.content.request, VALID_REQUEST_TRIGGER.content.request);
    });

    it('[CC38] a membership offer names the requester\'s account id (never a client value); any other offer carries none', async () => {
      const offerOf = async (request, extra = {}) => {
        const mall = fakeMall();
        await mintCapability({
          requesterIdentity: { username: 'requester1', host: 'example.com' },
          userId: 'u1',
          triggerEvent: { ...VALID_REQUEST_TRIGGER, content: { ...VALID_REQUEST_TRIGGER.content, request, ...extra } },
          deps: { mall, idGen: () => 'cap38', now: () => 1000 },
        });
        return mall.calls.eventsCreated[0].content;
      };
      const membership = { ...VALID_REQUEST_TRIGGER.content.request, membership: true };
      assert.equal((await offerOf(membership)).requesterUserId, 'u1');
      assert.equal((await offerOf(membership, { requesterUserId: 'someone-else' })).requesterUserId, 'u1', 'a client value is replaced');
      assert.equal('requesterUserId' in (await offerOf(VALID_REQUEST_TRIGGER.content.request, { requesterUserId: 'someone-else' })), false, 'removed from another offer');
      assert.equal('requesterUserId' in (await offerOf({ ...membership, membership: 'true' })), false, 'only a boolean true is a membership');
    });

    it('[CC03] honors a custom ttlSeconds', async () => {
      const mall = fakeMall();
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        ttlSeconds: 60,
        deps: { mall, idGen: () => 'cap3', now: () => 1000 },
      });
      assert.equal(r.expiresAt, 1060);
      assert.equal(mall.calls.accessesCreated[0].expires, 1060);
    });

    it('[CC04] rejects when triggerEvent is not consent/request-cmc', async () => {
      const mall = fakeMall();
      await assert.rejects(
        mintCapability({
          requesterIdentity: { username: 'requester1', host: 'example.com' },
          userId: 'u1',
          triggerEvent: { type: 'message/chat-cmc', content: {} },
          deps: { mall },
        }),
        /must be consent\/request-cmc/
      );
      assert.equal(mall.calls.streamsCreated.length, 0);
      assert.equal(mall.calls.accessesCreated.length, 0);
    });

    it('[CC05] uses serviceUrlBase fallback when access lacks apiEndpoint', async () => {
      // Override the fake to return an access without apiEndpoint.
      const mall = fakeMall();
      mall.accesses.create = async (userId, params) => ({
        id: 'acc-x',
        token: 'TOK',
        ...params,
      });
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap5', now: () => 1000, serviceUrlBase: 'https://example.com' },
      });
      assert.equal(r.capabilityUrl, 'https://TOK@example.com/');
    });

    it('[CC06] throws when access has no apiEndpoint AND no serviceUrlBase given', async () => {
      const mall = fakeMall();
      mall.accesses.create = async (userId, params) => ({ id: 'acc-x', token: 'TOK', ...params });
      await assert.rejects(
        mintCapability({
          requesterIdentity: { username: 'requester1', host: 'example.com' },
          userId: 'u1',
          triggerEvent: VALID_REQUEST_TRIGGER,
          deps: { mall },
        }),
        /no apiEndpoint and no serviceUrlBase/
      );
    });
  });

  describe('[CMCCAP-GC] gcCapability', () => {
    it('[CC07] deletes the access + both per-capability streams', async () => {
      const mall = fakeMall();
      await gcCapability({
        userId: 'u1',
        capabilityId: 'cap-gc',
        accessId: 'acc-gc',
        deps: { mall },
      });
      // Order: access first, then streams
      assert.deepEqual(mall.calls.deletes, [
        { kind: 'access', userId: 'u1', id: 'acc-gc' },
        { kind: 'stream', userId: 'u1', id: ':_cmc:_internal:offer:cap-gc' },
        { kind: 'stream', userId: 'u1', id: ':_cmc:_internal:responses:cap-gc' },
      ]);
    });

    it('[CC08] is idempotent — tolerates "not found" on access or streams', async () => {
      const mall = fakeMall();
      mall.accesses.delete = async () => { const e = new Error('access not found'); e.id = 'unknown-resource'; throw e; };
      mall.streams.delete = async () => { const e = new Error('stream not found'); e.id = 'unknown-resource'; throw e; };
      await gcCapability({
        userId: 'u1',
        capabilityId: 'cap-gc-2',
        accessId: 'acc-gc-2',
        deps: { mall },
      });
      // No throw — already-cleaned capability handled gracefully.
    });

    it('[CC09] re-throws unexpected errors (not "not found")', async () => {
      const mall = fakeMall();
      mall.accesses.delete = async () => { throw new Error('database unreachable'); };
      await assert.rejects(
        gcCapability({
          userId: 'u1',
          capabilityId: 'cap-gc-3',
          accessId: 'acc-gc-3',
          deps: { mall },
        }),
        /database unreachable/
      );
    });
  });

  describe('[CMCCAP-AE] buildApiEndpoint', () => {
    it('[CC10] inserts the token as URL username with a trailing slash', () => {
      assert.equal(
        buildApiEndpoint('https://example.com', 'AbC'),
        'https://AbC@example.com/'
      );
    });

    it('[CC11] supports a port', () => {
      assert.equal(
        buildApiEndpoint('https://example.com:8443/', 'AbC'),
        'https://AbC@example.com:8443/'
      );
    });

    it('[CC12] rejects non-absolute base', () => {
      assert.throws(() => buildApiEndpoint('example.com', 'AbC'), /absolute URL/);
    });

    it('[CC13] rejects empty token', () => {
      assert.throws(() => buildApiEndpoint('https://example.com', ''), /missing access token/);
    });
  });

  describe('[CMCCAP-ID] default capability id', () => {
    it('[CCID1] does not depend on Math.random and is URL-safe', () => {
      const original = Math.random;
      Math.random = () => 0.5;
      let a, b;
      try {
        a = defaultIdGen();
        b = defaultIdGen();
      } finally {
        Math.random = original;
      }
      assert.notEqual(a, b);
      assert.match(a, /^[A-Za-z0-9_-]{22,}$/);
    });
  });

  describe('[CMCCAP-LF] capability lifecycle', () => {
    it('[CC37] mint stamps `state: "open"` and default `mode: "single-use"` on clientData.cmc.capability', async () => {
      const mall = fakeMall();
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-lf-1', now: () => 5000 },
      });
      const acc = mall.accessesById.get(r.accessId);
      assert.equal(acc.clientData.cmc.capability.mode, 'single-use');
      assert.equal(acc.clientData.cmc.capability.state, 'open');
      assert.equal(acc.clientData.cmc.capability.stateChangedAt, 5000);
      // Legacy advisory flag preserved.
      assert.equal(acc.clientData.cmc.singleUse, true);
    });

    it('[CC15] mint stamps `mode: "open-link"` when triggerEvent.content.capability.mode === "open-link"', async () => {
      const mall = fakeMall();
      const openLinkTrigger = {
        ...VALID_REQUEST_TRIGGER,
        content: { ...VALID_REQUEST_TRIGGER.content, capability: { mode: 'open-link' } },
      };
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: openLinkTrigger,
        deps: { mall, idGen: () => 'cap-lf-2', now: () => 5000 },
      });
      const acc = mall.accessesById.get(r.accessId);
      assert.equal(acc.clientData.cmc.capability.mode, 'open-link');
      assert.equal(acc.clientData.cmc.capability.state, 'open');
      assert.equal(acc.clientData.cmc.singleUse, false);
    });

    it('[CC16] findCapabilityAccess returns the capability access by capabilityId', async () => {
      const mall = fakeMall();
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-lf-3', now: () => 5000 },
      });
      const found = await findCapabilityAccess({
        userId: 'u1', capabilityId: 'cap-lf-3', deps: { mall },
      });
      assert.equal(found.id, r.accessId);
    });

    it('[CC17] findCapabilityAccess returns null on miss', async () => {
      const mall = fakeMall();
      const found = await findCapabilityAccess({
        userId: 'u1', capabilityId: 'never-existed', deps: { mall },
      });
      assert.equal(found, null);
    });

    it('[CC18] markCapabilityConsumed flips state to "consumed" + bumps stateChangedAt', async () => {
      const mall = fakeMall();
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-lf-4', now: () => 5000 },
      });
      const result = await markCapabilityConsumed({
        userId: 'u1',
        capabilityId: 'cap-lf-4',
        deps: { mall, now: () => 9000 },
      });
      assert.equal(result.ok, true);
      const acc = mall.accessesById.get(r.accessId);
      assert.equal(acc.clientData.cmc.capability.state, 'consumed');
      assert.equal(acc.clientData.cmc.capability.stateChangedAt, 9000);
      assert.equal(mall.calls.accessesUpdated.length, 1);
    });

    it('[CC19] markCapabilityConsumed is idempotent (no-op when already consumed)', async () => {
      const mall = fakeMall();
      await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-lf-5', now: () => 5000 },
      });
      await markCapabilityConsumed({
        userId: 'u1', capabilityId: 'cap-lf-5', deps: { mall, now: () => 9000 },
      });
      const updatesBefore = mall.calls.accessesUpdated.length;
      const result = await markCapabilityConsumed({
        userId: 'u1', capabilityId: 'cap-lf-5', deps: { mall, now: () => 9999 },
      });
      assert.equal(result.ok, true);
      assert.equal(mall.calls.accessesUpdated.length, updatesBefore, 'second call should not issue an update');
    });

    it('[CC39] markCapabilityConsumed records which relationship consumed the link, as an opaque reference written once', async () => {
      const { consumedByRef } = require('../src/capability.ts');
      const mall = fakeMall();
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-lf-9', now: () => 5000 },
      });
      await markCapabilityConsumed({ userId: 'u1', capabilityId: 'cap-lf-9', consumedBy: 'rel-acc-a', deps: { mall, now: () => 9000 } });
      const acc = mall.accessesById.get(r.accessId);
      const cap = acc.clientData.cmc.capability;
      assert.equal(cap.consumedBy, consumedByRef('rel-acc-a'));
      assert.match(cap.consumedBy, /^[0-9a-f]{32}$/);
      // The capability's clientData is what `access-info` gives the link
      // holder: the relationship access id appears nowhere in it.
      assert.equal(JSON.stringify(acc.clientData).includes('rel-acc-a'), false);
      assert.notEqual(consumedByRef('rel-acc-a'), consumedByRef('rel-acc-b'));
      // A second consume, naming another relationship, rewrites nothing.
      const updatesBefore = mall.calls.accessesUpdated.length;
      const again = await markCapabilityConsumed({ userId: 'u1', capabilityId: 'cap-lf-9', consumedBy: 'rel-acc-b', deps: { mall, now: () => 9999 } });
      assert.equal(mall.calls.accessesUpdated.length, updatesBefore);
      // It says the link was found consumed, and by whom: the caller tells
      // its own consume from another's.
      assert.equal(again.ok, true);
      assert.equal(again.alreadyConsumed, true);
      assert.equal(again.consumedBy, consumedByRef('rel-acc-a'));
      assert.equal(mall.accessesById.get(r.accessId).clientData.cmc.capability.consumedBy, consumedByRef('rel-acc-a'));
      assert.equal(mall.accessesById.get(r.accessId).clientData.cmc.capability.stateChangedAt, 9000);
    });

    it('[CC20] markCapabilityConsumed returns ok:false when access not found', async () => {
      const mall = fakeMall();
      const result = await markCapabilityConsumed({
        userId: 'u1', capabilityId: 'no-such', deps: { mall },
      });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'capability-access-not-found');
    });

    // ---- lookup by id (the `createdBy` of an event written with the token) ----
    function withGetOne (mall) {
      mall.calls.gets = 0;
      const get = mall.accesses.get;
      mall.accesses.get = async (u, p) => { mall.calls.gets++; return get(u, p); };
      mall.accesses.getOne = async (_u, { id }) => mall.accessesById.get(id) ?? null;
      return mall;
    }

    it('[CC30] findCapabilityAccess reads the hinted access by id without scanning', async () => {
      const mall = withGetOne(fakeMall());
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-id-1', now: () => 5000 },
      });
      const found = await findCapabilityAccess({
        userId: 'u1', capabilityId: 'cap-id-1', accessId: r.accessId, deps: { mall },
      });
      assert.equal(found.id, r.accessId);
      assert.equal(mall.calls.gets, 0, 'no scan when the hint resolves');
    });

    it('[CC31] findCapabilityAccess falls back to the scan when the hint is not a capability access', async () => {
      const mall = withGetOne(fakeMall());
      const second = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-id-2b', now: () => 5000 },
      });
      const other = await mall.accesses.create('u1', { name: 'plain', clientData: {} });
      for (const hint of [other.id, 'no-such-access']) {
        const found = await findCapabilityAccess({
          userId: 'u1', capabilityId: 'cap-id-2b', accessId: hint, deps: { mall },
        });
        assert.equal(found.id, second.accessId, 'hint ' + hint);
      }
      assert.equal(mall.calls.gets, 2);
    });

    it('[CC36] a hint naming the capability access of ANOTHER invite resolves nothing', async () => {
      // An answer written through one link's token must not reach another invite
      // by naming its capabilityId in the content.
      const mall = withGetOne(fakeMall());
      const first = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-id-6a', now: () => 5000 },
      });
      await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-id-6b', now: () => 5000 },
      });
      const found = await findCapabilityAccess({
        userId: 'u1', capabilityId: 'cap-id-6b', accessId: first.accessId, deps: { mall },
      });
      assert.equal(found, null);
      assert.equal(mall.calls.gets, 0);
    });

    it('[CC32] setRequestEventIdOnAccess reads the access by id, no scan', async () => {
      const mall = withGetOne(fakeMall());
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-id-3', now: () => 5000 },
      });
      const res = await setRequestEventIdOnAccess({
        userId: 'u1', accessId: r.accessId, requestEventId: 'req-3', deps: { mall },
      });
      assert.equal(res.ok, true);
      assert.equal(mall.accessesById.get(r.accessId).clientData.cmc.requestEventId, 'req-3');
      assert.equal(mall.calls.gets, 0);
    });

    it('[CC33] without getOne on the mall the hint is ignored and the scan is used', async () => {
      const mall = fakeMall();
      const r = await mintCapability({
        requesterIdentity: { username: 'requester1', host: 'example.com' },
        userId: 'u1',
        triggerEvent: VALID_REQUEST_TRIGGER,
        deps: { mall, idGen: () => 'cap-id-4', now: () => 5000 },
      });
      const found = await findCapabilityAccess({
        userId: 'u1', capabilityId: 'cap-id-4', accessId: r.accessId, deps: { mall },
      });
      assert.equal(found.id, r.accessId);
    });

    // ---- who joined an open-link: the live relationship accesses ----
    async function addRelationship (mall, capabilityId, counterparty) {
      return mall.accesses.create('u1', {
        name: 'cmc-back-channel-' + counterparty.username,
        clientData: { cmc: { role: 'counterparty', capabilityId, counterparty } },
      });
    }

    it('[CC34] findLiveRelationshipForCapability matches on the normalized key (case + host slug)', async () => {
      const mall = fakeMall();
      const rel = await addRelationship(mall, 'cap-live-1', { username: 'Alice', host: 'A.Example.com' });
      await addRelationship(mall, 'cap-live-1', { username: 'bob', host: 'b.example.com' });
      const found = await findLiveRelationshipForCapability({
        userId: 'u1', capabilityId: 'cap-live-1', counterparty: { username: 'alice', host: 'a.example.com' }, deps: { mall },
      });
      assert.equal(found.id, rel.id);
    });

    it('[CC35] findLiveRelationshipForCapability ignores other capabilities, role-less accesses and bad input', async () => {
      const mall = fakeMall();
      await addRelationship(mall, 'cap-live-other', { username: 'alice', host: 'a.example.com' });
      await mall.accesses.create('u1', {
        name: 'no-role', clientData: { cmc: { capabilityId: 'cap-live-2', counterparty: { username: 'alice', host: 'a.example.com' } } },
      });
      const alice = { username: 'alice', host: 'a.example.com' };
      assert.equal(await findLiveRelationshipForCapability({
        userId: 'u1', capabilityId: 'cap-live-2', counterparty: alice, deps: { mall },
      }), null);
      for (const counterparty of [null, {}, { username: 'alice' }, { username: '', host: 'a.example.com' }]) {
        assert.equal(await findLiveRelationshipForCapability({
          userId: 'u1', capabilityId: 'cap-live-other', counterparty, deps: { mall },
        }), null);
      }
    });
  });
});
