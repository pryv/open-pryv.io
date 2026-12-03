/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC: `cmc.allowedPeerHosts`, the counterparty platforms exchanges are
 * limited to.
 *
 * [CAPHD] an empty list: local accounts exchange as before, a remote invite is
 * refused before its host is called at all (accept and refuse). [CAPHE] a
 * listed host. [CAPHF] a relationship made before the list was set: readable
 * and revocable both ways, nothing new either way. [CAPHG] an accept from a
 * host that is not allowed: refused at write, and at dispatch past the hook;
 * the invite stays usable. [CAPHH] a member or a grantee of such a host asks
 * and creates nothing.
 *
 * Pattern C, one core, the fetch shim and the peer transport seam of
 * cmc-spoofed-peer: every remote host is answered in-process, its calls counted.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, injectTestConfigSnapshot */

const { buildFetchShim } = require('./cmc-fetch-shim.cjs');
const { setPeerTransportForTests, getPeerTransportForTests, peerFetch } = require('business/src/outbound/peerFetch.ts');
const { resetPeerIdentityCacheForTests } = require('business/src/outbound/peerIdentity.ts');
const { CmcErrorIds } = require('cmc/src/errorIds.ts');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 20_000;
const REMOTE = 'caph-remote.example.com';
const REMOTE_SLUG = 'caph-remote-example-com';
const APP = 'practice';
const APP_ROOT = ':_cmc:apps:' + APP;
const NOT_ALLOWED = CmcErrorIds.PEER_HOST_NOT_ALLOWED;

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

function requestOf (extra = {}) {
  return {
    title: { en: 'Share your vitals' },
    description: { en: 'caph' },
    consent: { en: 'I consent.' },
    permissions: [{ streamId: 'vitals', level: 'read' }],
    features: { chat: true },
    ...extra,
  };
}

describe('[CAPHX] cmc.allowedPeerHosts', function () {
  this.timeout(120_000);

  let fixtures, originalFetch, previousTransport, platformHost;
  let bob, patient;
  let restoreConfig = null;
  const remoteCalls = []; // every call that reached a host outside this platform
  const remoteOffers = new Map();
  const deliveries = [];

  function setAllowed (list) {
    unsetAllowed();
    restoreConfig = injectTestConfigSnapshot({ cmc: { allowedPeerHosts: list } });
  }
  function unsetAllowed () {
    if (restoreConfig != null) restoreConfig();
    restoreConfig = null;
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
    setPeerTransportForTests(async (rawUrl, init) => {
      const u = new URL(rawUrl);
      if (!u.hostname.endsWith('.example.com')) return await shim(rawUrl, init);
      const method = (init?.method ?? 'GET').toUpperCase();
      remoteCalls.push({ host: u.host, method, path: u.pathname });
      if (u.host !== REMOTE) return jsonResponse(404, {});
      if (u.pathname === '/reg/service/info') return jsonResponse(200, { api: 'https://' + REMOTE + '/{username}/', name: 'caph' });
      const user = '/' + u.pathname.split('/')[1];
      if (method === 'GET' && u.pathname.endsWith('/access-info')) {
        const parts = u.pathname.split('/').filter(Boolean);
        return jsonResponse(200, {
          id: cuid(), type: 'shared', clientData: { cmc: { role: 'counterparty', counterparty: { username: bob.username, host: platformHost } } }, user: { username: parts[parts.length - 2] },
        });
      }
      if (method === 'GET') {
        const offer = remoteOffers.get(user);
        return jsonResponse(200, { events: offer == null ? [] : [offer] });
      }
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
      deliveries.push({ path: u.pathname, body });
      return jsonResponse(201, { event: { id: cuid(), type: body?.type ?? 'unknown' } });
    });
    fixtures = getNewFixture();
    bob = await makeActor('caphbob' + cuid().slice(-8).toLowerCase());
    patient = await makeActor('caphpat' + cuid().slice(-8).toLowerCase());
  });

  after(async function () {
    unsetAllowed();
    setPeerTransportForTests(previousTransport);
    resetPeerIdentityCacheForTests();
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  beforeEach(function () {
    remoteCalls.length = 0;
    deliveries.length = 0;
    resetPeerIdentityCacheForTests();
  });
  afterEach(unsetAllowed);

  async function ensureStream (actor, params) {
    const res = await coreRequest.post(actor.streamsPath).set('Authorization', actor.token).send(params);
    if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
      throw new Error('ensureStream(' + params.id + ') failed: ' + res.status + ' ' + JSON.stringify(res.body));
    }
  }

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    const actor = { id: u.attrs.id, username, token, streamsPath: '/' + username + '/streams', eventsPath: '/' + username + '/events', accessesPath: '/' + username + '/accesses' };
    await ensureStream(actor, { id: 'vitals', name: 'Vitals' });
    await ensureStream(actor, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    return actor;
  }

  async function write (actor, token, streamId, type, content) {
    return await coreRequest.post(actor.eventsPath).set('Authorization', token).send({ streamIds: [streamId], type, content });
  }

  async function post (actor, streamId, type, content) {
    const res = await write(actor, actor.token, streamId, type, content);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  async function eventsIn (actor, streamId, type) {
    const res = await coreRequest.get(actor.eventsPath).set('Authorization', actor.token).query({ streams: [streamId], types: [type], limit: 50 });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events;
  }

  async function settled (actor, id) {
    return await pollUntil('trigger ' + id + ' settled', async () => {
      const e = (await coreRequest.get(actor.eventsPath + '/' + id).set('Authorization', actor.token)).body?.event;
      return (e?.content?.status === 'completed' || e?.content?.status === 'failed') ? e : null;
    });
  }

  async function relationshipsOf (actor, username) {
    const res = await coreRequest.get(actor.accessesPath).set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.accesses.filter((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === username);
  }

  async function invite (scope) {
    await ensureStream(bob, { id: scope, parentId: APP_ROOT, name: scope.split(':').pop() });
    return await post(bob, scope, 'consent/request-cmc', { to: null, capabilityRequested: true, request: requestOf(), requesterMeta: { username: bob.username, appId: APP } });
  }

  async function patientAcceptsUrl (capabilityUrl) {
    const e = await post(patient, APP_ROOT, 'consent/accept-cmc', { capabilityUrl, accessName: 'caph-' + cuid().slice(-8) });
    return await settled(patient, e.id);
  }

  function remoteInvite (user, scope) {
    const capabilityId = 'caph' + cuid().slice(-12);
    remoteOffers.set('/' + user, {
      id: cuid(),
      type: 'consent/request-cmc',
      streamIds: [':_cmc:_internal:offer:' + capabilityId],
      time: Date.now() / 1000,
      content: { to: null, capabilityId, originStreamId: scope, requesterUsername: user, requesterHost: REMOTE, requesterMeta: { username: user, appId: APP }, request: requestOf() },
    });
    return 'https://' + cuid() + '@' + REMOTE + '/' + user + '/';
  }

  /** The patient's relationship with a remote requester, its back-channel delivered; the grant and the token the remote holds. */
  async function remoteRelationship (user, scope) {
    const accepted = await patientAcceptsUrl(remoteInvite(user, scope));
    assert.strictEqual(accepted.content.status, 'completed', JSON.stringify(accepted.content));
    const sent = deliveries.find((d) => d.path === '/' + user + '/events' && d.body?.type === 'consent/accept-cmc');
    const grantToken = decodeURIComponent(new URL(sent.body.content.grantedAccess.apiEndpoint).username);
    const remoteScope = scope;
    const bc = await write(patient, grantToken, ':_cmc:inbox', 'consent/back-channel-cmc', {
      from: { username: user, host: REMOTE },
      apiEndpoint: 'https://' + cuid() + '@' + REMOTE + '/' + user + '/',
      remoteChatStreamId: remoteScope + ':chats:' + patient.username + '--' + 'x',
      remoteCollectorStreamId: remoteScope + ':collectors:' + patient.username + '--' + 'x',
      scopeStreamId: scope,
      appCode: APP,
    });
    assert.strictEqual(bc.status, 201, JSON.stringify(bc.body));
    const grant = await pollUntil('remote grant paired', async () => (await relationshipsOf(patient, user)).find((a) => typeof a.clientData.cmc.counterparty.remoteChatStreamId === 'string'));
    return { grant, grantToken, chat: scope + ':chats:' + user + '--' + REMOTE_SLUG };
  }

  it('[CAPHD] an empty list: local accounts exchange as before; a remote invite can be neither accepted nor refused, its host is not called at all', async function () {
    setAllowed([]);
    const scope = APP_ROOT + ':caphd';
    const req = await invite(scope);
    const accepted = await patientAcceptsUrl(req.content.capabilityUrl);
    assert.strictEqual(accepted.content.status, 'completed', JSON.stringify(accepted.content));
    const grant = await pollUntil('paired', async () => (await relationshipsOf(patient, bob.username)).find((a) => typeof a.clientData.cmc.counterparty.remoteChatStreamId === 'string'));
    const bobRel = (await relationshipsOf(bob, patient.username))[0];
    for (const [from, to, at, arrives] of [
      [patient, bob, bobRel.clientData.cmc.counterparty.remoteChatStreamId, grant.clientData.cmc.counterparty.remoteChatStreamId],
      [bob, patient, grant.clientData.cmc.counterparty.remoteChatStreamId, bobRel.clientData.cmc.counterparty.remoteChatStreamId],
    ]) {
      const text = 'hi ' + cuid();
      await post(from, at, 'message/chat-cmc', { content: text });
      await pollUntil('chat', async () => (await eventsIn(to, arrives, 'message/chat-cmc')).find((e) => e.content?.content === text));
    }

    const url = remoteInvite('caphdora', APP_ROOT + ':caphd-r');
    const refused = await patientAcceptsUrl(url);
    assert.strictEqual(refused.content.status, 'failed', JSON.stringify(refused.content));
    assert.strictEqual(refused.content.failure.reason, NOT_ALLOWED);
    assert.deepStrictEqual(refused.content.failure.detail, { host: REMOTE, stage: 'capability-url' });
    const declined = await settled(patient, (await post(patient, APP_ROOT, 'consent/refuse-cmc', { capabilityUrl: url, reason: { en: 'no' } })).id);
    assert.strictEqual(declined.content.failure?.reason, NOT_ALLOWED, JSON.stringify(declined.content));
    assert.deepStrictEqual(remoteCalls, [], 'no call to any other platform');
    assert.deepStrictEqual(await relationshipsOf(patient, 'caphdora'), []);
  });

  it('[CAPHE] a listed host: the accept completes; another spelling of the list does not allow it', async function () {
    setAllowed([REMOTE + ':8443', 'sub.' + REMOTE]);
    const no = await patientAcceptsUrl(remoteInvite('caphelia', APP_ROOT + ':caphe'));
    assert.strictEqual(no.content.failure?.reason, NOT_ALLOWED, JSON.stringify(no.content));
    assert.deepStrictEqual(remoteCalls, []);
    setAllowed([REMOTE.toUpperCase() + '.']);
    const yes = await patientAcceptsUrl(remoteInvite('caphelia', APP_ROOT + ':caphe'));
    assert.strictEqual(yes.content.status, 'completed', JSON.stringify(yes.content));
    assert.ok(deliveries.some((d) => d.body?.type === 'consent/accept-cmc'));
  });

  it('[CAPHF] a relationship made before the list: readable and revocable both ways, nothing new goes either way', async function () {
    const scope1 = APP_ROOT + ':caphf1';
    const scope2 = APP_ROOT + ':caphf2';
    const one = await remoteRelationship('caphfred', scope1);
    const two = await remoteRelationship('caphgina', scope2);
    const sent = await settled(patient, (await post(patient, one.chat, 'message/chat-cmc', { content: 'before' })).id);
    assert.strictEqual(sent.content.status, 'completed', JSON.stringify(sent.content));
    assert.strictEqual((await write(patient, one.grantToken, one.chat, 'message/chat-cmc', { content: 'from remote' })).status, 201, 'premise: the remote may write');

    setAllowed(['other.example.com']);
    remoteCalls.length = 0;
    deliveries.length = 0;
    // Readable.
    assert.strictEqual((await relationshipsOf(patient, 'caphfred'))[0].id, one.grant.id);
    assert.deepStrictEqual((await eventsIn(patient, one.chat, 'message/chat-cmc')).map((e) => e.content.content).sort(), ['before', 'from remote']);
    const read = await coreRequest.get(patient.eventsPath).set('Authorization', one.grantToken).query({ streams: ['vitals'] });
    assert.strictEqual(read.status, 200, 'the token keeps its data permissions: ' + JSON.stringify(read.body));
    // Nothing new, out or in.
    const chat = await settled(patient, (await post(patient, one.chat, 'message/chat-cmc', { content: 'after' })).id);
    assert.strictEqual(chat.content.failure?.reason, NOT_ALLOWED, JSON.stringify(chat.content));
    for (const [stream, type, content] of [
      [one.chat, 'message/chat-cmc', { content: 'x' }],
      [scope1 + ':collectors:caphfred--' + REMOTE_SLUG, 'notification/alert-cmc', { code: 'x', level: 'info', title: { en: 't' }, body: { en: 'b' } }],
      [':_cmc:inbox', 'consent/back-channel-cmc', { from: { username: 'caphfred', host: REMOTE }, apiEndpoint: 'https://' + cuid() + '@' + REMOTE + '/caphfred/', scopeStreamId: scope1, appCode: APP }],
    ]) {
      const res = await write(patient, one.grantToken, stream, type, content);
      assert.strictEqual(res.status, 403, type + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.id, NOT_ALLOWED, JSON.stringify(res.body));
    }
    // The owner's own change of the grant stands, the peer is not told.
    const upd = await coreRequest.put(patient.accessesPath + '/' + one.grant.id).set('Authorization', patient.token).send({ permissions: one.grant.permissions });
    assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
    await pollUntil('the local scope update record', async () => (await eventsIn(patient, scope1 + ':collectors:caphfred--' + REMOTE_SLUG, 'consent/scope-update-cmc'))[0]);
    assert.deepStrictEqual(remoteCalls, [], 'nothing was sent');

    // The peer's revoke is enforced.
    const peerRevoke = await write(patient, one.grantToken, ':_cmc:inbox', 'consent/revoke-cmc', { accessId: 'theirs', scopeStreamId: scope1, reason: { en: 'bye' } });
    assert.strictEqual(peerRevoke.status, 201, JSON.stringify(peerRevoke.body));
    await pollUntil('the relationship ended', async () => (await relationshipsOf(patient, 'caphfred')).length === 0);
    // The local revoke ends the other one and its notice goes out.
    const revoke = await settled(patient, (await post(patient, scope2 + ':collectors:caphgina--' + REMOTE_SLUG, 'consent/revoke-cmc', { accessId: two.grant.id, reason: { en: 'bye' } })).id);
    assert.strictEqual(revoke.content.status, 'completed', JSON.stringify(revoke.content));
    assert.strictEqual(revoke.content.peerNotified, true, JSON.stringify(revoke.content));
    assert.deepStrictEqual(deliveries.map((d) => [d.path, d.body?.type]), [['/caphgina/events', 'consent/revoke-cmc']]);
    assert.deepStrictEqual(await relationshipsOf(patient, 'caphgina'), []);
  });

  it('[CAPHQ] the owner\'s accesses.delete of such a relationship notifies the peer too', async function () {
    const rel = await remoteRelationship('caphhugo', APP_ROOT + ':caphq');
    setAllowed([]);
    deliveries.length = 0;
    const del = await coreRequest.delete(patient.accessesPath + '/' + rel.grant.id).set('Authorization', patient.token);
    assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    await pollUntil('the notice', async () => deliveries.find((d) => d.path === '/caphhugo/events' && d.body?.type === 'consent/revoke-cmc'));
  });

  it('[CAPHG] an accept from a host that is not allowed is refused at write (403), and at dispatch past the hook; the single-use invite is then accepted by a local account', async function () {
    setAllowed([]);
    const scope = APP_ROOT + ':caphg';
    const req = await invite(scope);
    const capabilityId = req.content.capabilityId;
    const capToken = decodeURIComponent(new URL(req.content.capabilityUrl).username);
    const content = { from: { username: 'caphivan', host: REMOTE }, capabilityId, grantedAccess: { apiEndpoint: 'https://' + cuid() + '@' + REMOTE + '/caphivan/' } };
    const res = await write(bob, capToken, ':_cmc:_internal:responses:' + capabilityId, 'consent/accept-cmc', content);
    assert.strictEqual(res.status, 403, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.data?.id, NOT_ALLOWED, JSON.stringify(res.body));

    // Past the hook (a replay, an accept written before the list was set).
    const cmc = require('cmc');
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const { cmcSelfIdentityFor } = require('api-server/src/methods/helpers/cmcMemberSweep.ts');
    const { cmcCounterpartyVerifier, cmcGrantConfirmer, cmcPeerPolicy } = require('api-server/src/methods/helpers/cmcCounterpartyVerifier.ts');
    const mall = await buildMallForCmc();
    const dispatched = await cmc.dispatch.dispatch({
      userId: bob.id,
      event: { id: cuid(), type: 'consent/accept-cmc', streamIds: [':_cmc:_internal:responses:' + capabilityId], content },
      deps: {
        mall, fetch: (url, init) => peerFetch(url, init), selfIdentityFor: cmcSelfIdentityFor, verifyCounterparty: cmcCounterpartyVerifier(), confirmGrant: cmcGrantConfirmer(), peerPolicy: cmcPeerPolicy(), enqueueRetries: false,
      },
    });
    assert.strictEqual(dispatched.status, 'failed', JSON.stringify(dispatched));
    assert.strictEqual(dispatched.reason, NOT_ALLOWED);
    assert.deepStrictEqual(remoteCalls, [], 'neither the service information nor the granted endpoint was read');
    assert.deepStrictEqual(await relationshipsOf(bob, 'caphivan'), []);

    const accepted = await patientAcceptsUrl(req.content.capabilityUrl);
    assert.strictEqual(accepted.content.status, 'completed', JSON.stringify(accepted.content));
  });

  it('[CAPHH] a member or a grantee of a host that is not allowed: no member access asked, no access created through the grant', async function () {
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const mall = await buildMallForCmc();
    const team = APP_ROOT + ':caphh';
    await ensureStream(bob, { id: team, parentId: APP_ROOT, name: 'caphh' });
    const seed = (role, type, permissions) => mall.accesses.create(bob.id, {
      type,
      name: 'caphh-' + role + '-' + cuid().slice(-6),
      permissions,
      clientData: { cmc: { role, appCode: APP, scopeStreamId: team, counterparty: { username: 'caphjudy', host: REMOTE } } },
    });
    const membership = await seed('member', 'shared', [{ streamId: team, level: 'contribute' }, { streamId: ':_cmc:inbox', level: 'create-only' }]);
    const grant = await seed('counterparty', 'app', [{ streamId: 'vitals', level: 'contribute' }]);
    const ask = () => write(bob, membership.token, team, 'consent/member-access-cmc', { counterparty: { username: 'nobody1', host: platformHost } });
    const child = () => coreRequest.post(bob.accessesPath).set('Authorization', grant.token).send({ type: 'shared', name: 'caphh-child-' + cuid().slice(-6), permissions: [{ streamId: 'vitals', level: 'read' }] });

    setAllowed([]);
    for (const res of [await ask(), await child()]) {
      assert.strictEqual(res.status, 403, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.id, NOT_ALLOWED, JSON.stringify(res.body));
    }
    // Its data write is an ordinary call with its token.
    const data = await write(bob, grant.token, 'vitals', 'note/txt', 'x');
    assert.strictEqual(data.status, 201, JSON.stringify(data.body));
    setAllowed([REMOTE]);
    assert.notStrictEqual((await ask()).body.error?.data?.id, NOT_ALLOWED);
    const made = await child();
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    setAllowed([]);
    // It may still remove what it made.
    const removed = await coreRequest.delete(bob.accessesPath + '/' + made.body.access.id).set('Authorization', grant.token);
    assert.strictEqual(removed.status, 200, JSON.stringify(removed.body));
  });
});
