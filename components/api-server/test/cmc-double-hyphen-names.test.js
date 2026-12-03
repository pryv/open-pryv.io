/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC: accounts and platforms whose name holds a double hyphen.
 *
 * The separator of a relationship slug, `<username>--<host slug>`, is a double
 * hyphen, which a user name (`ab--cd`) and a host (a punycode one, `xn--...`)
 * may hold too: there a run of two or more hyphens is written with one more.
 *
 * [SLGEA] the whole life of a relationship between a plain account and one
 * whose name holds `--`, in both roles: accept, back-channel, chat and system
 * alert both ways, scope update notice, revoke.
 * [SLGEB] a remote platform on a punycode host, accepter and requester side.
 *
 * Pattern C, one core, the fetch shim of cmc-handshake and the peer transport
 * seam of cmc-spoofed-peer.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { buildFetchShim } = require('./cmc-fetch-shim.cjs');
const { setPeerTransportForTests, getPeerTransportForTests } = require('business/src/outbound/peerFetch.ts');
const { resetPeerIdentityCacheForTests } = require('business/src/outbound/peerIdentity.ts');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 30_000;
const APP = 'practice';
const APP_ROOT = ':_cmc:apps:' + APP;
const PUNY = 'xn--slge-test.example.com';
const PUNY_SLUG = 'xn---slge-test-example-com';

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

describe('[SLGEX] cmc names that hold a double hyphen', function () {
  this.timeout(120_000);

  let fixtures, originalFetch, previousTransport, platformHost, platformSlug;
  const hosts = new Map();
  const remoteOffers = new Map(); // `/<user>` -> offer

  before(async function () {
    await initTests();
    await initCore();
    platformHost = require('api-server/src/methods/helpers/selfIdentityHost.ts').selfIdentityHost(await require('@pryv/boiler').getConfig());
    platformSlug = platformHost.replace(/:\d+$/, '').replace(/\./g, '-');
    resetPeerIdentityCacheForTests();
    originalFetch = globalThis.fetch;
    const shim = buildFetchShim(originalFetch, global.coreServer);
    globalThis.fetch = shim;
    previousTransport = getPeerTransportForTests();
    setPeerTransportForTests(async (rawUrl, init) => {
      const u = new URL(rawUrl);
      const handler = hosts.get(u.host);
      if (handler == null) {
        if (u.hostname.endsWith('.example.com')) return jsonResponse(404, {});
        return await shim(rawUrl, init);
      }
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
      return await handler({ u, method, body });
    });
    fixtures = getNewFixture();
  });

  after(async function () {
    setPeerTransportForTests(previousTransport);
    resetPeerIdentityCacheForTests();
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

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
    const actor = {
      username,
      token,
      streamsPath: '/' + username + '/streams',
      eventsPath: '/' + username + '/events',
      accessesPath: '/' + username + '/accesses',
    };
    await ensureStream(actor, { id: 'vitals', name: 'Vitals' });
    await ensureStream(actor, { id: 'extra', name: 'Extra' });
    await ensureStream(actor, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    return actor;
  }

  async function post (actor, streamId, type, content) {
    const res = await coreRequest.post(actor.eventsPath).set('Authorization', actor.token).send({ streamIds: [streamId], type, content });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  async function eventsIn (actor, streamId, type) {
    const res = await coreRequest.get(actor.eventsPath).set('Authorization', actor.token).query({ streams: [streamId], types: [type], limit: 50 });
    return res.body?.events ?? [];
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

  async function streamIdsUnder (actor, parentId) {
    const res = await coreRequest.get(actor.streamsPath).set('Authorization', actor.token).query({ parentId });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.streams.map((s) => s.id);
  }

  function requestContent (requester, chat) {
    return {
      to: null,
      capabilityRequested: true,
      request: {
        title: { en: 'Share your vitals' },
        description: { en: 'slge' },
        consent: { en: 'I consent.' },
        permissions: [{ streamId: 'vitals', level: 'read' }],
        features: { chat },
      },
      requesterMeta: { username: requester.username, appId: APP },
    };
  }

  /** The whole life of a relationship; `slugs`: the slug of each account on the other's side. */
  async function wholeLife (requester, accepter, scope, slugs) {
    await ensureStream(requester, { id: scope, parentId: APP_ROOT, name: scope.split(':').pop() });
    const invite = await post(requester, scope, 'consent/request-cmc', requestContent(requester, true));
    const accept = await post(accepter, APP_ROOT, 'consent/accept-cmc', { capabilityUrl: invite.content.capabilityUrl, accessName: 'slge-' + cuid().slice(-8) });
    const done = await settled(accepter, accept.id);
    assert.strictEqual(done.content.status, 'completed', JSON.stringify(done.content));
    const grant = await pollUntil('grant paired', async () => (await relationshipsOf(accepter, requester.username))
      .find((a) => a.clientData.cmc.scopeStreamId === scope && typeof a.clientData.cmc.counterparty.remoteChatStreamId === 'string'));
    assert.strictEqual(grant.clientData.cmc.counterparty.username, requester.username, 'the counterparty is recorded unescaped');

    // The per-peer leaves, byte for byte, on both accounts.
    const onRequester = { chat: scope + ':chats:' + slugs.accepter, collector: scope + ':collectors:' + slugs.accepter };
    const onAccepter = { chat: scope + ':chats:' + slugs.requester, collector: scope + ':collectors:' + slugs.requester };
    assert.deepStrictEqual(await streamIdsUnder(requester, scope + ':chats'), [onRequester.chat]);
    assert.deepStrictEqual(await streamIdsUnder(requester, scope + ':collectors'), [onRequester.collector]);
    assert.deepStrictEqual(await streamIdsUnder(accepter, scope + ':chats'), [onAccepter.chat]);
    assert.deepStrictEqual(await streamIdsUnder(accepter, scope + ':collectors'), [onAccepter.collector]);
    assert.strictEqual(grant.clientData.cmc.counterparty.remoteChatStreamId, onRequester.chat);

    // Chat and system alert, both ways.
    for (const [from, to, at, arrives] of [[requester, accepter, onRequester, onAccepter], [accepter, requester, onAccepter, onRequester]]) {
      const text = 'hello ' + cuid();
      await post(from, at.chat, 'message/chat-cmc', { content: text });
      const chat = await pollUntil('chat from ' + from.username, async () => (await eventsIn(to, arrives.chat, 'message/chat-cmc')).find((e) => e.content?.content === text));
      assert.strictEqual(chat.content.from?.username, from.username);
      const code = 'alert-' + cuid();
      await post(from, at.collector, 'notification/alert-cmc', { code, level: 'info', title: { en: 't' }, body: { en: 'b' } });
      const alert = await pollUntil('alert from ' + from.username, async () => (await eventsIn(to, arrives.collector, 'notification/alert-cmc')).find((e) => e.content?.code === code));
      assert.strictEqual(alert.content.from?.username, from.username);
    }

    // A scope edit on the accepter side reaches the requester's collectors leaf.
    const upd = await coreRequest.put(accepter.accessesPath + '/' + grant.id).set('Authorization', accepter.token)
      .send({ permissions: grant.permissions.concat([{ streamId: 'extra', level: 'read' }]) });
    assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
    await pollUntil('scope update notice', async () => (await eventsIn(requester, onRequester.collector, 'consent/scope-update-cmc'))
      .find((e) => (e.content?.newPermissions ?? []).some((p) => p.streamId === 'extra')));

    // The accepter revokes: both sides end.
    const revoke = await post(accepter, onAccepter.collector, 'consent/revoke-cmc', { accessId: grant.id, reason: { en: 'done' } });
    const revoked = await settled(accepter, revoke.id);
    assert.strictEqual(revoked.content.status, 'completed', JSON.stringify(revoked.content));
    const inScope = (a) => a.clientData.cmc.scopeStreamId === scope;
    await pollUntil('accepter side ended', async () => (await relationshipsOf(accepter, requester.username)).filter(inScope).length === 0);
    await pollUntil('requester side ended', async () => (await relationshipsOf(requester, accepter.username)).filter(inScope).length === 0);
  }

  it('[SLGEA] a plain account and one whose name holds `--`: handshake, chat, alerts, scope update, revoke, in both roles', async function () {
    const tail = cuid().slice(-8).toLowerCase();
    const plain = await makeActor('slgepln' + tail);
    const hyphens = await makeActor('sl--ge---' + tail);
    const plainSlug = 'slgepln' + tail + '--' + platformSlug;
    const hyphensSlug = 'sl---ge----' + tail + '--' + platformSlug;
    await wholeLife(plain, hyphens, APP_ROOT + ':slgea1', { requester: plainSlug, accepter: hyphensSlug });
    await wholeLife(hyphens, plain, APP_ROOT + ':slgea2', { requester: hyphensSlug, accepter: plainSlug });
  });

  it('[SLGEB] a platform on a punycode host: as requester (the local account accepts) and as accepter', async function () {
    const patient = await makeActor('slgepat' + cuid().slice(-8).toLowerCase());
    const deliveries = [];
    hosts.set(PUNY, async ({ u, method, body }) => {
      if (u.pathname === '/reg/service/info') return jsonResponse(200, { api: 'https://' + PUNY + '/{username}/', name: 'slge' });
      if (method === 'GET' && u.pathname.endsWith('/access-info')) {
        const parts = u.pathname.split('/').filter(Boolean);
        return jsonResponse(200, {
          id: cuid(),
          type: 'shared',
          clientData: { cmc: { role: 'counterparty', counterparty: { username: patient.username, host: platformHost } } },
          user: { username: parts[parts.length - 2] },
        });
      }
      if (method === 'GET') {
        const offer = remoteOffers.get('/' + u.pathname.split('/')[1]);
        return jsonResponse(200, { events: offer == null ? [] : [offer] });
      }
      deliveries.push({ path: u.pathname, body });
      return jsonResponse(201, { event: { id: cuid(), type: body?.type ?? 'unknown' } });
    });

    // The remote account invites.
    const scope = APP_ROOT + ':slgeb1';
    const capabilityId = 'slge' + cuid().slice(-12);
    const user = 'rmt--slge';
    const content = requestContent({ username: user }, true);
    remoteOffers.set('/' + user, {
      id: cuid(),
      type: 'consent/request-cmc',
      streamIds: [':_cmc:_internal:offer:' + capabilityId],
      time: Date.now() / 1000,
      content: { to: null, capabilityId, originStreamId: scope, requesterUsername: user, requesterHost: PUNY, requesterMeta: content.requesterMeta, request: content.request },
    });
    const accept = await post(patient, APP_ROOT, 'consent/accept-cmc', { capabilityUrl: 'https://' + cuid() + '@' + PUNY + '/' + user + '/', accessName: 'slgeb-' + cuid().slice(-8) });
    const done = await settled(patient, accept.id);
    assert.strictEqual(done.content.status, 'completed', JSON.stringify(done.content));
    const grant = (await relationshipsOf(patient, user))[0];
    assert.strictEqual(grant.clientData.cmc.counterparty.host, PUNY);
    const leaf = 'rmt---slge--' + PUNY_SLUG;
    assert.deepStrictEqual(await streamIdsUnder(patient, scope + ':chats'), [scope + ':chats:' + leaf]);
    assert.deepStrictEqual(await streamIdsUnder(patient, scope + ':collectors'), [scope + ':collectors:' + leaf]);
    assert.ok(deliveries.some((d) => d.path === '/' + user + '/events' && d.body?.type === 'consent/accept-cmc'));

    // The remote account accepts: the back-channel tells it the local leaves.
    const scope2 = APP_ROOT + ':slgeb2';
    await ensureStream(patient, { id: scope2, parentId: APP_ROOT, name: 'slgeb2' });
    const invite = await post(patient, scope2, 'consent/request-cmc', requestContent(patient, true));
    const accRes = await coreRequest.post(patient.eventsPath).set('Authorization', decodeURIComponent(new URL(invite.content.capabilityUrl).username)).send({
      streamIds: [':_cmc:_internal:responses:' + invite.content.capabilityId],
      type: 'consent/accept-cmc',
      content: { from: { username: 'rmtslge', host: PUNY }, capabilityId: invite.content.capabilityId, grantedAccess: { apiEndpoint: 'https://' + cuid() + '@' + PUNY + '/rmtslge/' } },
    });
    assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
    const back = await pollUntil('back-channel delivered', async () => deliveries.find((d) => d.path === '/rmtslge/events' && d.body?.type === 'consent/back-channel-cmc'));
    assert.strictEqual(back.body.content.remoteChatStreamId, scope2 + ':chats:rmtslge--' + PUNY_SLUG);
    assert.strictEqual(back.body.content.remoteCollectorStreamId, scope2 + ':collectors:rmtslge--' + PUNY_SLUG);
    const rel = (await relationshipsOf(patient, 'rmtslge'))[0];
    assert.strictEqual(rel.clientData.cmc.counterparty.host, PUNY);
  });
});
