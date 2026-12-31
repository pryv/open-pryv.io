/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: JSON fetched from a peer that holds a lone UTF-16 surrogate.
 *
 * [CMCPJ] covers the check itself (peerJson.ts) and each reader of a peer
 * answer: the capability's offer (accept and refuse), the error body of a
 * failed offer read, the answer to a delivery (postToPeer / requestPeer) and
 * the granted access's `access-info` (grant confirmer). Fake fetch and mall.
 */

const assert = require('node:assert/strict');
const { peerJsonProblem, PEER_JSON_MAX_DEPTH } = require('../src/peerJson.ts');
const { readOfferViaCapability } = require('../src/acceptOrchestration.ts');
const { postToPeer, requestPeer } = require('../src/outbound.ts');
const { createGrantConfirmer, grantFailureOf } = require('../src/counterpartyIdentity.ts');
const { handleAccept, handleRefuse } = require('../src/handleAccept.ts');
const { assertOutboundUrl, fakeUpdateWithMerge } = require('./_fake-assertions.cjs');

const HIGH = '\ud800';
const LOW = '\udc00';
const EMOJI = '😀';
const NUL = '\u0000';

// The fake's text() is JSON.stringify of the body, which writes a lone
// surrogate as its `\uXXXX` escape: what a peer sends on the wire.
function fakeFetch (responses, { textless = false } = {}) {
  const calls = [];
  let idx = 0;
  return {
    fetch (url, init) {
      assertOutboundUrl(url, init);
      calls.push({ url, init });
      const spec = Array.isArray(responses) ? responses[idx++] : responses;
      const res = {
        status: spec.status,
        headers: { get: () => null },
        ok: spec.status >= 200 && spec.status < 300,
        async json () { return JSON.parse(JSON.stringify(spec.body)); },
      };
      if (!textless) res.text = async () => JSON.stringify(spec.body);
      return Promise.resolve(res);
    },
    calls,
  };
}

function fakeMall () {
  const calls = { accessesCreated: [], accessesDeleted: [], streamsCreated: [] };
  return {
    calls,
    accesses: {
      async create (userId, params) {
        calls.accessesCreated.push(params);
        return { id: 'acc-' + calls.accessesCreated.length, token: 'tok', apiEndpoint: 'https://tok-grant@recipient.example.com/', ...params };
      },
      async delete (userId, params) { calls.accessesDeleted.push(params); },
      async get () { return []; },
    },
    events: {
      async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); },
      async update () {},
    },
    streams: {
      async create (userId, params) { calls.streamsCreated.push(params); return { id: params.id }; },
    },
  };
}

function offer (mutate) {
  const o = {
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
  if (mutate != null) mutate(o);
  return o;
}

// Every place of an offer that reaches the data grant (its name, clientData,
// permissions) or the streams provisioned for it.
// [code letter, label, mutation, path named in the refusal].
const CARRIERS = [
  ['a', 'originStreamId', (o) => { o.content.originStreamId = ':_cmc:apps:example-app:a' + HIGH; }, 'events[0].content.originStreamId'],
  ['b', 'requesterMeta.appId', (o) => { o.content.requesterMeta.appId = 'app' + LOW; }, 'events[0].content.requesterMeta.appId'],
  ['c', 'the offer event id', (o) => { o.id = 'evt' + HIGH; }, 'events[0].id'],
  ['d', 'requesterMeta.displayName', (o) => { o.content.requesterMeta.displayName = 'Dr ' + LOW + 'x'; }, 'events[0].content.requesterMeta.displayName'],
  ['e', 'a permission stream id', (o) => { o.content.request.permissions[0].streamId = 'fert' + HIGH; }, 'events[0].content.request.permissions[0].streamId'],
  ['f', 'membership.requestedScopes (a membership permission)', (o) => { o.content.request.membership = true; o.content.request.permissions = [{ streamId: ':_cmc:apps:team' + LOW, level: 'contribute' }]; }, 'events[0].content.request.permissions[0].streamId'],
  ['g', 'requesterUserId (memberUserId)', (o) => { o.content.requesterUserId = 'u' + HIGH; }, 'events[0].content.requesterUserId'],
  ['h', 'an object key', (o) => { o.content.requesterMeta['k' + HIGH] = 'v'; }, 'events[0].content.requesterMeta["k?"]'],
];
// The same places with a NUL character (PostgreSQL refuses it in jsonb and text).
const NUL_CARRIERS = [
  ['a', 'originStreamId', (o) => { o.content.originStreamId = ':_cmc:apps:example-app:a' + NUL; }, 'events[0].content.originStreamId'],
  ['b', 'the offer event id', (o) => { o.id = 'evt' + NUL; }, 'events[0].id'],
  ['c', 'an object key', (o) => { o.content.requesterMeta['k' + NUL] = 'v'; }, 'events[0].content.requesterMeta["k?"]'],
];

const ACCEPT_TRIGGER = { id: 'evt-accept', type: 'consent/accept-cmc', content: { capabilityUrl: 'https://Tok@example.com/' } };
const REFUSE_TRIGGER = { id: 'evt-refuse', type: 'consent/refuse-cmc', content: { capabilityUrl: 'https://Tok@example.com/' } };
const SELF = { username: 'alice', host: 'recipient.example.com' };

describe('[CMCPJ] cmc: JSON fetched from a peer holding a lone UTF-16 surrogate', () => {
  before(async () => {
    require('test-helpers/src/api-server-tests-config.ts');
    await require('business/src/system-streams/index.ts').init();
  });

  describe('[CMCPJ-CHECK] peerJsonProblem', () => {
    it('[PJS1] names a lone surrogate in a value or a key, at any depth, in printable ASCII; valid text passes', () => {
      assert.equal(peerJsonProblem({ a: [{ b: 'x' + EMOJI }], c: null, d: 1 }), null);
      assert.equal(peerJsonProblem(null), null);
      assert.equal(peerJsonProblem('�'), null);
      assert.match(peerJsonProblem({ a: [{ b: 'x' + HIGH }] }), /^a\[0\]\.b holds a lone UTF-16 surrogate/);
      assert.match(peerJsonProblem({ a: { [LOW + 'k']: 1 } }), /^a\["\?k"\] holds a lone UTF-16 surrogate/);
      assert.match(peerJsonProblem(EMOJI[1] + EMOJI[0]), /^\(root\) holds/);
      assert.equal(peerJsonProblem({ a: ['x' + NUL] }), 'a[0] holds a NUL character (U+0000), which cannot be stored');
      for (const s of [peerJsonProblem({ [HIGH.repeat(500)]: 1 }), peerJsonProblem({ a: '‮' + HIGH })]) {
        assert.match(s, /^[\x20-\x7e]+$/);
        assert.ok(s.length < 400, s);
      }
    });

    it('[PJS2] refuses nesting deeper than its bound, which is twice the API input bound', () => {
      assert.equal(PEER_JSON_MAX_DEPTH, 128);
      let deep = 'x';
      for (let i = 0; i < PEER_JSON_MAX_DEPTH; i++) deep = [deep];
      assert.equal(peerJsonProblem(deep), null);
      assert.match(peerJsonProblem([deep]), /nested more than 128 levels/);
    });
  });

  describe('[CMCPJ-OFFER] the capability offer', () => {
    for (const [letter, label, mutate, path] of CARRIERS) {
      it('[PJ3' + letter + '] an offer holding one in ' + label + ' is refused whole, the path named', async () => {
        const { fetch } = fakeFetch({ status: 200, body: { events: [offer(mutate)] } });
        await assert.rejects(
          readOfferViaCapability({ capabilityUrl: 'https://Tok@example.com/', deps: { fetch } }),
          (err) => {
            assert.equal(err.id, 'cmc-handler-offer-read-failed');
            assert.ok(err.message.includes(path + ' holds a lone UTF-16 surrogate'), err.message);
            assert.match(err.message, /^[\x20-\x7e]+$/);
            return true;
          }
        );
      });
    }

    for (const [letter, label, mutate, path] of NUL_CARRIERS) {
      it('[PJ13' + letter + '] an offer holding a NUL in ' + label + ' is refused whole, the place named', async () => {
        const { fetch } = fakeFetch({ status: 200, body: { events: [offer(mutate)] } });
        await assert.rejects(
          readOfferViaCapability({ capabilityUrl: 'https://Tok@example.com/', deps: { fetch } }),
          (err) => err.id === 'cmc-handler-offer-read-failed' && err.message.includes(path + ' holds a NUL character (U+0000)')
        );
      });
    }

    it('[PJS14] an offer nested deeper than 128 levels is refused through the offer read, with the reason', async () => {
      let deep = 'x';
      for (let i = 0; i < PEER_JSON_MAX_DEPTH; i++) deep = [deep];
      const { fetch } = fakeFetch({ status: 200, body: { events: [offer((o) => { o.content.extra = deep; })] } });
      await assert.rejects(
        readOfferViaCapability({ capabilityUrl: 'https://Tok@example.com/', deps: { fetch } }),
        (err) => err.id === 'cmc-handler-offer-read-failed' && /it is nested more than 128 levels deep$/.test(err.message)
      );
    });

    it('[PJS15] the reason is retried by the retry loop, as the other unreadable offers', () => {
      const { isRetryableReason } = require('../src/retryQueue.ts');
      assert.equal(isRetryableReason('cmc-handler-offer-read-failed', { message: 'x' }), true);
      assert.equal(isRetryableReason('cmc-capability-empty', { message: 'x' }), true);
    });

    it('[PJS4] the same through a response that only answers json(); an offer with emoji is read', async () => {
      const bad = fakeFetch({ status: 200, body: { events: [offer(CARRIERS[1][2])] } }, { textless: true });
      await assert.rejects(readOfferViaCapability({ capabilityUrl: 'https://Tok@example.com/', deps: { fetch: bad.fetch } }),
        (err) => err.id === 'cmc-handler-offer-read-failed');
      const good = fakeFetch({ status: 200, body: { events: [offer((o) => { o.content.requesterMeta.displayName = 'Dr ' + EMOJI; o.content.requesterMeta.appId = 'app-' + EMOJI; })] } });
      const read = await readOfferViaCapability({ capabilityUrl: 'https://Tok@example.com/', deps: { fetch: good.fetch } });
      assert.equal(read.content.requesterMeta.displayName, 'Dr ' + EMOJI);
    });

    it('[PJS5] the error body of a failed offer read is dropped when it holds one; the status and its id are kept', async () => {
      const { fetch } = fakeFetch({ status: 401, body: { error: { id: 'invalid-access-token', message: 'x' + HIGH } } });
      await assert.rejects(readOfferViaCapability({ capabilityUrl: 'https://Tok@example.com/', deps: { fetch } }), (err) => {
        assert.equal(err.id, 'cmc-capability-invalid');
        assert.equal(err.status, 401);
        assert.equal(err.body, null);
        return true;
      });
      const plain = fakeFetch({ status: 401, body: { error: { id: 'invalid-access-token' } } });
      await assert.rejects(readOfferViaCapability({ capabilityUrl: 'https://Tok@example.com/', deps: { fetch: plain.fetch } }),
        (err) => err.body?.error?.id === 'invalid-access-token');
    });

    for (const [letter, label, mutate] of CARRIERS) {
      it('[PJ6' + letter + '] accept: an offer holding one in ' + label + ' fails the accept, nothing is created', async () => {
        const mall = fakeMall();
        const { fetch, calls } = fakeFetch([{ status: 200, body: { events: [offer(mutate)] } }]);
        const r = await handleAccept({ userId: 'u1', triggerEvent: ACCEPT_TRIGGER, selfIdentity: SELF, deps: { mall, fetch } });
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'cmc-handler-offer-read-failed');
        assert.match(r.detail.message, /holds a lone UTF-16 surrogate/);
        assert.equal(mall.calls.accessesCreated.length, 0);
        assert.equal(mall.calls.streamsCreated.length, 0);
        assert.equal(calls.length, 1, 'nothing is delivered');
      });
    }

    it('[PJS7] refuse: an offer holding one fails the refusal with the same reason, nothing is delivered', async () => {
      const { fetch, calls } = fakeFetch([{ status: 200, body: { events: [offer(CARRIERS[0][2])] } }]);
      const r = await handleRefuse({ userId: 'u1', triggerEvent: REFUSE_TRIGGER, selfIdentity: SELF, deps: { mall: fakeMall(), fetch } });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-offer-read-failed');
      assert.equal(calls.length, 1);
    });

    it('[PJS8] accept: an offer with emoji in displayName and appId is accepted and its app-code kept', async () => {
      const mall = fakeMall();
      const emojiOffer = offer((o) => { o.content.requesterMeta.displayName = 'Dr ' + EMOJI; o.content.requesterMeta.appId = 'app-' + EMOJI; });
      const { fetch } = fakeFetch([{ status: 200, body: { events: [emojiOffer] } }, { status: 201, body: { event: { id: 'r1' } } }]);
      const r = await handleAccept({ userId: 'u1', triggerEvent: ACCEPT_TRIGGER, selfIdentity: SELF, deps: { mall, fetch } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(mall.calls.accessesCreated[0].clientData.cmc.appCode, 'app-' + EMOJI);
    });
  });

  describe('[CMCPJ-DELIVERY] the answer to a delivery', () => {
    for (const [letter, status, ok, reason] of [['a', 201, true, undefined], ['b', 400, false, 'http-4xx'], ['c', 503, false, 'http-5xx']]) {
      it('[PJ9' + letter + '] a ' + status + ' answer holding one reads as no body, the outcome is kept, the check is logged', async () => {
        const warned = [];
        const logger = { warn: (msg, meta) => warned.push({ msg, meta }), debug () {} };
        const { fetch } = fakeFetch({ status, body: { error: { id: 'x', message: 'a' + HIGH } } });
        const r = await postToPeer({ apiEndpoint: 'https://Tok@example.com/', path: 'events', body: {}, deps: { fetch, logger } });
        assert.equal(r.ok, ok);
        assert.equal(r.status, status);
        if (reason != null) assert.equal(r.reason, reason);
        assert.equal(r.body, null);
        const w = warned.find((x) => x.msg === 'cmc/outbound: peer answer not used');
        assert.ok(w != null, JSON.stringify(warned));
        assert.match(w.meta.problem, /^error\.message holds a lone UTF-16 surrogate/);
      });
    }

    it('[PJS16] an answer holding a NUL reads as no body too', async () => {
      const { fetch } = fakeFetch({ status: 400, body: { error: { id: 'x', message: 'bad ' + NUL } } });
      const r = await postToPeer({ apiEndpoint: 'https://Tok@example.com/', path: 'events', body: {}, deps: { fetch } });
      assert.equal(r.reason, 'http-4xx');
      assert.equal(r.body, null);
    });

    it('[PJS10] requestPeer (GET) applies the same; an answer with emoji is kept as is', async () => {
      const bad = fakeFetch({ status: 200, body: { accesses: [{ id: 'a1', clientData: { k: LOW } }] } });
      const r = await requestPeer({ apiEndpoint: 'https://Tok@example.com/', method: 'GET', path: 'accesses', deps: { fetch: bad.fetch } });
      assert.equal(r.ok, true);
      assert.equal(r.body, null);
      const good = fakeFetch({ status: 200, body: { accesses: [{ id: 'a1', name: 'n' + EMOJI }] } });
      const g = await requestPeer({ apiEndpoint: 'https://Tok@example.com/', method: 'GET', path: 'accesses', deps: { fetch: good.fetch } });
      assert.deepEqual(g.body, { accesses: [{ id: 'a1', name: 'n' + EMOJI }] });
    });

    it('[PJS11] accept: a 4xx answer to the delivery holding one is rejected without its body, and the grant is rolled back', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 200, body: { events: [offer()] } },
        { status: 400, body: { error: { id: 'invalid-parameters-format', message: 'a' + HIGH } } },
      ]);
      const r = await handleAccept({ userId: 'u1', triggerEvent: ACCEPT_TRIGGER, selfIdentity: SELF, deps: { mall, fetch } });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-delivery-rejected');
      assert.equal(r.detail.status, 400);
      assert.equal(r.detail.body, null);
      assert.equal(mall.calls.accessesDeleted.length, 1);
    });
  });

  describe('[CMCPJ-GRANT] the granted access read by the requester (access-info)', () => {
    const params = {
      grantedApiEndpoint: 'https://Tok@accepter.example.com/',
      requester: { username: 'alice', host: 'requester.example.com' },
      accepter: { username: 'bob', host: 'accepter.example.com' },
      role: 'counterparty',
    };
    function accessInfo (extra) {
      return { clientData: { cmc: { role: 'counterparty', counterparty: { username: 'alice', host: 'requester.example.com' }, ...extra } }, user: { username: 'bob' } };
    }

    it('[PJS12] an answer holding one is an unreadable answer (retried), one with emoji is confirmed', async () => {
      const bad = fakeFetch({ status: 200, body: accessInfo({ note: 'x' + HIGH }) });
      const v = await createGrantConfirmer({ fetch: bad.fetch })(params);
      assert.deepEqual(v, { ok: false, reason: 'unavailable', cause: 'not-valid-json-text', detail: { cause: 'not-valid-json-text' } });
      assert.deepEqual(grantFailureOf(v), { ok: false, reason: 'cmc-incoming-accept-grant-unreadable', detail: { cause: 'not-valid-json-text' } });
      const good = fakeFetch({ status: 200, body: accessInfo({ note: 'x' + EMOJI }) });
      assert.deepEqual(await createGrantConfirmer({ fetch: good.fetch })(params), { ok: true });
    });
  });
});
