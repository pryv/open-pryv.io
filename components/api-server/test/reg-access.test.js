/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const accessState = require('../src/routes/reg/accessState.ts');
const { withInjectedConfig } = require('test-helpers');

describe('[RGAC] Register access authorization', () => {
  before(async function () {
    this.timeout(30000);
    await initTests();
    await initCore();
  });

  afterEach(async () => {
    await accessState.clear();
  });

  describe('POST /reg/access', () => {
    it('[RA01] must create an access request and return polling key', async () => {
      const res = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }]
        });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.status, 'NEED_SIGNIN');
      assert.ok(res.body.key);
      assert.strictEqual(res.body.key.length, 32);
      assert.ok(res.body.poll);
      assert.strictEqual(res.body.poll_rate_ms, 1000);
    });

    it('[RAKL1] the polling key carries 192 random bits in the base64url alphabet', async () => {
      const keys = new Set();
      for (let i = 0; i < 3; i++) {
        const res = await coreRequest.post('/reg/access')
          .send({ requestingAppId: 'test-app', requestedPermissions: [{ streamId: 'diary', level: 'read' }] });
        assert.strictEqual(res.status, 201);
        assert.match(res.body.key, /^[A-Za-z0-9_-]{32}$/);
        assert.ok(res.body.poll.endsWith(res.body.key), res.body.poll);
        keys.add(res.body.key);
      }
      assert.strictEqual(keys.size, 3);
    });

    it('[RA02] must return 400 for missing requestingAppId', async () => {
      const res = await coreRequest.post('/reg/access')
        .send({ requestedPermissions: [{ streamId: 'diary', level: 'read' }] });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-parameters');
    });

    it('[RA03] must return 400 for missing requestedPermissions', async () => {
      const res = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app' });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-parameters');
    });

    it('[RA04] must echo clientData and oauthState on GET (NEED_SIGNIN poll)', async () => {
      const postRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }],
          clientData: { foo: 'bar' },
          oauthState: 'xyz123'
        });
      assert.strictEqual(postRes.status, 201);
      // POST response is trimmed to the calling-app surface; clientData /
      // oauthState live on the GET (auth UI consumer).
      const getRes = await coreRequest.get('/reg/access/' + postRes.body.key);
      assert.strictEqual(getRes.status, 201);
      assert.deepStrictEqual(getRes.body.clientData, { foo: 'bar' });
      assert.strictEqual(getRes.body.oauthState, 'xyz123');
    });
  });

  describe('[RACP] POST /reg/access ceilings (access:maxLiveRequests, access:maxRequestBytes)', () => {
    // Requests written by earlier files in a sequential run (a decided one
    // lives on for its retention window) would otherwise fill a ceiling of 1.
    beforeEach(async () => { await accessState.clear(); });

    function createRequest (extra = {}) {
      return coreRequest.post('/reg/access')
        .send({ requestingAppId: 'cap-app', requestedPermissions: [{ streamId: 'diary', level: 'read' }], ...extra });
    }

    it('[RAC1] refuses with 429 once the core holds the configured number of live requests', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 2 } }, async () => {
        assert.strictEqual((await createRequest()).status, 201);
        assert.strictEqual((await createRequest()).status, 201);
        const refused = await createRequest();
        assert.strictEqual(refused.status, 429);
        assert.strictEqual(refused.body.error.id, 'too-many-requests');
        assert.strictEqual(refused.headers['retry-after'], '60');
        // The refusal says nothing about the ceiling or how close the caller got.
        assert.ok(!/\b2\b/.test(refused.body.error.message), 'message must not leak the ceiling');
      });
    });

    it('[RAC2] a freed slot lets the next request through', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 1 } }, async () => {
        const first = await createRequest();
        assert.strictEqual(first.status, 201);
        assert.strictEqual((await createRequest()).status, 429);
        await accessState.remove(first.body.key);
        assert.strictEqual((await createRequest()).status, 201);
      });
    });

    it('[RAC3] 0 disables the ceiling', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0 } }, async () => {
        for (let i = 0; i < 3; i++) assert.strictEqual((await createRequest()).status, 201);
      });
    });

    it('[RAC4] refuses a request too large to hold, and stores nothing', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0, maxRequestBytes: 2048 } }, async () => {
        const refused = await createRequest({ clientData: { pad: 'x'.repeat(4096) } });
        assert.strictEqual(refused.status, 413);
        assert.strictEqual(refused.body.error.id, 'payload-too-large');
        assert.strictEqual(refused.body.key, undefined, 'no request was created');
        // A normal request of the same shape still passes.
        assert.strictEqual((await createRequest({ clientData: { pad: 'x' } })).status, 201);
      });
    });

    it('[RAC5] a store that cannot answer fails closed: no 201, no state', async () => {
      const real = require('messages/src/cluster_kv.ts').clientFor();
      accessState._setKvClientForTests({
        get: (k) => real.get(k),
        delete: (k) => real.delete(k),
        set: async () => { throw new Error('store unavailable'); }
      });
      try {
        const res = await createRequest();
        assert.notStrictEqual(res.status, 201);
        assert.strictEqual(res.body.key, undefined);
      } finally {
        accessState._setKvClientForTests(null);
      }
    });

    it('[RAC7] the outcome post cannot grow a stored request past the ceiling, and leaves it untouched', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0, maxRequestBytes: 2048 } }, async () => {
        const created = await createRequest();
        assert.strictEqual(created.status, 201);

        // Whoever holds the key needs no credentials to post the outcome. A
        // decision may add a fixed headroom over the creation ceiling, no more.
        const refused = await coreRequest.post('/reg/access/' + created.body.key)
          .send({ status: 'REFUSED', reasonId: 'test', message: 'x'.repeat(2048 + accessState.DECISION_HEADROOM_BYTES) });
        assert.strictEqual(refused.status, 413);
        assert.strictEqual(refused.body.error.id, 'payload-too-large');

        const stillPending = await coreRequest.get('/reg/access/' + created.body.key);
        assert.strictEqual(stillPending.body.status, 'NEED_SIGNIN', 'the stored request was not rewritten');

        // A field of the wrong type is refused before anything is written.
        const badType = await coreRequest.post('/reg/access/' + created.body.key)
          .send({ status: 'REFUSED', reasonId: 'test', message: { nested: 'object' } });
        assert.strictEqual(badType.status, 400);
        assert.strictEqual(badType.body.error.id, 'invalid-parameters');
        assert.strictEqual((await coreRequest.get('/reg/access/' + created.body.key)).body.status, 'NEED_SIGNIN');
      });
    });

    it('[RAC6] a decided request stops holding a slot once its retention window passes', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 1, terminalRetentionMs: 300 } }, async () => {
        const first = await createRequest();
        assert.strictEqual(first.status, 201);
        assert.strictEqual((await createRequest()).status, 429, 'the pending request holds the only slot');

        await accessState.update(first.body.key, { status: 'REFUSED', reasonId: 'test' });
        // The first poll of a decided request starts its retention window.
        const polled = await coreRequest.get('/reg/access/' + first.body.key);
        assert.strictEqual(polled.status, 403);
        await new Promise((resolve) => setTimeout(resolve, 400));

        assert.strictEqual((await createRequest()).status, 201, 'the expired request freed its slot');
      });
    });
  });

  describe('[RAIP] POST /reg/access per-address budget (access:maxLiveRequestsPerIp)', () => {
    const { configureTrustedProxies, currentTrustedProxies } = require('middleware/src/clientIp.ts');
    beforeEach(async () => { await accessState.clear(); });

    function createFrom (address) {
      const req = coreRequest.post('/reg/access');
      if (address != null) req.set('X-Forwarded-For', address);
      return req.send({ requestingAppId: 'ip-app', requestedPermissions: [{ streamId: 'diary', level: 'read' }] });
    }

    it('[RAI1] past the budget an address is refused with 429; another address is not', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0, maxLiveRequestsPerIp: 2 } }, async () => {
        assert.strictEqual((await createFrom('203.0.113.10')).status, 201);
        assert.strictEqual((await createFrom('203.0.113.10')).status, 201);
        const refused = await createFrom('203.0.113.10');
        assert.strictEqual(refused.status, 429, JSON.stringify(refused.body));
        assert.strictEqual(refused.body.error.id, 'too-many-requests');
        assert.ok(refused.headers['retry-after'] != null, 'a Retry-After header is set');
        assert.strictEqual((await createFrom('203.0.113.11')).status, 201);
      });
    });

    it('[RAI2] a decided or removed request frees its place in the budget', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0, maxLiveRequestsPerIp: 1 } }, async () => {
        const first = await createFrom('203.0.113.20');
        assert.strictEqual(first.status, 201);
        assert.strictEqual((await createFrom('203.0.113.20')).status, 429);
        const decided = await coreRequest.post('/reg/access/' + first.body.key).send({ status: 'REFUSED', reasonId: 'test' });
        assert.strictEqual(decided.status, 403, JSON.stringify(decided.body));
        const second = await createFrom('203.0.113.20');
        assert.strictEqual(second.status, 201, 'the decided request no longer counts');
        assert.strictEqual((await createFrom('203.0.113.20')).status, 429);
        await accessState.remove(second.body.key);
        assert.strictEqual((await createFrom('203.0.113.20')).status, 201, 'the removed request no longer counts');
      });
    });

    it('[RAI3] X-Forwarded-For is believed only from a trusted proxy', async () => {
      const previous = currentTrustedProxies();
      configureTrustedProxies([]);
      try {
        await withInjectedConfig({ access: { maxLiveRequests: 0, maxLiveRequestsPerIp: 2 } }, async () => {
          assert.strictEqual((await createFrom('203.0.113.30')).status, 201);
          assert.strictEqual((await createFrom('203.0.113.31')).status, 201);
          // Every forged header still comes from the same peer address.
          assert.strictEqual((await createFrom('203.0.113.32')).status, 429);
        });
      } finally {
        configureTrustedProxies(previous);
      }
    });

    it('[RAI4] 0 disables the per-address budget', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0, maxLiveRequestsPerIp: 0 } }, async () => {
        for (let i = 0; i < 4; i++) assert.strictEqual((await createFrom('203.0.113.40')).status, 201);
      });
    });

    it('[RAI5] IPv6 addresses of one /64 share a budget', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0, maxLiveRequestsPerIp: 1 } }, async () => {
        assert.strictEqual((await createFrom('2001:db8:1:2::10')).status, 201);
        assert.strictEqual((await createFrom('2001:db8:1:2:abcd::99')).status, 429);
        assert.strictEqual((await createFrom('2001:db8:1:3::10')).status, 201);
      });
    });
  });

  describe('[RAUT] life of an unopened access request (access:unopenedRequestTtl)', () => {
    beforeEach(async () => { await accessState.clear(); });
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function createRequest () {
      return coreRequest.post('/reg/access')
        .send({ requestingAppId: 'ttl-app', requestedPermissions: [{ streamId: 'diary', level: 'read' }] });
    }

    it('[RAU1] a request nobody reads expires after the short lifetime and frees its slot', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 1, unopenedRequestTtl: 1 } }, async () => {
        const first = await createRequest();
        assert.strictEqual(first.status, 201);
        assert.strictEqual((await createRequest()).status, 429);
        await sleep(1200);
        assert.strictEqual((await createRequest()).status, 201, 'the unopened request expired');
        const gone = await coreRequest.get('/reg/access/' + first.body.key);
        assert.strictEqual(gone.status, 400);
        assert.strictEqual(gone.body.error.id, 'unknown-access-key');
      });
    });

    it('[RAU2] a request read once keeps the full request lifetime', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0, unopenedRequestTtl: 1 } }, async () => {
        const created = await createRequest();
        assert.strictEqual(created.status, 201);
        const opened = await coreRequest.get('/reg/access/' + created.body.key);
        assert.strictEqual(opened.status, 201);
        await sleep(1200);
        const later = await coreRequest.get('/reg/access/' + created.body.key);
        assert.strictEqual(later.status, 201, JSON.stringify(later.body));
        assert.strictEqual(later.body.status, 'NEED_SIGNIN');
      });
    });

    it('[RAU3] with access.openedOnlyByAuthPage, the app\'s own polls leave the request at the unopened life', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0, unopenedRequestTtl: 1, openedOnlyByAuthPage: true } }, async () => {
        const created = await createRequest();
        assert.strictEqual(created.status, 201);
        const appPoll = await coreRequest.get('/reg/access/' + created.body.key);
        assert.strictEqual(appPoll.status, 201);
        await sleep(1200);
        const gone = await coreRequest.get('/reg/access/' + created.body.key);
        assert.strictEqual(gone.status, 400, 'expired at the unopened life: ' + JSON.stringify(gone.body));
        assert.strictEqual(gone.body.error.id, 'unknown-access-key');
      });
    });

    it('[RAU4] with access.openedOnlyByAuthPage, the auth page\'s read (?authPage=1) gives the full lifetime', async () => {
      await withInjectedConfig({ access: { maxLiveRequests: 0, unopenedRequestTtl: 1, openedOnlyByAuthPage: true } }, async () => {
        const created = await createRequest();
        assert.strictEqual(created.status, 201);
        assert.strictEqual((await coreRequest.get('/reg/access/' + created.body.key)).status, 201, 'the app polls first');
        const page = await coreRequest.get('/reg/access/' + created.body.key + '?authPage=1');
        assert.strictEqual(page.status, 201);
        await sleep(1200);
        const later = await coreRequest.get('/reg/access/' + created.body.key);
        assert.strictEqual(later.status, 201, JSON.stringify(later.body));
        assert.strictEqual(later.body.status, 'NEED_SIGNIN');
      });
    });
  });

  describe('POST /reg/access with client-supplied authUrl (access:trustedAuthUrls)', () => {
    // Config mutation goes through withInjectedConfig (snapshot + restore) —
    // raw config.set() in matrix mode poisons later injectTestConfig resets.
    const { withInjectedConfig } = require('test-helpers');
    const TRUSTED = { access: { trustedAuthUrls: ['https://auth.example.com/my-auth/'] } };
    const BODY = {
      requestingAppId: 'test-app',
      requestedPermissions: [{ streamId: 'diary', level: 'read' }]
    };

    it('[RA50] must use a client authUrl that matches a trusted entry', async () => {
      await withInjectedConfig(TRUSTED, async () => {
        const res = await coreRequest.post('/reg/access')
          .send({ ...BODY, authUrl: 'https://auth.example.com/my-auth/custom.html' });
        assert.strictEqual(res.status, 201);
        assert.ok(res.body.authUrl.startsWith('https://auth.example.com/my-auth/custom.html?'),
          `authUrl should start with the client page, got: ${res.body.authUrl}`);
        // flow params are appended exactly as for the default auth page
        assert.ok(res.body.authUrl.includes('key=' + res.body.key));
        assert.ok(res.body.authUrl.includes('poll='));
      });
    });

    it('[RA51] must reject an authUrl not covered by trustedAuthUrls', async () => {
      await withInjectedConfig(TRUSTED, async () => {
        const res = await coreRequest.post('/reg/access')
          .send({ ...BODY, authUrl: 'https://evil.example.net/my-auth/custom.html' });
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.body.error.id, 'invalid-parameters');
        assert.ok(res.body.error.message.includes('trustedAuthUrls'));
      });
    });

    it('[RA52] must reject any authUrl when no trustedAuthUrls are configured', async () => {
      const res = await coreRequest.post('/reg/access')
        .send({ ...BODY, authUrl: 'https://auth.example.com/my-auth/custom.html' });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-parameters');
      assert.ok(res.body.error.message.includes('none configured'));
    });

    it('[RA53] must not be fooled by host-suffix or path-prefix tricks', async () => {
      await withInjectedConfig({ access: { trustedAuthUrls: ['https://auth.example.com/my-auth'] } }, async () => {
        for (const sneaky of [
          'https://auth.example.com.evil.net/my-auth/x.html', // host suffix
          'https://auth.example.com/my-auth-evil/x.html', // path segment prefix
          'http://auth.example.com/my-auth/x.html', // protocol downgrade
          'https://user:pass@auth.example.com/my-auth/x.html', // credentials
          'not-a-url'
        ]) {
          const res = await coreRequest.post('/reg/access').send({ ...BODY, authUrl: sneaky });
          assert.strictEqual(res.status, 400, `expected 400 for ${sneaky}`);
        }
      });
    });

    it('[RA54] default flow stays unchanged when no authUrl is sent, even with trustedAuthUrls configured', async () => {
      await withInjectedConfig(TRUSTED, async () => {
        const res = await coreRequest.post('/reg/access').send(BODY);
        assert.strictEqual(res.status, 201);
        // default-config test setup has no access:defaultAuthUrl → authUrl null
        // (or the configured default when one is set — either way NOT the trusted entry)
        if (res.body.authUrl != null) {
          assert.ok(!res.body.authUrl.startsWith('https://auth.example.com/'));
        }
      });
    });
  });

  describe('POST /reg/access returnURL (shape, access:returnOrigins)', () => {
    const BOUND = { access: { returnOrigins: 'bound-app@https://app.example.com' } };
    const body = (appId, returnURL, extra) => ({
      requestingAppId: appId,
      requestedPermissions: [{ streamId: 'diary', level: 'read' }],
      returnURL,
      ...extra
    });
    function assertRefused (res) {
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'invalid-parameters');
      assert.deepStrictEqual(res.body.error.data, { param: 'returnURL' });
      assert.strictEqual(res.body.key, undefined, 'no request is created');
    }

    it('[RAO1] with the key unset, any http(s) returnURL is still accepted', async () => {
      const res = await coreRequest.post('/reg/access').send(body('bound-app', 'https://anywhere.example.net/cb#'));
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    });

    it('[RAO2] a bound app returning to its registered origin is accepted and the poll echoes the address', async () => {
      await withInjectedConfig(BOUND, async () => {
        const res = await coreRequest.post('/reg/access').send(body('bound-app', 'https://app.example.com/page?x=1#'));
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        const poll = await coreRequest.get('/reg/access/' + res.body.key);
        assert.strictEqual(poll.body.returnURL, 'https://app.example.com/page?x=1#');
      });
    });

    it('[RAO3] a bound app returning to another origin is refused before any request exists', async () => {
      await withInjectedConfig(BOUND, async () => {
        const res = await coreRequest.post('/reg/access').send(body('bound-app', 'https://evil.example.net/cb'));
        assertRefused(res);
        assert.match(res.body.error.message, /not on an origin registered/);
        assert.ok(!res.body.error.message.includes('evil.example.net'), 'the value is not echoed');
      });
    });

    it('[RAO4] a bound app in poll-only mode (returnURL false or absent) is accepted', async () => {
      await withInjectedConfig(BOUND, async () => {
        for (const returnURL of [false, undefined, null, 'false']) {
          const res = await coreRequest.post('/reg/access').send(body('bound-app', returnURL));
          assert.strictEqual(res.status, 201, JSON.stringify(returnURL));
        }
      });
    });

    it('[RAO5] an unbound app is not restricted when the key is set', async () => {
      await withInjectedConfig(BOUND, async () => {
        const res = await coreRequest.post('/reg/access').send(body('other-app', 'https://anywhere.example.net/cb'));
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      });
    });

    it('[RAO6] a request carrying oauthState follows the same rule', async () => {
      await withInjectedConfig(BOUND, async () => {
        const refusedRes = await coreRequest.post('/reg/access')
          .send(body('bound-app', 'https://evil.example.net/cb', { oauthState: 'xyz123' }));
        assertRefused(refusedRes);
        const acceptedRes = await coreRequest.post('/reg/access')
          .send(body('bound-app', 'https://app.example.com/cb', { oauthState: 'xyz123' }));
        assert.strictEqual(acceptedRes.status, 201, JSON.stringify(acceptedRes.body));
      });
    });

    it('[RAO8] a script-capable scheme is refused with the key unset', async () => {
      for (const returnURL of ['javascript:alert(document.domain)//', 'data:text/html,x', 'vbscript:x']) {
        assertRefused(await coreRequest.post('/reg/access').send(body('any-app', returnURL)));
      }
    });

    it('[RAO9] a non-string or credential-carrying returnURL is refused with the key unset', async () => {
      for (const returnURL of [true, 42, { url: 'https://app.example.com' }, 'https://app.example.com@evil.example.net/']) {
        assertRefused(await coreRequest.post('/reg/access').send(body('any-app', returnURL)));
      }
    });
  });

  describe('POST /reg/access with a consent sidecar', () => {
    const PERMS = [
      { streamId: 'diary', level: 'read', defaultName: 'Journal' },
      { streamId: 'weight', level: 'read' },
      { feature: 'selfRevoke', setting: 'forbidden' }
    ];

    it('[RA60] must resolve the sidecar, echo the consent form on create and on the poll', async () => {
      const createRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: PERMS,
          consent: { allowUserChoice: true, mandatory: ['diary'], optIn: ['weight'] }
        });
      assert.strictEqual(createRes.status, 201);
      const expectedForm = {
        allowUserChoice: true,
        permissions: [
          { streamId: 'diary', level: 'read', defaultName: 'Journal', mandatory: true },
          { streamId: 'weight', level: 'read', optIn: true },
          // A restriction is always mandatory, whatever the sidecar lists.
          { feature: 'selfRevoke', setting: 'forbidden', mandatory: true }
        ]
      };
      // Echoed on create: this is how an app detects that the server
      // understood the annotations (an older one echoes nothing).
      assert.deepEqual(createRes.body.consent, expectedForm);

      const pollRes = await coreRequest.get('/reg/access/' + createRes.body.key);
      assert.strictEqual(pollRes.status, 201);
      assert.deepEqual(pollRes.body.consent, expectedForm);
      // The plain entries are untouched: an auth page that ignores
      // `consent` still receives exactly what it always received.
      assert.deepEqual(pollRes.body.requestedPermissions, PERMS);
    });

    it('[RA61] without a sidecar the create and poll bodies carry no consent key at all', async () => {
      const createRes = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app', requestedPermissions: PERMS });
      assert.strictEqual(createRes.status, 201);
      // Absent, not null: an un-annotated request must be byte-identical
      // to what it was before consent forms existed.
      assert.ok(!('consent' in createRes.body), 'create body must not carry a consent key');

      const pollRes = await coreRequest.get('/reg/access/' + createRes.body.key);
      assert.strictEqual(pollRes.status, 201);
      assert.ok(!('consent' in pollRes.body), 'poll body must not carry a consent key');
      assert.deepEqual(pollRes.body.requestedPermissions, PERMS);
    });

    it('[RA62] must reject a sidecar that names nothing, names twice, or is mistyped', async () => {
      const cases = [
        { consent: { mandatory: ['diarry'] }, why: 'unknown id' },
        { consent: { mandatory: ['diary'], optIn: ['diary'] }, why: 'id in both lists' },
        { consent: { allowUserChoice: 'yes' }, why: 'non-boolean allowUserChoice' },
        { consent: { mandatory: 'diary' }, why: 'id list not an array' },
        {
          permissions: [{ streamId: 'diary', level: 'read' }, { streamId: 'diary', level: 'contribute' }],
          consent: { mandatory: ['diary'] },
          why: 'ambiguous id (two entries share it)'
        }
      ];
      for (const c of cases) {
        const res = await coreRequest.post('/reg/access')
          .send({
            requestingAppId: 'test-app',
            requestedPermissions: c.permissions || PERMS,
            consent: c.consent
          });
        assert.strictEqual(res.status, 400, c.why);
        assert.strictEqual(res.body.error.id, 'invalid-parameters', c.why);
      }
    });

    it('[RA63] must reject an exclusion mask (level:none) once a consent form is asked for', async () => {
      // Dropping a `none` entry at the consent screen would WIDEN access,
      // inverting the subset rule, so an annotated request may not carry one.
      const res = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: '*', level: 'read' }, { streamId: 'medical', level: 'none' }],
          consent: { allowUserChoice: true }
        });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-parameters');
      // ... while the same request without a sidecar is still accepted.
      const plainRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: '*', level: 'read' }, { streamId: 'medical', level: 'none' }]
        });
      assert.strictEqual(plainRes.status, 201);
    });

    it('[RA64] mandatory without allowUserChoice is accepted and echoed (inert, as in a CMC offer)', async () => {
      const res = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: PERMS,
          consent: { mandatory: ['diary'] }
        });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.consent.allowUserChoice, false);
      assert.strictEqual(res.body.consent.permissions[0].mandatory, true);
    });
  });

  describe('GET /reg/access/:key', () => {
    it('[RA10] must return current state for valid key', async () => {
      const createRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }]
        });
      const key = createRes.body.key;

      const res = await coreRequest.get('/reg/access/' + key);
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.status, 'NEED_SIGNIN');
      assert.strictEqual(res.body.requestingAppId, 'test-app');
    });

    it('[RA11] must return 400 for unknown key', async () => {
      const res = await coreRequest.get('/reg/access/nonexistentkey00');
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'unknown-access-key');
    });
  });

  describe('POST /reg/access/:key (accept)', () => {
    it('[RA20] must accept and return token + apiEndpoint', async () => {
      const createRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }]
        });
      const key = createRes.body.key;

      const acceptRes = await coreRequest.post('/reg/access/' + key)
        .send({
          status: 'ACCEPTED',
          username: 'testuser',
          token: 'abc123token',
          apiEndpoint: 'https://testuser.pryv.me/'
        });
      assert.strictEqual(acceptRes.status, 200);
      assert.strictEqual(acceptRes.body.status, 'ACCEPTED');
      assert.strictEqual(acceptRes.body.username, 'testuser');
      assert.strictEqual(acceptRes.body.token, 'abc123token');
      assert.strictEqual(acceptRes.body.apiEndpoint, 'https://testuser.pryv.me/');
    });

    it('[RA21] subsequent poll must return ACCEPTED state', async () => {
      const createRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }]
        });
      const key = createRes.body.key;

      await coreRequest.post('/reg/access/' + key)
        .send({
          status: 'ACCEPTED',
          username: 'testuser',
          token: 'abc123token',
          apiEndpoint: 'https://testuser.pryv.me/'
        });

      const pollRes = await coreRequest.get('/reg/access/' + key);
      assert.strictEqual(pollRes.status, 200);
      assert.strictEqual(pollRes.body.status, 'ACCEPTED');
      assert.strictEqual(pollRes.body.token, 'abc123token');
    });

    it('[RA22] must return 400 for ACCEPTED without token', async () => {
      const createRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }]
        });
      const key = createRes.body.key;

      const res = await coreRequest.post('/reg/access/' + key)
        .send({ status: 'ACCEPTED', username: 'testuser' });
      assert.strictEqual(res.status, 400);
    });
  });

  describe('POST /reg/access/:key (accept) with a consent form', () => {
    // These exercise the real check: a real user, real app accesses minted
    // in storage, and the server reading the access behind the posted token
    // through the same loader `access-info` runs.
    let fixtures, fixtureUser, username, personalToken;
    let counter = 0;

    const OFFER = [
      { streamId: 'diary', level: 'read', defaultName: 'Journal' },
      { streamId: 'weight', level: 'read' }
    ];
    // diary is required, weight is offered unticked, the user may choose.
    const SIDECAR = { allowUserChoice: true, mandatory: ['diary'], optIn: ['weight'] };

    before(async function () {
      this.timeout(30000);
      fixtures = getNewFixture();
      username = cuid();
      fixtureUser = await fixtures.user(username);
      await fixtureUser.stream({ id: 'diary', name: 'Journal' });
      await fixtureUser.stream({ id: 'weight', name: 'Weight' });
      await fixtureUser.stream({ id: 'secret', name: 'Secret' });
      personalToken = 'personal-' + cuid();
      await fixtureUser.access({ id: 'personal-main-' + cuid(), type: 'personal', token: personalToken });
      await fixtureUser.session(personalToken);
    });

    after(async function () {
      this.timeout(30000);
      // Remove the user this block created: a later suite that resets users
      // (reg-multicore) would otherwise leave its platform entries behind.
      await fixtures.clean();
    });

    /** Mint an app access the way an auth page would, and return its token.
     * The name varies per mint because (name, type, deviceName) is unique
     * per user; what the check reads is the permissions, not the name. */
    async function mintApp (permissions) {
      const n = ++counter;
      const token = 'tok-' + n + '-' + cuid();
      await fixtureUser.access({
        id: 'acc-' + n + '-' + cuid(),
        type: 'app',
        name: 'test-app-' + n,
        token,
        permissions
      });
      return token;
    }

    async function createRequest (consent, offer = OFFER) {
      const res = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: offer,
          ...(consent !== undefined ? { consent } : {})
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.key;
    }

    /** Mint an app access through the API, as the auth page does, so the
     * stored row holds what access creation makes of the requested ids
     * (their canonical form), not the spelling the app used. */
    async function mintAppViaApi (permissions) {
      const n = ++counter;
      const token = 'tok-' + n + '-' + cuid();
      const res = await coreRequest.post('/' + username + '/accesses')
        .set('Authorization', personalToken)
        .send({ type: 'app', name: 'test-app-api-' + n, token, permissions });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return { token, access: res.body.access };
    }

    function accept (key, token) {
      return coreRequest.post('/reg/access/' + key).send({
        status: 'ACCEPTED',
        username,
        token,
        apiEndpoint: 'https://' + username + '.pryv.me/'
      });
    }

    it('[RA70] must accept an access carrying the whole offer (the old-page path)', async () => {
      const key = await createRequest(SIDECAR);
      const token = await mintApp([
        { streamId: 'diary', level: 'read' },
        { streamId: 'weight', level: 'read' }
      ]);
      const res = await accept(key, token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.status, 'ACCEPTED');
    });

    it('[RA71] must accept a subset that drops an opt-in entry, and hand the token back', async () => {
      const key = await createRequest(SIDECAR);
      const token = await mintApp([{ streamId: 'diary', level: 'read' }]);
      const res = await accept(key, token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));

      const pollRes = await coreRequest.get('/reg/access/' + key);
      assert.strictEqual(pollRes.body.status, 'ACCEPTED');
      assert.strictEqual(pollRes.body.token, token);
    });

    it('[RA72] must refuse a grant missing a mandatory entry, leave the state open, and accept a corrected retry', async () => {
      const key = await createRequest(SIDECAR);
      const badToken = await mintApp([{ streamId: 'weight', level: 'read' }]); // drops mandatory diary
      const res = await accept(key, badToken);
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-consent-grant');
      assert.strictEqual(res.body.error.data.reason, 'mandatory-refused');
      // The offending entries come from the OFFER, so they carry its
      // display name; only the consent annotations are stripped.
      assert.deepEqual(res.body.error.data.offending,
        [{ streamId: 'diary', level: 'read', defaultName: 'Journal' }]);

      // The request is untouched, so the page can fix the grant and retry.
      const pollRes = await coreRequest.get('/reg/access/' + key);
      assert.strictEqual(pollRes.body.status, 'NEED_SIGNIN');

      const goodToken = await mintApp([{ streamId: 'diary', level: 'read' }]);
      const retryRes = await accept(key, goodToken);
      assert.strictEqual(retryRes.status, 200, JSON.stringify(retryRes.body));
    });

    it('[RA73] must refuse a subset when the offer is all-or-nothing', async () => {
      const key = await createRequest({ mandatory: ['diary'] }); // no allowUserChoice
      const token = await mintApp([{ streamId: 'diary', level: 'read' }]);
      const res = await accept(key, token);
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-consent-grant');
      assert.strictEqual(res.body.error.data.reason, 'choice-not-allowed');
      assert.deepEqual(res.body.error.data.offending, [{ streamId: 'weight', level: 'read' }]);
    });

    it('[RA74] must refuse an access carrying a permission that was never offered', async () => {
      const key = await createRequest(SIDECAR);
      const token = await mintApp([
        { streamId: 'diary', level: 'read' },
        { streamId: 'secret', level: 'read' } // not in the offer
      ]);
      const res = await accept(key, token);
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-consent-grant');
      assert.strictEqual(res.body.error.data.reason, 'not-subset');
      assert.deepEqual(res.body.error.data.offending, [{ streamId: 'secret', level: 'read' }]);
    });

    it('[RA75] must refuse a token that resolves to nothing, while an un-annotated request still accepts it', async () => {
      const annotatedKey = await createRequest(SIDECAR);
      const res = await accept(annotatedKey, 'not-a-real-token');
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-consent-grant');
      assert.strictEqual(res.body.error.data.reason, 'token-invalid');

      // The opaque-token contract every other integrator UI relies on is
      // untouched: without a consent form the same fake token is accepted.
      const plainKey = await createRequest(undefined);
      const plainRes = await accept(plainKey, 'not-a-real-token');
      assert.strictEqual(plainRes.status, 200, JSON.stringify(plainRes.body));
    });

    it('[RA78] must not let the posted body erase or rewrite the consent form', async () => {
      // The party being checked is the one posting, so anything it can put
      // in the body must not be able to switch the check off. The state is
      // the server's record of what the APP asked for; only the outcome
      // fields belong to the poster.
      const overBroad = await mintApp([
        { streamId: 'diary', level: 'read' },
        { streamId: 'secret', level: 'read' } // never offered
      ]);

      // (a) erase the form through a REFUSED post, then accept unchecked.
      const keyA = await createRequest(SIDECAR);
      await coreRequest.post('/reg/access/' + keyA)
        .send({ status: 'REFUSED', reasonId: 'x', message: 'x', consent: null });
      const sneakyA = await accept(keyA, overBroad);
      assert.notStrictEqual(sneakyA.status, 200,
        'an access carrying an unoffered permission was accepted after the form was erased');

      // (b) erase the form on the ACCEPTED post itself.
      const keyB = await createRequest(SIDECAR);
      const resB = await coreRequest.post('/reg/access/' + keyB).send({
        status: 'ACCEPTED',
        username,
        token: overBroad,
        apiEndpoint: 'https://' + username + '.pryv.me/',
        consent: null
      });
      assert.strictEqual(resB.status, 400, JSON.stringify(resB.body));
      assert.strictEqual(resB.body.error.id, 'invalid-consent-grant');

      // (c) replace the form with a laxer one of the poster's choosing.
      const keyC = await createRequest(SIDECAR);
      const resC = await coreRequest.post('/reg/access/' + keyC).send({
        status: 'ACCEPTED',
        username,
        token: overBroad,
        apiEndpoint: 'https://' + username + '.pryv.me/',
        consent: {
          allowUserChoice: true,
          permissions: [
            { streamId: 'diary', level: 'read' },
            { streamId: 'secret', level: 'read' }
          ]
        }
      });
      assert.strictEqual(resC.status, 400, JSON.stringify(resC.body));
      assert.strictEqual(resC.body.error.id, 'invalid-consent-grant');

      // And the stored form is intact after all of that.
      const pollC = await coreRequest.get('/reg/access/' + keyC);
      assert.strictEqual(pollC.body.status, 'NEED_SIGNIN');
      assert.deepEqual(pollC.body.consent.permissions.map((p) => p.streamId), ['diary', 'weight']);
    });

    it('[RA77] must not reach for another core when the user is local', async () => {
      // The local arm is in process. If the route ever took the remote arm
      // for a local user it would call out over HTTP, which on a default
      // single-core install has nowhere to go.
      const calls = [];
      const { checkAcceptedGrant } = require('../src/routes/reg/consentCheck.ts');
      const token = await mintApp([{ streamId: 'diary', level: 'read' }]);
      const outcome = await checkAcceptedGrant(
        {
          app: global.app,
          username,
          token,
          consentForm: {
            allowUserChoice: true,
            permissions: [
              { streamId: 'diary', level: 'read', mandatory: true },
              { streamId: 'weight', level: 'read', optIn: true }
            ]
          }
        },
        { fetch: async (url) => { calls.push(url); throw new Error('must not fetch for a local user'); } }
      );
      assert.deepStrictEqual(outcome, { ok: true });
      assert.strictEqual(calls.length, 0);
    });

    it('[RA76] must refuse a personal token posted against a consent form', async () => {
      // NO mandatory entry and user choice allowed, so the grant rule alone
      // would accept anything this token carries. What refuses it is the
      // access TYPE, which is what this pins.
      const key = await createRequest({ allowUserChoice: true, optIn: ['weight'] });
      const personalToken = 'personal-' + cuid();
      await fixtureUser.access({ id: 'personal-' + cuid(), type: 'personal', token: personalToken });
      await fixtureUser.session(personalToken);
      const res = await accept(key, personalToken);
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-consent-grant');
      // A personal token grants everything; it is not what a page mints for
      // an app, so it is refused on the access TYPE, before any comparison.
      assert.strictEqual(res.body.error.data.reason, 'not-app-access');
    });

    it('[RA79] must accept an access minted from store-prefixed or aliased stream ids, and still refuse a real mismatch', async () => {
      // The page mints what the app asked for, and access creation stores
      // every permission id in its canonical form (`:local:diary` -> `diary`,
      // `:account::system:email` -> `:system:email`). The check must compare
      // the form and the stored access on that same form.
      const offer = [
        { streamId: ':local:diary', level: 'read' },
        { streamId: ':account::system:email', level: 'read' },
        { streamId: ':local::local:weight', level: 'read' }
      ];
      const key = await createRequest({ mandatory: [':local:diary'] }, offer);
      const { token, access } = await mintAppViaApi(offer);
      const storedIds = access.permissions.map((p) => p.streamId);
      assert.ok(storedIds.includes('diary') && storedIds.includes(':system:email') && storedIds.includes('weight'),
        'access creation stores canonical ids: ' + JSON.stringify(storedIds));
      const res = await accept(key, token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.status, 'ACCEPTED');

      // The store root (`:local:`) is the star permission once stored.
      const starKey = await createRequest({ mandatory: [':local:'] }, [{ streamId: ':local:', level: 'read' }]);
      const star = await mintAppViaApi([{ streamId: ':local:', level: 'read' }]);
      assert.deepStrictEqual(star.access.permissions.filter((p) => p.streamId === '*').map((p) => p.level), ['read']);
      const starRes = await accept(starKey, star.token);
      assert.strictEqual(starRes.status, 200, JSON.stringify(starRes.body));

      // A real mismatch is still refused: a stream never offered, and an
      // offered stream at another level.
      const wider = await mintAppViaApi([...offer, { streamId: ':local:secret', level: 'read' }]);
      const widerRes = await accept(await createRequest({ mandatory: [':local:diary'] }, offer), wider.token);
      assert.strictEqual(widerRes.status, 400, JSON.stringify(widerRes.body));
      assert.strictEqual(widerRes.body.error.id, 'invalid-consent-grant');
      assert.strictEqual(widerRes.body.error.data.reason, 'not-subset');
      assert.deepEqual(widerRes.body.error.data.offending, [{ streamId: 'secret', level: 'read' }]);

      const higher = await mintAppViaApi([
        { streamId: ':local:diary', level: 'contribute' },
        { streamId: ':account::system:email', level: 'read' },
        { streamId: ':local::local:weight', level: 'read' }
      ]);
      const higherRes = await accept(await createRequest({ mandatory: [':local:diary'] }, offer), higher.token);
      assert.strictEqual(higherRes.status, 400, JSON.stringify(higherRes.body));
      assert.strictEqual(higherRes.body.error.data.reason, 'not-subset');
    });

    it('[RAC01] must apply user choice and mandatory entries named by a store-prefixed id', async () => {
      const offer = [
        { streamId: ':local:diary', level: 'read' },
        { streamId: ':local:weight', level: 'read' },
        { streamId: ':account::system:email', level: 'read' }
      ];
      const sidecar = { allowUserChoice: true, mandatory: [':local:diary'], optIn: [':local:weight'] };

      // Dropping the opt-in entry: accepted.
      const okKey = await createRequest(sidecar, offer);
      const kept = await mintAppViaApi([offer[0], offer[2]]);
      const okRes = await accept(okKey, kept.token);
      assert.strictEqual(okRes.status, 200, JSON.stringify(okRes.body));

      // Dropping the mandatory entry: refused as such, not as a mismatch.
      const badKey = await createRequest(sidecar, offer);
      const dropped = await mintAppViaApi([offer[1], offer[2]]);
      const badRes = await accept(badKey, dropped.token);
      assert.strictEqual(badRes.status, 400, JSON.stringify(badRes.body));
      assert.strictEqual(badRes.body.error.id, 'invalid-consent-grant');
      assert.strictEqual(badRes.body.error.data.reason, 'mandatory-refused');
    });

    describe('reading the access behind the token', () => {
      // The access cache is shared per worker and evicted by a message from
      // the worker that changed the access. The check must not depend on that
      // message having arrived: it reads the access from storage.
      const cache = require('cache').default;

      /** Rewrite an access row in storage WITHOUT evicting it from the cache,
       * as when the eviction message from another worker has not arrived. */
      async function rewriteInStorageOnly (accessId, permissions) {
        const repo = require('storages').storageLayer.accesses;
        const user = { id: fixtureUser.attrs.id, username };
        const stored = await new Promise((resolve, reject) => repo.findOne(user, { id: accessId }, null,
          (err, found) => (err != null ? reject(err) : resolve(found))));
        const seeded = { ...stored, permissions };
        require('business').integrity.accesses.set(seeded);
        await new Promise((resolve, reject) => repo.updateOne(user, { id: accessId },
          { permissions, ...(seeded.integrity != null ? { integrity: seeded.integrity } : {}) },
          (err) => (err != null ? reject(err) : resolve())));
      }

      /** Use the token once, so this worker's cache holds its access. */
      async function warmCache (token) {
        const res = await coreRequest.get('/' + username + '/access-info').set('Authorization', token);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.ok(cache.getAccessLogicForToken(fixtureUser.attrs.id, token) != null, 'the access is cached');
      }

      function cachedStreamIds (token) {
        return cache.getAccessLogicForToken(fixtureUser.attrs.id, token).permissions
          .map((p) => p.streamId).filter((id) => id != null);
      }

      it('[RAC02] must refuse when storage holds a grant wider than the offer, even if the cache still holds the old one', async () => {
        const key = await createRequest(SIDECAR);
        const n = ++counter;
        const token = 'tok-' + n + '-' + cuid();
        const accessId = 'acc-' + n + '-' + cuid();
        await fixtureUser.access({ id: accessId, type: 'app', name: 'test-app-' + n, token, permissions: [{ streamId: 'diary', level: 'read' }] });
        await warmCache(token);
        await rewriteInStorageOnly(accessId, [
          { streamId: 'diary', level: 'read' },
          { streamId: 'secret', level: 'read' }
        ]);
        assert.ok(!cachedStreamIds(token).includes('secret'), 'the cache still holds the old row');

        const res = await accept(key, token);
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-consent-grant');
        assert.strictEqual(res.body.error.data.reason, 'not-subset');
        assert.deepEqual(res.body.error.data.offending, [{ streamId: 'secret', level: 'read' }]);
      });

      it('[RAC03] must accept when storage holds a grant inside the offer, even if the cache still holds a wider one', async () => {
        const key = await createRequest(SIDECAR);
        const n = ++counter;
        const token = 'tok-' + n + '-' + cuid();
        const accessId = 'acc-' + n + '-' + cuid();
        await fixtureUser.access({
          id: accessId,
          type: 'app',
          name: 'test-app-' + n,
          token,
          permissions: [{ streamId: 'diary', level: 'read' }, { streamId: 'secret', level: 'read' }]
        });
        await warmCache(token);
        await rewriteInStorageOnly(accessId, [{ streamId: 'diary', level: 'read' }]);
        assert.ok(cachedStreamIds(token).includes('secret'), 'the cache still holds the old row');

        const res = await accept(key, token);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.status, 'ACCEPTED');
      });
    });
  });

  describe('POST /reg/access/:key (refuse)', () => {
    it('[RA30] must refuse with reason', async () => {
      const createRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }]
        });
      const key = createRes.body.key;

      const refuseRes = await coreRequest.post('/reg/access/' + key)
        .send({
          status: 'REFUSED',
          reasonId: 'USER_DENIED',
          message: 'User denied access'
        });
      assert.strictEqual(refuseRes.status, 403);
      assert.strictEqual(refuseRes.body.status, 'REFUSED');
      assert.strictEqual(refuseRes.body.reasonId, 'USER_DENIED');
    });

    it('[RA31] subsequent poll must return REFUSED state', async () => {
      const createRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }]
        });
      const key = createRes.body.key;

      await coreRequest.post('/reg/access/' + key)
        .send({ status: 'REFUSED', reasonId: 'USER_DENIED', message: 'No' });

      const pollRes = await coreRequest.get('/reg/access/' + key);
      assert.strictEqual(pollRes.status, 403);
      assert.strictEqual(pollRes.body.status, 'REFUSED');
    });
  });

  describe('[RAD7] POST /reg/access/:key on a decided request: the first decision wins', () => {
    async function createKey () {
      const res = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app', requestedPermissions: [{ streamId: 'diary', level: 'read' }] });
      assert.strictEqual(res.status, 201);
      return res.body.key;
    }
    const accepted = (username, token) => ({ status: 'ACCEPTED', username, token, apiEndpoint: 'https://' + username + '.pryv.me/' });
    const refused = (message) => ({ status: 'REFUSED', reasonId: 'USER_DENIED', message });
    const post = (key, body) => coreRequest.post('/reg/access/' + key).send(body);
    const poll = (key) => coreRequest.get('/reg/access/' + key);

    it('[RAD71] the same decision again answers the stored outcome and writes nothing', async () => {
      const key = await createKey();
      assert.strictEqual((await post(key, accepted('firstuser', 'firsttoken'))).status, 200);
      const again = await post(key, accepted('otheruser', 'othertoken'));
      assert.strictEqual(again.status, 200, JSON.stringify(again.body));
      assert.strictEqual(again.body.status, 'ACCEPTED');
      assert.strictEqual(again.body.username, 'firstuser');
      assert.strictEqual(again.body.token, 'firsttoken');
      const polled = await poll(key);
      assert.strictEqual(polled.body.username, 'firstuser');
      assert.strictEqual(polled.body.token, 'firsttoken');

      const refusedKey = await createKey();
      const first = await post(refusedKey, refused('first'));
      assert.strictEqual(first.status, 403);
      const second = await post(refusedKey, refused('second'));
      assert.strictEqual(second.status, first.status);
      assert.deepStrictEqual(second.body, first.body);
      assert.strictEqual((await poll(refusedKey)).body.message, 'first');
    });

    it('[RAD72] a different decision after the first is refused with 409 and leaves the outcome as it was', async () => {
      const key = await createKey();
      assert.strictEqual((await post(key, accepted('firstuser', 'firsttoken'))).status, 200);
      const turned = await post(key, refused('too late'));
      assert.strictEqual(turned.status, 409, JSON.stringify(turned.body));
      assert.strictEqual(turned.body.error.id, 'invalid-operation');
      assert.strictEqual(turned.body.error.data.status, 'ACCEPTED');
      assert.strictEqual(turned.body.token, undefined, 'the refusal carries no credential');
      const polled = await poll(key);
      assert.strictEqual(polled.body.status, 'ACCEPTED');
      assert.strictEqual(polled.body.token, 'firsttoken');

      const refusedKey = await createKey();
      assert.strictEqual((await post(refusedKey, refused('no'))).status, 403);
      const late = await post(refusedKey, accepted('lateuser', 'latetoken'));
      assert.strictEqual(late.status, 409, JSON.stringify(late.body));
      const polledRefused = await poll(refusedKey);
      assert.strictEqual(polledRefused.body.status, 'REFUSED');
      assert.strictEqual(polledRefused.body.token, undefined);
    });

    it('[RAD73] of two different decisions posted at once, exactly one is written', async () => {
      const key = await createKey();
      const [a, r] = await Promise.all([post(key, accepted('raceuser', 'racetoken')), post(key, refused('race'))]);
      const statuses = [a.status, r.status];
      assert.strictEqual(statuses.filter((s) => s === 409).length, 1, JSON.stringify(statuses));
      const polled = await poll(key);
      if (a.status === 409) {
        assert.strictEqual(polled.body.status, 'REFUSED');
      } else {
        assert.strictEqual(polled.body.status, 'ACCEPTED');
        assert.strictEqual(polled.body.token, 'racetoken');
      }
    });
  });

  describe('request state storage and delivery', () => {
    const { withInjectedConfig } = require('test-helpers');
    const BODY = {
      requestingAppId: 'test-app',
      requestedPermissions: [{ streamId: 'diary', level: 'read' }]
    };
    const ACCEPT = {
      status: 'ACCEPTED',
      username: 'testuser',
      token: 'state-storage-token',
      apiEndpoint: 'https://state-storage-token@testuser.pryv.me/'
    };
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    it('[RA80] must not write the accepted credential to the platform store', async () => {
      const key = (await coreRequest.post('/reg/access').send(BODY)).body.key;
      await coreRequest.post('/reg/access/' + key).send(ACCEPT);
      const pollRes = await coreRequest.get('/reg/access/' + key);
      assert.strictEqual(pollRes.body.token, ACCEPT.token);
      // The platform store is replicated to every core; the request (token,
      // token-bearing apiEndpoint, username) must never reach it.
      const platformDB = require('storages').platformDB;
      assert.strictEqual(await platformDB.getAccessState(key), null);
      // and in no platform-store row at all, under any key
      for (const storeKey of await platformDB.listPlatformKvKeys('access-state/')) {
        const entry = await platformDB.getAccessState(storeKey.slice('access-state/'.length));
        assert.ok(!(storeKey + JSON.stringify(entry)).includes(ACCEPT.token), 'token found in ' + storeKey);
      }
    });

    it('[RA81] must serve ACCEPTED during the retention window, then forget the key', async () => {
      await withInjectedConfig({ access: { terminalRetentionMs: 1000 } }, async () => {
        const key = (await coreRequest.post('/reg/access').send(BODY)).body.key;
        await coreRequest.post('/reg/access/' + key).send(ACCEPT);
        // clients read the outcome more than once (lib-js polls, then connectFromKey)
        for (let i = 0; i < 2; i++) {
          const res = await coreRequest.get('/reg/access/' + key);
          assert.strictEqual(res.status, 200);
          assert.strictEqual(res.body.token, ACCEPT.token);
        }
        await sleep(1400);
        const late = await coreRequest.get('/reg/access/' + key);
        assert.strictEqual(late.status, 400);
        assert.strictEqual(late.body.error.id, 'unknown-access-key');
      });
    });

    it('[RA82] must apply the same retention window to REFUSED', async () => {
      await withInjectedConfig({ access: { terminalRetentionMs: 1000 } }, async () => {
        const key = (await coreRequest.post('/reg/access').send(BODY)).body.key;
        await coreRequest.post('/reg/access/' + key).send({ status: 'REFUSED', reasonId: 'USER_DENIED', message: 'No' });
        assert.strictEqual((await coreRequest.get('/reg/access/' + key)).status, 403);
        assert.strictEqual((await coreRequest.get('/reg/access/' + key)).status, 403);
        await sleep(1400);
        assert.strictEqual((await coreRequest.get('/reg/access/' + key)).status, 400);
      });
    });

    it('[RA83] must keep a decided request until expiry when retention is 0', async () => {
      await withInjectedConfig({ access: { terminalRetentionMs: 0 } }, async () => {
        const key = (await coreRequest.post('/reg/access').send(BODY)).body.key;
        await coreRequest.post('/reg/access/' + key).send(ACCEPT);
        assert.strictEqual((await coreRequest.get('/reg/access/' + key)).status, 200);
        await sleep(1400);
        assert.strictEqual((await coreRequest.get('/reg/access/' + key)).status, 200);
      });
    });

    it('[RA84] must not start the retention window on a NEED_SIGNIN poll', async () => {
      await withInjectedConfig({ access: { terminalRetentionMs: 1000 } }, async () => {
        const key = (await coreRequest.post('/reg/access').send(BODY)).body.key;
        assert.strictEqual((await coreRequest.get('/reg/access/' + key)).status, 201);
        await sleep(1400);
        await coreRequest.post('/reg/access/' + key).send(ACCEPT);
        assert.strictEqual((await coreRequest.get('/reg/access/' + key)).status, 200);
      });
    });

    it('[RA86] expireAfter is the access lifetime (seconds): it does not shorten the request, and reaches the auth page with deviceName and token', async () => {
      const res = await coreRequest.post('/reg/access')
        .send({ ...BODY, expireAfter: 1, deviceName: 'phone', token: 'app-chosen-token' });
      assert.strictEqual(res.status, 201);
      // expireAfter used to be taken as the request TTL in milliseconds
      await sleep(50);
      const poll = await coreRequest.get('/reg/access/' + res.body.key);
      assert.strictEqual(poll.status, 201);
      assert.strictEqual(poll.body.status, 'NEED_SIGNIN');
      assert.strictEqual(poll.body.expireAfter, 1);
      assert.strictEqual(poll.body.deviceName, 'phone');
      assert.strictEqual(poll.body.token, 'app-chosen-token');
    });

    it('[TKMN2] a token the app chooses under 16 characters (after slugification) is refused when the request is created', async () => {
      for (const token of ['short', '!!!!!!!!!!!!!!!!abc', 42]) {
        const res = await coreRequest.post('/reg/access').send({ ...BODY, token });
        assert.strictEqual(res.status, 400, JSON.stringify(token) + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-parameters');
        assert.match(res.body.error.message, /at least 16 characters/);
      }
    });

    it('[RA87] without those parameters the NEED_SIGNIN poll carries no deviceName, expireAfter or token key', async () => {
      const res = await coreRequest.post('/reg/access').send(BODY);
      const poll = await coreRequest.get('/reg/access/' + res.body.key);
      for (const k of ['deviceName', 'expireAfter', 'token']) {
        assert.ok(!(k in poll.body), k + ' must be absent');
      }
    });

    it('[RA85] multi-core without core:url must build the poll URL from this core, not the register URL', async () => {
      await withInjectedConfig({ core: { isSingleCore: false, url: null }, dns: { domain: 'ra85.test' } }, async () => {
        const { getPlatform } = require('platform');
        const platform = await getPlatform();
        const self = platform.coreIdToUrl(platform.coreId);
        const res = await coreRequest.post('/reg/access').send(BODY);
        assert.strictEqual(res.status, 201);
        assert.strictEqual(res.body.poll, self + 'reg/access/' + res.body.key);
      });
    });

    it('[RA88] the poll URL has exactly one slash before `access/`, whether the register URL ends with a slash or not', async () => {
      for (const register of ['https://reg.ra88.test', 'https://reg.ra88.test/']) {
        await withInjectedConfig({ core: { url: null }, service: { register } }, async () => {
          const res = await coreRequest.post('/reg/access').send(BODY);
          assert.strictEqual(res.status, 201, register + ': ' + JSON.stringify(res.body));
          assert.strictEqual(res.body.poll, 'https://reg.ra88.test/access/' + res.body.key, register);
        });
      }
      for (const url of ['https://core.ra88.test', 'https://core.ra88.test/']) {
        await withInjectedConfig({ core: { url } }, async () => {
          const res = await coreRequest.post('/reg/access').send(BODY);
          assert.strictEqual(res.body.poll, 'https://core.ra88.test/reg/access/' + res.body.key, url);
        });
      }
    });
  });

  describe('acting for a controlled account (actAs, delegation hint)', () => {
    const { withInjectedConfig } = require('test-helpers');
    const BODY = {
      requestingAppId: 'test-app',
      requestedPermissions: [{ streamId: 'diary', level: 'read' }]
    };
    const HINT = {
      isDelegatedAccess: true,
      controlledUsername: 'kiduser',
      delegate: { username: 'parentuser', hostSlug: 'core-a' }
    };
    const ACCEPT_KID = {
      status: 'ACCEPTED',
      username: 'kiduser',
      token: 'kid-app-token',
      apiEndpoint: 'https://kid-app-token@kiduser.pryv.me/',
      delegation: HINT
    };
    const newKey = async (extra) => {
      const res = await coreRequest.post('/reg/access').send({ ...BODY, ...extra });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.key;
    };

    it('[RA88] actAs is stored and echoed on the NEED_SIGNIN poll only when sent', async () => {
      for (const actAs of ['allow', 'deny', 'kiduser']) {
        const poll = await coreRequest.get('/reg/access/' + await newKey({ actAs }));
        assert.strictEqual(poll.body.actAs, actAs);
      }
      const plain = await coreRequest.get('/reg/access/' + await newKey());
      assert.ok(!('actAs' in plain.body), 'actAs must be absent');
      const nulled = await coreRequest.get('/reg/access/' + await newKey({ actAs: null }));
      assert.ok(!('actAs' in nulled.body), 'a null actAs is not sent');
    });

    it('[RA89] an invalid actAs is refused with 400', async () => {
      for (const actAs of ['', 'Not A User', 42, true, { username: 'kiduser' }, ['allow']]) {
        const res = await coreRequest.post('/reg/access').send({ ...BODY, actAs });
        assert.strictEqual(res.status, 400, 'actAs ' + JSON.stringify(actAs));
        assert.strictEqual(res.body.error.id, 'invalid-parameters');
      }
    });

    it('[RA90] the delegation hint is echoed on the POST response and on every ACCEPTED poll of the retention window', async () => {
      await withInjectedConfig({ access: { terminalRetentionMs: 1000 } }, async () => {
        const key = await newKey({ actAs: 'allow' });
        const post = await coreRequest.post('/reg/access/' + key).send(ACCEPT_KID);
        assert.strictEqual(post.status, 200);
        assert.deepStrictEqual(post.body.delegation, HINT);
        for (let i = 0; i < 2; i++) {
          const poll = await coreRequest.get('/reg/access/' + key);
          assert.strictEqual(poll.status, 200);
          assert.strictEqual(poll.body.username, 'kiduser');
          assert.deepStrictEqual(poll.body.delegation, HINT);
        }
      });
    });

    it('[RA91] a malformed hint is refused with 400 and leaves the request pending', async () => {
      const bad = [
        'yes',
        [],
        { ...HINT, isDelegatedAccess: 'true' },
        { ...HINT, controlledUsername: '' },
        { ...HINT, delegate: 'parentuser' },
        { ...HINT, delegate: { hostSlug: 'core-a' } },
        { ...HINT, delegate: { username: 'parentuser', token: 'leak' } },
        { ...HINT, extra: 1 }
      ];
      const key = await newKey();
      for (const delegation of bad) {
        const res = await coreRequest.post('/reg/access/' + key).send({ ...ACCEPT_KID, delegation });
        assert.strictEqual(res.status, 400, JSON.stringify(delegation));
        assert.strictEqual(res.body.error.id, 'invalid-parameters');
      }
      const poll = await coreRequest.get('/reg/access/' + key);
      assert.strictEqual(poll.body.status, 'NEED_SIGNIN');
    });

    it('[RA92] a hint naming another account than the granted one is refused', async () => {
      const key = await newKey();
      const res = await coreRequest.post('/reg/access/' + key)
        .send({ ...ACCEPT_KID, username: 'parentuser' });
      assert.strictEqual(res.status, 400);
      assert.match(res.body.error.message, /controlledUsername/);
      assert.strictEqual((await coreRequest.get('/reg/access/' + key)).body.status, 'NEED_SIGNIN');
    });

    it('[RA93] a hint is refused on a non-ACCEPTED outcome', async () => {
      const key = await newKey();
      const res = await coreRequest.post('/reg/access/' + key)
        .send({ status: 'REFUSED', reasonId: 'USER_DENIED', message: 'No', delegation: HINT });
      assert.strictEqual(res.status, 400);
      assert.strictEqual((await coreRequest.get('/reg/access/' + key)).body.status, 'NEED_SIGNIN');
    });

    it('[RA94] without a hint the ACCEPTED bodies keep exactly their legacy keys', async () => {
      const key = await newKey();
      const { delegation, ...legacy } = ACCEPT_KID;
      const post = await coreRequest.post('/reg/access/' + key).send({ ...legacy, delegation: null });
      assert.deepStrictEqual(Object.keys(post.body).sort(), ['apiEndpoint', 'status', 'token', 'username']);
      const poll = await coreRequest.get('/reg/access/' + key);
      assert.deepStrictEqual(Object.keys(poll.body).sort(), ['apiEndpoint', 'status', 'token', 'username']);
    });

    it('[RAM01] actAsManagedOnly is stored and echoed on the 201 and the NEED_SIGNIN poll only when sent and true', async () => {
      for (const actAs of ['allow', 'kiduser']) {
        const res = await coreRequest.post('/reg/access').send({ ...BODY, actAs, actAsManagedOnly: true });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        assert.strictEqual(res.body.actAsManagedOnly, true);
        const poll = await coreRequest.get('/reg/access/' + res.body.key);
        assert.strictEqual(poll.body.status, 'NEED_SIGNIN');
        assert.strictEqual(poll.body.actAs, actAs);
        assert.strictEqual(poll.body.actAsManagedOnly, true);
        assert.strictEqual((await accessState.get(res.body.key)).actAsManagedOnly, true);
      }
      for (const extra of [{}, { actAsManagedOnly: null }, { actAsManagedOnly: false }, { actAs: 'deny', actAsManagedOnly: false }]) {
        const res = await coreRequest.post('/reg/access').send({ ...BODY, actAs: 'allow', ...extra });
        assert.strictEqual(res.status, 201, JSON.stringify(extra) + ' ' + JSON.stringify(res.body));
        assert.ok(!('actAsManagedOnly' in res.body), 'absent from the 201: ' + JSON.stringify(extra));
        const poll = await coreRequest.get('/reg/access/' + res.body.key);
        assert.ok(!('actAsManagedOnly' in poll.body), 'absent from the poll: ' + JSON.stringify(extra));
        assert.ok(!('actAsManagedOnly' in await accessState.get(res.body.key)), 'not stored: ' + JSON.stringify(extra));
      }
    });

    it('[RAM02] a malformed or contradictory actAsManagedOnly is refused with 400 and nothing is stored', async () => {
      const bad = [
        ...['true', 1, {}, [true]].map((actAsManagedOnly) => ({ actAs: 'allow', actAsManagedOnly })),
        { actAsManagedOnly: true },
        { actAs: null, actAsManagedOnly: true },
        { actAs: 'deny', actAsManagedOnly: true }
      ];
      for (const extra of bad) {
        const res = await coreRequest.post('/reg/access').send({ ...BODY, ...extra });
        assert.strictEqual(res.status, 400, JSON.stringify(extra));
        assert.strictEqual(res.body.error.id, 'invalid-parameters');
        assert.match(res.body.error.message, /actAsManagedOnly/);
        assert.ok(!('key' in res.body), 'no request was created: ' + JSON.stringify(extra));
      }
    });

    it('[RAM03] actAsManagedOnly is not updatable by the outcome post', async () => {
      // a request created without it: an ACCEPTED post carrying it adds nothing
      const plainKey = await newKey({ actAs: 'allow' });
      const post = await coreRequest.post('/reg/access/' + plainKey)
        .send({ ...ACCEPT_KID, actAsManagedOnly: true });
      assert.strictEqual(post.status, 200, JSON.stringify(post.body));
      assert.ok(!('actAsManagedOnly' in post.body), JSON.stringify(post.body));
      assert.ok(!('actAsManagedOnly' in await accessState.get(plainKey)), 'not added to the stored request');
      const poll = await coreRequest.get('/reg/access/' + plainKey);
      assert.ok(!('actAsManagedOnly' in poll.body), JSON.stringify(poll.body));

      // a request created with it: a REFUSED post carrying false does not clear it
      const managedKey = await newKey({ actAs: 'allow', actAsManagedOnly: true });
      const refused = await coreRequest.post('/reg/access/' + managedKey)
        .send({ status: 'REFUSED', reasonId: 'REFUSED_BY_USER', message: 'no', actAsManagedOnly: false });
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual((await accessState.get(managedKey)).actAsManagedOnly, true, 'kept in the stored request');
    });
  });

  describe('credential hand-off (shared-secret delivery)', () => {
    // Real user + real app tokens minted in storage: the conversion path
    // creates a shared secret authenticated AS the app token, so the token
    // must resolve to a live access on this (single) core.
    const { withInjectedConfig } = require('test-helpers');
    let fixtures, fixtureUser, username;
    let counter = 0;

    const OFFER = [
      { streamId: 'diary', level: 'read', defaultName: 'Journal' },
      { streamId: 'weight', level: 'read' }
    ];
    const SIDECAR = { allowUserChoice: true, mandatory: ['diary'], optIn: ['weight'] };

    before(async function () {
      this.timeout(30000);
      fixtures = getNewFixture();
      username = cuid();
      fixtureUser = await fixtures.user(username);
      await fixtureUser.stream({ id: 'diary', name: 'Journal' });
      await fixtureUser.stream({ id: 'weight', name: 'Weight' });
    });

    after(async function () {
      this.timeout(30000);
      await fixtures.clean();
    });

    async function mintApp (permissions) {
      const n = ++counter;
      const token = 'tok-' + n + '-' + cuid();
      await fixtureUser.access({
        id: 'acc-' + n + '-' + cuid(),
        type: 'app',
        name: 'handoff-app-' + n,
        token,
        permissions
      });
      return token;
    }

    async function createRequest (extra) {
      const res = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app', requestedPermissions: OFFER, ...extra });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.key;
    }

    const apiEndpoint = () => 'https://' + username + '.pryv.me/';

    function accept (key, token) {
      return coreRequest.post('/reg/access/' + key)
        .send({ status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint() });
    }

    // A syntactically valid shared-secret key (eventId.randomPart), for the
    // shape-validation tests that must not depend on a real secret existing.
    const fakeKey = (seed) => cuid() + '.' + String(seed).repeat(40).slice(0, 40);

    it('[RA95] the 201 echoes credentialHandoff only when the request set it; an unknown value is refused', async () => {
      const withIt = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app', requestedPermissions: OFFER, credentialHandoff: 'shared-secret' });
      assert.strictEqual(withIt.status, 201);
      assert.strictEqual(withIt.body.credentialHandoff, 'shared-secret');

      const without = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app', requestedPermissions: OFFER });
      assert.strictEqual(without.status, 201);
      assert.strictEqual(without.body.credentialHandoff, undefined);

      const bad = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app', requestedPermissions: OFFER, credentialHandoff: 'nope' });
      assert.strictEqual(bad.status, 400);
      assert.strictEqual(bad.body.error.id, 'invalid-parameters');
    });

    it('[RA96] the NEED_SIGNIN poll echoes credentialHandoff, and omits it otherwise', async () => {
      const key = await createRequest({ credentialHandoff: 'shared-secret' });
      const poll = await coreRequest.get('/reg/access/' + key);
      assert.strictEqual(poll.status, 201);
      assert.strictEqual(poll.body.credentialHandoff, 'shared-secret');

      const key2 = await createRequest({});
      const poll2 = await coreRequest.get('/reg/access/' + key2);
      assert.strictEqual(poll2.body.credentialHandoff, undefined);
    });

    it('[RA97] a shape-L accept on a hand-off request converts to a one-time secret; the poll carries only the key and the app retrieves once', async () => {
      const key = await createRequest({ credentialHandoff: 'shared-secret' });
      const token = await mintApp([{ streamId: 'diary', level: 'read' }]);

      const res = await accept(key, token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.status, 'ACCEPTED');
      assert.strictEqual(res.body.handoff.type, 'shared-secret');
      assert.ok(res.body.handoff.key, 'expected a handoff key');
      assert.strictEqual(res.body.token, undefined);

      const poll = await coreRequest.get('/reg/access/' + key);
      assert.strictEqual(poll.body.status, 'ACCEPTED');
      assert.strictEqual(poll.body.handoff.key, res.body.handoff.key);
      assert.strictEqual(poll.body.token, undefined);
      assert.strictEqual(poll.body.apiEndpoint, apiEndpoint());

      const stored = await accessState.get(key);
      assert.strictEqual(stored.token, undefined, 'the token must not rest in the state');
      assert.ok(stored.handoff);

      const r1 = await coreRequest.post('/' + username + '/shared-secrets/retrieve')
        .send({ key: poll.body.handoff.key });
      assert.strictEqual(r1.status, 200, JSON.stringify(r1.body));
      assert.deepStrictEqual(r1.body.secret, { username, token, apiEndpoint: apiEndpoint() });

      const r2 = await coreRequest.post('/' + username + '/shared-secrets/retrieve')
        .send({ key: poll.body.handoff.key });
      assert.strictEqual(r2.status, 403, JSON.stringify(r2.body));
      assert.strictEqual(r2.body.error.data.id, 'shared-secret-unavailable');
      assert.strictEqual(r2.body.secret, undefined, 'the credential must never be served twice');
    });

    it('[RCI9] the shape-L conversion keeps the consent-invite outcomes beside the hand-off key', async () => {
      const cmcInvites = [{ capabilityUrl: 'https://cap@doctor.example.com/' }];
      const outcomes = [{ declined: true }];
      const key = await createRequest({ credentialHandoff: 'shared-secret', cmcInvites });
      const token = await mintApp([{ streamId: 'diary', level: 'read' }]);
      const res = await coreRequest.post('/reg/access/' + key)
        .send({ status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint(), cmcInvites: outcomes });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.handoff?.key, 'converted to a hand-off');
      assert.strictEqual(res.body.token, undefined);
      assert.deepStrictEqual(res.body.cmcInvites, outcomes);
      assert.deepStrictEqual((await coreRequest.get('/reg/access/' + key)).body.cmcInvites, outcomes);

      // and the inline fallback (shared secrets disabled) keeps them too
      await withInjectedConfig({ sharedSecrets: { enabled: false } }, async () => {
        const k2 = await createRequest({ credentialHandoff: 'shared-secret', cmcInvites });
        const t2 = await mintApp([{ streamId: 'diary', level: 'read' }]);
        const r2 = await coreRequest.post('/reg/access/' + k2)
          .send({ status: 'ACCEPTED', username, token: t2, apiEndpoint: apiEndpoint(), cmcInvites: outcomes });
        assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
        assert.strictEqual(r2.body.token, t2, 'fell back to inline');
        assert.deepStrictEqual(r2.body.cmcInvites, outcomes);
      });
    });

    it('[RA98] without credentialHandoff a shape-L accept is byte-identical to the legacy ACCEPTED body', async () => {
      const key = await createRequest({});
      const token = await mintApp([{ streamId: 'diary', level: 'read' }]);
      const res = await accept(key, token);
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body, { status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint() });
      const poll = await coreRequest.get('/reg/access/' + key);
      assert.deepStrictEqual(poll.body, { status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint() });
    });

    it('[RA99] the invalid accept shapes are each refused with 400 naming the hand-off rule, leaving the request pending', async () => {
      // (a) handoff on a request that did not ask for it
      const plainKey = await createRequest({});
      const a = await coreRequest.post('/reg/access/' + plainKey)
        .send({ status: 'ACCEPTED', username, apiEndpoint: apiEndpoint(), handoff: { type: 'shared-secret', key: fakeKey('a') } });
      assert.strictEqual(a.status, 400);
      assert.strictEqual(a.body.error.id, 'invalid-parameters');
      assert.match(a.body.error.message, /credentialHandoff/,
        'the refusal must name the hand-off rule, not the legacy "token required"');
      assert.strictEqual((await coreRequest.get('/reg/access/' + plainKey)).body.status, 'NEED_SIGNIN');

      // (b) token AND handoff both present
      const kB = await createRequest({ credentialHandoff: 'shared-secret' });
      const b = await coreRequest.post('/reg/access/' + kB)
        .send({ status: 'ACCEPTED', username, token: 'tok', apiEndpoint: apiEndpoint(), handoff: { type: 'shared-secret', key: fakeKey('b') } });
      assert.strictEqual(b.status, 400);
      assert.match(b.body.error.message, /not both/);

      // (c) malformed handoff.key
      const kC = await createRequest({ credentialHandoff: 'shared-secret' });
      const c = await coreRequest.post('/reg/access/' + kC)
        .send({ status: 'ACCEPTED', username, apiEndpoint: apiEndpoint(), handoff: { type: 'shared-secret', key: 'not a key' } });
      assert.strictEqual(c.status, 400);
      assert.match(c.body.error.message, /handoff\.key/);

      // (d) wrong handoff.type
      const kD = await createRequest({ credentialHandoff: 'shared-secret' });
      const d = await coreRequest.post('/reg/access/' + kD)
        .send({ status: 'ACCEPTED', username, apiEndpoint: apiEndpoint(), handoff: { type: 'x', key: fakeKey('d') } });
      assert.strictEqual(d.status, 400);
      assert.match(d.body.error.message, /handoff\.type/);

      // (e) apiEndpoint that is not http(s)
      const kE = await createRequest({ credentialHandoff: 'shared-secret' });
      const e = await coreRequest.post('/reg/access/' + kE)
        .send({ status: 'ACCEPTED', username, apiEndpoint: 'javascript:alert(1)', handoff: { type: 'shared-secret', key: fakeKey('e') } });
      assert.strictEqual(e.status, 400);
      assert.match(e.body.error.message, /apiEndpoint/);
      assert.strictEqual((await coreRequest.get('/reg/access/' + kE)).body.status, 'NEED_SIGNIN');
    });

    it('[RA100] a UI-created hand-off (shape H) without a consent form is stored verbatim; the poll carries no token', async () => {
      const key = await createRequest({ credentialHandoff: 'shared-secret' });
      const handoffKey = fakeKey('h');
      const res = await coreRequest.post('/reg/access/' + key)
        .send({ status: 'ACCEPTED', username, apiEndpoint: apiEndpoint(), handoff: { type: 'shared-secret', key: handoffKey } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.handoff, { type: 'shared-secret', key: handoffKey });
      assert.strictEqual(res.body.token, undefined);

      const stored = await accessState.get(key);
      assert.strictEqual(stored.token, undefined);
      assert.deepStrictEqual(stored.handoff, { type: 'shared-secret', key: handoffKey });

      const poll = await coreRequest.get('/reg/access/' + key);
      assert.deepStrictEqual(poll.body.handoff, { type: 'shared-secret', key: handoffKey });
      assert.strictEqual(poll.body.token, undefined);
    });

    it('[RA101] a consent-form request refuses a UI-created hand-off (shape H) and stays pending', async () => {
      const key = await createRequest({ credentialHandoff: 'shared-secret', consent: SIDECAR });
      const res = await coreRequest.post('/reg/access/' + key)
        .send({ status: 'ACCEPTED', username, apiEndpoint: apiEndpoint(), handoff: { type: 'shared-secret', key: fakeKey('c') } });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-parameters');
      assert.match(res.body.error.message, /consent-form/);
      assert.strictEqual((await coreRequest.get('/reg/access/' + key)).body.status, 'NEED_SIGNIN');
    });

    it('[RA102] when shared secrets are disabled the conversion falls back to inline delivery', async () => {
      await withInjectedConfig({ sharedSecrets: { enabled: false } }, async () => {
        const key = await createRequest({ credentialHandoff: 'shared-secret' });
        const token = await mintApp([{ streamId: 'diary', level: 'read' }]);
        const res = await accept(key, token);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.token, token);
        assert.strictEqual(res.body.handoff, undefined);
      });
    });

    it('[RA103] an access forbidden from creating shared secrets falls back to inline delivery', async () => {
      const key = await createRequest({ credentialHandoff: 'shared-secret' });
      const token = await mintApp([
        { streamId: 'diary', level: 'read' },
        { feature: 'secretSharing', setting: 'forbidden' }
      ]);
      const res = await accept(key, token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.token, token);
      assert.strictEqual(res.body.handoff, undefined);
    });

    it('[RA104] a consent-form hand-off request checks the grant first: a bad grant refuses with no secret, a good grant converts', async () => {
      const badKey = await createRequest({ credentialHandoff: 'shared-secret', consent: SIDECAR });
      const badToken = await mintApp([{ streamId: 'weight', level: 'read' }]); // drops mandatory diary
      const badRes = await accept(badKey, badToken);
      assert.strictEqual(badRes.status, 400);
      assert.strictEqual(badRes.body.error.id, 'invalid-consent-grant');
      assert.strictEqual((await coreRequest.get('/reg/access/' + badKey)).body.status, 'NEED_SIGNIN');

      const goodKey = await createRequest({ credentialHandoff: 'shared-secret', consent: SIDECAR });
      const goodToken = await mintApp([{ streamId: 'diary', level: 'read' }]);
      const goodRes = await accept(goodKey, goodToken);
      assert.strictEqual(goodRes.status, 200, JSON.stringify(goodRes.body));
      assert.strictEqual(goodRes.body.handoff.type, 'shared-secret');
      assert.strictEqual(goodRes.body.token, undefined);
    });

    it('[RA105] a hand-off ACCEPTED body is served through the retention window, then the key is unknown', async () => {
      await withInjectedConfig({ access: { terminalRetentionMs: 1000 } }, async () => {
        const key = await createRequest({ credentialHandoff: 'shared-secret' });
        const token = await mintApp([{ streamId: 'diary', level: 'read' }]);
        await accept(key, token);
        const p1 = await coreRequest.get('/reg/access/' + key);
        assert.ok(p1.body.handoff.key);
        const p2 = await coreRequest.get('/reg/access/' + key);
        assert.ok(p2.body.handoff.key);
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const p3 = await coreRequest.get('/reg/access/' + key);
        assert.strictEqual(p3.status, 400);
        assert.strictEqual(p3.body.error.id, 'unknown-access-key');
      });
    });

    it('[RA106] the conversion creates the secret on the platform-resolved core, never the posted apiEndpoint host', async () => {
      const { createHandoff } = require('../src/routes/reg/credentialHandoff.ts');
      const calls = [];
      const fakePlatform = {
        isSingleCore: false,
        coreId: 'coreA',
        getUserCore: async () => 'coreB',
        coreIdToUrl: (id) => 'https://' + id + '.core.test/'
      };
      const result = await createHandoff({
        app: global.app,
        username,
        token: 'tok-remote',
        apiEndpoint: 'https://posted.example/' + username + '/',
        requestingAppId: 'test-app',
        ttlSeconds: 600,
        platform: fakePlatform,
        fetch: async (url) => {
          calls.push(url);
          return { ok: true, json: async () => ({ sharedSecret: { key: fakeKey('r') } }) };
        }
      });
      assert.ok('handoff' in result, JSON.stringify(result));
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0], 'https://coreB.core.test/' + encodeURIComponent(username) + '/shared-secrets');
    });

    it('[RA107] a handoff on a non-ACCEPTED post is refused before any write, leaving the request pending', async () => {
      const key = await createRequest({ credentialHandoff: 'shared-secret' });
      const res = await coreRequest.post('/reg/access/' + key)
        .send({ status: 'REFUSED', reasonId: 'x', message: 'x', handoff: { type: 'shared-secret', key: fakeKey('n') } });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-parameters');
      assert.match(res.body.error.message, /ACCEPTED/);
      const stored = await accessState.get(key);
      assert.strictEqual(stored.status, 'NEED_SIGNIN', 'the poisoned status must not stick');
      assert.strictEqual(stored.handoff, undefined, 'the unvalidated handoff must never be written');
    });

    it('[RA108] a shape-H apiEndpoint carrying an ?auth= token is refused', async () => {
      const key = await createRequest({ credentialHandoff: 'shared-secret' });
      const res = await coreRequest.post('/reg/access/' + key)
        .send({
          status: 'ACCEPTED',
          username,
          apiEndpoint: 'https://' + username + '.pryv.me/?auth=leaked-token',
          handoff: { type: 'shared-secret', key: fakeKey('q') }
        });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, 'invalid-parameters');
      assert.match(res.body.error.message, /auth token/);
      assert.strictEqual((await coreRequest.get('/reg/access/' + key)).body.status, 'NEED_SIGNIN');
    });
  });

  describe('[RAPV] poll proof (pollChallenge, Pryv-Poll-Verifier)', () => {
    const crypto = require('node:crypto');
    const { withInjectedConfig } = require('test-helpers');
    const OFFER = [{ streamId: 'diary', level: 'read' }];
    const HEADER = 'Pryv-Poll-Verifier';
    // RFC 7636 appendix B
    const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let fixtures, fixtureUser, username;
    let counter = 0;

    before(async function () {
      this.timeout(30000);
      fixtures = getNewFixture();
      username = cuid();
      fixtureUser = await fixtures.user(username);
      await fixtureUser.stream({ id: 'diary', name: 'Journal' });
    });

    after(async function () {
      this.timeout(30000);
      await fixtures.clean();
    });

    function newProof () {
      const verifier = crypto.randomBytes(32).toString('base64url');
      return { verifier, challenge: crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url') };
    }

    async function mintApp () {
      const n = ++counter;
      const token = 'tok-rapv-' + n + '-' + cuid();
      await fixtureUser.access({ id: 'acc-rapv-' + n + '-' + cuid(), type: 'app', name: 'rapv-app-' + n, token, permissions: OFFER });
      return token;
    }

    async function create (extra) {
      const res = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app', requestedPermissions: OFFER, ...extra });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res;
    }

    async function createChallenged (extra) {
      const proof = newProof();
      const res = await create({ pollChallenge: proof.challenge, ...extra });
      return { key: res.body.key, ...proof };
    }

    const apiEndpoint = (token) => 'https://' + token + '@' + username + '.pryv.me/';
    const inlineAccept = (token) => ({ status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint(token) });
    const REFUSE = { status: 'REFUSED', reasonId: 'REFUSED_BY_USER', message: 'no' };
    const decide = (key, body) => coreRequest.post('/reg/access/' + key).send(body);
    const poll = (key, verifier) => {
      const req = coreRequest.get('/reg/access/' + key);
      return verifier === undefined ? req : req.set(HEADER, verifier);
    };

    it('[RAPV1] a valid challenge is stored and echoed as pollChallengeMethod; without one nothing changes', async () => {
      const proof = newProof();
      const withIt = await create({ pollChallenge: proof.challenge, pollChallengeMethod: 'S256' });
      assert.strictEqual(withIt.body.pollChallengeMethod, 'S256');
      assert.strictEqual((await accessState.get(withIt.body.key)).pollChallenge, proof.challenge);
      // the method defaults to S256
      const implicit = await create({ pollChallenge: newProof().challenge });
      assert.strictEqual(implicit.body.pollChallengeMethod, 'S256');

      for (const extra of [{}, { pollChallenge: null }, { pollChallenge: null, pollChallengeMethod: null }]) {
        const plain = await create(extra);
        assert.deepStrictEqual(Object.keys(plain.body).sort(), ['authUrl', 'key', 'poll', 'poll_rate_ms', 'status'], JSON.stringify(extra));
        assert.ok(!('pollChallenge' in await accessState.get(plain.body.key)), 'not stored: ' + JSON.stringify(extra));
      }

      // the pending poll of a challenged request has exactly the keys of an unchallenged one
      const plainPoll = await poll((await create({})).body.key);
      const challengedPoll = await poll(withIt.body.key);
      assert.strictEqual(challengedPoll.status, 201);
      assert.deepStrictEqual(Object.keys(challengedPoll.body).sort(), Object.keys(plainPoll.body).sort());
      assert.ok(!JSON.stringify(challengedPoll.body).includes(proof.challenge), 'the challenge is never served');

      // S256 as RFC 7636 computes it
      const rfc = await create({ pollChallenge: RFC_CHALLENGE });
      assert.strictEqual((await decide(rfc.body.key, inlineAccept('rapv1-token-' + cuid()))).status, 200);
      const collected = await poll(rfc.body.key, RFC_VERIFIER);
      assert.strictEqual(collected.status, 200, JSON.stringify(collected.body));
      assert.ok(collected.body.token, 'the RFC 7636 verifier collects the token');
    });

    it('[RAPV2] a malformed challenge or method is refused with 400 naming the param, and no request is created', async () => {
      const good = newProof().challenge;
      const cases = [
        [{ pollChallenge: good.slice(0, 42) }, 'pollChallenge'],
        [{ pollChallenge: good + 'A' }, 'pollChallenge'],
        [{ pollChallenge: '+' + good.slice(1) }, 'pollChallenge'],
        [{ pollChallenge: good.slice(0, 42) + '=' }, 'pollChallenge'],
        [{ pollChallenge: 42 }, 'pollChallenge'],
        [{ pollChallenge: { value: good } }, 'pollChallenge'],
        [{ pollChallenge: '' }, 'pollChallenge'],
        [{ pollChallenge: good, pollChallengeMethod: 'plain' }, 'pollChallengeMethod'],
        [{ pollChallenge: good, pollChallengeMethod: 's256' }, 'pollChallengeMethod'],
        [{ pollChallengeMethod: 'S256' }, 'pollChallengeMethod']
      ];
      for (const [extra, param] of cases) {
        const res = await coreRequest.post('/reg/access')
          .send({ requestingAppId: 'test-app', requestedPermissions: OFFER, ...extra });
        assert.strictEqual(res.status, 400, JSON.stringify(extra) + ' ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-parameters');
        assert.deepStrictEqual(res.body.error.data, { param }, JSON.stringify(extra));
        assert.ok(!('key' in res.body), 'no request was created: ' + JSON.stringify(extra));
      }
    });

    it('[RAPV3] an accepted request polled without the verifier answers the outcome only; with it, the full body', async () => {
      const { key, verifier } = await createChallenged();
      const token = 'rapv3-token-' + cuid();
      assert.strictEqual((await decide(key, inlineAccept(token))).status, 200);
      for (let i = 0; i < 2; i++) {
        const bare = await poll(key);
        assert.strictEqual(bare.status, 200);
        assert.deepStrictEqual(bare.body, { status: 'ACCEPTED', pollChallengeMethod: 'S256' });
      }
      const proved = await poll(key, verifier);
      assert.strictEqual(proved.status, 200);
      assert.deepStrictEqual(proved.body, { status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint(token) });
    });

    it('[RAPV4] a wrong or malformed verifier answers 401 in every state and changes nothing', async () => {
      const bad = [newProof().verifier, 'short', '+'.repeat(43), 'a'.repeat(129), newProof().challenge + '!'];
      const check = async (key) => {
        const before = await accessState.get(key);
        for (const verifier of bad) {
          const res = await poll(key, verifier);
          assert.strictEqual(res.status, 401, JSON.stringify(verifier) + ' ' + JSON.stringify(res.body));
          assert.strictEqual(res.body.error.id, 'invalid-poll-verifier');
          assert.strictEqual(res.body.status, undefined);
          assert.strictEqual(res.body.token, undefined);
        }
        assert.deepStrictEqual(await accessState.get(key), before, 'the request is unchanged');
      };

      const pending = await createChallenged();
      await check(pending.key);
      assert.strictEqual((await poll(pending.key, pending.verifier)).status, 201);

      const accepted = await createChallenged();
      const token = 'rapv4-token-' + cuid();
      await decide(accepted.key, inlineAccept(token));
      await check(accepted.key);
      assert.strictEqual((await poll(accepted.key, accepted.verifier)).body.token, token);

      const refused = await createChallenged();
      await decide(refused.key, REFUSE);
      await check(refused.key);
      assert.strictEqual((await poll(refused.key, refused.verifier)).status, 403);

      // an unknown key answers unknown-access-key first, whatever the header
      const unknown = await poll('nonexistentkey' + cuid(), 'short');
      assert.strictEqual(unknown.status, 400);
      assert.strictEqual(unknown.body.error.id, 'unknown-access-key');
    });

    it('[RAPV5] polls without the verifier do not start the retention window; the first verified poll does', async () => {
      await withInjectedConfig({ access: { terminalRetentionMs: 1000 } }, async () => {
        const { key, verifier } = await createChallenged();
        await decide(key, inlineAccept('rapv5-token-' + cuid()));
        assert.strictEqual((await poll(key)).status, 200);
        assert.strictEqual((await accessState.get(key)).deliveredAt, undefined);
        await sleep(1400);
        assert.deepStrictEqual((await poll(key)).body, { status: 'ACCEPTED', pollChallengeMethod: 'S256' });
        const proved = await poll(key, verifier);
        assert.ok(proved.body.token);
        assert.ok((await accessState.get(key)).deliveredAt != null, 'the verified poll stamps the delivery');
        await sleep(1400);
        const late = await poll(key, verifier);
        assert.strictEqual(late.status, 400);
        assert.strictEqual(late.body.error.id, 'unknown-access-key');
      });
    });

    it('[RAPV6] the deciding post and its replay carry no credential on a challenged request', async () => {
      const { key, verifier } = await createChallenged();
      const token = 'rapv6-token-' + cuid();
      const first = await decide(key, inlineAccept(token));
      assert.strictEqual(first.status, 200);
      assert.deepStrictEqual(first.body, { status: 'ACCEPTED' });
      const replay = await decide(key, inlineAccept('rapv6-other-' + cuid()));
      assert.strictEqual(replay.status, 200);
      assert.deepStrictEqual(replay.body, { status: 'ACCEPTED' });
      const bare = await decide(key, { status: 'ACCEPTED' });
      assert.deepStrictEqual(bare.body, { status: 'ACCEPTED' });
      assert.strictEqual((await poll(key, verifier)).body.token, token, 'the first decision stands');

      const refused = await createChallenged();
      const r1 = await decide(refused.key, REFUSE);
      assert.strictEqual(r1.status, 403);
      assert.deepStrictEqual(r1.body, REFUSE);
      assert.deepStrictEqual((await decide(refused.key, REFUSE)).body, REFUSE);
    });

    it('[RAPV7] the deciding post cannot remove or rewrite the challenge', async () => {
      const other = newProof();
      for (const pollChallenge of [null, other.challenge]) {
        const { key, verifier, challenge } = await createChallenged();
        const token = 'rapv7-token-' + cuid();
        const res = await decide(key, { ...inlineAccept(token), pollChallenge, pollChallengeMethod: null });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual((await accessState.get(key)).pollChallenge, challenge);
        assert.deepStrictEqual((await poll(key)).body, { status: 'ACCEPTED', pollChallengeMethod: 'S256' });
        assert.strictEqual((await poll(key, other.verifier)).status, 401);
        assert.strictEqual((await poll(key, verifier)).body.token, token);
      }
    });

    it('[RAPV8] a hand-off key leaves the core only in a verified poll, and retrieves the secret once', async () => {
      // shape L: the server converts the inline token
      const conv = await createChallenged({ credentialHandoff: 'shared-secret' });
      const token = await mintApp();
      const posted = await decide(conv.key, { status: 'ACCEPTED', username, token, apiEndpoint: 'https://' + username + '.pryv.me/' });
      assert.strictEqual(posted.status, 200, JSON.stringify(posted.body));
      assert.deepStrictEqual(posted.body, { status: 'ACCEPTED' });
      assert.deepStrictEqual((await poll(conv.key)).body, { status: 'ACCEPTED', pollChallengeMethod: 'S256' });
      const proved = await poll(conv.key, conv.verifier);
      assert.strictEqual(proved.body.handoff.type, 'shared-secret');
      assert.strictEqual(proved.body.token, undefined);
      const r1 = await coreRequest.post('/' + username + '/shared-secrets/retrieve').send({ key: proved.body.handoff.key });
      assert.strictEqual(r1.status, 200, JSON.stringify(r1.body));
      assert.strictEqual(r1.body.secret.token, token);
      const r2 = await coreRequest.post('/' + username + '/shared-secrets/retrieve').send({ key: proved.body.handoff.key });
      assert.strictEqual(r2.status, 403);

      // shape H: the auth page created the secret and posts its key
      const ui = await createChallenged({ credentialHandoff: 'shared-secret' });
      const handoff = { type: 'shared-secret', key: cuid() + '.' + 'h'.repeat(40) };
      const postedH = await decide(ui.key, { status: 'ACCEPTED', username, apiEndpoint: 'https://' + username + '.pryv.me/', handoff });
      assert.strictEqual(postedH.status, 200, JSON.stringify(postedH.body));
      assert.deepStrictEqual(postedH.body, { status: 'ACCEPTED' });
      assert.ok(!JSON.stringify((await poll(ui.key)).body).includes(handoff.key));
      assert.deepStrictEqual((await poll(ui.key, ui.verifier)).body.handoff, handoff);
    });

    it('[RAPV9] pending and refused polls without the verifier are unchanged; the auth page read needs none', async () => {
      const { key, verifier } = await createChallenged({ clientData: { a: 1 }, token: 'rapv9-chosen-token-' + cuid() });
      const bare = await poll(key);
      assert.strictEqual(bare.status, 201);
      assert.deepStrictEqual(bare.body.requestedPermissions, OFFER);
      assert.ok(bare.body.token, 'the app-chosen token stays in the pending body (the auth page needs it)');
      assert.deepStrictEqual((await poll(key, verifier)).body, bare.body);
      const page = await coreRequest.get('/reg/access/' + key + '?authPage=1');
      assert.strictEqual(page.status, 201);
      assert.deepStrictEqual(page.body, bare.body);

      const refused = await createChallenged();
      await decide(refused.key, REFUSE);
      const r = await poll(refused.key);
      assert.strictEqual(r.status, 403);
      assert.deepStrictEqual(r.body, REFUSE);
    });

    it('[RAPV10] access.requirePollChallenge refuses a request without a challenge; off by default', async () => {
      assert.strictEqual((await create({})).status, 201);
      await withInjectedConfig({ access: { requirePollChallenge: true } }, async () => {
        for (const extra of [{}, { pollChallenge: null }]) {
          const res = await coreRequest.post('/reg/access')
            .send({ requestingAppId: 'test-app', requestedPermissions: OFFER, ...extra });
          assert.strictEqual(res.status, 400, JSON.stringify(res.body));
          assert.strictEqual(res.body.error.id, 'poll-challenge-required');
          assert.deepStrictEqual(res.body.error.data, { param: 'pollChallenge' });
          assert.ok(!('key' in res.body));
        }
        const ok = await create({ pollChallenge: newProof().challenge });
        assert.strictEqual(ok.body.pollChallengeMethod, 'S256');
      });
    });

    it('[RAPV11] the header is ignored on a request without a challenge', async () => {
      const key = (await create({})).body.key;
      const pendingBare = await poll(key);
      const pendingWith = await poll(key, 'not-a-verifier');
      assert.strictEqual(pendingWith.status, 201);
      assert.deepStrictEqual(pendingWith.body, pendingBare.body);
      const token = 'rapv11-token-' + cuid();
      await decide(key, inlineAccept(token));
      const accepted = await poll(key, newProof().verifier);
      assert.strictEqual(accepted.status, 200);
      assert.deepStrictEqual(accepted.body, { status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint(token) });
    });

    it('[RAPV12] a browser preflight for the poll lets the verifier header through', async () => {
      const { key } = await createChallenged();
      const res = await coreRequest.options('/reg/access/' + key)
        .set('Origin', 'https://app.example.com')
        .set('Access-Control-Request-Method', 'GET')
        .set('Access-Control-Request-Headers', 'pryv-poll-verifier');
      assert.ok(res.status === 200 || res.status === 204, 'status ' + res.status);
      const allowed = String(res.headers['access-control-allow-headers'] || '').toLowerCase();
      assert.ok(allowed.split(/\s*,\s*/).includes('pryv-poll-verifier'), 'allow-headers: ' + allowed);
    });

    it('[RAPV13] an empty or repeated header counts as present and does not match', async () => {
      const proof = newProof();
      const state = { pollChallenge: proof.challenge };
      assert.strictEqual(accessState.verifiesPollChallenge(state, proof.verifier), true);
      for (const shown of ['', [proof.verifier], proof.verifier + ', ' + proof.verifier, undefined, null]) {
        assert.strictEqual(accessState.verifiesPollChallenge(state, shown), false, JSON.stringify(shown));
      }

      const { key, verifier } = await createChallenged();
      const token = 'rapv13-token-' + cuid();
      await decide(key, inlineAccept(token));
      const repeated = await poll(key, [verifier, verifier]);
      assert.strictEqual(repeated.status, 401, JSON.stringify(repeated.body));
      assert.strictEqual(repeated.body.error.id, 'invalid-poll-verifier');
      const empty = await poll(key, '');
      assert.strictEqual(empty.status, 401, JSON.stringify(empty.body));
      assert.strictEqual(empty.body.error.id, 'invalid-poll-verifier');
      const ok = await poll(key, verifier);
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.body.token, token);
    });
  });

  describe('[RADP] decide proof (Pryv-Decide-Challenge, Pryv-Decide-Verifier)', () => {
    const crypto = require('node:crypto');
    const OFFER = [{ streamId: 'diary', level: 'read' }];
    const CLAIM = 'Pryv-Decide-Challenge';
    const PROVE = 'Pryv-Decide-Verifier';
    // RFC 7636 appendix B
    const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
    const REFUSE = { status: 'REFUSED', reasonId: 'REFUSED_BY_USER', message: 'no' };
    const FAIL = { status: 'ERROR', reasonId: 'INTERNAL_ERROR', message: 'oops' };
    let fixtures, fixtureUser, username;
    let counter = 0;

    before(async function () {
      this.timeout(30000);
      fixtures = getNewFixture();
      username = cuid();
      fixtureUser = await fixtures.user(username);
      await fixtureUser.stream({ id: 'diary', name: 'Journal' });
      await fixtureUser.stream({ id: 'weight', name: 'Weight' });
    });

    after(async function () {
      this.timeout(30000);
      await fixtures.clean();
    });

    function newProof () {
      const verifier = crypto.randomBytes(32).toString('base64url');
      return { verifier, challenge: crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url') };
    }

    async function mintApp (permissions = OFFER) {
      const n = ++counter;
      const token = 'tok-radp-' + n + '-' + cuid();
      await fixtureUser.access({ id: 'acc-radp-' + n + '-' + cuid(), type: 'app', name: 'radp-app-' + n, token, permissions });
      return token;
    }

    async function create (extra) {
      const res = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app', requestedPermissions: OFFER, ...extra });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.key;
    }

    const read = (key, challenge, query = '') => {
      const req = coreRequest.get('/reg/access/' + key + query);
      return challenge === undefined ? req : req.set(CLAIM, challenge);
    };

    async function createClaimed (extra) {
      const key = await create(extra);
      const proof = newProof();
      const res = await read(key, proof.challenge, '?authPage=1');
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body.decideChallengeMethod, 'S256');
      return { key, ...proof };
    }

    const decide = (key, body, verifier) => {
      const req = coreRequest.post('/reg/access/' + key);
      return (verifier === undefined ? req : req.set(PROVE, verifier)).send(body);
    };
    const apiEndpoint = (token) => 'https://' + token + '@' + username + '.pryv.me/';
    const inlineAccept = (token) => ({ status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint(token) });

    function assertInvalidVerifier (res, what) {
      assert.strictEqual(res.status, 401, what + ' ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'invalid-decide-verifier', what);
      assert.strictEqual(res.body.status, undefined, what);
      assert.strictEqual(res.body.token, undefined, what);
    }

    it('[RADP1] a pending read with a valid challenge claims the request and echoes decideChallengeMethod; without one nothing changes', async () => {
      const plainKey = await create({});
      const plain = await read(plainKey);
      assert.strictEqual(plain.status, 201);
      assert.ok(!('decideChallengeMethod' in plain.body));
      assert.ok(!('decideChallenge' in await accessState.get(plainKey)), 'a read without the header stores nothing');

      const key = await create({});
      const proof = newProof();
      const claimed = await read(key, proof.challenge);
      assert.strictEqual(claimed.status, 201, JSON.stringify(claimed.body));
      assert.strictEqual(claimed.body.decideChallengeMethod, 'S256');
      assert.deepStrictEqual(Object.keys(claimed.body).sort(), [...Object.keys(plain.body), 'decideChallengeMethod'].sort());
      assert.ok(!JSON.stringify(claimed.body).includes(proof.challenge), 'the challenge is never served');
      const stored = await accessState.get(key);
      assert.strictEqual(stored.decideChallenge, proof.challenge);
      assert.strictEqual(typeof stored.openedAt, 'number', 'the claim opens the request');

      // S256 as RFC 7636 computes it
      const rfcKey = await create({});
      assert.strictEqual((await read(rfcKey, RFC_CHALLENGE)).body.decideChallengeMethod, 'S256');
      const token = 'radp1-token-' + cuid();
      const decided = await decide(rfcKey, inlineAccept(token), RFC_VERIFIER);
      assert.strictEqual(decided.status, 200, JSON.stringify(decided.body));
      assert.strictEqual(decided.body.token, token);
    });

    it('[RADP2] a malformed challenge is refused with 400 naming the header, and nothing is stored', async () => {
      const key = await create({});
      const good = newProof().challenge;
      const before = await accessState.get(key);
      for (const bad of [good.slice(0, 42), good + 'A', '+' + good.slice(1), good.slice(0, 42) + '=', '', [good, good]]) {
        const res = await read(key, bad);
        assert.strictEqual(res.status, 400, JSON.stringify(bad) + ' ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-parameters');
        assert.deepStrictEqual(res.body.error.data, { param: 'Pryv-Decide-Challenge' });
        assert.strictEqual(res.body.status, undefined);
      }
      assert.deepStrictEqual(await accessState.get(key), before, 'the request is unchanged');
      assert.strictEqual((await read(key, good)).body.decideChallengeMethod, 'S256', 'a valid claim still binds it');
    });

    it('[RADP3] the same challenge again is echoed; another one gets 409 access-request-claimed; a read without the header is served as before', async () => {
      const { key, challenge } = await createClaimed();
      const again = await read(key, challenge);
      assert.strictEqual(again.status, 201);
      assert.strictEqual(again.body.decideChallengeMethod, 'S256');

      const before = await accessState.get(key);
      const other = await read(key, newProof().challenge, '?authPage=1');
      assert.strictEqual(other.status, 409, JSON.stringify(other.body));
      assert.deepStrictEqual(other.body, {
        error: { id: 'access-request-claimed', message: 'This access request was already opened by another auth page session.' }
      });
      assert.deepStrictEqual(await accessState.get(key), before, 'the request is unchanged');

      for (const query of ['', '?authPage=1']) {
        const bare = await read(key, undefined, query);
        assert.strictEqual(bare.status, 201);
        assert.strictEqual(bare.body.status, 'NEED_SIGNIN');
        assert.ok(!('decideChallengeMethod' in bare.body), query);
      }
    });

    // Mutation check (must make RADP4 fail): remove the decideProofRefusal
    // call in the POST /reg/access/:key handler.
    it('[RADP4] a claimed request is not accepted without the verifier; with it, it is', async () => {
      const { key, verifier } = await createClaimed();
      const token = 'radp4-token-' + cuid();
      assertInvalidVerifier(await decide(key, inlineAccept(token)), 'no verifier');
      assert.strictEqual((await accessState.get(key)).status, 'NEED_SIGNIN', 'still pending');
      const res = await decide(key, inlineAccept(token), verifier);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body, { status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint(token) });
    });

    it('[RADP5] a claimed request is refused or failed only with the verifier', async () => {
      for (const outcome of [REFUSE, FAIL]) {
        const { key, verifier } = await createClaimed();
        assertInvalidVerifier(await decide(key, outcome), outcome.status + ' without');
        assertInvalidVerifier(await decide(key, outcome, newProof().verifier), outcome.status + ' wrong');
        assert.strictEqual((await accessState.get(key)).status, 'NEED_SIGNIN');
        const res = await decide(key, outcome, verifier);
        assert.strictEqual(res.status, 403, JSON.stringify(res.body));
        assert.deepStrictEqual(res.body, outcome);
      }
    });

    it('[RADP6] a wrong, malformed, empty or repeated verifier does not match, and a correct post still succeeds afterwards', async () => {
      const proof = newProof();
      const state = { decideChallenge: proof.challenge };
      assert.strictEqual(accessState.verifiesDecideChallenge(state, proof.verifier), true);
      assert.strictEqual(accessState.verifiesChallenge(proof.challenge, proof.verifier), true);
      for (const shown of ['', 'short', '+'.repeat(43), 'a'.repeat(129), newProof().verifier, [proof.verifier], proof.verifier + ', ' + proof.verifier, undefined, null, 42]) {
        assert.strictEqual(accessState.verifiesDecideChallenge(state, shown), false, JSON.stringify(shown));
      }
      assert.strictEqual(accessState.verifiesDecideChallenge({}, proof.verifier), false, 'an unclaimed request proves nothing');
      // the poll challenge is not the decide challenge
      assert.strictEqual(accessState.verifiesDecideChallenge({ pollChallenge: proof.challenge }, proof.verifier), false);

      const { key, verifier } = await createClaimed();
      const token = 'radp6-token-' + cuid();
      for (const shown of ['', 'short', newProof().verifier, [verifier, verifier]]) {
        assertInvalidVerifier(await decide(key, inlineAccept(token), shown), JSON.stringify(shown));
      }
      const ok = await decide(key, inlineAccept(token), verifier);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    });

    // Mutation check (must make RADP7 fail): move the decideProofRefusal call
    // after the answerDecided branch in the POST handler.
    it('[RADP7] a decided claimed request: the replay needs the verifier, and nothing leaves without it', async () => {
      const { key, verifier } = await createClaimed();
      const token = 'radp7-token-' + cuid();
      assert.strictEqual((await decide(key, inlineAccept(token), verifier)).status, 200);
      for (const body of [inlineAccept(token), { status: 'ACCEPTED' }, REFUSE]) {
        assertInvalidVerifier(await decide(key, body), 'replay ' + body.status);
      }
      const replay = await decide(key, { status: 'ACCEPTED' }, verifier);
      assert.strictEqual(replay.status, 200);
      assert.strictEqual(replay.body.token, token, 'the stored outcome, to the page that proves');
      const different = await decide(key, REFUSE, verifier);
      assert.strictEqual(different.status, 409);
      assert.deepStrictEqual(different.body.error.data, { status: 'ACCEPTED' });
    });

    it('[RADP8] an unclaimed request is decided as before; a stray verifier header is ignored', async () => {
      const key = await create({});
      const token = 'radp8-token-' + cuid();
      const res = await decide(key, inlineAccept(token), newProof().verifier);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body, { status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint(token) });
      assert.strictEqual((await decide(key, { status: 'ACCEPTED' })).body.token, token, 'the replay as before');
      const refusedKey = await create({});
      assert.deepStrictEqual((await decide(refusedKey, REFUSE, 'not-a-verifier')).body, REFUSE);
    });

    it('[RADP9] access.requireDecideProof refuses a decision on an unclaimed request; a claimed one proves and passes; off by default', async () => {
      const byDefault = await create({});
      assert.strictEqual((await decide(byDefault, REFUSE)).status, 403, 'off by default');
      await withInjectedConfig({ access: { requireDecideProof: true } }, async () => {
        const key = await create({});
        for (const body of [inlineAccept('radp9-token-' + cuid()), REFUSE, FAIL]) {
          for (const shown of [undefined, newProof().verifier]) {
            const res = await decide(key, body, shown);
            assert.strictEqual(res.status, 400, body.status + ' ' + JSON.stringify(res.body));
            assert.strictEqual(res.body.error.id, 'decide-proof-required');
            assert.deepStrictEqual(res.body.error.data, { param: 'Pryv-Decide-Challenge' });
          }
        }
        assert.strictEqual((await accessState.get(key)).status, 'NEED_SIGNIN');
        const claimed = await createClaimed();
        const token = 'radp9-ok-' + cuid();
        assertInvalidVerifier(await decide(claimed.key, inlineAccept(token)), 'claimed, no verifier');
        const ok = await decide(claimed.key, inlineAccept(token), claimed.verifier);
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      });
    });

    it('[RADP10] the deciding post cannot remove or rewrite the decide challenge', async () => {
      const other = newProof();
      for (const decideChallenge of [null, other.challenge]) {
        const { key, verifier, challenge } = await createClaimed();
        const token = 'radp10-token-' + cuid();
        const res = await decide(key, { ...inlineAccept(token), decideChallenge }, verifier);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.ok(!('decideChallenge' in res.body));
        assert.strictEqual((await accessState.get(key)).decideChallenge, challenge);
        assertInvalidVerifier(await decide(key, { status: 'ACCEPTED' }, other.verifier), 'the other verifier');
        assert.strictEqual((await decide(key, { status: 'ACCEPTED' }, verifier)).body.token, token);
      }
    });

    it('[RADP11] a claim opens the request without ?authPage=1 under openedOnlyByAuthPage; on a decided request the header is ignored', async () => {
      await withInjectedConfig({ access: { openedOnlyByAuthPage: true } }, async () => {
        const key = await create({});
        const created = await accessState.get(key);
        assert.ok(created.expiresAt < created.createdAt + 3600 * 1000, 'created with the unopened life');
        assert.strictEqual((await read(key, newProof().challenge)).body.decideChallengeMethod, 'S256');
        const opened = await accessState.get(key);
        assert.strictEqual(typeof opened.openedAt, 'number');
        assert.strictEqual(opened.expiresAt, opened.createdAt + 3600 * 1000, 'the full lifetime');
      });

      const refusedKey = await create({});
      await decide(refusedKey, REFUSE);
      const refused = await read(refusedKey, newProof().challenge);
      assert.strictEqual(refused.status, 403);
      assert.deepStrictEqual(refused.body, REFUSE);
      const acceptedKey = await create({});
      const token = 'radp11-token-' + cuid();
      await decide(acceptedKey, inlineAccept(token));
      for (const challenge of [newProof().challenge, 'malformed']) {
        const accepted = await read(acceptedKey, challenge);
        assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
        assert.deepStrictEqual(accepted.body, { status: 'ACCEPTED', username, token, apiEndpoint: apiEndpoint(token) });
      }
      assert.ok(!('decideChallenge' in await accessState.get(acceptedKey)));
      assert.ok(!('decideChallenge' in await accessState.get(refusedKey)));
    });

    it('[RADP12] concurrent claims bind exactly one challenge; a claim racing a decision never lets both through', async () => {
      for (let i = 0; i < 5; i++) {
        const key = await create({});
        const [a, b] = await Promise.all([read(key, newProof().challenge), read(key, newProof().challenge)]);
        const statuses = [a.status, b.status].sort();
        assert.deepStrictEqual(statuses, [201, 409], JSON.stringify([a.body, b.body]));
      }
      for (let i = 0; i < 8; i++) {
        const key = await create({});
        const token = 'radp12-token-' + cuid();
        const [decision, claim] = await Promise.all([decide(key, inlineAccept(token)), read(key, newProof().challenge)]);
        const stored = await accessState.get(key);
        assert.ok(!(decision.status === 200 && claim.body.decideChallengeMethod === 'S256'),
          'both went through: ' + JSON.stringify([decision.body, claim.body]));
        if (stored.decideChallenge != null) assert.strictEqual(stored.status, 'NEED_SIGNIN', 'a claimed request was decided without proof');
        else assert.strictEqual(stored.status, 'ACCEPTED');
      }

      // the store side of it: an outcome checked against an unclaimed request
      // is not written over a claimed one, decided or not
      const { key, verifier } = await createClaimed();
      await assert.rejects(accessState.update(key, inlineAccept('radp12-x'), { expectDecideChallenge: null }),
        (err) => err.accessStateRejection === 'claimed');
      assert.strictEqual((await accessState.get(key)).status, 'NEED_SIGNIN');
      assert.strictEqual((await decide(key, REFUSE, verifier)).status, 403);
      await assert.rejects(accessState.update(key, REFUSE, { expectDecideChallenge: null }),
        (err) => err.accessStateRejection === 'claimed' && err.decidedState === undefined, 'no stored outcome either');
    });

    it('[RADP13] a browser preflight lets both decide-proof headers through', async () => {
      const key = await create({});
      for (const [method, header] of [['GET', 'pryv-decide-challenge'], ['POST', 'content-type,pryv-decide-verifier']]) {
        const res = await coreRequest.options('/reg/access/' + key)
          .set('Origin', 'https://auth.example.com')
          .set('Access-Control-Request-Method', method)
          .set('Access-Control-Request-Headers', header);
        assert.ok(res.status === 200 || res.status === 204, 'status ' + res.status);
        const allowed = String(res.headers['access-control-allow-headers'] || '').toLowerCase().split(/\s*,\s*/);
        for (const h of header.split(',')) assert.ok(allowed.includes(h), method + ' allow-headers: ' + allowed);
      }
    });

    it('[RADP14] with a poll challenge too: the claimed page decides, the outcome only comes back, the verified poll collects', async () => {
      const poll = newProof();
      const { key, verifier } = await createClaimed({ pollChallenge: poll.challenge });
      const token = 'radp14-token-' + cuid();
      const accepted = await decide(key, inlineAccept(token), verifier);
      assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
      assert.deepStrictEqual(accepted.body, { status: 'ACCEPTED' });
      assertInvalidVerifier(await decide(key, { status: 'ACCEPTED' }, poll.verifier), 'the poll verifier does not decide');
      assert.deepStrictEqual((await decide(key, { status: 'ACCEPTED' }, verifier)).body, { status: 'ACCEPTED' });
      assert.deepStrictEqual((await read(key)).body, { status: 'ACCEPTED', pollChallengeMethod: 'S256' });
      const collected = await coreRequest.get('/reg/access/' + key).set('Pryv-Poll-Verifier', poll.verifier);
      assert.strictEqual(collected.body.token, token);
    });

    it('[RADP15] consent-form and hand-off accepts on a claimed request behave as unclaimed once the verifier is shown; a refused grant keeps the claim', async () => {
      const offer = [{ streamId: 'diary', level: 'read', defaultName: 'Journal' }, { streamId: 'weight', level: 'read' }];
      const sidecar = { allowUserChoice: true, mandatory: ['diary'], optIn: ['weight'] };
      const accept = (token) => ({ status: 'ACCEPTED', username, token, apiEndpoint: 'https://' + username + '.pryv.me/' });

      // consent form
      const consent = await createClaimed({ requestedPermissions: offer, consent: sidecar });
      const bad = await decide(consent.key, accept(await mintApp([{ streamId: 'weight', level: 'read' }])), consent.verifier);
      assert.strictEqual(bad.status, 400, JSON.stringify(bad.body));
      assert.strictEqual(bad.body.error.id, 'invalid-consent-grant');
      const kept = await accessState.get(consent.key);
      assert.strictEqual(kept.status, 'NEED_SIGNIN');
      assert.strictEqual(kept.decideChallenge, consent.challenge, 'the claim stays');
      const good = await mintApp([{ streamId: 'diary', level: 'read' }]);
      assertInvalidVerifier(await decide(consent.key, accept(good)), 'consent, no verifier');
      const ok = await decide(consent.key, accept(good), consent.verifier);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      assert.strictEqual(ok.body.token, good);

      // shape L: the server converts the inline token
      const conv = await createClaimed({ credentialHandoff: 'shared-secret' });
      const convToken = await mintApp();
      assertInvalidVerifier(await decide(conv.key, accept(convToken)), 'shape L, no verifier');
      const converted = await decide(conv.key, accept(convToken), conv.verifier);
      assert.strictEqual(converted.status, 200, JSON.stringify(converted.body));
      assert.strictEqual(converted.body.handoff.type, 'shared-secret');
      assert.strictEqual(converted.body.token, undefined);

      // shape H: the page created the secret and posts its key
      const ui = await createClaimed({ credentialHandoff: 'shared-secret' });
      const handoff = { type: 'shared-secret', key: cuid() + '.' + 'd'.repeat(40) };
      const shapeH = { status: 'ACCEPTED', username, apiEndpoint: 'https://' + username + '.pryv.me/', handoff };
      assertInvalidVerifier(await decide(ui.key, shapeH), 'shape H, no verifier');
      const posted = await decide(ui.key, shapeH, ui.verifier);
      assert.strictEqual(posted.status, 200, JSON.stringify(posted.body));
      assert.deepStrictEqual(posted.body.handoff, handoff);
    });

    it('[RADP16] a request created at access.maxRequestBytes can still be claimed', async () => {
      const probeKey = await create({ clientData: { pad: '' } });
      const base = Buffer.byteLength(JSON.stringify(await accessState.get(probeKey)), 'utf8');
      const ceiling = base + 50;
      await withInjectedConfig({ access: { maxRequestBytes: ceiling } }, async () => {
        let key = null;
        for (let pad = 50; pad > 40 && key == null; pad--) {
          const res = await coreRequest.post('/reg/access')
            .send({ requestingAppId: 'test-app', requestedPermissions: OFFER, clientData: { pad: 'p'.repeat(pad) } });
          if (res.status === 201) key = res.body.key;
          else assert.strictEqual(res.status, 413, JSON.stringify(res.body));
        }
        assert.ok(key != null, 'a request at the ceiling was created');
        assert.ok(Buffer.byteLength(JSON.stringify(await accessState.get(key)), 'utf8') > ceiling - 10, 'created at the ceiling');
        const claimed = await read(key, newProof().challenge);
        assert.strictEqual(claimed.status, 201, JSON.stringify(claimed.body));
        assert.strictEqual(claimed.body.decideChallengeMethod, 'S256');
        assert.ok(Buffer.byteLength(JSON.stringify(await accessState.get(key)), 'utf8') > ceiling, 'the claim went over the ceiling');
      });
    });

    it('[RAHR] a request created at access.maxRequestBytes, claimed, takes the largest legitimate accept; one byte more is refused at creation', async () => {
      const sizeOf = async (key) => Buffer.byteLength(JSON.stringify(await accessState.get(key)), 'utf8');
      const cmcInvites = [];
      for (let i = 0; i < 8; i++) cmcInvites.push({ capabilityUrl: 'https://cmc.example.com/c/' + i });
      const shape = (pad) => ({ requestingAppId: 'test-app', requestedPermissions: OFFER, cmcInvites, clientData: { pad: 'p'.repeat(pad) } });
      const ceiling = (await sizeOf(await create(shape(0)))) + 50;

      // The largest legitimate accept: a 60-character username, a 256-character
      // token, an apiEndpoint carrying it on a 253-character host, the
      // delegation hint and the 8 invite outcomes at their caps.
      const longUsername = 'u'.repeat(60);
      const token = 't'.repeat(256);
      const host = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.');
      const body = {
        status: 'ACCEPTED',
        username: longUsername,
        token,
        apiEndpoint: 'https://' + token + '@' + host + '/',
        delegation: { isDelegatedAccess: true, controlledUsername: longUsername, delegate: { username: 'd'.repeat(256), hostSlug: 'h'.repeat(256) } },
        cmcInvites: cmcInvites.map(() => ({ acceptEventId: 'e'.repeat(256), dataGrantAccessId: 'g'.repeat(256), acceptedFor: 'self' }))
      };

      await withInjectedConfig({ access: { maxLiveRequests: 0, maxRequestBytes: ceiling } }, async () => {
        const atCeiling = await coreRequest.post('/reg/access').send(shape(50));
        assert.strictEqual(atCeiling.status, 201, JSON.stringify(atCeiling.body));
        const key = atCeiling.body.key;
        assert.strictEqual(await sizeOf(key), ceiling, 'created exactly at the ceiling');

        // The creation limit is the configured one: the headroom is only for the decision.
        const over = await coreRequest.post('/reg/access').send(shape(51));
        assert.strictEqual(over.status, 413, JSON.stringify(over.body));
        assert.strictEqual(over.body.error.id, 'payload-too-large');

        const proof = newProof();
        const claimed = await read(key, proof.challenge, '?authPage=1');
        assert.strictEqual(claimed.status, 201, JSON.stringify(claimed.body));
        assert.strictEqual(claimed.body.decideChallengeMethod, 'S256');

        const accepted = await decide(key, body, proof.verifier);
        assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
        assert.strictEqual(accepted.body.token, token);
        assert.strictEqual(accepted.body.cmcInvites.length, 8);
        const stored = await sizeOf(key);
        assert.ok(stored > ceiling, 'the decision went past the creation ceiling');
        assert.ok(stored <= ceiling + accessState.DECISION_HEADROOM_BYTES, 'and stayed within the headroom');
      });
    });
  });

  describe('[RAEP] apiEndpoint of an ACCEPTED decision (access.checkApiEndpoint)', () => {
    const { apiEndpointMismatch, checkApiEndpointModeOf } = require('../src/routes/reg/acceptedEndpoint.ts');
    const OFFER = [{ streamId: 'diary', level: 'read' }];
    let fixtures, fixtureUser, username;
    let counter = 0;

    before(async function () {
      this.timeout(30000);
      fixtures = getNewFixture();
      username = cuid();
      fixtureUser = await fixtures.user(username);
      await fixtureUser.stream({ id: 'diary', name: 'Journal' });
    });

    after(async function () {
      this.timeout(30000);
      await fixtures.clean();
    });

    async function mintApp () {
      const n = ++counter;
      const token = 'tok-raep-' + n + '-' + cuid();
      await fixtureUser.access({ id: 'acc-raep-' + n + '-' + cuid(), type: 'app', name: 'raep-app-' + n, token, permissions: OFFER });
      return token;
    }

    async function create (extra) {
      const res = await coreRequest.post('/reg/access')
        .send({ requestingAppId: 'test-app', requestedPermissions: OFFER, ...extra });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.key;
    }

    const decide = (key, body) => coreRequest.post('/reg/access/' + key).send(body);
    const hostile = ['https://tok@evil.example/', 'https://tok@other-user.pryv.me/', 'http://tok@USER.pryv.me/', 'https://tok@USER.pryv.me/x/', 'not a url',
      'https://tok@USER.pryv.me/?@evil.example/', 'https://tok@USER.pryv.me/#@evil.example/'];

    it('[RAEP1] the endpoint is compared with the service.api template for the username, the token part aside', () => {
      const sub = 'https://{username}.pryv.me/';
      const path = 'https://core.example.com:8443/{username}/';
      for (const ok of ['https://alice.pryv.me/', 'https://tok@alice.pryv.me/', 'https://tok@ALICE.pryv.me', 'https://alice.pryv.me/?auth=tok']) {
        assert.strictEqual(apiEndpointMismatch(ok, 'alice', sub), null, ok);
      }
      for (const ok of ['https://core.example.com:8443/alice/', 'https://tok@core.example.com:8443/alice']) {
        assert.strictEqual(apiEndpointMismatch(ok, 'alice', path), null, ok);
      }
      const cases = [
        ['https://evil.example/', sub, 'host'],
        ['https://bob.pryv.me/', sub, 'host'],
        ['http://alice.pryv.me/', sub, 'protocol'],
        ['https://alice.pryv.me/alice/', sub, 'path'],
        ['https://core.example.com/alice/', path, 'host'],
        ['https://core.example.com:8443/bob/', path, 'path'],
        ['javascript:alert(1)', sub, 'protocol'],
        ['not a url', sub, 'not-a-url'],
        [42, sub, 'not-a-url'],
        // a host or a fragment hidden after the path, read by a client that splits on '@'
        ['https://alice.pryv.me/?@evil.example/', sub, 'query'],
        ['https://alice.pryv.me/#@evil.example/', sub, 'query'],
        ['https://alice.pryv.me/#', sub, 'query'],
        ['https://alice.pryv.me/?x=1', sub, 'query'],
        ['https://alice.pryv.me/?auth=tok&x=1', sub, 'query'],
        ['https://alice.pryv.me/?auth=tok&auth=tok2', sub, 'query'],
        // a lone auth parameter must hold a token-shaped value
        ['https://alice.pryv.me/?auth=x@evil.example/', sub, 'query'],
        ['https://alice.pryv.me/?auth=x%40evil.example', sub, 'query'],
        ['https://alice.pryv.me/?auth=https://evil.example', sub, 'query'],
        ['https://alice.pryv.me/?auth=x\\evil', sub, 'query']
      ];
      for (const [posted, format, reason] of cases) {
        assert.strictEqual(apiEndpointMismatch(posted, 'alice', format), reason, String(posted) + ' ' + format);
      }
      // the posted username builds the expected URL: it cannot move its host or path
      // Mutation check (must make RAEP1 and RAEP2 fail): drop the plain-name check
      // on `username` in apiEndpointMismatch (routes/reg/acceptedEndpoint.ts).
      const steered = [
        ['https://tok@evil.example/x.pryv.me/', 'evil.example/x', sub],
        ['https://tok@evil.example/', 'evil.example#', sub],
        ['https://tok@evil.example/?.pryv.me/', 'evil.example?', sub],
        ['https://core.example.com:8443/x/', '../x', path],
        ['https://core.example.com:8443/$&/', '$&', path],
        ['https://alice.pryv.me/', '', sub],
        ['https://alice.pryv.me/', 42, sub]
      ];
      for (const [posted, name, format] of steered) {
        assert.strictEqual(apiEndpointMismatch(posted, name, format), 'username', JSON.stringify(name));
      }
      // a template that does not build a URL with a valid name: nothing matches it
      assert.strictEqual(apiEndpointMismatch('https://alice.pryv.me:99999/', 'alice', 'https://{username}.pryv.me:99999/'), 'not-a-url');
      // no template holding {username}: nothing to compare with
      assert.strictEqual(apiEndpointMismatch('https://evil.example/', 'alice', undefined), null);
      assert.strictEqual(apiEndpointMismatch('https://evil.example/', 'alice', 'https://core.example.com/'), null);
      assert.strictEqual(checkApiEndpointModeOf('enforce'), 'enforce');
      for (const other of [undefined, null, 'log', 'strict', true]) assert.strictEqual(checkApiEndpointModeOf(other), 'log', String(other));
    });

    // Mutation check (must make RAEP2 fail): drop the 400 return of the
    // 'enforce' branch in the POST /reg/access/:key handler.
    it('[RAEP2] with access.checkApiEndpoint enforce, an endpoint that is not the account\'s is refused and the request stays pending', async () => {
      await withInjectedConfig({ access: { checkApiEndpoint: 'enforce' } }, async () => {
        const token = await mintApp();
        for (const raw of hostile) {
          const apiEndpoint = raw.replace('USER', username);
          for (const extra of [{}, { credentialHandoff: 'shared-secret' }]) {
            const key = await create(extra);
            const res = await decide(key, { status: 'ACCEPTED', username, token, apiEndpoint });
            assert.strictEqual(res.status, 400, apiEndpoint + ' ' + JSON.stringify(res.body));
            assert.strictEqual(res.body.error.id, 'invalid-parameters');
            assert.deepStrictEqual(res.body.error.data, { param: 'apiEndpoint' });
            assert.ok(!JSON.stringify(res.body).includes(token), 'the answer holds no token');
            assert.strictEqual((await accessState.get(key)).status, 'NEED_SIGNIN', 'still pending');
          }
        }
        // shape H too
        const h = await create({ credentialHandoff: 'shared-secret' });
        const shapeH = await decide(h, { status: 'ACCEPTED', username, apiEndpoint: 'https://evil.example/', handoff: { type: 'shared-secret', key: cuid() + '.' + 'e'.repeat(40) } });
        assert.strictEqual(shapeH.status, 400, JSON.stringify(shapeH.body));
        assert.deepStrictEqual(shapeH.body.error.data, { param: 'apiEndpoint' });

        // the account's own endpoint passes, with or without the token in it
        for (const apiEndpoint of ['https://' + token + '@' + username + '.pryv.me/', 'https://' + username + '.pryv.me']) {
          const key = await create({});
          const res = await decide(key, { status: 'ACCEPTED', username, token, apiEndpoint });
          assert.strictEqual(res.status, 200, apiEndpoint + ' ' + JSON.stringify(res.body));
          assert.strictEqual(res.body.apiEndpoint, apiEndpoint);
        }
        // a posted username that would steer the expected host: refused, not matched
        for (const [name, apiEndpoint] of [['evil.example/x', 'https://tok@evil.example/x.pryv.me/'], ['evil.example#', 'https://tok@evil.example/']]) {
          const key = await create({});
          const res = await decide(key, { status: 'ACCEPTED', username: name, token, apiEndpoint });
          assert.strictEqual(res.status, 400, name + ' ' + JSON.stringify(res.body));
          assert.deepStrictEqual(res.body.error.data, { param: 'apiEndpoint' });
          assert.strictEqual((await accessState.get(key)).status, 'NEED_SIGNIN', 'still pending');
        }
        // REFUSED carries no endpoint to check
        assert.strictEqual((await decide(await create({}), { status: 'REFUSED', reasonId: 'x', message: 'x' })).status, 403);
      });
    });

    it('[RAEP3] by default (log) a mismatching endpoint is stored as posted', async () => {
      for (const value of [undefined, 'log', 'something-else']) {
        await withInjectedConfig({ access: { checkApiEndpoint: value } }, async () => {
          const token = 'raep3-token-' + cuid();
          const key = await create({});
          const apiEndpoint = 'https://' + token + '@evil.example/';
          const res = await decide(key, { status: 'ACCEPTED', username, token, apiEndpoint });
          assert.strictEqual(res.status, 200, String(value) + ' ' + JSON.stringify(res.body));
          assert.strictEqual(res.body.apiEndpoint, apiEndpoint);
        });
      }
    });
  });

  describe('POST /reg/access/:key (errors)', () => {
    it('[RA40] must return 400 for invalid status', async () => {
      const createRes = await coreRequest.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }]
        });
      const key = createRes.body.key;

      const res = await coreRequest.post('/reg/access/' + key)
        .send({ status: 'INVALID' });
      assert.strictEqual(res.status, 400);
    });

    it('[RA41] must return 400 for unknown key', async () => {
      const res = await coreRequest.post('/reg/access/nonexistentkey00')
        .send({ status: 'REFUSED', reasonId: 'test', message: 'test' });
      assert.strictEqual(res.status, 400);
    });
  });
});
