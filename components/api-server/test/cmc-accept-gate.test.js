/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin — token-class gate integration tests.
 *
 * [CMCAUTH] verifies the events.create middleware rejects
 * consent/accept-cmc, consent/scope-update-cmc, and consent/revoke-cmc
 * writes from non-personal tokens (app or shared with stream-write
 * permission), and passes through personal-token writes + non-gated
 * trigger types regardless of token class.
 *
 * Pattern C — initCore + coreRequest + getNewFixture + cuid. The gate
 * fires before content-validation reaches the capability connection, so
 * we can use placeholder content (no real cross-platform handshake is
 * exercised here; that lives in cmc-handshake.test.js).
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

import { pollUntil } from 'test-helpers';

async function ensureStream (path, token, params) {
  const res = await coreRequest.post(path).set('Authorization', token).send(params);
  if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
    throw new Error('ensureStream(' + params.id + ') failed: ' +
      res.status + ' ' + JSON.stringify(res.body));
  }
}

async function createAccess (accessesPath, personalToken, params) {
  const res = await coreRequest.post(accessesPath)
    .set('Authorization', personalToken)
    .send(params);
  assert.strictEqual(res.status, 201,
    'createAccess failed: ' + res.status + ' ' + JSON.stringify(res.body));
  return res.body.access;
}

describe('[CMCAUTH] cmc accept access gate (events.create integration)', function () {
  this.timeout(60_000);

  let alice; // { username, personalToken, streamsPath, eventsPath, accessesPath }
  let fixtures;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    const username = 'alice-cmcauth-' + cuid().slice(-8);
    const personalToken = cuid();
    const u = await fixtures.user(username);
    await u.access({ token: personalToken, type: 'personal' });
    await u.session(personalToken);
    alice = {
      username,
      fixture: u,
      personalToken,
      streamsPath: '/' + username + '/streams',
      eventsPath: '/' + username + '/events',
      accessesPath: '/' + username + '/accesses',
    };
    // Pre-provision the app scope so writes have a place to land.
    await ensureStream(alice.streamsPath, alice.personalToken,
      { id: ':_cmc:apps:my-app', parentId: ':_cmc:apps', name: 'My App' });
  });

  after(async function () {
    // The triggers that pass the gate are orchestrated after the 201: the
    // accept and refuse fetch the placeholder capability URL, then a failed
    // attempt is queued as a retry record (a new event on alice's account)
    // before the trigger is stamped `failed`. Cleaning before that settles
    // lets the record land for a user that no longer exists, and the next
    // suite's integrity check fails. So wait until no trigger is still in
    // flight: a terminal stamp means the retry record is already written.
    // 20 s covers the 15 s timeout of the capability fetch.
    let settleError;
    if (alice != null) {
      try {
        const inFlight = (events) => events.filter((e) => ['pending', 'delivered'].includes(e.content?.status));
        const events = await pollUntil(async () => {
          const res = await coreRequest.get(alice.eventsPath)
            .set('Authorization', alice.personalToken)
            .query({ streams: [':_cmc:apps:my-app'], limit: 100 });
          if (res.status !== 200) throw new Error('events.get failed: ' + res.status + ' ' + JSON.stringify(res.body));
          return res.body.events;
        }, (list) => inFlight(list).length === 0, { timeoutMs: 20_000, intervalMs: 100 });
        const left = inFlight(events);
        if (left.length > 0) {
          settleError = new Error('cmc triggers still in flight after 20 s: ' +
            left.map((e) => e.type + ' ' + e.content.status).join(', '));
        }
      } catch (err) { settleError = err; }
    }
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
    if (settleError != null) throw settleError;
  });

  // Each gated trigger is exercised against (a) an app token, (b) a
  // shared token — both with manage permissions on the app scope so the
  // failure cause is the token-class gate, NOT a stream-permission
  // shortfall. Then a sanity check that the same personal token DOES
  // pass the gate (with placeholder content the orchestration may fail
  // downstream, but the 201 response proves the gate let it through).

  describe('[CMCAUTH-ACC] consent/accept-cmc', function () {
    it('[CMCAUTH-ACC-AT] rejects an app token with cmc-accept-requires-personal-token (400)', async function () {
      const app = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'cmcauth-acc-app-' + cuid().slice(-6),
        type: 'app',
        permissions: [{ defaultName: 'cmc app scope', level: 'manage', streamId: ':_cmc:apps:my-app' }],
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', app.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://placeholder@example.com/' },
        });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      // CMC error convention: top-level error.id is the generic category
      // (`invalid-operation`); the CMC-specific id lives under
      // error.data.id (matches inboxWriteHook + forge-prevention hooks).
      assert.strictEqual(res.body?.error?.id, 'invalid-operation');
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-accept-requires-personal-token');
    });

    it('[CMCAUTH-ACC-ST] rejects a shared token with cmc-accept-requires-personal-token (400)', async function () {
      const shared = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'cmcauth-acc-shr-' + cuid().slice(-6),
        type: 'shared',
        permissions: [{ streamId: ':_cmc:apps:my-app', level: 'manage' }],
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', shared.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://placeholder@example.com/' },
        });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      // CMC error convention: top-level error.id is the generic category
      // (`invalid-operation`); the CMC-specific id lives under
      // error.data.id (matches inboxWriteHook + forge-prevention hooks).
      assert.strictEqual(res.body?.error?.id, 'invalid-operation');
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-accept-requires-personal-token');
    });

    it('[CMCAUTH-ACC-CP] rejects a relationship (counterparty) access writing an accept with cmc-accept-requires-personal-token (400), nothing stored', async function () {
      // The peer's token on this account (a relationship's back-channel),
      // holding contribute where it may write: no protocol flow has it write
      // an accept, which would reach the local accept handler.
      const token = cuid();
      const accessId = 'c' + cuid().slice(-24);
      await alice.fixture.access({
        id: accessId,
        token,
        type: 'shared',
        name: 'cmcauth-acc-cp-' + cuid().slice(-6),
        createdBy: 'system',
        modifiedBy: 'system',
        permissions: [{ streamId: ':_cmc:apps:my-app', level: 'contribute' }],
        clientData: { cmc: { role: 'counterparty', appCode: 'my-app', scopeStreamId: ':_cmc:apps:my-app', counterparty: { username: 'peer-x', host: 'core.example.org' } } },
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://placeholder@example.com/' },
        });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.id, 'invalid-operation');
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-accept-requires-personal-token');
      const events = await coreRequest.get(alice.eventsPath)
        .set('Authorization', alice.personalToken)
        .query({ streams: [':_cmc:apps:my-app'], types: ['consent/accept-cmc'], limit: 100 });
      assert.strictEqual(events.status, 200, JSON.stringify(events.body));
      assert.strictEqual(events.body.events.filter((e) => String(e.createdBy).split(' ')[0] === accessId).length, 0);
    });

    it('[CMCAUTH-ACC-PT] passes a personal token through the gate (downstream orchestration may fail, but gate returns 201)', async function () {
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', alice.personalToken)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/accept-cmc',
          content: { capabilityUrl: 'https://placeholder@example.com/' },
        });
      // Gate passes → 201; the orchestration will mark content.status=failed
      // since the placeholder capability URL won't resolve, but that's
      // out of this test's scope (covered by cmc-handshake.test.js).
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body?.event?.type, 'consent/accept-cmc');
    });
  });

  describe('[CMCAUTH-SU] consent/scope-update-cmc', function () {
    it('[CMCAUTH-SU-AT] rejects an app token with cmc-accept-requires-personal-token (400)', async function () {
      const app = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'cmcauth-su-app-' + cuid().slice(-6),
        type: 'app',
        permissions: [{ defaultName: 'cmc app scope', level: 'manage', streamId: ':_cmc:apps:my-app' }],
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', app.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/scope-update-cmc',
          content: {
            accessId: 'placeholder',
            newPermissions: [{ streamId: 'placeholder', level: 'read' }],
          },
        });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      // CMC error convention: top-level error.id is the generic category
      // (`invalid-operation`); the CMC-specific id lives under
      // error.data.id (matches inboxWriteHook + forge-prevention hooks).
      assert.strictEqual(res.body?.error?.id, 'invalid-operation');
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-accept-requires-personal-token');
    });
  });

  describe('[CMCAUTH-RV] consent/revoke-cmc is NOT in the personal-token gate', function () {
    // Revoke is access-permission-gated INSIDE handleRevoke via
    // AccessLogic.canDeleteAccess (which honours the `selfRevoke`
    // feature permission). At events.create the gate must let any
    // token class through; the handler's per-target check is what
    // ultimately accepts or refuses the operation. End-to-end
    // canDeleteAccess behaviour is exercised by handleRevoke's own
    // tests; here we just confirm the gate is no longer blocking.

    it('[CMCAUTH-RV-AT] app token writes consent/revoke-cmc through the gate (201)', async function () {
      const app = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'cmcauth-rv-app-' + cuid().slice(-6),
        type: 'app',
        permissions: [{ defaultName: 'cmc app scope', level: 'manage', streamId: ':_cmc:apps:my-app' }],
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', app.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/revoke-cmc',
          content: { accessId: 'placeholder' },
        });
      // Gate passes → 201. The handler will run downstream (and may
      // fail to find a matching counterparty since `accessId` is a
      // placeholder — but that's a separate concern from the gate).
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body?.event?.type, 'consent/revoke-cmc');
    });

    it('[CMCAUTH-RV-ST] shared token writes consent/revoke-cmc through the gate (201)', async function () {
      const shared = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'cmcauth-rv-shr-' + cuid().slice(-6),
        type: 'shared',
        permissions: [{ streamId: ':_cmc:apps:my-app', level: 'manage' }],
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', shared.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/revoke-cmc',
          content: { accessId: 'placeholder' },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    });
  });

  describe('[RVGT] consent/revoke-cmc naming an access the writer may not delete', function () {
    it('[RVGT4] an app token revoking a back-channel the plugin minted on a scope the app does not hold is refused 403 cmc-revoke-forbidden, nothing stored, the access kept', async function () {
      // A relationship access as the plugin mints it (back-channel of an
      // accepted offer): shared, created by the system, serving a scope the
      // app holds no permission on (an app holding the scope at contribute
      // or manage may end it: [HRAP5]).
      const backChannelId = 'c' + cuid().slice(-24);
      await alice.fixture.access({
        id: backChannelId,
        type: 'shared',
        name: 'back-channel-' + cuid().slice(-6),
        createdBy: 'system',
        modifiedBy: 'system',
        permissions: [{ streamId: ':_cmc:apps:other-app', level: 'read' }],
        clientData: { cmc: { role: 'counterparty', appCode: 'other-app', scopeStreamId: ':_cmc:apps:other-app', counterparty: { username: 'group-x', host: 'core.example.org' } } },
      });
      const app = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'rvgt-app-' + cuid().slice(-6),
        type: 'app',
        permissions: [{ defaultName: 'cmc app scope', level: 'manage', streamId: ':_cmc:apps:my-app' }],
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', app.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/revoke-cmc',
          content: { accessId: backChannelId },
        });
      assert.strictEqual(res.status, 403, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.id, 'forbidden');
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-revoke-forbidden');
      // Nothing stored, nothing deleted.
      const events = await coreRequest.get(alice.eventsPath)
        .set('Authorization', alice.personalToken)
        .query({ streams: [':_cmc:apps:my-app'], types: ['consent/revoke-cmc'], limit: 100 });
      assert.strictEqual(events.status, 200, JSON.stringify(events.body));
      assert.strictEqual(events.body.events.filter((e) => e.content?.accessId === backChannelId).length, 0);
      const accesses = await coreRequest.get(alice.accessesPath).set('Authorization', alice.personalToken);
      assert.ok(accesses.body.accesses.some((a) => a.id === backChannelId), 'the back-channel is kept');
    });
  });

  describe('[CMCAUTH-UN] un-gated trigger types pass regardless of token class', function () {
    // consent/refuse-cmc, consent/invalidate-link-cmc,
    // consent/scope-request-cmc, message/chat-cmc,
    // notification/alert-cmc, notification/ack-cmc — all out of the
    // Bucket-1 gate. Sample two of them with an app token to prove the
    // gate doesn't over-reach.

    it('[CMCAUTH-UN-RF] app token can write consent/refuse-cmc (un-gated)', async function () {
      const app = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'cmcauth-un-rf-app-' + cuid().slice(-6),
        type: 'app',
        permissions: [{ defaultName: 'cmc app scope', level: 'manage', streamId: ':_cmc:apps:my-app' }],
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', app.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/refuse-cmc',
          content: { capabilityUrl: 'https://placeholder@example.com/' },
        });
      // 201 = gate passed (orchestration outcome is downstream + irrelevant here).
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    });

    it('[ZFRF2] a relationship (counterparty) access writing consent/refuse-cmc where it may write is refused with cmc-event-type-not-allowed (400), nothing stored', async function () {
      // No protocol flow has the peer's token write a refuse: one stored here
      // would reach the local refuse handler and deliver a refusal in this
      // account's name.
      const scopeStreamId = ':_cmc:apps:my-app';
      const token = cuid();
      const accessId = 'c' + cuid().slice(-24);
      await alice.fixture.access({
        id: accessId,
        token,
        type: 'shared',
        name: 'zfrf2-cp-' + cuid().slice(-6),
        createdBy: 'system',
        modifiedBy: 'system',
        permissions: [{ streamId: scopeStreamId, level: 'contribute' }],
        clientData: { cmc: { role: 'counterparty', appCode: 'my-app', scopeStreamId, counterparty: { username: 'peer-z', host: 'core.example.org' } } },
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', token)
        .send({
          streamIds: [scopeStreamId],
          type: 'consent/refuse-cmc',
          content: { capabilityUrl: 'https://placeholder@example.com/' },
        });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.id, 'invalid-operation');
      assert.strictEqual(res.body?.error?.data?.id, 'cmc-event-type-not-allowed');
      const events = await coreRequest.get(alice.eventsPath)
        .set('Authorization', alice.personalToken)
        .query({ streams: [scopeStreamId], types: ['consent/refuse-cmc'], limit: 100 });
      assert.strictEqual(events.status, 200, JSON.stringify(events.body));
      assert.strictEqual(events.body.events.filter((e) => String(e.createdBy).split(' ')[0] === accessId).length, 0);
    });

    /** A capability request with `content` overrides, written by `token` on `streamIds`. */
    async function writeCapabilityRequest (token, streamIds, contentOverrides = {}) {
      return await coreRequest.post(alice.eventsPath)
        .set('Authorization', token)
        .send({
          streamIds,
          type: 'consent/request-cmc',
          content: {
            to: null,
            capabilityRequested: true,
            originStreamId: ':_cmc:apps:other-app:study',
            request: { title: { en: 't' }, description: { en: 'd' }, consent: { en: 'c' }, permissions: [{ streamId: 'fertility', level: 'read' }] },
            requesterMeta: { displayName: 'x', appId: 'my-app' },
            ...contentOverrides,
          },
        });
    }
    /** The offer copy the capability of a stored request serves. */
    async function offerCopyOf (res) {
      const capabilityUrl = res.body.event?.content?.capabilityUrl;
      assert.ok(typeof capabilityUrl === 'string' && capabilityUrl.length > 0, JSON.stringify(res.body.event?.content));
      const offers = await coreRequest.get(alice.eventsPath)
        .set('Authorization', new URL(capabilityUrl).username)
        .query({ types: ['consent/request-cmc'] });
      assert.strictEqual(offers.status, 200, JSON.stringify(offers.body));
      assert.strictEqual(offers.body.events.length, 1, JSON.stringify(offers.body));
      return offers.body.events[0].content;
    }
    async function capabilityAccessNames () {
      const res = await coreRequest.get(alice.accessesPath).set('Authorization', alice.personalToken);
      return (res.body.accesses || []).map((a) => a.name).filter((n) => String(n).startsWith('__cmc-cap-')).sort();
    }

    it('[COSI2] a capability request an app token writes on an ordinary stream is refused, nothing stored or minted', async function () {
      await ensureStream(alice.streamsPath, alice.personalToken, { id: 'cosi2-diary', name: 'cosi2 diary' });
      const app = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'cosi2-app-' + cuid().slice(-6),
        type: 'app',
        permissions: [{ defaultName: 'diary', level: 'contribute', streamId: 'cosi2-diary' }],
      });
      const before = await capabilityAccessNames();
      const res = await writeCapabilityRequest(app.token, ['cosi2-diary']);
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.id, 'cmc-capability-request-app-scope-required', JSON.stringify(res.body));
      assert.deepStrictEqual(await capabilityAccessNames(), before);
      const stored = await coreRequest.get(alice.eventsPath).set('Authorization', alice.personalToken)
        .query({ streams: ['cosi2-diary'], types: ['consent/request-cmc'] });
      assert.strictEqual(stored.body.events.length, 0, JSON.stringify(stored.body));
    });

    it('[ZSCE2] the personal token on an ordinary stream: the offer is anchored under :_cmc:apps:<requesterMeta.appId>; without a well-formed app id it is refused', async function () {
      await ensureStream(alice.streamsPath, alice.personalToken, { id: 'zsce2-diary', name: 'zsce2 diary' });
      const ok = await writeCapabilityRequest(alice.personalToken, ['zsce2-diary']);
      assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
      assert.strictEqual((await offerCopyOf(ok)).originStreamId, ':_cmc:apps:my-app');
      const before = await capabilityAccessNames();
      for (const requesterMeta of [{ displayName: 'x' }, { appId: 'Not-An-App-Code' }, { appId: 'chats' }]) {
        const res = await writeCapabilityRequest(alice.personalToken, ['zsce2-diary'], { requesterMeta });
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.data?.id, 'cmc-capability-request-app-id-invalid', JSON.stringify(res.body));
      }
      const noMeta = await writeCapabilityRequest(alice.personalToken, ['zsce2-diary'], { requesterMeta: undefined });
      assert.strictEqual(noMeta.status, 400, JSON.stringify(noMeta.body));
      assert.strictEqual(noMeta.body.error?.data?.id, 'cmc-capability-request-app-id-invalid', JSON.stringify(noMeta.body));
      assert.deepStrictEqual(await capabilityAccessNames(), before);
    });

    it('[ZSCE3] on a :_cmc:apps:* stream the offer keeps that stream as its scope, for an app token too; requesterMeta.appId is not read', async function () {
      // Its own app scope: the pending invites stay out of the my-app settle check in after().
      const scope = ':_cmc:apps:zsce3-app';
      await ensureStream(alice.streamsPath, alice.personalToken, { id: scope, parentId: ':_cmc:apps', name: 'zsce3' });
      const app = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'zsce3-app-' + cuid().slice(-6),
        type: 'app',
        permissions: [{ defaultName: 'cmc app scope', level: 'contribute', streamId: scope }],
      });
      for (const token of [app.token, alice.personalToken]) {
        const res = await writeCapabilityRequest(token, [scope], { requesterMeta: { appId: 'other-app' } });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        assert.strictEqual((await offerCopyOf(res)).originStreamId, scope);
      }
    });

    it('[VIL2] an invalidate-link of another shape, and an offer whose requesterMeta is too large, are refused when written', async function () {
      const write = async (type, content) => await coreRequest.post(alice.eventsPath).set('Authorization', alice.personalToken)
        .send({ streamIds: [':_cmc:apps:my-app'], type, content });
      const offer = (displayName) => ({
        to: null,
        capabilityRequested: true,
        request: { title: { en: 't' }, description: { en: 'd' }, consent: { en: 'c' }, permissions: [{ streamId: 'fertility', level: 'read' }] },
        requesterMeta: { displayName, appId: 'my-app' },
      });
      for (const [type, content] of [
        ['consent/invalidate-link-cmc', { capabilityId: 'x', reason: { english: 'no language code' } }],
        ['consent/request-cmc', offer('x'.repeat(201))],
      ]) {
        const res = await write(type, content);
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.data?.id, 'cmc-invalid-event-content', JSON.stringify(res.body));
      }
    });

    it('[CMCAUTH-UN-IL] app token can write consent/invalidate-link-cmc (un-gated)', async function () {
      const app = await createAccess(alice.accessesPath, alice.personalToken, {
        name: 'cmcauth-un-il-app-' + cuid().slice(-6),
        type: 'app',
        permissions: [{ defaultName: 'cmc app scope', level: 'manage', streamId: ':_cmc:apps:my-app' }],
      });
      const res = await coreRequest.post(alice.eventsPath)
        .set('Authorization', app.token)
        .send({
          streamIds: [':_cmc:apps:my-app'],
          type: 'consent/invalidate-link-cmc',
          content: { capabilityId: 'placeholder' },
        });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    });
  });
});
