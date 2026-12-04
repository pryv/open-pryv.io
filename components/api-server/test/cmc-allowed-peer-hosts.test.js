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
    // A scope update naming the grant by its id after that change is judged on its host, and changes nothing.
    const versioned = upd.body.access.id;
    assert.match(versioned, new RegExp('^' + one.grant.id + ':[0-9]+$'));
    for (const accessId of [versioned, one.grant.id]) {
      const update = await settled(patient, (await post(patient, scope1 + ':collectors:caphfred--' + REMOTE_SLUG, 'consent/scope-update-cmc', { accessId, newPermissions: [{ streamId: 'vitals', level: 'manage' }] })).id);
      assert.strictEqual(update.content.failure?.reason, NOT_ALLOWED, JSON.stringify(update.content));
      assert.deepStrictEqual(update.content.failure.detail, { host: REMOTE, stage: 'relationship' });
    }
    assert.strictEqual((await relationshipsOf(patient, 'caphfred'))[0].id, versioned);
    assert.deepStrictEqual(remoteCalls, [], 'nothing was sent');

    // The peer's revoke is enforced.
    const peerRevoke = await write(patient, one.grantToken, ':_cmc:inbox', 'consent/revoke-cmc', { accessId: 'theirs', scopeStreamId: scope1, reason: { en: 'bye' } });
    assert.strictEqual(peerRevoke.status, 201, JSON.stringify(peerRevoke.body));
    await pollUntil('the relationship ended', async () => (await relationshipsOf(patient, 'caphfred')).length === 0);
    // The local revoke ends the other one, updated since and named as it reads then, and its notice goes out.
    const upd2 = await coreRequest.put(patient.accessesPath + '/' + two.grant.id).set('Authorization', patient.token).send({ permissions: two.grant.permissions });
    assert.strictEqual(upd2.status, 200, JSON.stringify(upd2.body));
    assert.notStrictEqual(upd2.body.access.id, two.grant.id);
    const revoke = await settled(patient, (await post(patient, scope2 + ':collectors:caphgina--' + REMOTE_SLUG, 'consent/revoke-cmc', { accessId: upd2.body.access.id, reason: { en: 'bye' } })).id);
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

  /** The requester side of a relationship with an accepter of REMOTE, paired with `peerAcceptEventId`, with the per-peer chat. */
  async function requesterSide (username, scope, host = REMOTE, recorded = {}) {
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const mall = await buildMallForCmc();
    const chat = scope + ':chats:' + username + '--' + REMOTE_SLUG;
    await ensureStream(bob, { id: scope, parentId: APP_ROOT, name: scope });
    for (const [id, parentId] of [[scope + ':chats', scope], [chat, scope + ':chats']]) await mall.streams.create(bob.id, { id, parentId, name: id });
    const access = await mall.accesses.create(bob.id, {
      type: 'shared',
      name: 'caph-bc-' + cuid().slice(-8),
      permissions: [{ streamId: ':_cmc:inbox', level: 'create-only' }, { streamId: chat, level: 'contribute' }],
      clientData: { cmc: { role: 'counterparty', appCode: APP, capabilityId: null, scopeStreamId: scope, peerAcceptEventId: 'caphaccept1', counterparty: { username, host, ...recorded } } },
    });
    return { mall, chat, access };
  }

  it('[CAPHT] the revoke of a counterparty outside the list: refused off the inbox or with an attachment; else it ends the relationship, whatever accept it names, and nothing it words is kept', async function () {
    const scope = APP_ROOT + ':capht';
    const { mall, chat, access } = await requesterSide('caphkate', scope);
    // Another access of the same relationship, made after the date the notice will claim.
    const later = await mall.accesses.create(bob.id, {
      type: 'shared',
      name: 'caph-bc2-' + cuid().slice(-8),
      permissions: [{ streamId: ':_cmc:inbox', level: 'create-only' }, { streamId: chat, level: 'contribute' }],
      clientData: { cmc: { role: 'counterparty', appCode: APP, capabilityId: null, scopeStreamId: scope, peerAcceptEventId: 'caphaccept1', counterparty: { username: 'caphkate', host: REMOTE } } },
    });
    const words = 'capht-words';
    setAllowed([]);
    const revoke = (stream, content, more = {}) => coreRequest.post(bob.eventsPath).set('Authorization', access.token)
      .send({ streamIds: [stream], type: 'consent/revoke-cmc', content, ...more });
    const multipart = await coreRequest.post(bob.eventsPath).set('Authorization', access.token)
      .field('event', JSON.stringify({ streamIds: [':_cmc:inbox'], type: 'consent/revoke-cmc', content: { accessId: 'theirs' } }))
      .attach('file', Buffer.from(words), words + '.txt');
    for (const res of [await revoke(chat, { accessId: 'theirs', reason: { en: words } }), multipart]) {
      assert.strictEqual(res.status, 403, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.id, NOT_ALLOWED, JSON.stringify(res.body));
    }
    assert.strictEqual((await relationshipsOf(bob, 'caphkate')).length, 2);
    for (const stream of [':_cmc:inbox', chat]) assert.strictEqual(JSON.stringify(await eventsIn(bob, stream, 'consent/revoke-cmc')).includes('caphkate'), false, 'nothing stored on ' + stream);

    // It names an earlier accept than the recorded one, and a date before the other access was made.
    const taken = await revoke(':_cmc:inbox',
      { accessId: 'theirs', acceptEventId: 'caphaccept0', scopeStreamId: scope, revokedAt: 12.5, reason: { en: words }, appCode: words, offerEventId: words, inviteEventId: words, note: words },
      { description: words, clientData: { note: words }, id: ':caph:' + words });
    assert.strictEqual(taken.status, 201, JSON.stringify(taken.body));
    await pollUntil('the relationship ended', async () => (await relationshipsOf(bob, 'caphkate')).length === 0);
    const stored = await pollUntil('enriched', async () => {
      const e = await mall.events.getOne(bob.id, taken.body.event.id);
      return e?.content?.revokedAccessIds != null ? e : null;
    });
    assert.strictEqual(JSON.stringify(stored).includes(words), false, JSON.stringify(stored));
    const { status, revokedAccessIds, ...kept } = stored.content;
    assert.ok(status == null || status === 'delivered', status);
    assert.deepStrictEqual(revokedAccessIds.sort(), [access.id, later.id].sort());
    assert.deepStrictEqual(kept, {
      accessId: 'theirs', scopeStreamId: scope, from: { username: 'caphkate', host: REMOTE }, backChannelAccessId: access.id,
    });
    // Its tokens are gone: there is no second one.
    for (const token of [access.token, later.token]) {
      const again = await coreRequest.post(bob.eventsPath).set('Authorization', token).send({ streamIds: [':_cmc:inbox'], type: 'consent/revoke-cmc', content: { accessId: 'theirs' } });
      assert.strictEqual(again.body.error?.id, 'invalid-access-token');
    }
  });

  it('[CAPHTC] the revoke of a counterparty outside the list ends its relationship only, not that of a listed counterparty whose identity shares its slug', async function () {
    const scope = APP_ROOT + ':caphtc';
    const twinHost = 'caph-remote-example.com';
    const excluded = await requesterSide('caphnora', scope, REMOTE, { verifiedEndpoint: 'https://' + REMOTE + '/caphnora' });
    const { mall } = excluded;
    const listed = await mall.accesses.create(bob.id, {
      type: 'shared',
      name: 'caph-twin-' + cuid().slice(-8),
      permissions: [{ streamId: ':_cmc:inbox', level: 'create-only' }],
      clientData: { cmc: { role: 'counterparty', appCode: APP, capabilityId: null, scopeStreamId: scope, counterparty: { username: 'caphnora', host: twinHost, verifiedEndpoint: 'https://' + twinHost + '/caphnora' } } },
    });
    setAllowed([twinHost]);
    const res = await write(bob, excluded.access.token, ':_cmc:inbox', 'consent/revoke-cmc', { accessId: 'theirs' });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    await pollUntil('the excluded relationship ended', async () => !(await relationshipsOf(bob, 'caphnora')).some((a) => a.id === excluded.access.id));
    await sleep(500);
    assert.deepStrictEqual((await relationshipsOf(bob, 'caphnora')).map((a) => a.id), [listed.id]);
    const stored = await pollUntil('enriched', async () => {
      const e = await mall.events.getOne(bob.id, res.body.event.id);
      return e?.content?.revokedAccessIds != null ? e : null;
    });
    assert.deepStrictEqual(stored.content.revokedAccessIds, [excluded.access.id]);
  });

  it('[CAPHTB] without a list, or from a listed host: the revoke is kept as sent, and one written on the per-peer chat ends the relationship too', async function () {
    setAllowed([REMOTE]);
    const one = await requesterSide('caphlena', APP_ROOT + ':caphtb1');
    const late = await write(bob, one.access.token, ':_cmc:inbox', 'consent/revoke-cmc', { accessId: 'theirs', acceptEventId: 'caphaccept0', reason: { en: 'kept' } });
    assert.strictEqual(late.status, 201, JSON.stringify(late.body));
    const marked = await pollUntil('marked', async () => {
      const e = (await eventsIn(bob, ':_cmc:inbox', 'consent/revoke-cmc')).find((x) => x.id === late.body.event.id);
      return e?.content?.superseded != null ? e : null;
    });
    assert.deepStrictEqual(marked.content.reason, { en: 'kept' });
    assert.strictEqual((await relationshipsOf(bob, 'caphlena')).length, 1);

    unsetAllowed();
    const onChat = await write(bob, one.access.token, one.chat, 'consent/revoke-cmc', { accessId: 'theirs', reason: { en: 'on the chat' } });
    assert.strictEqual(onChat.status, 201, JSON.stringify(onChat.body));
    await pollUntil('the relationship ended', async () => (await relationshipsOf(bob, 'caphlena')).length === 0);
  });

  it('[CAPHU] what a grantee of a host outside the list made before: writes nothing in :_cmc:, is not changed through the grant, may be removed through it', async function () {
    const { mall, chat } = await requesterSide('caphmona', APP_ROOT + ':caphu');
    const grant = await mall.accesses.create(bob.id, {
      type: 'app',
      name: 'caphu-grant-' + cuid().slice(-6),
      permissions: [{ streamId: 'vitals', level: 'contribute' }, { streamId: chat, level: 'contribute' }],
      clientData: { cmc: { role: 'counterparty', appCode: APP, scopeStreamId: APP_ROOT + ':caphu', counterparty: { username: 'caphmona', host: REMOTE } } },
    });
    const make = async (permissions, clientData) => {
      const res = await coreRequest.post(bob.accessesPath).set('Authorization', grant.token).send({ type: 'shared', name: 'caphu-child-' + cuid().slice(-6), permissions, ...(clientData != null ? { clientData } : {}) });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body.access;
    };
    const plain = await make([{ streamId: 'vitals', level: 'contribute' }, { streamId: chat, level: 'contribute' }]);
    const stamped = await make([{ streamId: 'vitals', level: 'read' }], { cmc: { role: 'member-child', member: { username: 'caphmember', host: REMOTE } } });
    assert.strictEqual(stamped.clientData.cmc.viaAccessId, grant.id);
    const note = () => write(bob, plain.token, chat, 'note/txt', 'x');
    const change = (child) => coreRequest.put(bob.accessesPath + '/' + child.id).set('Authorization', grant.token).send({ name: 'caphu-renamed-' + cuid().slice(-6) });
    const first = await note();
    assert.strictEqual(first.status, 201, JSON.stringify(first.body));

    setAllowed([]);
    const edit = await coreRequest.put(bob.eventsPath + '/' + first.body.event.id).set('Authorization', plain.token).send({ content: 'y' });
    for (const res of [await note(), edit, await change(plain), await change(stamped)]) {
      assert.strictEqual(res.status, 403, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.id, NOT_ALLOWED, JSON.stringify(res.body));
    }
    assert.strictEqual((await write(bob, plain.token, 'vitals', 'note/txt', 'x')).status, 201, 'a data write');
    // The account's own app is untouched.
    const app = await coreRequest.post(bob.accessesPath).set('Authorization', bob.token).send({ type: 'app', name: 'caphu-app-' + cuid().slice(-6), permissions: [{ streamId: APP_ROOT, level: 'manage' }] });
    assert.strictEqual(app.status, 201, JSON.stringify(app.body));
    const own = await coreRequest.post(bob.accessesPath).set('Authorization', app.body.access.token).send({ type: 'shared', name: 'caphu-own-' + cuid().slice(-6), permissions: [{ streamId: APP_ROOT, level: 'contribute' }] });
    assert.strictEqual(own.status, 201, JSON.stringify(own.body));
    assert.strictEqual((await write(bob, own.body.access.token, APP_ROOT, 'note/txt', 'x')).status, 201);

    setAllowed([REMOTE]);
    for (const res of [await note(), await change(plain)]) assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
    setAllowed([]);
    const removed = await coreRequest.delete(bob.accessesPath + '/' + stamped.id).set('Authorization', grant.token);
    assert.strictEqual(removed.status, 200, JSON.stringify(removed.body));
  });

  it('[CAPHV] no token puts a record in the retry queue, whose queued revokes are sent past the list: neither created nor moved there', async function () {
    const { mall } = await requesterSide('caphnina', APP_ROOT + ':caphv');
    setAllowed([]);
    const C = require('cmc/src/constants.ts');
    const retryQueue = require('cmc/src/retryQueue.ts');
    const record = () => ({
      originalEventId: null,
      originalType: 'consent/revoke-cmc',
      attempts: 1,
      nextAttemptAfter: 0,
      status: 'pending',
      delivery: { apiEndpoint: 'https://' + cuid() + '@' + REMOTE + '/caphnina/', path: 'events', body: { streamIds: ['x'], type: 'note/txt', content: 'any words' } },
    });
    const app = await coreRequest.post(bob.accessesPath).set('Authorization', bob.token).send({ type: 'app', name: 'caphv-' + cuid().slice(-6), permissions: [{ streamId: '*', level: 'manage' }] });
    assert.strictEqual(app.status, 201, JSON.stringify(app.body));
    const tokens = [['personal', bob.token], ['app', app.body.access.token]];
    // An event the server wrote (its author is `system`, as a queue record's):
    // the copy of a received accept on the owner's inbox.
    const req = await invite(APP_ROOT + ':caphv2');
    assert.strictEqual((await patientAcceptsUrl(req.content.capabilityUrl)).content.status, 'completed');
    const mirror = await pollUntil('the accept copy', async () => (await eventsIn(bob, ':_cmc:inbox', 'consent/accept-cmc'))
      .find((e) => e.createdBy === C.SYSTEM_ACCESS_ID && e.content?.from?.username === patient.username));
    const put = async (token, id, update) => (await coreRequest.put(bob.eventsPath + '/' + id).set('Authorization', token).send(update)).status;
    const answers = {};
    const queued = record();
    answers['personal rewrites'] = await put(bob.token, mirror.id, { type: 'caphv/any', streamIds: ['vitals'], content: queued });
    for (const [label, token] of tokens) {
      answers[label + ' creates'] = (await write(bob, token, C.NS_INTERNAL_RETRIES, C.ET_RETRY, record())).status;
      answers[label + ' moves'] = await put(token, mirror.id, { streamIds: [C.NS_INTERNAL_RETRIES], type: C.ET_RETRY, content: queued });
    }
    await retryQueue.runRetryLoop({ userId: bob.id, deps: { mall, dispatch: async () => ({ handled: true, status: 'completed' }), dispatchDeps: { fetch: (url, init) => peerFetch(url, init) } } });
    assert.deepStrictEqual({ ...answers, sent: deliveries.map((d) => d.path) }, {
      'personal rewrites': 200, 'personal creates': 403, 'personal moves': 403, 'app creates': 403, 'app moves': 403, sent: [],
    });
  });

  it('[CAPHW] an OAuth client whose consent offer is on a host outside the list: authorize answers invalid_scope, the offer is not read', async function () {
    const storage = require('oauth2/src/storage.ts');
    const { clearOfferCache } = require('oauth2/src/offerResolver.ts');
    const { platformDB } = require('storages');
    const clientId = 'caphw-' + cuid();
    const redirectUri = 'https://caphw.app.example/cb';
    await storage.setClient(platformDB, {
      clientId,
      redirectUris: [redirectUri],
      scope: ['cmc:study'],
      cmcOffers: { study: { capabilityUrl: 'https://' + cuid() + '@' + REMOTE + '/caphwanda/' } },
      grantTypes: ['authorization_code'],
      clientName: 'CAPHW',
      updatedAt: Date.now(),
    });
    const authorize = () => {
      clearOfferCache();
      return coreRequest.get('/oauth2/authorize').query({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state: 'caphw', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', scope: 'cmc:study',
      });
    };
    const restoreOauth = injectTestConfigSnapshot({ oauth: { consentUrl: 'https://auth.test/oauth2-authorize', stateKey: 'caphw-state-key-' + 'a1B2c3D4e5'.repeat(2) } });
    try {
      setAllowed([]);
      const refused = await authorize();
      assert.strictEqual(refused.status, 302, JSON.stringify(refused.body));
      const location = new URL(refused.headers.location);
      assert.strictEqual(location.origin + location.pathname, redirectUri);
      assert.strictEqual(location.searchParams.get('error'), 'invalid_scope', refused.headers.location);
      assert.deepStrictEqual(remoteCalls, [], 'the offer was not read');
      // A listed host: the offer is read (here it is no offer, which is another answer).
      setAllowed([REMOTE]);
      await authorize();
      assert.ok(remoteCalls.some((c) => c.host === REMOTE && c.method === 'GET'), JSON.stringify(remoteCalls));
    } finally {
      unsetAllowed();
      restoreOauth();
      await storage.deleteClient(platformDB, clientId);
    }
  });
});
