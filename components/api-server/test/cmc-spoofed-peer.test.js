/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC: a counterparty's identity is bound to the endpoint its traffic uses.
 *
 * A peer names itself in content it writes: the offer's `requesterUsername`
 * / `requesterHost` (read through the capability URL), the accept's `from`
 * (written by the holder of the capability token). That claim is taken only
 * when the endpoint is the one the claimed host's platform gives that user:
 * this core's own `service.api` for its own identity host, else the `api`
 * template the claimed host publishes in its service information (anchored
 * to that host), else a `cmc.trustedPeers` pin.
 *
 * [CSPF1] a requester core naming a real account of this platform from
 * another host: the accept is refused before anything is made; a forged
 * back-channel through a grant recorded before this check (seeded) is
 * refused and the real grant survives.
 * [CSPF2] boundary: on an honest core an account holder cannot rewrite the
 * identity its core stamped on its offer.
 * [CSPF3] mirror: an accept naming a real account of this platform with a
 * granted endpoint on another host is refused; the invite stays usable.
 * [CSPF4]-[CSPF8] honest and dishonest remote platforms, the service
 * information lookup, the pin. [CSPF9] an offer not minted by a core.
 * [CSPFB] an app access cannot write or grant a capability offer stream.
 * [CSPFD] the identity of an unknown account is never made up.
 *
 * Pattern C, one core, the fetch shim of cmc-second-accept. Every remote
 * host is answered by the peer transport seam (no socket, no nock).
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, injectTestConfigSnapshot */

const { buildFetchShim } = require('./cmc-fetch-shim.cjs');
const { setPeerTransportForTests, getPeerTransportForTests, peerFetch } = require('business/src/outbound/peerFetch.ts');
const { resetPeerIdentityCacheForTests } = require('business/src/outbound/peerIdentity.ts');
const { CmcErrorIds } = require('cmc/src/errorIds.ts');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 15_000;
const EVIL_HOST = 'cspf-evil.example.com';
const REMOTE = 'cspf-remote.example.com';
const APP = 'practice';
const APP_ROOT = ':_cmc:apps:' + APP;
const PERMISSIONS = [{ streamId: 'vitals', level: 'read' }];
const REQUEST = {
  title: { en: 'Share your vitals' },
  description: { en: 'cspf' },
  consent: { en: 'I consent.' },
  permissions: PERMISSIONS,
  features: { chat: false },
};

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function pollUntil (label, fn, timeoutMs = POLL_TIMEOUT_MS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v != null && v !== false) return v;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('poll timeout: ' + label);
}

function jsonResponse (status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function ensureStream (actor, params) {
  const res = await coreRequest.post(actor.streamsPath).set('Authorization', actor.token).send(params);
  if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
    throw new Error('ensureStream(' + params.id + ') failed: ' + res.status + ' ' + JSON.stringify(res.body));
  }
}

/** An offer as a remote core would serve it from its offer stream. */
function remoteOffer ({ claimUser, claimHost = REMOTE, scope, membership = false }) {
  const capabilityId = 'cspf' + cuid().slice(-12);
  return {
    id: cuid(),
    type: 'consent/request-cmc',
    streamIds: [':_cmc:_internal:offer:' + capabilityId],
    time: Date.now() / 1000,
    content: {
      to: null,
      capabilityId,
      originStreamId: scope,
      requesterUsername: claimUser,
      requesterHost: claimHost,
      requesterMeta: { username: claimUser, appId: APP },
      request: membership ? { ...REQUEST, membership: true } : REQUEST,
    },
  };
}

describe('[CSPF] cmc counterparty identity bound to its endpoint', function () {
  this.timeout(120_000);

  let fixtures, originalFetch, previousTransport, platformHost;
  let bob, patient, mallory;
  // Remote hosts answered in-process: `host` -> handler. A host not listed
  // under a test domain answers 404, never a socket.
  const hosts = new Map();
  const evil = { reads: 0, deliveries: [], offer: null };
  const serviceInfoReads = new Map();
  const remoteDeliveries = [];
  const remoteOffers = new Map(); // `/<user>` -> offer

  function countServiceInfo (host) { serviceInfoReads.set(host, (serviceInfoReads.get(host) ?? 0) + 1); }

  /** A path-style platform at `host` whose service information names `api`. */
  function platform (host, { api = 'https://' + host + '/{username}/', down = () => false } = {}) {
    hosts.set(host, async ({ u, method, body }) => {
      if (u.pathname === '/reg/service/info') {
        countServiceInfo(host);
        if (down()) throw new Error('ECONNREFUSED (simulated)');
        return jsonResponse(200, { api, name: 'cspf ' + host });
      }
      const user = '/' + u.pathname.split('/')[1];
      // The granted access, as the accepter's core minted it for bob (the
      // requester of every holder accept in this file): read by bob's core.
      if (method === 'GET' && u.pathname.endsWith('/access-info')) {
        const parts = u.pathname.split('/').filter(Boolean);
        return jsonResponse(200, {
          id: cuid(),
          type: 'shared',
          clientData: { cmc: { role: 'counterparty', counterparty: { username: bob.username, host: platformHost } } },
          user: { username: parts[parts.length - 2] },
        });
      }
      if (method === 'GET') {
        const offer = remoteOffers.get(host + user);
        return jsonResponse(200, { events: offer == null ? [] : [offer] });
      }
      remoteDeliveries.push({ host, path: u.pathname, body });
      return jsonResponse(201, { event: { id: cuid(), type: body?.type ?? 'unknown' } });
    });
    hosts.set('reg.' + host, async ({ u }) => {
      countServiceInfo('reg.' + host);
      if (down()) return jsonResponse(503, {});
      return jsonResponse(404, { error: { id: 'unknown-resource' }, path: u.pathname });
    });
  }

  before(async function () {
    await initTests();
    await initCore();
    platformHost = require('api-server/src/methods/helpers/selfIdentityHost.ts').selfIdentityHost(await require('@pryv/boiler').getConfig());
    resetPeerIdentityCacheForTests();
    originalFetch = globalThis.fetch;
    const shim = buildFetchShim(originalFetch, global.coreServer);
    globalThis.fetch = shim;
    previousTransport = getPeerTransportForTests();
    hosts.set(EVIL_HOST, async ({ u, method, body }) => {
      if (method === 'GET') {
        evil.reads += 1;
        return jsonResponse(200, { events: evil.offer == null ? [] : [evil.offer] });
      }
      evil.deliveries.push({ method, path: u.pathname, body });
      return jsonResponse(201, { event: { id: cuid(), type: body?.type ?? 'unknown' } });
    });
    setPeerTransportForTests(async (rawUrl, init) => {
      const u = new URL(rawUrl);
      const handler = hosts.get(u.host);
      if (handler == null) {
        if (u.hostname.endsWith('.example.com') || u.hostname.endsWith('.example.net')) return jsonResponse(404, {});
        return await shim(rawUrl, init);
      }
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
      return await handler({ u, method, body, init });
    });
    platform(REMOTE);
    fixtures = getNewFixture();
    bob = await makeActor('cspfbob' + cuid().slice(-8).toLowerCase());
    patient = await makeActor('cspfpat' + cuid().slice(-8).toLowerCase());
    mallory = await makeActor('cspfmal' + cuid().slice(-8).toLowerCase());
    await ensureStream(patient, { id: 'vitals', name: 'Vitals' });
    for (const a of [bob, patient, mallory]) await ensureStream(a, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
  });

  after(async function () {
    setPeerTransportForTests(previousTransport);
    resetPeerIdentityCacheForTests();
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return {
      username,
      token,
      streamsPath: '/' + username + '/streams',
      eventsPath: '/' + username + '/events',
      accessesPath: '/' + username + '/accesses',
    };
  }

  async function accessesOf (actor) {
    const res = await coreRequest.get(actor.accessesPath).set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.accesses;
  }

  async function eventOf (actor, id) {
    const r = await coreRequest.get(actor.eventsPath + '/' + id).set('Authorization', actor.token);
    return r.body?.event ?? null;
  }

  async function settledTrigger (actor, id) {
    return await pollUntil('trigger ' + id + ' settled', async () => {
      const e = await eventOf(actor, id);
      return (e?.content?.status === 'completed' || e?.content?.status === 'failed') ? e : null;
    });
  }

  /** A request with a capability, published by `requester` on `scope`. */
  async function publishRequest (requester, scope) {
    await ensureStream(requester, { id: scope, parentId: APP_ROOT, name: scope.split(':').pop() });
    const res = await coreRequest.post(requester.eventsPath).set('Authorization', requester.token).send({
      streamIds: [scope],
      type: 'consent/request-cmc',
      content: { to: null, capabilityRequested: true, request: REQUEST, requesterMeta: { username: requester.username, appId: APP } },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  async function patientAccepts (capabilityUrl) {
    const res = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
      streamIds: [APP_ROOT],
      type: 'consent/accept-cmc',
      content: { capabilityUrl, accessName: 'cspf-grant-' + cuid().slice(-8) },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  /** The patient grants of the relationship (role counterparty, `username`, `scope`). */
  async function grantsFor (username, scope) {
    return (await accessesOf(patient)).filter((a) => a.clientData?.cmc?.role === 'counterparty' &&
      a.clientData.cmc.counterparty?.username === username && a.clientData.cmc.scopeStreamId === scope);
  }

  /** The real bob: invite on `scope`, accepted by the patient, paired (back-channel stamped). */
  async function realBobGrant (scope) {
    const req = await publishRequest(bob, scope);
    const accept = await patientAccepts(req.content.capabilityUrl);
    const settled = await settledTrigger(patient, accept.id);
    assert.strictEqual(settled.content.status, 'completed', 'premise: bob\'s accept completes: ' + JSON.stringify(settled.content));
    const grant = await pollUntil('bob\'s grant paired', async () => (await grantsFor(bob.username, scope))
      .find((a) => typeof a.clientData.cmc.counterparty.apiEndpoint === 'string'));
    return { grant, accept };
  }

  /** The patient accepts a remote offer served at `https://tok@<host>/<user>/`; the settled trigger. */
  async function acceptRemote (host, user, offer) {
    remoteOffers.set(host + '/' + user, offer);
    const accept = await patientAccepts('https://' + cuid() + '@' + host + '/' + user + '/');
    return await settledTrigger(patient, accept.id);
  }

  /** A holder of bob's invite writes the accept itself (`from`, `grantedEndpoint`); the stored accept once settled. */
  async function holderAccepts (scope, from, grantedEndpoint) {
    const req = await publishRequest(bob, scope);
    const capabilityId = req.content.capabilityId;
    const capToken = decodeURIComponent(new URL(req.content.capabilityUrl).username);
    const accRes = await coreRequest.post(bob.eventsPath).set('Authorization', capToken).send({
      streamIds: [':_cmc:_internal:responses:' + capabilityId],
      type: 'consent/accept-cmc',
      content: { from, capabilityId, grantedAccess: { apiEndpoint: grantedEndpoint } },
    });
    assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
    const { getMall } = require('mall');
    const mall = await getMall();
    const content = await pollUntil('holder accept settled', async () => {
      const c = (await mall.events.getOne(bob.username, accRes.body.event.id))?.content;
      return (c?.status === 'failed' || c?.status === 'completed') ? c : null;
    });
    return { content, req, capabilityId, acceptEventId: accRes.body.event.id };
  }

  /** Bob's relationship access naming `username`, made through `capabilityId`. */
  async function bobRelationship (username, capabilityId) {
    return (await accessesOf(bob)).find((a) => a.clientData?.cmc?.role === 'counterparty' &&
      a.clientData.cmc.counterparty?.username === username && a.clientData.cmc.capabilityId === capabilityId) ?? null;
  }

  it('[CSPF1] a requester core naming a real account of this platform from another host is refused before anything is made; a forged back-channel through a grant recorded before the check is refused', async function () {
    const scope = APP_ROOT + ':cspf1';
    const real = await realBobGrant(scope);
    const bobIdentity = { username: real.grant.clientData.cmc.counterparty.username, host: real.grant.clientData.cmc.counterparty.host };
    assert.strictEqual(bobIdentity.username, bob.username);
    assert.strictEqual(typeof real.grant.clientData.cmc.counterparty.verifiedEndpoint, 'string', 'the honest grant records its verified endpoint');

    // The malicious core serves an offer naming bob, on bob's scope.
    evil.offer = remoteOffer({ claimUser: bobIdentity.username, claimHost: bobIdentity.host, scope });
    const grantsBefore = (await accessesOf(patient)).length;
    const accept = await patientAccepts('https://' + cuid() + '@' + EVIL_HOST + '/');
    const settled = await settledTrigger(patient, accept.id);
    assert.strictEqual(settled.content.status, 'failed', JSON.stringify(settled.content));
    assert.strictEqual(settled.content.failure.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED);
    assert.strictEqual(settled.content.failure.detail.cause, 'endpoint-mismatch');
    assert.strictEqual(settled.content.from, undefined, 'the trigger names no requester');
    assert.strictEqual(settled.content.anchorStreamIds, undefined);
    assert.strictEqual((await accessesOf(patient)).length, grantsBefore, 'no grant minted');
    assert.deepStrictEqual(evil.deliveries, [], 'nothing delivered to the malicious host');
    const bobAccept = await eventOf(patient, real.accept.id);
    assert.strictEqual(bobAccept?.content?.withdrawal, undefined, 'bob\'s accept untouched');

    // A grant recorded before the check (what an un-upgraded history can
    // hold): labelled bob, its token in the malicious host's hands.
    const { getMall } = require('mall');
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const { getUsersRepository } = require('business/src/users/index.ts');
    const patientId = await (await getUsersRepository()).getUserIdForUsername(patient.username);
    const cmcMall = await buildMallForCmc();
    const seeded = await cmcMall.accesses.create(patientId, {
      type: 'shared',
      name: 'cspf1-seeded-' + cuid().slice(-6),
      permissions: [{ streamId: 'vitals', level: 'read' }, { streamId: ':_cmc:inbox', level: 'create-only' }],
      clientData: { cmc: { role: 'counterparty', appCode: APP, scopeStreamId: scope, acceptEventId: 'cspf1-' + cuid(), offerEventId: null, backChannelApiEndpoint: null, features: { chat: false, systemMessaging: true }, counterparty: { ...bobIdentity } } },
    });
    const bc = await coreRequest.post(patient.eventsPath).set('Authorization', seeded.token).send({
      streamIds: [':_cmc:inbox'],
      type: 'consent/back-channel-cmc',
      content: { from: bobIdentity, apiEndpoint: 'https://' + cuid() + '@' + EVIL_HOST + '/', scopeStreamId: scope, appCode: APP },
    });
    assert.strictEqual(bc.status, 201, JSON.stringify(bc.body));
    const mall = await getMall();
    const bcContent = await pollUntil('back-channel settled', async () => {
      const c = (await mall.events.getOne(patientId, bc.body.event.id))?.content;
      return (c?.status === 'failed' || c?.status === 'completed') ? c : null;
    });
    assert.strictEqual(bcContent.status, 'failed', JSON.stringify(bcContent));
    assert.strictEqual(bcContent.failure.reason, CmcErrorIds.BACK_CHANNEL_ENDPOINT_MISMATCH);
    const left = await grantsFor(bob.username, scope);
    assert.ok(left.some((a) => a.id === real.grant.id), 'bob\'s real grant survives');
    const stillSeeded = left.find((a) => a.id === seeded.id);
    assert.strictEqual(stillSeeded?.clientData?.cmc?.counterparty?.apiEndpoint, undefined, 'the seeded grant was not paired with the malicious host');
    assert.strictEqual((await eventOf(patient, real.accept.id))?.content?.withdrawal, undefined, 'bob\'s accept is not marked replaced');
  });

  it('[CSPF2] boundary: an account on an honest core cannot rewrite the identity its core stamped on its offer', async function () {
    const scope = APP_ROOT + ':cspf2';
    const real = await realBobGrant(scope);
    const bobIdentity = { username: real.grant.clientData.cmc.counterparty.username, host: real.grant.clientData.cmc.counterparty.host };

    // A requester-supplied identity in the trigger is overwritten at mint.
    await ensureStream(mallory, { id: scope, parentId: APP_ROOT, name: 'cspf2' });
    const res = await coreRequest.post(mallory.eventsPath).set('Authorization', mallory.token).send({
      streamIds: [scope],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        requesterUsername: bobIdentity.username,
        requesterHost: bobIdentity.host,
        request: REQUEST,
        requesterMeta: { username: bobIdentity.username, appId: APP },
      },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const capabilityUrl = res.body.event.content.capabilityUrl;
    const capToken = new URL(capabilityUrl).username;
    const offerRes = await coreRequest.get(mallory.eventsPath).set('Authorization', capToken).query({ types: ['consent/request-cmc'] });
    assert.strictEqual(offerRes.status, 200, JSON.stringify(offerRes.body));
    assert.strictEqual(offerRes.body.events.length, 1);
    const offer = offerRes.body.events[0];
    assert.strictEqual(offer.content.requesterUsername, mallory.username, 'the core stamps its own account over the trigger\'s');

    // The stored offer cannot be changed or removed by id, personal token included.
    const upd = await coreRequest.put(mallory.eventsPath + '/' + offer.id).set('Authorization', mallory.token)
      .send({ content: { ...offer.content, requesterUsername: bobIdentity.username, requesterHost: bobIdentity.host } });
    assert.strictEqual(upd.status, 404, 'update of the offer: ' + JSON.stringify(upd.body));
    const del = await coreRequest.delete(mallory.eventsPath + '/' + offer.id).set('Authorization', mallory.token);
    assert.strictEqual(del.status, 404, 'delete of the offer: ' + JSON.stringify(del.body));

    // A second offer written into the offer stream with the personal token is
    // refused: only the core writes there (through the mall).
    const second = await coreRequest.post(mallory.eventsPath).set('Authorization', mallory.token).send({
      streamIds: [offer.streamIds[0]],
      type: 'consent/request-cmc',
      content: { ...offer.content, requesterUsername: bobIdentity.username, requesterHost: bobIdentity.host },
    });
    assert.strictEqual(second.status, 403, JSON.stringify(second.body));
    assert.strictEqual(second.body.error?.data?.id ?? second.body.error?.id, 'cmc-protected-event-write', JSON.stringify(second.body));
    const accept = await patientAccepts(capabilityUrl);
    const settled = await settledTrigger(patient, accept.id);
    assert.strictEqual(settled.content.status, 'completed', JSON.stringify(settled.content));
    assert.deepStrictEqual(settled.content.from?.username, mallory.username, 'the accept names mallory');
    // Bob's grant is untouched.
    assert.ok((await accessesOf(patient)).some((a) => a.id === real.grant.id), 'bob\'s grant is still live');
  });

  it('[CSPF3] mirror: an accept naming a real account of this platform with a granted endpoint on another host is refused; nothing is recorded or delivered, the invite stays usable', async function () {
    const scope = APP_ROOT + ':cspf3';
    const premise = await realBobGrant(APP_ROOT + ':cspf3-premise');
    const patientIdentity = { username: patient.username, host: premise.grant.clientData.cmc.counterparty.host };
    const deliveriesBefore = evil.deliveries.length;

    const forged = await holderAccepts(scope, patientIdentity, 'https://' + cuid() + '@' + EVIL_HOST + '/');
    assert.strictEqual(forged.content.status, 'failed', JSON.stringify(forged.content));
    assert.strictEqual(forged.content.failure.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED);
    assert.strictEqual(forged.content.failure.detail.cause, 'endpoint-mismatch');
    assert.strictEqual(JSON.stringify(forged.content.failure).includes('@' + EVIL_HOST), false, 'no token in the failure detail');
    assert.strictEqual(await bobRelationship(patient.username, forged.capabilityId), null, 'no relationship recorded');
    assert.strictEqual(evil.deliveries.length, deliveriesBefore, 'no back-channel delivered to the holder\'s host');
    assert.ok(!evil.deliveries.some((d) => d.body?.type === 'consent/back-channel-cmc'));

    // The real patient can still take the invite.
    const accept = await patientAccepts(forged.req.content.capabilityUrl);
    const settled = await settledTrigger(patient, accept.id);
    assert.strictEqual(settled.content.status, 'completed', JSON.stringify(settled.content));
    const rel = await pollUntil('the real relationship', async () => await bobRelationship(patient.username, forged.capabilityId));
    assert.ok(!rel.clientData.cmc.counterparty.apiEndpoint.includes(EVIL_HOST));
  });

  it('[CSPF4] an honest remote platform: the accept completes with the remote identity and the verified endpoint; its service information is read once for two accepts', async function () {
    serviceInfoReads.clear();
    resetPeerIdentityCacheForTests();
    const scopeA = APP_ROOT + ':cspf4a-' + cuid().slice(-6);
    const settled = await acceptRemote(REMOTE, 'rmtalice', remoteOffer({ claimUser: 'rmtalice', scope: scopeA }));
    assert.strictEqual(settled.content.status, 'completed', JSON.stringify(settled.content));
    assert.deepStrictEqual(settled.content.from, { username: 'rmtalice', host: REMOTE });
    const grant = (await grantsFor('rmtalice', scopeA))[0];
    assert.strictEqual(grant.clientData.cmc.counterparty.host, REMOTE);
    assert.strictEqual(grant.clientData.cmc.counterparty.verifiedEndpoint, 'https://' + REMOTE + '/rmtalice');
    assert.ok(remoteDeliveries.some((d) => d.host === REMOTE && d.path === '/rmtalice/events' && d.body?.type === 'consent/accept-cmc'));
    const scopeB = APP_ROOT + ':cspf4b-' + cuid().slice(-6);
    const second = await acceptRemote(REMOTE, 'rmtbobby', remoteOffer({ claimUser: 'rmtbobby', scope: scopeB }));
    assert.strictEqual(second.content.status, 'completed', JSON.stringify(second.content));
    assert.strictEqual(serviceInfoReads.get(REMOTE), 1, 'one service-information read');
    assert.strictEqual(serviceInfoReads.get('reg.' + REMOTE), undefined, 'the first well-known URL answered');
  });

  it('[CSPF5] the same remote platform: an offer served on one account\'s endpoint naming another account is refused', async function () {
    const scope = APP_ROOT + ':cspf5-' + cuid().slice(-6);
    const settled = await acceptRemote(REMOTE, 'rmtalice', remoteOffer({ claimUser: 'rmtbobby', scope }));
    assert.strictEqual(settled.content.status, 'failed', JSON.stringify(settled.content));
    assert.strictEqual(settled.content.failure.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED);
    assert.strictEqual(settled.content.failure.detail.cause, 'endpoint-mismatch');
    assert.deepStrictEqual(await grantsFor('rmtbobby', scope), []);
  });

  it('[CSPF6] anchoring: a host whose service information names another domain\'s template, and a subdomain posing as identity host, are refused host-not-anchored', async function () {
    platform('cspf-liar.example.com', { api: 'https://' + REMOTE + '/{username}/' });
    platform('cspf-sub.' + REMOTE, { api: 'https://' + REMOTE + '/{username}/' });
    for (const claimHost of ['cspf-liar.example.com', 'cspf-sub.' + REMOTE]) {
      const scope = APP_ROOT + ':cspf6-' + cuid().slice(-6);
      const settled = await acceptRemote(REMOTE, 'rmtalice', remoteOffer({ claimUser: 'rmtalice', claimHost, scope }));
      assert.strictEqual(settled.content.status, 'failed', JSON.stringify(settled.content));
      assert.strictEqual(settled.content.failure.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED, claimHost);
      assert.strictEqual(settled.content.failure.detail.cause, 'host-not-anchored', claimHost);
    }
  });

  it('[CSPF7] service information unreachable: the accept fails retryably; on the requester side the accept is retried and completes once the host answers', async function () {
    let down = true;
    platform('cspf-down.example.com', { down: () => down });
    const scope = APP_ROOT + ':cspf7a-' + cuid().slice(-6);
    const settled = await acceptRemote('cspf-down.example.com', 'rmtdown', remoteOffer({ claimUser: 'rmtdown', claimHost: 'cspf-down.example.com', scope }));
    assert.strictEqual(settled.content.status, 'failed', JSON.stringify(settled.content));
    assert.strictEqual(settled.content.failure.reason, CmcErrorIds.COUNTERPARTY_VERIFICATION_UNAVAILABLE);
    assert.deepStrictEqual(await grantsFor('rmtdown', scope), [], 'nothing minted');

    // Requester side: an accept from a remote account whose platform is down.
    const flakyHost = 'cspf-flaky.example.com';
    let flakyDown = true;
    platform(flakyHost, { down: () => flakyDown });
    resetPeerIdentityCacheForTests();
    const forged = await holderAccepts(APP_ROOT + ':cspf7r-' + cuid().slice(-6), { username: 'rmtcarol', host: flakyHost }, 'https://' + cuid() + '@' + flakyHost + '/rmtcarol/');
    assert.strictEqual(forged.content.status, 'failed', JSON.stringify(forged.content));
    assert.strictEqual(forged.content.failure.reason, CmcErrorIds.COUNTERPARTY_VERIFICATION_UNAVAILABLE);
    assert.strictEqual(await bobRelationship('rmtcarol', forged.capabilityId), null);
    flakyDown = false;
    down = false;
    resetPeerIdentityCacheForTests();
    await runBobRetryPass();
    const rel = await pollUntil('the retried accept recorded the relationship', async () => await bobRelationship('rmtcarol', forged.capabilityId));
    assert.strictEqual(rel.clientData.cmc.counterparty.host, flakyHost);
    assert.strictEqual(rel.clientData.cmc.counterparty.verifiedEndpoint, 'https://' + flakyHost + '/rmtcarol');
    assert.ok(remoteDeliveries.some((d) => d.host === flakyHost && d.body?.type === 'consent/back-channel-cmc'), 'the back-channel reached the accepter');
  });

  /** One pass of the CMC retry loop for bob, wired as the boot loop wires it, every retry due. */
  async function runBobRetryPass () {
    const cmc = require('cmc');
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const { getUsersRepository } = require('business/src/users/index.ts');
    const { cmcSelfIdentityFor } = require('api-server/src/methods/helpers/cmcMemberSweep.ts');
    const { cmcCounterpartyVerifier, cmcPeerPolicy } = require('api-server/src/methods/helpers/cmcCounterpartyVerifier.ts');
    const mall = await buildMallForCmc();
    const bobId = await (await getUsersRepository()).getUserIdForUsername(bob.username);
    return await cmc.retryQueue.runRetryLoop({
      userId: bobId,
      deps: {
        mall,
        dispatch: cmc.dispatch.dispatch,
        dispatchDeps: { mall, fetch: (url, init) => peerFetch(url, init), selfIdentityFor: cmcSelfIdentityFor, verifyCounterparty: cmcCounterpartyVerifier(), confirmGrant: require('api-server/src/methods/helpers/cmcCounterpartyVerifier.ts').cmcGrantConfirmer(), peerPolicy: cmcPeerPolicy(), enqueueRetries: false },
        now: () => Date.now() + 3_600_000,
      },
    });
  }

  it('[CSPF8] requester side: an honest remote accepter is recorded with its verified endpoint; a pinned host is verified without service information', async function () {
    const honest = await holderAccepts(APP_ROOT + ':cspf8a-' + cuid().slice(-6), { username: 'rmtdavid', host: REMOTE }, 'https://' + cuid() + '@' + REMOTE + '/rmtdavid/');
    assert.strictEqual(honest.content.status, 'completed', JSON.stringify(honest.content));
    const rel = await bobRelationship('rmtdavid', honest.capabilityId);
    assert.strictEqual(rel.clientData.cmc.counterparty.verifiedEndpoint, 'https://' + REMOTE + '/rmtdavid');
    await pollUntil('back-channel delivered to the remote accepter', async () => remoteDeliveries.some((d) => d.path === '/rmtdavid/events' && d.body?.type === 'consent/back-channel-cmc'));

    // A pinned platform: no service information at all.
    const pinnedHost = 'cspf-pinned.example.com';
    const gateway = 'gw.' + pinnedHost;
    platform(gateway);
    serviceInfoReads.clear();
    const restore = injectTestConfigSnapshot({ cmc: { trustedPeers: [{ host: pinnedHost, api: 'https://' + gateway + '/p/{username}/' }] } });
    try {
      const pinned = await holderAccepts(APP_ROOT + ':cspf8b-' + cuid().slice(-6), { username: 'rmteveee', host: pinnedHost }, 'https://' + cuid() + '@' + gateway + '/p/rmteveee/');
      assert.strictEqual(pinned.content.status, 'completed', JSON.stringify(pinned.content));
      const pinnedRel = await bobRelationship('rmteveee', pinned.capabilityId);
      assert.strictEqual(pinnedRel.clientData.cmc.counterparty.host, pinnedHost);
      assert.strictEqual(pinnedRel.clientData.cmc.counterparty.verifiedEndpoint, 'https://' + gateway + '/p/rmteveee');
      const off = await holderAccepts(APP_ROOT + ':cspf8c-' + cuid().slice(-6), { username: 'rmteveee', host: pinnedHost }, 'https://' + cuid() + '@' + gateway + '/q/rmteveee/');
      assert.strictEqual(off.content.failure?.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED, 'the endpoint must still match the pin');
      assert.strictEqual(serviceInfoReads.size, 0, 'no service information read for a pinned host');
    } finally {
      restore();
    }
  });

  it('[CSPF9] an offer not minted by the requester\'s core (written on a plain stream, read through a shared access) is refused, data offer and membership offer alike', async function () {
    for (const membership of [false, true]) {
      // One plain stream per round: its share serves exactly one event.
      const plain = 'cspf9-plain-' + (membership ? 'm' : 'd');
      await ensureStream(mallory, { id: plain, name: plain });
      const request = membership
        ? { ...REQUEST, membership: true, permissions: [{ streamId: APP_ROOT + ':team-a', level: 'contribute' }] }
        : REQUEST;
      const written = await coreRequest.post(mallory.eventsPath).set('Authorization', mallory.token).send({
        streamIds: [plain],
        type: 'consent/request-cmc',
        content: { to: null, capabilityId: 'cspf9cap' + cuid().slice(-6), requesterUsername: bob.username, requesterHost: 'x.pryv.me', requesterMeta: { username: bob.username, appId: APP }, request },
      });
      assert.strictEqual(written.status, 201, 'the hand-made offer exists on a plain stream: ' + JSON.stringify(written.body));
      const share = await coreRequest.post(mallory.accessesPath).set('Authorization', mallory.token).send({
        name: 'cspf9-share-' + cuid().slice(-6), type: 'shared', permissions: [{ streamId: plain, level: 'read' }],
      });
      assert.strictEqual(share.status, 201, JSON.stringify(share.body));
      const before = (await accessesOf(patient)).length;
      const accept = await patientAccepts(share.body.access.apiEndpoint);
      const settled = await settledTrigger(patient, accept.id);
      assert.strictEqual(settled.content.status, 'failed', JSON.stringify(settled.content));
      assert.strictEqual(settled.content.failure.reason, CmcErrorIds.CAPABILITY_OFFER_NOT_MINTED, JSON.stringify(settled.content.failure));
      assert.strictEqual((await accessesOf(patient)).length, before, 'no access left');
    }
  });

  it('[CSPFB] an app access, even one on `*`, can neither write into a capability offer stream nor grant it', async function () {
    const req = await publishRequest(bob, APP_ROOT + ':cspfb');
    const offerStream = ':_cmc:_internal:offer:' + req.content.capabilityId;
    const app = await coreRequest.post(bob.accessesPath).set('Authorization', bob.token).send({
      name: 'cspfb-app-' + cuid().slice(-6), type: 'app', permissions: [{ streamId: '*', level: 'manage' }],
    });
    assert.strictEqual(app.status, 201, JSON.stringify(app.body));
    const appToken = app.body.access.token;
    const write = await coreRequest.post(bob.eventsPath).set('Authorization', appToken).send({
      streamIds: [offerStream], type: 'consent/request-cmc', content: { request: REQUEST, capabilityId: req.content.capabilityId },
    });
    assert.ok(write.status >= 400, 'write into the offer stream: ' + write.status + ' ' + JSON.stringify(write.body));
    const grant = await coreRequest.post(bob.accessesPath).set('Authorization', appToken).send({
      name: 'cspfb-child-' + cuid().slice(-6), type: 'shared', permissions: [{ streamId: offerStream, level: 'read' }],
    });
    assert.ok(grant.status >= 400, 'access on the offer stream: ' + grant.status + ' ' + JSON.stringify(grant.body));
  });

  it('[CSPFE] a subdomain-style remote platform (`{username}.D`, service information on reg.D): identity host D and x.D verify, D:443 does not', async function () {
    const D = 'cspf-dns.example.com';
    const template = 'https://{username}.' + D + '/';
    serviceInfoReads.clear();
    resetPeerIdentityCacheForTests();
    // The apex answers no service information; reg.D and x.D (a core, by the platform's wildcard DNS) do.
    hosts.set(D, async ({ u }) => { countServiceInfo(D); return jsonResponse(404, { path: u.pathname }); });
    hosts.set('reg.' + D, async ({ u }) => {
      countServiceInfo('reg.' + D);
      return u.pathname === '/service/info' ? jsonResponse(200, { api: template }) : jsonResponse(404, {});
    });
    hosts.set('x.' + D, async ({ u }) => (u.pathname === '/reg/service/info' ? jsonResponse(200, { api: template }) : jsonResponse(404, {})));
    const userHost = 'rmtsubby.' + D;
    let offer = null;
    hosts.set(userHost, async ({ u, method, body }) => {
      if (method === 'GET') return jsonResponse(200, { events: offer == null ? [] : [offer] });
      remoteDeliveries.push({ host: userHost, path: u.pathname, body });
      return jsonResponse(201, { event: { id: cuid() } });
    });
    const accept = async (claimHost) => {
      offer = remoteOffer({ claimUser: 'rmtsubby', claimHost, scope: APP_ROOT + ':cspfe-' + cuid().slice(-6) });
      const a = await patientAccepts('https://' + cuid() + '@' + userHost + '/');
      return { settled: await settledTrigger(patient, a.id), scope: offer.content.originStreamId };
    };
    let { settled, scope } = await accept(D);
    assert.strictEqual(settled.content.status, 'completed', JSON.stringify(settled.content));
    assert.deepStrictEqual(settled.content.from, { username: 'rmtsubby', host: D });
    assert.strictEqual((await grantsFor('rmtsubby', scope))[0].clientData.cmc.counterparty.verifiedEndpoint, 'https://' + userHost);
    assert.strictEqual(serviceInfoReads.get(D), 1, 'the apex was asked first');
    assert.strictEqual(serviceInfoReads.get('reg.' + D), 1, 'then reg.D');
    ({ settled } = await accept('x.' + D));
    assert.strictEqual(settled.content.status, 'completed', JSON.stringify(settled.content));
    assert.deepStrictEqual(settled.content.from, { username: 'rmtsubby', host: 'x.' + D });
    ({ settled } = await accept(D + ':443'));
    assert.strictEqual(settled.content.failure?.reason, CmcErrorIds.COUNTERPARTY_UNVERIFIED, JSON.stringify(settled.content));
    assert.strictEqual(settled.content.failure.detail.cause, 'host-not-anchored');
  });

  it('[CSPFF] a back-channel through a grant recorded before the check, on its counterparty\'s own endpoint, is verified and stamped', async function () {
    const real = await realBobGrant(APP_ROOT + ':cspff-real');
    const bobIdentity = { username: real.grant.clientData.cmc.counterparty.username, host: real.grant.clientData.cmc.counterparty.host };
    const bobEndpoint = new URL(real.grant.clientData.cmc.counterparty.apiEndpoint);
    bobEndpoint.username = cuid();
    const scope = APP_ROOT + ':cspff-' + cuid().slice(-6);
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const { getUsersRepository } = require('business/src/users/index.ts');
    const patientId = await (await getUsersRepository()).getUserIdForUsername(patient.username);
    const cmcMall = await buildMallForCmc();
    const seeded = await cmcMall.accesses.create(patientId, {
      type: 'shared',
      name: 'cspff-seeded-' + cuid().slice(-6),
      permissions: [{ streamId: 'vitals', level: 'read' }, { streamId: ':_cmc:inbox', level: 'create-only' }],
      clientData: { cmc: { role: 'counterparty', appCode: APP, scopeStreamId: scope, acceptEventId: 'cspff-' + cuid(), offerEventId: null, backChannelApiEndpoint: null, features: { chat: false, systemMessaging: true }, counterparty: { ...bobIdentity } } },
    });
    const bc = await coreRequest.post(patient.eventsPath).set('Authorization', seeded.token).send({
      streamIds: [':_cmc:inbox'],
      type: 'consent/back-channel-cmc',
      content: { from: bobIdentity, apiEndpoint: bobEndpoint.toString(), scopeStreamId: scope, appCode: APP },
    });
    assert.strictEqual(bc.status, 201, JSON.stringify(bc.body));
    const stamped = await pollUntil('the legacy grant stamped', async () =>
      (await accessesOf(patient)).find((a) => a.id === seeded.id && a.clientData?.cmc?.counterparty?.verifiedEndpoint != null) ?? null);
    assert.strictEqual(stamped.clientData.cmc.counterparty.verifiedEndpoint, bobEndpoint.protocol + '//' + bobEndpoint.host + bobEndpoint.pathname.replace(/\/+$/, ''));
    assert.deepStrictEqual({ username: stamped.clientData.cmc.counterparty.username, host: stamped.clientData.cmc.counterparty.host }, bobIdentity);
  });

  /** mallory holds a working grant the patient gave her (her own invite, accepted by the patient): its URL and the patient's identity. */
  async function patientGrantToMallory () {
    const mScope = APP_ROOT + ':cspfg-m-' + cuid().slice(-6);
    const mReq = await publishRequest(mallory, mScope);
    const mAccept = await patientAccepts(mReq.content.capabilityUrl);
    assert.strictEqual((await settledTrigger(patient, mAccept.id)).content.status, 'completed');
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const { getUsersRepository } = require('business/src/users/index.ts');
    const malloryId = await (await getUsersRepository()).getUserIdForUsername(mallory.username);
    const cmcMall = await buildMallForCmc();
    const malloryRel = await pollUntil('mallory\'s relationship with the patient', async () =>
      (await cmcMall.accesses.get(malloryId, {})).find((a) => a.clientData?.cmc?.counterparty?.username === patient.username &&
        a.clientData.cmc.capabilityId === mReq.content.capabilityId && typeof a.peerEndpoints?.counterparty === 'string') ?? null);
    return { grantUrl: malloryRel.peerEndpoints.counterparty, patientIdentity: { username: patient.username, host: malloryRel.clientData.cmc.counterparty.host } };
  }

  /** Bob's relationship accesses naming `username` on `scope`, as stored (peer endpoints included). */
  async function bobRelationshipsOn (username, scope) {
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const { getUsersRepository } = require('business/src/users/index.ts');
    const bobId = await (await getUsersRepository()).getUserIdForUsername(bob.username);
    return (await (await buildMallForCmc()).accesses.get(bobId, {})).filter((a) => a.clientData?.cmc?.role === 'counterparty' &&
      a.clientData.cmc.counterparty?.username === username && a.clientData.cmc.scopeStreamId === scope);
  }

  it('[CSPFG] a holder of an invite link with a working grant the named account gave it cannot record a relationship in that account\'s name: the grant is not one minted for the requester', async function () {
    const { grantUrl, patientIdentity } = await patientGrantToMallory();
    const deliveriesBefore = remoteDeliveries.length;
    const forged = await holderAccepts(APP_ROOT + ':cspfg-' + cuid().slice(-6), patientIdentity, grantUrl);
    assert.strictEqual(forged.content.status, 'failed', JSON.stringify(forged.content));
    assert.strictEqual(forged.content.failure.reason, CmcErrorIds.INCOMING_ACCEPT_GRANT_MISMATCH);
    assert.strictEqual(forged.content.failure.detail.cause, 'not-for-this-account');
    assert.strictEqual(await bobRelationship(patient.username, forged.capabilityId), null, 'no relationship recorded');
    assert.strictEqual(remoteDeliveries.length, deliveriesBefore);
    // The real patient can still take the link.
    const accept = await patientAccepts(forged.req.content.capabilityUrl);
    assert.strictEqual((await settledTrigger(patient, accept.id)).content.status, 'completed');
  });

  it('[CSPFH] the same holder cannot re-pair an existing relationship onto that grant; the account\'s own second accept still heals it', async function () {
    const scope = APP_ROOT + ':cspfh-' + cuid().slice(-6);
    // bob <-> patient on `scope` (the patient accepts bob's first invite).
    const first = await publishRequest(bob, scope);
    const firstAccept = await patientAccepts(first.content.capabilityUrl);
    assert.strictEqual((await settledTrigger(patient, firstAccept.id)).content.status, 'completed');
    const before = await pollUntil('bob\'s relationship with the patient', async () => {
      const rels = await bobRelationshipsOn(patient.username, scope);
      return rels.length === 1 && typeof rels[0].peerEndpoints?.counterparty === 'string' ? rels[0] : null;
    });
    const { grantUrl, patientIdentity } = await patientGrantToMallory();
    // mallory accepts bob's second invite on the same scope in the patient's name, with that grant.
    const second = await publishRequest(bob, scope);
    const capToken = decodeURIComponent(new URL(second.content.capabilityUrl).username);
    const forged = await coreRequest.post(bob.eventsPath).set('Authorization', capToken).send({
      streamIds: [':_cmc:_internal:responses:' + second.content.capabilityId],
      type: 'consent/accept-cmc',
      content: { from: patientIdentity, capabilityId: second.content.capabilityId, grantedAccess: { apiEndpoint: grantUrl } },
    });
    assert.strictEqual(forged.status, 201, JSON.stringify(forged.body));
    const { getMall } = require('mall');
    const mall = await getMall();
    const { getUsersRepository } = require('business/src/users/index.ts');
    const bobId = await (await getUsersRepository()).getUserIdForUsername(bob.username);
    const content = await pollUntil('forged accept settled', async () => {
      const c = (await mall.events.getOne(bobId, forged.body.event.id))?.content;
      return (c?.status === 'failed' || c?.status === 'completed') ? c : null;
    });
    assert.strictEqual(content.failure?.reason, CmcErrorIds.INCOMING_ACCEPT_GRANT_MISMATCH, JSON.stringify(content));
    const untouched = await bobRelationshipsOn(patient.username, scope);
    assert.deepStrictEqual(untouched.map((a) => [a.id, a.peerEndpoints?.counterparty]), [[before.id, before.peerEndpoints.counterparty]], 'the existing pairing is untouched');
    // The patient's own accept of the second invite heals the relationship onto its new grant.
    const healAccept = await patientAccepts(second.content.capabilityUrl);
    assert.strictEqual((await settledTrigger(patient, healAccept.id)).content.status, 'completed');
    const healed = await pollUntil('the relationship re-paired by the patient', async () => {
      const rels = await bobRelationshipsOn(patient.username, scope);
      return rels.length === 1 && rels[0].peerEndpoints?.counterparty !== before.peerEndpoints.counterparty ? rels[0] : null;
    });
    assert.strictEqual(healed.id, before.id, 'healed in place');
    assert.notStrictEqual(healed.peerEndpoints.counterparty, grantUrl);
  });

  it('[CSPFD] the identity this core presents for an account it cannot read is never made up', async function () {
    const { cmcSelfIdentityFor } = require('api-server/src/methods/helpers/cmcMemberSweep.ts');
    await assert.rejects(cmcSelfIdentityFor('cspfd-no-such-account-' + cuid()));
    const { getUsersRepository } = require('business/src/users/index.ts');
    const bobId = await (await getUsersRepository()).getUserIdForUsername(bob.username);
    assert.strictEqual((await cmcSelfIdentityFor(bobId)).username, bob.username);
  });
});
