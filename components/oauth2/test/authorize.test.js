/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [OAUTH-AUTH] OAuth2 — GET /oauth2/authorize handler.
 *
 * Exercises the validate-then-redirect flow against a fake
 * PlatformDB-backed clientRegistry. There is no cross-core forwarding
 * (the issuer is per core), so none is tested here.
 */

const assert = require('node:assert/strict');
const { handleAuthorize } = require('../src/routes/authorize.ts');
const { verifyState } = require('../src/signedState.ts');
const { clearOfferCache } = require('../src/offerResolver.ts');

const ADMIN_KEY = 'admin-key-for-tests';
const STATE_KEY = 'state-key-for-tests-0123456789abcdef';
const ISSUER = 'https://reg.pryv.me';
const CONSENT_URL = 'https://auth.pryv.me/oauth2-authorize';

function fakeConfig (overrides = {}) {
  const m = {
    'service:api': ISSUER,
    'auth:adminAccessKey': ADMIN_KEY,
    'oauth:stateKey': STATE_KEY,
    'oauth:consentUrl': CONSENT_URL,
    ...overrides,
  };
  return { get: (k) => m[k] };
}

function fakePlatform (clients = {}) {
  const store = new Map();
  for (const [id, meta] of Object.entries(clients)) {
    store.set('oauth-client/' + id, JSON.stringify({
      clientId: id,
      grantTypes: ['authorization_code'],
      ...meta,
    }));
  }
  return {
    async setPlatformKv (k, v) { store.set(k, v); },
    async getPlatformKv (k) { return store.has(k) ? store.get(k) : null; },
    async deletePlatformKv (k) { store.delete(k); },
    async listPlatformKvKeys (p) { return Array.from(store.keys()).filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return Array.from(store.entries()).filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
  };
}

function fakeRes () {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader (k, v) { this.headers[k.toLowerCase()] = v; },
    end (b) { this.body = b ?? ''; this.ended = true; },
  };
  return res;
}

function fakeReq (query = {}) {
  return { method: 'GET', query };
}

const DEFAULT_CAP_URL = 'https://DefCapTok@myapp.example.com/';

const VALID_CLIENT = {
  redirectUris: ['https://app.example/cb'],
  scope: ['cmc:study-A', 'cmc:study-B'],
  cmcOffers: {
    'study-A': { capabilityUrl: DEFAULT_CAP_URL },
    'study-B': { capabilityUrl: DEFAULT_CAP_URL },
  },
};

const VALID_QUERY = {
  client_id: 'myapp',
  redirect_uri: 'https://app.example/cb',
  response_type: 'code',
  state: 'csrf-abc',
  code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  code_challenge_method: 'S256',
  scope: 'cmc:study-A',
};

// Minimal offer served by the fake capability read — happy-path tests
// inject this as deps.offerFetch.
function defaultOfferFetch () {
  return async () => ({
    status: 200,
    json: async () => ({
      events: [{
        id: 'ev-offer-default',
        type: 'consent/request-cmc',
        content: {
          capabilityId: 'cap-default',
          request: {
            title: { en: 'Default offer' },
            consent: { en: 'I agree.' },
            permissions: [{ streamId: 'health', level: 'read' }],
          },
        },
      }],
    }),
  });
}

describe('[OAUTH-AUTH] /oauth2/authorize handler', () => {
  // The offer resolver caches successful reads briefly to blunt outbound
  // amplification; clear it between cases so each starts from a known
  // (uncached) state and outbound-call counts stay deterministic.
  beforeEach(() => clearOfferCache());

  describe('[OAUTH-AUTH-OK] happy path', () => {
    it('[OA-OK1] valid request 302s to consent URL with signed state', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform, offerFetch: defaultOfferFetch() });
      const res = fakeRes();
      await handler(fakeReq(VALID_QUERY), res);
      assert.equal(res.statusCode, 302);
      const loc = res.headers.location;
      assert.ok(loc.startsWith(CONSENT_URL + '?state='));
      assert.match(loc, /&pryvApi=https%3A%2F%2Freg\.pryv\.me/);
      const stateParam = decodeURIComponent(loc.split('state=')[1].split('&')[0]);
      const v = verifyState(STATE_KEY, stateParam);
      assert.equal(v.ok, true);
      assert.equal(v.payload.clientId, 'myapp');
      assert.equal(v.payload.redirectUri, 'https://app.example/cb');
      assert.equal(v.payload.state, 'csrf-abc');
      assert.deepEqual(v.payload.scope, ['cmc:study-A']);
      assert.deepEqual(v.payload.offer.permissions, [{ streamId: 'health', level: 'read' }]);
    });
    it('[OA-OK2] login_hint flows into signed state as userIdHint', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform, offerFetch: defaultOfferFetch() });
      const res = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, login_hint: 'alice' }), res);
      const v = verifyState(STATE_KEY, decodeURIComponent(res.headers.location.split('state=')[1].split('&')[0]));
      assert.equal(v.payload.userIdHint, 'alice');
    });
    it('[OA-OK3] response is cache-control: no-store', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform, offerFetch: defaultOfferFetch() });
      const res = fakeRes();
      await handler(fakeReq(VALID_QUERY), res);
      assert.equal(res.headers['cache-control'], 'no-store');
    });
  });

  describe('[OAUTH-AUTH-REDIR] invalid-redirect-URI defense (HTML 400, no redirect)', () => {
    it('[OA-R1] unknown client_id → HTML 400, NEVER redirected', async () => {
      const platform = fakePlatform({});
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler(fakeReq(VALID_QUERY), res);
      assert.equal(res.statusCode, 400);
      assert.match(res.headers['content-type'], /text\/html/);
      assert.equal(res.headers.location, undefined);
    });
    it('[OA-R2] redirect_uri mismatch → HTML 400, NEVER bounced to attacker', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, redirect_uri: 'https://attacker.example/cb' }), res);
      assert.equal(res.statusCode, 400);
      assert.equal(res.headers.location, undefined);
    });
    it('[OA-R3] missing client_id → HTML 400', async () => {
      const platform = fakePlatform({});
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      const { client_id: _, ...q } = VALID_QUERY;
      await handler(fakeReq(q), res);
      assert.equal(res.statusCode, 400);
    });
    it('[OA-R4] missing redirect_uri → HTML 400', async () => {
      const platform = fakePlatform({});
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      const { redirect_uri: _, ...q } = VALID_QUERY;
      await handler(fakeReq(q), res);
      assert.equal(res.statusCode, 400);
    });
    it('[OA-R5] HTML output escapes the client_id (no XSS)', async () => {
      const platform = fakePlatform({});
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, client_id: '<script>x</script>' }), res);
      assert.equal(res.statusCode, 400);
      assert.ok(!res.body.includes('<script>'));
      assert.ok(res.body.includes('&lt;script&gt;'));
    });
  });

  describe('[OAUTH-AUTH-ERR] OAuth-enum error redirects (back to verified redirect_uri)', () => {
    it('[OA-E1] response_type != code → unsupported_response_type', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, response_type: 'token' }), res);
      assert.equal(res.statusCode, 302);
      assert.match(res.headers.location, /^https:\/\/app\.example\/cb\?error=unsupported_response_type/);
      assert.match(res.headers.location, /&state=csrf-abc/);
      assert.match(res.headers.location, /&iss=https%3A%2F%2Freg\.pryv\.me/);
    });
    it('[OA-E2] missing code_challenge → invalid_request', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      const { code_challenge: _, ...q } = VALID_QUERY;
      await handler(fakeReq(q), res);
      assert.match(res.headers.location, /error=invalid_request/);
    });
    it('[OA-E3] code_challenge_method != S256 → invalid_request', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, code_challenge_method: 'plain' }), res);
      assert.match(res.headers.location, /error=invalid_request/);
    });
    it('[PKCF1] a code_challenge that is not 43 base64url characters → invalid_request', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const valid = VALID_QUERY.code_challenge;
      for (const bad of ['cc-base64url-string', valid.slice(0, 42), valid + 'A', valid.slice(0, 42) + '=', valid.slice(0, 42) + '+', valid.slice(0, 42) + '.']) {
        const res = fakeRes();
        await handler(fakeReq({ ...VALID_QUERY, code_challenge: bad }), res);
        assert.equal(res.statusCode, 302, bad);
        assert.match(res.headers.location, /error=invalid_request/, bad);
        assert.match(res.headers.location, /code_challenge/, bad);
      }
    });
    it('[OA-E4] missing state → invalid_request', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      const { state: _, ...q } = VALID_QUERY;
      await handler(fakeReq(q), res);
      assert.match(res.headers.location, /error=invalid_request/);
    });
    it('[OA-E5] malformed scope → invalid_scope', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, scope: 'noprefixhere' }), res);
      assert.match(res.headers.location, /error=invalid_scope/);
    });
    it('[OA-E9] a scope over 8 KiB → invalid_scope before any parsing; exactly 8 KiB passes the cap', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const over = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, scope: 'cmc:' + 'a'.repeat(8192 - 4 + 1) }), over);
      assert.match(over.headers.location, /error=invalid_scope/);
      assert.match(over.headers.location, /longer%20than%208192%20bytes/);
      const at = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, scope: 'cmc:' + 'a'.repeat(8192 - 4) }), at);
      assert.doesNotMatch(at.headers.location ?? '', /longer%20than/);
      // Multi-byte characters count in bytes.
      const wide = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, scope: 'cmc:' + 'é'.repeat(4095) }), wide);
      assert.match(wide.headers.location, /longer%20than%208192%20bytes/);
    });
    it('[OA-E6] scope not registered to client → invalid_scope', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, scope: 'cmc:ghost' }), res);
      assert.match(res.headers.location, /error=invalid_scope/);
      assert.match(res.headers.location, /not%20registered/);
    });
    it('[OA-E8] empty scope (no offer reference) → invalid_scope', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      const { scope: _, ...q } = VALID_QUERY;
      await handler(fakeReq(q), res);
      assert.match(res.headers.location, /error=invalid_scope/);
      assert.match(res.headers.location, /exactly%20one/);
    });
    it('[OA-E7] unknown scope namespace → invalid_scope', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform });
      const res = fakeRes();
      await handler(fakeReq({ ...VALID_QUERY, scope: 'ext:records.read' }), res);
      assert.match(res.headers.location, /error=invalid_scope/);
    });
  });

  describe('[OAUTH-AUTH-CFG] config errors → 500', () => {
    it('[OA-C1] missing service:api → 500 server_error', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig({ 'service:api': null }), platform });
      const res = fakeRes();
      await handler(fakeReq(VALID_QUERY), res);
      assert.equal(res.statusCode, 500);
    });
    it('[OA-C2] missing oauth:consentUrl → 500 server_error', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig({ 'oauth:consentUrl': null }), platform });
      const res = fakeRes();
      await handler(fakeReq(VALID_QUERY), res);
      assert.equal(res.statusCode, 500);
    });
    it('[OA-C3] missing oauth:stateKey → 500, the admin key does not stand in', async () => {
      const platform = fakePlatform({ myapp: VALID_CLIENT });
      for (const stateKey of [null, '']) {
        const handler = handleAuthorize({ config: fakeConfig({ 'oauth:stateKey': stateKey }), platform });
        const res = fakeRes();
        await handler(fakeReq(VALID_QUERY), res);
        assert.equal(res.statusCode, 500);
        assert.equal(res.headers.location, undefined);
      }
    });
  });

  describe('[OAUTH-AUTH-CMC] cmc:<offer-name> granular scope resolution', () => {
    const CAP_URL = 'https://CapTok@myapp.example.com/';
    const OFFER_PERMISSIONS = [
      { streamId: 'health', level: 'contribute', defaultName: 'Health' },
      { streamId: 'diary', level: 'read' },
      { feature: 'selfRevoke', setting: 'forbidden' },
    ];
    const CMC_CLIENT = {
      redirectUris: ['https://app.example/cb'],
      scope: ['pryv:read', 'cmc:study-A'],
      cmcOffers: { 'study-A': { capabilityUrl: CAP_URL } },
    };
    const CMC_QUERY = { ...VALID_QUERY, scope: 'cmc:study-A' };

    function offerFetch (overrides = {}) {
      const offerEvent = {
        id: 'ev-offer-1',
        type: 'consent/request-cmc',
        content: {
          capabilityId: 'cap-42',
          request: {
            title: { en: 'Example study' },
            description: { en: 'Share health + diary data.' },
            consent: { en: 'I agree to share with the study.' },
            permissions: OFFER_PERMISSIONS,
          },
          requesterMeta: { displayName: 'Study app', appId: 'myapp' },
          ...overrides.content,
        },
      };
      const calls = [];
      const fn = async (url, init) => {
        calls.push({ url, init });
        if (overrides.status != null && overrides.status !== 200) {
          return { status: overrides.status, json: async () => ({ error: { id: 'invalid-access-token' } }) };
        }
        return { status: 200, json: async () => ({ events: [offerEvent] }) };
      };
      fn.calls = calls;
      return fn;
    }

    it('[CAPHP] an offer on a platform that is not exchanged with is not read: invalid_scope', async () => {
      const platform = fakePlatform({ myapp: CMC_CLIENT });
      const asked = [];
      const run = async (allowed) => {
        clearOfferCache();
        const fetchFn = offerFetch();
        const handler = handleAuthorize({ config: fakeConfig(), platform, offerFetch: fetchFn, offerUrlAllowed: (url) => { asked.push(url); return allowed; } });
        const res = fakeRes();
        await handler(fakeReq(CMC_QUERY), res);
        return { res, calls: fetchFn.calls };
      };
      const refused = await run(false);
      assert.equal(refused.res.statusCode, 302);
      assert.match(refused.res.headers.location, /^https:\/\/app\.example\/cb\?.*error=invalid_scope/);
      assert.equal(refused.res.headers.location.includes('CapTok'), false);
      assert.equal(refused.calls.length, 0);
      const allowed = await run(true);
      assert.ok(allowed.res.headers.location.startsWith(CONSENT_URL + '?state='));
      assert.deepEqual(asked, [CAP_URL, CAP_URL]);
    });

    it('[OA-M1] resolves the offer and embeds the FULL permission lexicon in the signed state', async () => {
      const platform = fakePlatform({ myapp: CMC_CLIENT });
      const fetchFn = offerFetch();
      const handler = handleAuthorize({ config: fakeConfig(), platform, offerFetch: fetchFn });
      const res = fakeRes();
      await handler(fakeReq(CMC_QUERY), res);
      assert.equal(res.statusCode, 302);
      assert.ok(res.headers.location.startsWith(CONSENT_URL + '?state='));
      // The read went through the capability URL with the token as auth.
      assert.equal(fetchFn.calls.length, 1);
      assert.match(fetchFn.calls[0].url, /^https:\/\/myapp\.example\.com\//);
      const v = verifyState(STATE_KEY, decodeURIComponent(res.headers.location.split('state=')[1].split('&')[0]));
      assert.equal(v.ok, true);
      assert.deepEqual(v.payload.scope, ['cmc:study-A']);
      assert.equal(v.payload.offer.offerName, 'study-A');
      assert.equal(v.payload.offer.capabilityUrl, CAP_URL);
      assert.equal(v.payload.offer.capabilityId, 'cap-42');
      assert.equal(v.payload.offer.offerEventId, 'ev-offer-1');
      // A forbidden feature is always mandatory in a consent offer.
      assert.deepEqual(v.payload.offer.permissions, OFFER_PERMISSIONS.map((p) =>
        p.setting === 'forbidden' ? { ...p, mandatory: true } : p));
      assert.deepEqual(v.payload.offer.title, { en: 'Example study' });
      assert.deepEqual(v.payload.offer.consent, { en: 'I agree to share with the study.' });
    });
    it('[OA-M2] more than one offer reference → invalid_scope redirect', async () => {
      const platform = fakePlatform({
        myapp: {
          ...CMC_CLIENT,
          scope: ['cmc:study-A', 'cmc:other'],
          cmcOffers: { 'study-A': { capabilityUrl: CAP_URL }, other: { capabilityUrl: CAP_URL } },
        },
      });
      const handler = handleAuthorize({ config: fakeConfig(), platform, offerFetch: offerFetch() });
      const res = fakeRes();
      await handler(fakeReq({ ...CMC_QUERY, scope: 'cmc:study-A cmc:other' }), res);
      assert.equal(res.statusCode, 302);
      assert.match(res.headers.location, /error=invalid_scope/);
      assert.match(res.headers.location, /exactly%20one/);
    });
    it('[OA-M3] unresolvable offer (expired capability → 401) → invalid_scope redirect', async () => {
      const platform = fakePlatform({ myapp: CMC_CLIENT });
      const handler = handleAuthorize({ config: fakeConfig(), platform, offerFetch: offerFetch({ status: 401 }) });
      const res = fakeRes();
      await handler(fakeReq(CMC_QUERY), res);
      assert.equal(res.statusCode, 302);
      assert.match(res.headers.location, /error=invalid_scope/);
      assert.match(res.headers.location, /cannot%20be%20resolved/);
    });
    it('[OA-M4] offer with a mangled permission entry → invalid_scope redirect', async () => {
      const platform = fakePlatform({ myapp: CMC_CLIENT });
      const badFetch = offerFetch({
        content: { request: { title: { en: 'x' }, permissions: [{ streamId: 'a', level: 'root' }] } },
      });
      const handler = handleAuthorize({ config: fakeConfig(), platform, offerFetch: badFetch });
      const res = fakeRes();
      await handler(fakeReq(CMC_QUERY), res);
      assert.equal(res.statusCode, 302);
      assert.match(res.headers.location, /error=invalid_scope/);
    });
    it('[OA-M5] cmc scope not registered on the client → invalid_scope (no offer fetch)', async () => {
      const platform = fakePlatform({
        myapp: { redirectUris: ['https://app.example/cb'], scope: [] }, // no cmc registration
      });
      const fetchFn = offerFetch();
      const handler = handleAuthorize({ config: fakeConfig(), platform, offerFetch: fetchFn });
      const res = fakeRes();
      await handler(fakeReq(CMC_QUERY), res);
      assert.equal(res.statusCode, 302);
      assert.match(res.headers.location, /error=invalid_scope/);
      assert.equal(fetchFn.calls.length, 0);
    });
  });
});
