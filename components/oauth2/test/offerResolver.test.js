/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [OAUTH-OFR] OAuth2 — cmc offer resolution.
 *
 * Covers the short-lived resolution cache (outbound-amplification blunt)
 * and the embed bounds that keep an over-large offer out of the signed
 * state (permission-entry count + embedded text volume).
 */

const assert = require('node:assert/strict');
const { resolveOffer, clearOfferCache, OfferResolveError } = require('../src/offerResolver.ts');

const CAP_URL = 'https://CapTok@myapp.example.com/';

function offerFetch (offerEvent) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return { status: 200, json: async () => ({ events: [offerEvent] }) };
  };
  fn.calls = calls;
  return fn;
}

function baseOffer (overrides = {}) {
  return {
    id: 'ev-offer-1',
    type: 'consent/request-cmc',
    content: {
      capabilityId: 'cap-1',
      request: {
        title: { en: 'A study' },
        consent: { en: 'I agree.' },
        permissions: [{ streamId: 'health', level: 'read' }],
        ...overrides.request,
      },
      ...overrides.content,
    },
  };
}

describe('[OAUTH-OFR] offer resolution', () => {
  beforeEach(() => clearOfferCache());

  describe('[OAUTH-OFR-CACHE] short-lived resolution cache', () => {
    it('[OFR-C1] two resolves of the same offer collapse to ONE outbound read', async () => {
      const fetchFn = offerFetch(baseOffer());
      const a = await resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } });
      const b = await resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } });
      assert.equal(fetchFn.calls.length, 1, 'second resolve must be served from cache');
      assert.deepEqual(a.permissions, b.permissions);
      assert.equal(b.offerEventId, 'ev-offer-1');
    });

    it('[OFR-C2] clearOfferCache forces a fresh outbound read', async () => {
      const fetchFn = offerFetch(baseOffer());
      await resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } });
      clearOfferCache();
      await resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } });
      assert.equal(fetchFn.calls.length, 2);
    });

    it('[OFR-C3] a different offer name is a distinct cache key', async () => {
      const fetchFn = offerFetch(baseOffer());
      await resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } });
      await resolveOffer({ offerName: 'study-B', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } });
      assert.equal(fetchFn.calls.length, 2);
    });
  });

  describe('[OAUTH-OFR-GUARD] the destination is checked', () => {
    const { setPeerTransportForTests, getPeerTransportForTests } = require('business/src/outbound/peerFetch.ts');
    let previous, originalFetch;
    beforeEach(() => { previous = getPeerTransportForTests(); originalFetch = globalThis.fetch; });
    afterEach(() => { setPeerTransportForTests(previous); globalThis.fetch = originalFetch; });

    it('[OFR-G1] without a fetch given, the offer is read through the guarded client, never the global one', async () => {
      const fetchFn = offerFetch(baseOffer());
      globalThis.fetch = async () => { throw new Error('the global fetch was used'); };
      setPeerTransportForTests(fetchFn);
      const offer = await resolveOffer({ offerName: 'study-G', capabilityUrl: CAP_URL });
      assert.equal(offer.offerEventId, 'ev-offer-1');
      assert.equal(fetchFn.calls.length, 1);
    });

    it('[OFR-G2] a private, loopback or http destination is refused before any call, with a generic description', async () => {
      const fetchFn = offerFetch(baseOffer());
      globalThis.fetch = fetchFn;
      setPeerTransportForTests(fetchFn);
      for (const capabilityUrl of ['https://t@192.168.1.1/', 'https://t@10.0.0.7:8443/x/', 'https://t@169.254.169.254/', 'http://t@myapp.example.com/']) {
        await assert.rejects(resolveOffer({ offerName: 'study-G', capabilityUrl }), (e) => {
          assert.ok(e instanceof OfferResolveError);
          assert.equal(e.cmcErrorId, 'cmc-capability-destination-refused');
          assert.equal(e.message, 'offer "study-G" cannot be resolved: its URL may not be called');
          return true;
        });
      }
      assert.equal(fetchFn.calls.length, 0);
    });
  });

  describe('[OAUTH-OFR-TEXT] an offer holding text that cannot be stored', () => {
    it('[OFR-T1] a lone UTF-16 surrogate or a NUL in the offer → OfferResolveError (invalid_scope at the edge), its id and place named', async () => {
      for (const [value, what] of [['Dr \ud800', 'a lone UTF-16 surrogate'], ['Dr \u0000', 'a NUL character']]) {
        clearOfferCache();
        const fetchFn = offerFetch(baseOffer({ content: { requesterMeta: { displayName: value } } }));
        await assert.rejects(
          resolveOffer({ offerName: 'study-T', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } }),
          (err) => {
            assert.ok(err instanceof OfferResolveError, String(err));
            assert.equal(err.cmcErrorId, 'cmc-handler-offer-read-failed');
            assert.ok(err.message.includes('events[0].content.requesterMeta.displayName holds ' + what), err.message);
            return true;
          }
        );
      }
      const ok = await resolveOffer({ offerName: 'study-T2', capabilityUrl: CAP_URL, deps: { fetch: offerFetch(baseOffer({ content: { requesterMeta: { displayName: 'Dr 😀' } } })) } });
      assert.equal(ok.requesterMeta.displayName, 'Dr 😀');
    });
  });

  describe('[OAUTH-OFR-DUP] one level per stream', () => {
    it('[OFR-D1] an offer naming one stream twice (any spelling) is refused with a generic description', async () => {
      for (const permissions of [
        [{ streamId: 'health', level: 'read' }, { streamId: 'health', level: 'contribute' }],
        [{ streamId: 'health', level: 'read' }, { streamId: ':local:health', level: 'read' }],
      ]) {
        clearOfferCache();
        await assert.rejects(
          resolveOffer({ offerName: 'study-D', capabilityUrl: CAP_URL, deps: { fetch: offerFetch(baseOffer({ request: { permissions } })) } }),
          (err) => err instanceof OfferResolveError && /conflicting permissions on a requested resource/.test(err.message) && !err.message.includes('health'));
      }
    });
  });

  describe('[OAUTH-OFR-BOUND] embed bounds', () => {
    it('[OFR-B1] too many permission entries → OfferResolveError (invalid_scope at edge)', async () => {
      const perms = [];
      for (let i = 0; i < 101; i++) perms.push({ streamId: 'stream-' + i, level: 'read' });
      const fetchFn = offerFetch(baseOffer({ request: { title: { en: 'x' }, permissions: perms } }));
      await assert.rejects(
        resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } }),
        (err) => err instanceof OfferResolveError && /too many permission entries/.test(err.message)
      );
    });

    it('[OFR-B2] exactly 100 permission entries is accepted', async () => {
      const perms = [];
      for (let i = 0; i < 100; i++) perms.push({ streamId: 'stream-' + i, level: 'read' });
      const fetchFn = offerFetch(baseOffer({ request: { title: { en: 'x' }, permissions: perms } }));
      const r = await resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } });
      assert.equal(r.permissions.length, 100);
    });

    it('[OFR-B3] oversize embedded text → OfferResolveError', async () => {
      const huge = 'x'.repeat(9 * 1024);
      const fetchFn = offerFetch(baseOffer({ request: { title: { en: 'x' }, description: { en: huge }, permissions: [{ streamId: 'health', level: 'read' }] } }));
      await assert.rejects(
        resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } }),
        (err) => err instanceof OfferResolveError && /embeds too much text/.test(err.message)
      );
    });
  });

  describe('[OAUTH-OFR-MASK] exclusion masks (level:none) are rejected at the edge', () => {
    // An offered `level:none` entry is an exclusion mask: dropping it at the
    // consent screen WIDENS access past the offer (it inverts the "granted ⊆
    // offered, dropping = narrowing" rule). Reject such offers at resolution,
    // before a signed state is ever minted.
    it('[OFR-M1] an offer masking a stream (broad read + medical:none) → OfferResolveError', async () => {
      const perms = [{ streamId: '*', level: 'read' }, { streamId: 'medical-private', level: 'none' }];
      const fetchFn = offerFetch(baseOffer({ request: { title: { en: 'x' }, permissions: perms } }));
      await assert.rejects(
        resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } }),
        (err) => err instanceof OfferResolveError && /not allowed in a consent offer/.test(err.message)
      );
    });

    it('[OFR-M2] a positive-only offer still resolves', async () => {
      const perms = [{ streamId: 'health', level: 'read' }, { streamId: 'diary', level: 'contribute' }];
      const fetchFn = offerFetch(baseOffer({ request: { title: { en: 'x' }, permissions: perms } }));
      const r = await resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } });
      assert.equal(r.permissions.length, 2);
    });
  });

  describe('[OAUTH-OFR-OPTIN] the optIn display annotation rides through resolution', () => {
    // `optIn` says the consent screen opens the entry unselected. The
    // resolver must carry it into the signed state untouched, exactly as
    // it carries `mandatory`, or the screen loses the distinction between
    // an opt-in entry and a pre-selected one.
    it('[OFR-O1] optIn and mandatory are both preserved by resolveOffer', async () => {
      const perms = [
        { streamId: 'health', level: 'read', mandatory: true },
        { streamId: 'diary', level: 'contribute' },
        { streamId: 'location', level: 'read', optIn: true },
      ];
      const fetchFn = offerFetch(baseOffer({ request: { title: { en: 'x' }, permissions: perms } }));
      const r = await resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } });
      assert.deepEqual(r.permissions, perms);
    });

    it('[OFR-O2] an entry marked both mandatory and optIn is rejected at the edge', async () => {
      // The contradiction is refused where every other malformed offer is
      // refused: at resolution, before a signed state exists.
      const perms = [{ streamId: 'location', level: 'read', mandatory: true, optIn: true }];
      const fetchFn = offerFetch(baseOffer({ request: { title: { en: 'x' }, permissions: perms } }));
      await assert.rejects(
        resolveOffer({ offerName: 'study-A', capabilityUrl: CAP_URL, deps: { fetch: fetchFn } }),
        (err) => err instanceof OfferResolveError && /contradict/.test(err.message)
      );
    });
  });
});
