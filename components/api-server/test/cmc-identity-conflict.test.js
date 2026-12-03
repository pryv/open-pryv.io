/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC: one counterparty per relationship slug on an account.
 *
 * A counterparty is named in stream ids by its slug, `<username>--<host
 * slug>`, which drops a port and maps every `.` of the host to `-`. Two
 * honest platforms `slgc.ex-ample.example.com` and `slgc-ex.ample.example.com`
 * give their user `peer` one slug. A new relationship with the second while
 * the account relates to the first is refused (`cmc-counterparty-identity-
 * conflict`), and so is one on the per-peer streams the first one left.
 *
 * [SLGCG] requester side (the incoming accept, written with the capability
 * token): a live relationship refuses the lookalike in another scope; after
 * the revoke, the stamped streams refuse it in the same scope; the real peer
 * comes back; a port variant on another endpoint is refused.
 * [SLGCH] accepter side (the accept trigger): the second accept fails, one
 * grant, the leaf stamped with the first identity; two concurrent accepts of
 * the two identities on one scope give exactly one relationship.
 *
 * Pattern C, one core, the fetch shim of cmc-second-accept and the peer
 * transport seam of cmc-spoofed-peer: every remote host is answered
 * in-process.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { buildFetchShim } = require('./cmc-fetch-shim.cjs');
const { setPeerTransportForTests, getPeerTransportForTests } = require('business/src/outbound/peerFetch.ts');
const { resetPeerIdentityCacheForTests } = require('business/src/outbound/peerIdentity.ts');
const { CmcErrorIds } = require('cmc/src/errorIds.ts');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 15_000;
const HOST_DOT = 'slgc.ex-ample.example.com';
const HOST_DASH = 'slgc-ex.ample.example.com';
const HOST_PORT = 'slgc.ex-ample.example.com:8443';
const HOST_SLUG = 'slgc-ex-ample-example-com';
const APP = 'practice';
const APP_ROOT = ':_cmc:apps:' + APP;
const REQUEST = {
  title: { en: 'Share your vitals' },
  description: { en: 'slgc' },
  consent: { en: 'I consent.' },
  permissions: [{ streamId: 'vitals', level: 'read' }],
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

describe('[SLGCX] cmc one counterparty per slug', function () {
  this.timeout(120_000);

  let fixtures, originalFetch, previousTransport, platformHost;
  let bob, patient;
  const hosts = new Map();
  const remoteOffers = new Map(); // `<host>/<user>` -> offer

  /** A path-style platform at `host` (`https://<host>/<username>/`). */
  function platform (host) {
    hosts.set(host, async ({ u, method, body }) => {
      if (u.pathname === '/reg/service/info') return jsonResponse(200, { api: 'https://' + host + '/{username}/', name: 'slgc ' + host });
      const user = '/' + u.pathname.split('/')[1];
      // The granted access as the accepter's core minted it for bob.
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
      return jsonResponse(201, { event: { id: cuid(), type: body?.type ?? 'unknown' } });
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
    setPeerTransportForTests(async (rawUrl, init) => {
      const u = new URL(rawUrl);
      const handler = hosts.get(u.host);
      if (handler == null) {
        if (u.hostname.endsWith('.example.com')) return jsonResponse(404, {});
        return await shim(rawUrl, init);
      }
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
      return await handler({ u, method, body, init });
    });
    for (const h of [HOST_DOT, HOST_DASH, HOST_PORT]) platform(h);
    // The trailing-dot spelling of HOST_DOT is the same platform.
    hosts.set(HOST_DOT + '.', hosts.get(HOST_DOT));
    fixtures = getNewFixture();
    bob = await makeActor('slgcbob' + cuid().slice(-8).toLowerCase());
    patient = await makeActor('slgcpat' + cuid().slice(-8).toLowerCase());
    await ensureStream(patient, { id: 'vitals', name: 'Vitals' });
    for (const a of [bob, patient]) await ensureStream(a, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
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

  async function streamOf (actor, id) {
    const res = await coreRequest.get(actor.streamsPath).set('Authorization', actor.token).query({ parentId: id.split(':').slice(0, -1).join(':') });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.streams.find((s) => s.id === id) ?? null;
  }

  async function settledTrigger (actor, id) {
    return await pollUntil('trigger ' + id + ' settled', async () => {
      const r = await coreRequest.get(actor.eventsPath + '/' + id).set('Authorization', actor.token);
      const e = r.body?.event;
      return (e?.content?.status === 'completed' || e?.content?.status === 'failed') ? e : null;
    });
  }

  // ---- requester side (bob) ----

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

  /** A remote accepter `from` answers bob's invite on `scope` (the accept written with the capability token); the settled content. */
  async function remoteAccepts (scope, from) {
    const req = await publishRequest(bob, scope);
    const capabilityId = req.content.capabilityId;
    const capToken = decodeURIComponent(new URL(req.content.capabilityUrl).username);
    const accRes = await coreRequest.post(bob.eventsPath).set('Authorization', capToken).send({
      streamIds: [':_cmc:_internal:responses:' + capabilityId],
      type: 'consent/accept-cmc',
      content: { from, capabilityId, grantedAccess: { apiEndpoint: 'https://' + cuid() + '@' + from.host + '/' + from.username + '/' } },
    });
    assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
    const { getMall } = require('mall');
    const mall = await getMall();
    const content = await pollUntil('remote accept settled', async () => {
      const c = (await mall.events.getOne(bob.username, accRes.body.event.id))?.content;
      return (c?.status === 'failed' || c?.status === 'completed') ? c : null;
    });
    return { content, capabilityId };
  }

  async function bobRelationships (username) {
    return (await accessesOf(bob)).filter((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === username);
  }

  it('[SLGCG] requester side: a lookalike accepter is refused, live (any scope) and after the revoke (stamped streams); the real one comes back', async function () {
    const user = 'slgcpeer';
    const REAL = { username: user, host: HOST_DOT };
    const LOOK = { username: user, host: HOST_DASH };
    const scope1 = APP_ROOT + ':slgcg1-' + cuid().slice(-6);
    const scope2 = APP_ROOT + ':slgcg2-' + cuid().slice(-6);
    const collector1 = scope1 + ':collectors:' + user + '--' + HOST_SLUG;

    const first = await remoteAccepts(scope1, REAL);
    assert.strictEqual(first.content.status, 'completed', JSON.stringify(first.content));
    const rel = (await bobRelationships(user))[0];
    assert.strictEqual(rel.clientData.cmc.counterparty.host, HOST_DOT);
    const leaf = await streamOf(bob, collector1);
    assert.deepStrictEqual(leaf?.clientData?.cmc?.counterparty, REAL, 'the per-peer leaf names its counterparty');

    // Another scope, while the first is live.
    const live = await remoteAccepts(scope2, LOOK);
    assert.strictEqual(live.content.status, 'failed', JSON.stringify(live.content));
    assert.strictEqual(live.content.failure.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
    assert.strictEqual(live.content.failure.detail.cause, 'live-relationship');
    assert.strictEqual(JSON.stringify(live.content.failure).includes(HOST_DOT), false, 'the other identity is not in the failure');
    assert.deepStrictEqual((await bobRelationships(user)).map((a) => a.id), [rel.id], 'no second relationship');

    // A port variant on another endpoint.
    const ported = await remoteAccepts(scope2, { username: user, host: HOST_PORT });
    assert.strictEqual(ported.content.failure?.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT, JSON.stringify(ported.content));

    // The first relationship ends; its streams stay, stamped.
    const del = await coreRequest.delete(bob.accessesPath + '/' + rel.id).set('Authorization', bob.token);
    assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    assert.deepStrictEqual(await bobRelationships(user), []);

    const same = await remoteAccepts(scope1, LOOK);
    assert.strictEqual(same.content.status, 'failed', JSON.stringify(same.content));
    assert.strictEqual(same.content.failure.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
    assert.strictEqual(same.content.failure.detail.cause, 'anchor-stream');
    assert.deepStrictEqual(await bobRelationships(user), [], 'nothing minted for the lookalike');

    const back = await remoteAccepts(scope1, REAL);
    assert.strictEqual(back.content.status, 'completed', JSON.stringify(back.content));
    const again = await bobRelationships(user);
    assert.strictEqual(again.length, 1);
    assert.strictEqual(again[0].clientData.cmc.counterparty.host, HOST_DOT);
  });

  it('[SLGEC] requester side, a user name that holds `--`: the lookalike host is refused as for any other name', async function () {
    const user = 'slge--peer';
    const REAL = { username: user, host: HOST_DOT };
    const LOOK = { username: user, host: HOST_DASH };
    const scope1 = APP_ROOT + ':slgec1-' + cuid().slice(-6);
    const scope2 = APP_ROOT + ':slgec2-' + cuid().slice(-6);
    const first = await remoteAccepts(scope1, REAL);
    assert.strictEqual(first.content.status, 'completed', JSON.stringify(first.content));
    const rel = (await bobRelationships(user))[0];
    const leaf = await streamOf(bob, scope1 + ':collectors:slge---peer--' + HOST_SLUG);
    assert.deepStrictEqual(leaf?.clientData?.cmc?.counterparty, REAL);
    for (const scope of [scope2, scope1]) {
      const live = await remoteAccepts(scope, LOOK);
      assert.strictEqual(live.content.status, 'failed', JSON.stringify(live.content));
      assert.strictEqual(live.content.failure.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
      assert.strictEqual(live.content.failure.detail.cause, 'live-relationship');
    }
    assert.deepStrictEqual((await bobRelationships(user)).map((a) => a.id), [rel.id], 'no second relationship');
  });

  // ---- accepter side (patient) ----

  function remoteOffer ({ claimUser, claimHost, scope }) {
    const capabilityId = 'slgc' + cuid().slice(-12);
    return {
      id: cuid(),
      type: 'consent/request-cmc',
      streamIds: [':_cmc:_internal:offer:' + capabilityId],
      time: Date.now() / 1000,
      content: { to: null, capabilityId, originStreamId: scope, requesterUsername: claimUser, requesterHost: claimHost, requesterMeta: { username: claimUser, appId: APP }, request: REQUEST },
    };
  }

  async function patientAccepts (host, user, offer) {
    remoteOffers.set(host + '/' + user, offer);
    const res = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
      streamIds: [APP_ROOT],
      type: 'consent/accept-cmc',
      content: { capabilityUrl: 'https://' + cuid() + '@' + host + '/' + user + '/', accessName: 'slgc-grant-' + cuid().slice(-8) },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  async function patientGrants (username) {
    return (await accessesOf(patient)).filter((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === username);
  }

  it('[SLGCH] accepter side: the second identity\'s accept fails, one grant, the leaf stamped; concurrent accepts give one relationship', async function () {
    const user = 'slgcdoc';
    const s1 = APP_ROOT + ':slgch1-' + cuid().slice(-6);
    const s2 = APP_ROOT + ':slgch2-' + cuid().slice(-6);
    const first = await settledTrigger(patient, (await patientAccepts(HOST_DOT, user, remoteOffer({ claimUser: user, claimHost: HOST_DOT, scope: s1 }))).id);
    assert.strictEqual(first.content.status, 'completed', JSON.stringify(first.content));
    const second = await settledTrigger(patient, (await patientAccepts(HOST_DASH, user, remoteOffer({ claimUser: user, claimHost: HOST_DASH, scope: s2 }))).id);
    assert.strictEqual(second.content.status, 'failed', JSON.stringify(second.content));
    assert.strictEqual(second.content.failure.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
    assert.strictEqual(second.content.failure.detail.cause, 'live-relationship');
    assert.strictEqual(JSON.stringify(second.content.failure).includes(HOST_DOT), false, 'the other identity is not in the failure');
    const grants = await patientGrants(user);
    assert.strictEqual(grants.length, 1);
    assert.strictEqual(grants[0].clientData.cmc.counterparty.host, HOST_DOT);
    const leafId = s1 + ':collectors:' + user + '--' + HOST_SLUG;
    const leaf = await streamOf(patient, leafId);
    assert.deepStrictEqual(leaf?.clientData?.cmc?.counterparty, { username: user, host: HOST_DOT });

    // The owner's personal token edits the leaf's clientData like any of its
    // streams' (its own account only): merged one level, the stamp kept; a
    // null `cmc` removes it.
    const edit = await coreRequest.put(patient.streamsPath + '/' + encodeURIComponent(leafId)).set('Authorization', patient.token).send({ clientData: { note: 'x' } });
    assert.strictEqual(edit.status, 200, JSON.stringify(edit.body));
    assert.deepStrictEqual(edit.body.stream.clientData?.cmc?.counterparty, { username: user, host: HOST_DOT }, 'the stamp is kept');
    const drop = await coreRequest.put(patient.streamsPath + '/' + encodeURIComponent(leafId)).set('Authorization', patient.token).send({ clientData: { cmc: null } });
    assert.strictEqual(drop.status, 200, JSON.stringify(drop.body));
    assert.strictEqual(drop.body.stream.clientData?.cmc, undefined, 'the owner may drop the stamp');

    // Two identities accept on one scope at once: exactly one relationship.
    const amy = 'slgcamy';
    const s3 = APP_ROOT + ':slgch3-' + cuid().slice(-6);
    const [a, b] = await Promise.all([
      patientAccepts(HOST_DOT, amy, remoteOffer({ claimUser: amy, claimHost: HOST_DOT, scope: s3 })),
      patientAccepts(HOST_DASH, amy, remoteOffer({ claimUser: amy, claimHost: HOST_DASH, scope: s3 })),
    ]);
    const settled = [await settledTrigger(patient, a.id), await settledTrigger(patient, b.id)];
    const statuses = settled.map((e) => e.content.status).sort();
    assert.deepStrictEqual(statuses, ['completed', 'failed'], JSON.stringify(settled.map((e) => e.content)));
    const lost = settled.find((e) => e.content.status === 'failed');
    assert.strictEqual(lost.content.failure.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
    // Handled one after the other the loser meets the winner's grant, at
    // once the leaf: either way one relationship.
    assert.ok(['live-relationship', 'anchor-stream'].includes(lost.content.failure.detail.cause), lost.content.failure.detail.cause);
    assert.strictEqual((await patientGrants(amy)).length, 1);
  });

  it('[SLGCR] the leaf lock on the real mall: two identities pass the check at once, the second to provision is refused on the stamped leaf', async function () {
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const { getUsersRepository } = require('business/src/users/index.ts');
    const { checkCounterpartyConflict } = require('cmc/src/counterpartyConflict.ts');
    const { provisionAnchorStreams } = require('cmc/src/anchorStreams.ts');
    const { counterpartySlug } = require('cmc/src/slug.ts');
    const mall = await buildMallForCmc();
    const userId = await (await getUsersRepository()).getUserIdForUsername(patient.username);
    const scope = APP_ROOT + ':slgcr-' + cuid().slice(-6);
    await ensureStream(patient, { id: scope, parentId: APP_ROOT, name: scope.split(':').pop() });
    const A = { username: 'slgcrace', host: HOST_DOT };
    const B = { username: 'slgcrace', host: HOST_DASH };
    const verdictOf = (who) => checkCounterpartyConflict({ userId, counterparty: who, verifiedEndpoint: 'https://' + who.host + '/slgcrace', selfIdentity: null, scopeStreamId: scope, deps: { mall } });
    // Both are checked before either provisions (the window of two concurrent accepts).
    const [va, vb] = [await verdictOf(A), await verdictOf(B)];
    assert.ok(va.ok && va.isNew && vb.ok && vb.isNew, JSON.stringify([va, vb]));
    const provision = (who, v) => provisionAnchorStreams({ userId, scopeStreamId: scope, peerSlug: counterpartySlug(who), mall, chat: true, owner: { counterparty: who, enforce: v.isNew, vouchedFor: v.vouchedFor, stamp: v.stamp } });
    const won = await provision(A, va);
    assert.strictEqual(won.ok, true, JSON.stringify(won));
    const lost = await provision(B, vb);
    assert.strictEqual(lost.conflict, true, 'the fresh read after `already exists` sees the winner\'s stamp: ' + JSON.stringify(lost));
    const chatLeaf = scope + ':chats:slgcrace--' + HOST_SLUG;
    const leaf = await streamOf(patient, chatLeaf);
    assert.deepStrictEqual(leaf?.clientData?.cmc?.counterparty, A, 'the chat leaf is the winner\'s');
  });

  it('[SLGCS] a trailing-dot spelling of the newcomer\'s own host never opens the real counterparty\'s slug', async function () {
    const user = 'slgceve';
    const scope = APP_ROOT + ':slgcs-' + cuid().slice(-6);
    // The real counterparty, live in the scope.
    const real = await settledTrigger(patient, (await patientAccepts(HOST_DASH, user, remoteOffer({ claimUser: user, claimHost: HOST_DASH, scope }))).id);
    assert.strictEqual(real.content.status, 'completed', JSON.stringify(real.content));
    // The lookalike platform's dotted spelling: another slug, accepted.
    const dotted = await settledTrigger(patient, (await patientAccepts(HOST_DOT, user, remoteOffer({ claimUser: user, claimHost: HOST_DOT + '.', scope }))).id);
    assert.strictEqual(dotted.content.status, 'completed', JSON.stringify(dotted.content));
    assert.strictEqual(dotted.content.from?.host, HOST_DOT + '.', 'premise: recorded under the dotted spelling');
    // The same platform without the dot: the real one's slug, refused.
    const plain = await settledTrigger(patient, (await patientAccepts(HOST_DOT, user, remoteOffer({ claimUser: user, claimHost: HOST_DOT, scope }))).id);
    assert.strictEqual(plain.content.status, 'failed', JSON.stringify(plain.content));
    assert.strictEqual(plain.content.failure.reason, CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT);
    assert.strictEqual(plain.content.failure.detail.cause, 'live-relationship');
    const grants = await patientGrants(user);
    assert.deepStrictEqual(grants.map((g) => g.clientData.cmc.counterparty.host).sort(), [HOST_DOT + '.', HOST_DASH].sort());
    const realLeaf = await streamOf(patient, scope + ':collectors:' + user + '--' + HOST_SLUG);
    assert.deepStrictEqual(realLeaf?.clientData?.cmc?.counterparty, { username: user, host: HOST_DASH });
  });
});
