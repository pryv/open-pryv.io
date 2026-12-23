/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [CMCRRM] relationship reach: the reach access on the requesting side, driven
 * with a fake mall and a fake accepting core (fetch).
 */

const assert = require('node:assert/strict');
const ids = require('../src/reachIds.ts');
const { handleReachAccess } = require('../src/handleReachAccess.ts');
const { createReachSweep } = require('../src/reachSweep.ts');
const ledger = require('../src/reachLedger.ts');

const USER = 'u-practice';
const SCOPE = ':_cmc:apps:clinic:a';
const ALICE = { username: 'alice', host: 'pryv.example.com' };
const GRANT_ENDPOINT = 'https://granttok@alice.pryv.example.com/';
const SETTINGS = { sameCoreOnly: false, minTtl: 60, defaultTtl: 300, maxTtl: 7200, inFlightWaitMs: 50 };

function fakeMall ({ accesses, inviteAccessType = 'app' }) {
  const events = new Map();
  events.set('inv-1', { id: 'inv-1', type: 'consent/request-cmc', content: { request: { accessType: inviteAccessType } } });
  const accessUpdates = [];
  return {
    events: {
      get: async () => [...events.values()],
      getOne: async (_u, id) => events.get(id) ?? null,
      create: async (_u, e) => {
        if (events.has(e.id)) { const err = new Error('exists'); err.id = 'item-already-exists'; throw err; }
        events.set(e.id, e);
        return e;
      },
      update: async () => {},
      updateWithMerge: async (_u, id, fn) => {
        const stored = events.get(id);
        if (stored == null) return null;
        const next = fn(structuredClone(stored)) ?? stored;
        events.set(id, next);
        return next;
      },
    },
    streams: { create: async () => {}, getOneWithNoChildren: async (_u, id) => ({ id, name: id }) },
    accesses: {
      get: async () => accesses,
      create: async () => ({}),
      update: async (...args) => { accessUpdates.push(args); return {}; },
      delete: async () => ({}),
    },
    _events: events,
    _accessUpdates: accessUpdates,
  };
}

function relationship ({ reach = true, completed = true, id = 'rel-1', scope = SCOPE, endpoint = GRANT_ENDPOINT } = {}) {
  return {
    id,
    type: 'app',
    clientData: {
      cmc: {
        role: 'counterparty',
        capabilityId: 'cap',
        scopeStreamId: scope,
        inviteEventId: 'inv-1',
        features: { reach },
        counterparty: { ...ALICE, ...(completed ? { apiEndpoint: endpoint } : {}) },
      },
    },
  };
}

/**
 * A fake accepting core: the grant reads `bound`; answers by path. An expired
 * child stays until deleted and keeps its name (a create of a taken name
 * answers 409 `item-already-exists`, as the storage index does).
 */
function fakePeer ({ bound = [{ streamId: 'notes', level: 'read' }, { streamId: 'vitals', level: 'contribute' }], grantType = 'app', create = null, createDelayMs = 0, now = () => Date.now() / 1000, beforeCreate = null, storePermissions = (asked) => asked } = {}) {
  const calls = [];
  const children = new Map();
  const failing = { childRead: false, childDelete: false, list: false };
  let n = 0;
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const u = new URL(url);
    const path = u.pathname.replace(/^\//, '');
    const h = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : (init.headers ?? {});
    const token = decodeURIComponent(u.username || '') || h.authorization || h.Authorization || '';
    calls.push({ method, path, query: u.search, token, body: init.body != null ? JSON.parse(init.body) : null });
    if (method === 'POST' && createDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, createDelayMs));
    if (path === 'access-info') return json(200, { id: 'grant-1', type: grantType, permissions: bound, clientData: { cmc: { role: 'counterparty' } } });
    if (path.startsWith('accesses/') && ((method === 'GET' && failing.childRead) || (method === 'DELETE' && failing.childDelete))) {
      return json(500, { error: { id: 'unexpected-error' } });
    }
    if (path === 'accesses' && method === 'GET') {
      if (failing.list) return json(500, { error: { id: 'unexpected-error' } });
      return json(200, { accesses: [...children.values()] });
    }
    if (path === 'accesses' && method === 'POST') {
      if (beforeCreate != null) await beforeCreate();
      if (create != null) return create();
      const body = JSON.parse(init.body);
      if ([...children.values()].some((c) => c.name === body.name)) return json(409, { error: { id: 'item-already-exists' } });
      const child = { id: 'child-' + (++n), token: 'childtok' + n, name: body.name, expires: Math.floor(now()) + body.expireAfter, permissions: storePermissions(body.permissions), clientData: { cmc: { ...(body.clientData?.cmc ?? {}), viaAccessId: 'grant-1' } } };
      children.set(child.id, child);
      return json(201, { access: child });
    }
    const id = decodeURIComponent(path.slice('accesses/'.length));
    if (method === 'GET') return children.has(id) ? json(200, { access: children.get(id) }) : json(404, { error: { id: 'unknown-resource' } });
    if (method === 'DELETE') { children.delete(id); return json(200, { accessDeletion: { id } }); }
    return json(400, { error: { id: 'unexpected' } });
  };
  return { fetch, calls, children, failing };
}

function reachRecords (mall) {
  return [...mall._events.values()].filter((e) => e.type === 'cmc-internal/reach-cmc');
}

function fakeRegistry ({ askOk = true, mintOk = true } = {}) {
  const log = [];
  return {
    log,
    reserve: async (kind, principal) => {
      log.push(['reserve', kind, principal]);
      const ok = kind === 'ask' ? askOk : mintOk;
      return ok ? { ok: true, via: 'local' } : { ok: false, retryAfterSeconds: 7 };
    },
    refund: async (kind, principal, via) => { log.push(['refund', kind, principal, via]); },
  };
}

const AUTHORITY = (extra = {}) => ({ principal: { key: 'access:app-1' }, covers: () => true, launchReachId: null, clientId: null, ...extra });
const ACTOR = { name: 'Care App' };

async function run ({ mall, peer, registry = fakeRegistry(), input, authority = AUTHORITY(), settings = SETTINGS, isLocalCounterparty, userId = USER, peerPolicy = { hostAllowed: () => true, urlAllowed: () => true }, now }) {
  return await handleReachAccess({
    userId,
    authority,
    actor: ACTOR,
    input,
    deps: { mall, fetch: peer.fetch, timeoutMs: 2000, settings, registry, isLocalCounterparty, peerPolicy, now },
  });
}

/** One clock for the requesting core, its ledger pass and the fake accepting core. */
function testClock () {
  const clock = { t: Math.floor(Date.now() / 1000) };
  clock.now = () => clock.t;
  return clock;
}

function callsSince (peer, mark) {
  return peer.calls.slice(mark);
}

async function aliceId (mall) {
  return ids.counterpartyIdOf(await ids.reachKeyOf({ mall }, USER), ALICE);
}

describe('[CMCRRM] cmc relationship reach: the reach access', () => {
  it('[RRM1] gate order: the ask budget, the shape and the expiry refuse before any call to the accepting core', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer();
    const id = await aliceId(mall);
    const budget = await run({ mall, peer, registry: fakeRegistry({ askOk: false }), input: { id } });
    assert.equal(budget.ok, false);
    assert.equal(budget.status, 429);
    assert.equal(budget.id, 'cmc-reach-rate-limited');
    assert.equal(budget.retryAfterSeconds, 7);
    const write = await run({ mall, peer, input: { id, permissions: [{ streamId: 'notes', level: 'contribute' }] } });
    assert.equal(write.id, 'cmc-reach-permissions-not-subset');
    const star = await run({ mall, peer, input: { id, permissions: [{ streamId: '*', level: 'read' }] } });
    assert.equal(star.id, 'cmc-reach-permissions-not-subset');
    const long = await run({ mall, peer, input: { id, expireAfter: 7201 } });
    assert.equal(long.id, 'cmc-reach-expiry-out-of-range');
    assert.deepEqual(long.data, { minTtl: 60, maxTtl: 7200 });
    assert.equal(peer.calls.length, 0, JSON.stringify(peer.calls));
  });

  it('[RRM2] one answer, no detail, for an unknown id, an incomplete handshake, reach off, a non-delegable invite, another core, another launch id, a grant not of type app', async () => {
    const cases = [
      { name: 'unknown id', accesses: [relationship()], input: () => ({ id: 'p' + 'a'.repeat(26) }) },
      { name: 'handshake', accesses: [relationship({ completed: false })] },
      { name: 'reach off', accesses: [relationship({ reach: false })] },
      { name: 'not delegable', accesses: [relationship()], inviteAccessType: 'shared' },
      { name: 'other core', accesses: [relationship()], settings: { ...SETTINGS, sameCoreOnly: true }, isLocalCounterparty: () => false },
      { name: 'launch id', accesses: [relationship()], authority: AUTHORITY({ launchReachId: 'p' + 'b'.repeat(26) }) },
      { name: 'not covered', accesses: [relationship()], authority: AUTHORITY({ covers: () => false }) },
      { name: 'grant type', accesses: [relationship()], grantType: 'shared', callsExpected: true },
    ];
    for (const c of cases) {
      const mall = fakeMall({ accesses: c.accesses, inviteAccessType: c.inviteAccessType ?? 'app' });
      const peer = fakePeer({ grantType: c.grantType ?? 'app' });
      const input = c.input != null ? c.input() : { id: await aliceId(mall) };
      const r = await run({ mall, peer, input, authority: c.authority, settings: c.settings, isLocalCounterparty: c.isLocalCounterparty });
      assert.equal(r.ok, false, c.name);
      assert.equal(r.status, 400, c.name);
      assert.equal(r.id, 'cmc-reach-unavailable', c.name);
      assert.equal(r.data, undefined, c.name);
      if (c.callsExpected !== true) assert.equal(peer.calls.length, 0, c.name + ' ' + JSON.stringify(peer.calls));
      else assert.ok(!peer.calls.some((x) => x.method === 'POST'), c.name);
    }
  });

  it('[RRM5] the bound: a stream the grant does not read is refused; the defaults are the streams the grant reads, at read', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer({ bound: [{ streamId: 'notes', level: 'read' }, { streamId: 'vitals', level: 'contribute' }, { streamId: 'drop', level: 'create-only' }] });
    const id = await aliceId(mall);
    const outside = await run({ mall, peer, input: { id, permissions: [{ streamId: 'private', level: 'read' }] } });
    assert.equal(outside.id, 'cmc-reach-permissions-not-subset');
    const dropBox = await run({ mall, peer, input: { id, permissions: [{ streamId: 'drop', level: 'read' }] } });
    assert.equal(dropBox.id, 'cmc-reach-permissions-not-subset');
    assert.ok(!peer.calls.some((x) => x.method === 'POST'), 'nothing created');
    const def = await run({ mall, peer, input: { id } });
    assert.equal(def.ok, true, JSON.stringify(def));
    const create = peer.calls.find((x) => x.method === 'POST');
    assert.deepEqual(create.body.permissions.map((p) => p.streamId + ':' + p.level).sort(), ['notes:read', 'vitals:read']);
    assert.equal(create.body.type, 'shared');
    assert.deepEqual(create.body.clientData, { cmc: { role: 'reach-child', actor: ACTOR } });
  });

  it('[RRM6] reuse: the same principal, relationship and permissions get the live child back without a create, the mint token given back; another set is a second child', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer();
    const registry = fakeRegistry();
    const id = await aliceId(mall);
    const notes = [{ streamId: 'notes', level: 'read' }];
    const first = await run({ mall, peer, registry, input: { id, permissions: notes } });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.reused, false);
    const again = await run({ mall, peer, registry, input: { id, permissions: notes } });
    assert.equal(again.reused, true);
    assert.equal(again.access.id, first.access.id);
    assert.equal(peer.calls.filter((x) => x.method === 'POST').length, 1);
    assert.ok(registry.log.some((l) => l[0] === 'refund' && l[1] === 'mint'), JSON.stringify(registry.log));
    const other = await run({ mall, peer, registry, input: { id } });
    assert.notEqual(other.access.id, first.access.id);
    assert.ok(peer.children.has(first.access.id), 'the first child stays');
  });

  it('[RRM7] a child gone on the accepting core: the record is marked absent and a new child is minted', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer();
    const id = await aliceId(mall);
    const first = await run({ mall, peer, input: { id } });
    peer.children.clear();
    const second = await run({ mall, peer, input: { id } });
    assert.equal(second.ok, true);
    assert.equal(second.reused, false);
    assert.notEqual(second.access.id, first.access.id);
  });

  it('[RRM7B] a child the accepting core cannot be asked about, or whose delete fails, stays in the ledger and nothing is minted', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer();
    const registry = fakeRegistry();
    const id = await aliceId(mall);
    const first = await run({ mall, peer, registry, input: { id } });
    assert.equal(first.ok, true);
    const posts = () => peer.calls.filter((x) => x.method === 'POST').length;
    // the read fails (5xx): 503, the record kept live, no create
    peer.failing.childRead = true;
    const unreadable = await run({ mall, peer, registry, input: { id } });
    assert.equal(unreadable.status, 503);
    assert.equal(unreadable.id, 'cmc-reach-peer-unreachable');
    assert.equal(posts(), 1);
    assert.equal(reachRecords(mall)[0].content.state, 'live');
    assert.equal(reachRecords(mall)[0].content.childAccessId, first.access.id);
    // the child is stale (short of time) and its delete fails: 503, residual, no create
    peer.failing.childRead = false;
    peer.children.get(first.access.id).expires = Math.floor(Date.now() / 1000) + 10;
    peer.failing.childDelete = true;
    const undeletable = await run({ mall, peer, registry, input: { id } });
    assert.equal(undeletable.status, 503);
    assert.equal(posts(), 1);
    assert.equal(reachRecords(mall)[0].content.state, 'residual');
    assert.equal(reachRecords(mall)[0].content.childAccessId, first.access.id);
    // a later call deletes the residual child first, then mints
    peer.failing.childDelete = false;
    const healed = await run({ mall, peer, registry, input: { id } });
    assert.equal(healed.ok, true, JSON.stringify(healed));
    assert.equal(healed.reused, false);
    assert.ok(!peer.children.has(first.access.id), 'the residual child is deleted');
    assert.equal(reachRecords(mall)[0].content.childAccessId, healed.access.id);
    // every refusal gave its mint token back
    assert.equal(registry.log.filter((l) => l[0] === 'refund' && l[1] === 'mint').length, 2);
  });

  it('[RRM4] several relationships for one id: scope required; with it, the right one', async () => {
    const SCOPE2 = ':_cmc:apps:clinic:b';
    const mall = fakeMall({ accesses: [relationship(), relationship({ id: 'rel-2', scope: SCOPE2, endpoint: 'https://granttok2@alice.pryv.example.com/' })] });
    const peer = fakePeer();
    const id = await aliceId(mall);
    const ambiguous = await run({ mall, peer, input: { id } });
    assert.equal(ambiguous.status, 400);
    assert.equal(ambiguous.id, 'cmc-reach-scope-required');
    assert.equal(peer.calls.length, 0);
    const key = await ids.reachKeyOf({ mall }, USER);
    const chosen = await run({ mall, peer, input: { id, scope: ids.scopeIdOf(key, SCOPE2) } });
    assert.equal(chosen.ok, true, JSON.stringify(chosen));
    assert.equal(chosen.audit.relationshipAccessId, 'rel-2');
    assert.equal(chosen.audit.scopeStreamId, SCOPE2);
    assert.ok(peer.calls.length > 0 && peer.calls.every((c) => c.token === 'granttok2'), JSON.stringify(peer.calls.map((c) => c.token)));
  });

  it('[RRM8] record first: a record that cannot be written deletes the new child; a record taken by another worker answers the winner\'s child', async () => {
    const records = (mall) => [...mall._events.values()].filter((e) => e.type === 'cmc-internal/reach-cmc');
    // the write fails
    {
      const mall = fakeMall({ accesses: [relationship()] });
      const create = mall.events.create;
      mall.events.create = async (u, e) => {
        if (e.type === 'cmc-internal/reach-cmc') throw new Error('storage down');
        return create(u, e);
      };
      const peer = fakePeer();
      const registry = fakeRegistry();
      const r = await run({ mall, peer, registry, input: { id: await aliceId(mall) } });
      assert.equal(r.status, 503, JSON.stringify(r));
      assert.equal(r.id, 'cmc-reach-peer-unreachable');
      assert.equal(peer.children.size, 0, 'the new child is deleted');
      assert.ok(peer.calls.some((c) => c.method === 'DELETE'));
      assert.equal(records(mall).length, 0);
      assert.ok(registry.log.some((l) => l[0] === 'refund' && l[1] === 'mint'));
    }
    // another worker took the record first
    {
      const mall = fakeMall({ accesses: [relationship()] });
      const peer = fakePeer();
      const create = mall.events.create;
      mall.events.create = async (u, e) => {
        if (e.type === 'cmc-internal/reach-cmc') {
          const ours = peer.children.get(e.content.childAccessId);
          peer.children.set('winner', { ...ours, id: 'winner', token: 'wintok' });
          await create(u, { ...e, content: { ...e.content, childAccessId: 'winner' } });
          const err = new Error('exists'); err.id = 'item-already-exists'; throw err;
        }
        return create(u, e);
      };
      const r = await run({ mall, peer, input: { id: await aliceId(mall) } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.reused, true);
      assert.equal(r.access.id, 'winner');
      assert.equal(new URL(r.access.apiEndpoint).username, 'wintok');
      assert.deepEqual([...peer.children.keys()], ['winner'], 'our child is deleted');
    }
  });

  it('[RRM11] in-flight: a second call waits and reuses; past the wait 429', async () => {
    // waits, then reuses the first call's child
    {
      const mall = fakeMall({ accesses: [relationship()] });
      const peer = fakePeer({ createDelayMs: 30 });
      const id = await aliceId(mall);
      const settings = { ...SETTINGS, inFlightWaitMs: 2000 };
      const [a, b] = await Promise.all([run({ mall, peer, input: { id }, settings }), run({ mall, peer, input: { id }, settings })]);
      assert.equal(a.ok && b.ok, true, JSON.stringify([a, b]));
      assert.equal(a.access.id, b.access.id);
      assert.deepEqual([a.reused, b.reused].sort(), [false, true]);
      assert.equal(peer.calls.filter((c) => c.method === 'POST').length, 1);
    }
    // the first call outlives the wait: 429
    {
      const mall = fakeMall({ accesses: [relationship()] });
      const peer = fakePeer({ createDelayMs: 300 });
      const id = await aliceId(mall);
      const settings = { ...SETTINGS, inFlightWaitMs: 20 };
      const [a, b] = await Promise.all([run({ mall, peer, input: { id }, settings }), run({ mall, peer, input: { id }, settings })]);
      const refused = [a, b].find((r) => !r.ok);
      assert.ok(refused != null, JSON.stringify([a, b]));
      assert.equal(refused.status, 429);
      assert.equal(refused.id, 'cmc-reach-in-flight');
      assert.equal(refused.retryAfterSeconds, 1);
      assert.ok([a, b].some((r) => r.ok));
    }
  });

  it('[RAS9] sameCoreOnly: a counterparty of another core is unavailable; with the key off it mints, through the peer-host gate', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const id = await aliceId(mall);
    const peer = fakePeer();
    const other = await run({ mall, peer, input: { id }, settings: { ...SETTINGS, sameCoreOnly: true }, isLocalCounterparty: async () => false });
    assert.equal(other.id, 'cmc-reach-unavailable');
    assert.equal(peer.calls.length, 0);
    const blocked = await run({ mall, peer, input: { id }, peerPolicy: { hostAllowed: () => false, urlAllowed: () => false } });
    assert.equal(blocked.status, 503, JSON.stringify(blocked));
    assert.equal(blocked.id, 'cmc-reach-peer-unreachable');
    assert.equal(peer.calls.length, 0);
    const local = await run({ mall, peer, input: { id }, settings: { ...SETTINGS, sameCoreOnly: true }, isLocalCounterparty: async () => true });
    assert.equal(local.ok, true, JSON.stringify(local));
    const allowed = await run({ mall, peer, input: { id, permissions: [{ streamId: 'notes', level: 'read' }] } });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
  });

  it('[RRM9] the accepting core refuses: stamp refused or invalid is unavailable; another 4xx is peer-rejected with its id; 5xx is unreachable; the mint token is given back', async () => {
    const json = (status, body, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
    const cases = [
      [json(400, { error: { id: 'invalid-parameters-format', data: { id: 'cmc-reach-stamp-invalid' } } }), 400, 'cmc-reach-unavailable'],
      [json(403, { error: { id: 'forbidden', data: { id: 'cmc-reach-stamp-refused', reason: 'disabled' } } }), 400, 'cmc-reach-unavailable'],
      [json(409, { error: { id: 'item-already-exists' } }), 502, 'cmc-reach-peer-rejected'],
      [json(503, { error: { id: 'unavailable' } }, { 'retry-after': '12' }), 503, 'cmc-reach-peer-unreachable'],
    ];
    for (const [create, status, errId] of cases) {
      const mall = fakeMall({ accesses: [relationship()] });
      const registry = fakeRegistry();
      const r = await run({ mall, peer: fakePeer({ create }), registry, input: { id: await aliceId(mall) } });
      assert.equal(r.status, status, errId + ' ' + JSON.stringify(r));
      assert.equal(r.id, errId);
      if (errId === 'cmc-reach-peer-rejected') assert.deepEqual(r.data, { peerErrorId: 'item-already-exists', httpStatus: 409 });
      assert.ok(registry.log.some((l) => l[0] === 'refund' && l[1] === 'mint'), errId + ' ' + JSON.stringify(registry.log));
    }
  });

  it('[RCAP5] the accepting core at its cap (too-many): 429 cmc-reach-rate-limited, Retry-After 60, reason accepting-core-cap, the mint token given back; disabled and reach-off as before', async () => {
    const refusedAs = (reason) => () => new Response(JSON.stringify({ error: { id: 'forbidden', data: { id: 'cmc-reach-stamp-refused', reason } } }), { status: 403 });
    {
      const mall = fakeMall({ accesses: [relationship()] });
      const registry = fakeRegistry();
      const r = await run({ mall, peer: fakePeer({ create: refusedAs('too-many') }), registry, input: { id: await aliceId(mall) } });
      assert.equal(r.status, 429, JSON.stringify(r));
      assert.equal(r.id, 'cmc-reach-rate-limited');
      assert.equal(r.retryAfterSeconds, 60);
      assert.deepEqual(r.data, { reason: 'accepting-core-cap' });
      assert.ok(registry.log.some((l) => l[0] === 'refund' && l[1] === 'mint'), JSON.stringify(registry.log));
      assert.equal(mall._accessUpdates.length, 0, 'this side\'s copy is not turned off');
    }
    for (const reason of ['disabled', 'reach-off']) {
      const mall = fakeMall({ accesses: [relationship()] });
      const r = await run({ mall, peer: fakePeer({ create: refusedAs(reason) }), input: { id: await aliceId(mall) } });
      assert.equal(r.status, 400, reason);
      assert.equal(r.id, 'cmc-reach-unavailable', reason);
      assert.equal(mall._accessUpdates.length > 0, reason === 'reach-off', reason);
    }
  });

  it('[RRM10] a refusal as reach-off turns this side\'s copy off', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const create = () => new Response(JSON.stringify({ error: { id: 'forbidden', data: { id: 'cmc-reach-stamp-refused', reason: 'reach-off' } } }), { status: 403 });
    const r = await run({ mall, peer: fakePeer({ create }), input: { id: await aliceId(mall) } });
    assert.equal(r.id, 'cmc-reach-unavailable');
    assert.ok(mall._accessUpdates.length > 0, 'the relationship access is updated');
    assert.ok(JSON.stringify(mall._accessUpdates).includes('"reach":false'), JSON.stringify(mall._accessUpdates));
  });

  it('[RRM12] budgets are keyed by the account and the principal; a refused mint token stops before the bound is read', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer();
    const registry = fakeRegistry({ mintOk: false });
    const r = await run({ mall, peer, registry, input: { id: await aliceId(mall) }, authority: AUTHORITY({ principal: { key: 'grant:g-9' } }) });
    assert.equal(r.status, 429);
    assert.equal(r.id, 'cmc-reach-rate-limited');
    assert.deepEqual(registry.log.map((l) => l[2]), [USER + '/grant:g-9', USER + '/grant:g-9']);
    assert.equal(peer.calls.length, 0);
  });

  it('[RRM12B] two accounts calling with their personal token do not share a budget', async () => {
    const { createMemberMintRegistry } = require('../src/memberMintRegistry.ts');
    const registry = createMemberMintRegistry({
      limits: { mint: { burst: 5, perMinute: 1 }, ask: { burst: 2, perMinute: 1 } },
      maxInFlightPerMembership: 1,
      keyPrefixes: { mint: 'rrm12b-mint/', ask: 'rrm12b-ask/', chat: 'rrm12b-chat/' },
    });
    const personal = AUTHORITY({ principal: { kind: 'personal', key: 'personal' } });
    const input = { id: 'p' + 'a'.repeat(26) };
    const peer = fakePeer();
    // account A empties its ask bucket
    for (let i = 0; i < 2; i++) {
      const r = await run({ mall: fakeMall({ accesses: [] }), peer, registry, input, authority: personal, userId: 'u-a' });
      assert.equal(r.id, 'cmc-reach-unavailable', 'A ' + i);
    }
    const refused = await run({ mall: fakeMall({ accesses: [] }), peer, registry, input, authority: personal, userId: 'u-a' });
    assert.equal(refused.id, 'cmc-reach-rate-limited');
    // account B is not refused
    const other = await run({ mall: fakeMall({ accesses: [] }), peer, registry, input, authority: personal, userId: 'u-b' });
    assert.equal(other.id, 'cmc-reach-unavailable');
  });

  it('[RRX1] a child that expired while the application was idle: after the ledger pass, the next call mints a new child and the expired one is deleted', async () => {
    const clock = testClock();
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer({ now: clock.now });
    const id = await aliceId(mall);
    const first = await run({ mall, peer, input: { id }, now: clock.now });
    assert.equal(first.ok, true, JSON.stringify(first));
    // The application pauses past the child's expiry; the ledger pass runs.
    clock.t = first.access.expires + 30;
    const sweep = createReachSweep({ mall, fetch: peer.fetch, timeoutMs: 2000, now: clock.now });
    await sweep.runPass(USER);
    const second = await run({ mall, peer, input: { id }, now: clock.now });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.reused, false);
    assert.notEqual(second.access.id, first.access.id);
    assert.ok(!peer.children.has(first.access.id), 'the expired child is deleted');
    const third = await run({ mall, peer, input: { id }, now: clock.now });
    assert.equal(third.ok, true, JSON.stringify(third));
    assert.equal(third.reused, true);
    assert.equal(third.access.id, second.access.id);
  });

  /** A first mint, then its record settled `absent` while the child stays on the accepting core (what an earlier pass left). */
  async function mintThenSettleAbsent ({ clock, mall, peer, registry }) {
    const id = await aliceId(mall);
    const first = await run({ mall, peer, registry, input: { id }, now: clock.now });
    assert.equal(first.ok, true, JSON.stringify(first));
    const record = reachRecords(mall)[0];
    assert.ok(await ledger.setState({ mall }, USER, record.id, first.access.id, 'absent'));
    return { id, first, recordId: record.id };
  }

  it('[RRX2] a record already absent with its expired child in place: one call lists, deletes the expired namesake and creates once more', async () => {
    const clock = testClock();
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer({ now: clock.now });
    const registry = fakeRegistry();
    const { id, first } = await mintThenSettleAbsent({ clock, mall, peer, registry });
    clock.t = first.access.expires + 30;
    const mark = peer.calls.length;
    const r = await run({ mall, peer, registry, input: { id }, now: clock.now });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.reused, false);
    assert.notEqual(r.access.id, first.access.id);
    assert.ok(!peer.children.has(first.access.id), 'the expired namesake is deleted');
    const calls = callsSince(peer, mark);
    assert.equal(calls.filter((c) => c.method === 'GET' && c.path === 'accesses').length, 1, JSON.stringify(calls));
    assert.equal(calls.find((c) => c.method === 'GET' && c.path === 'accesses').query, '?includeExpired=true');
    assert.deepEqual(calls.filter((c) => c.method === 'DELETE').map((c) => c.path), ['accesses/' + first.access.id]);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 2);
    assert.equal(reachRecords(mall)[0].content.childAccessId, r.access.id);
    assert.equal(reachRecords(mall)[0].content.state, 'live');
  });

  it('[RRX3] a live namesake is never deleted: answered through its ledger record when one names it, else refused as before; a namesake that is not a reach child is never deleted', async () => {
    // Another worker recorded its child between this call's read and its create.
    {
      const clock = testClock();
      const mall = fakeMall({ accesses: [relationship()] });
      let race = null;
      const peer = fakePeer({ now: clock.now, beforeCreate: async () => { if (race != null) { const f = race; race = null; await f(); } } });
      const registry = fakeRegistry();
      const { id, first, recordId } = await mintThenSettleAbsent({ clock, mall, peer, registry });
      race = async () => { await ledger.setState({ mall }, USER, recordId, first.access.id, 'live'); };
      const mark = peer.calls.length;
      const r = await run({ mall, peer, registry, input: { id }, now: clock.now });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.reused, true);
      assert.equal(r.access.id, first.access.id);
      assert.ok(peer.children.has(first.access.id));
      assert.ok(!callsSince(peer, mark).some((c) => c.method === 'DELETE'));
      assert.ok(registry.log.filter((l) => l[0] === 'refund' && l[1] === 'mint').length >= 1, JSON.stringify(registry.log));
    }
    // No ledger record names it: 502 as before, nothing deleted.
    {
      const clock = testClock();
      const mall = fakeMall({ accesses: [relationship()] });
      const peer = fakePeer({ now: clock.now });
      const registry = fakeRegistry();
      const { id, first } = await mintThenSettleAbsent({ clock, mall, peer, registry });
      const mark = peer.calls.length;
      const r = await run({ mall, peer, registry, input: { id }, now: clock.now });
      assert.equal(r.status, 502, JSON.stringify(r));
      assert.equal(r.id, 'cmc-reach-peer-rejected');
      assert.deepEqual(r.data, { peerErrorId: 'item-already-exists', httpStatus: 409 });
      assert.ok(peer.children.has(first.access.id));
      assert.ok(!callsSince(peer, mark).some((c) => c.method === 'DELETE'));
    }
    // An expired namesake that is not a reach child: 502, nothing deleted.
    {
      const clock = testClock();
      const mall = fakeMall({ accesses: [relationship()] });
      const peer = fakePeer({ now: clock.now });
      const { id, first } = await mintThenSettleAbsent({ clock, mall, peer });
      peer.children.get(first.access.id).clientData = {};
      clock.t = first.access.expires + 30;
      const mark = peer.calls.length;
      const r = await run({ mall, peer, input: { id }, now: clock.now });
      assert.equal(r.status, 502, JSON.stringify(r));
      assert.equal(r.id, 'cmc-reach-peer-rejected');
      assert.ok(peer.children.has(first.access.id));
      assert.ok(!callsSince(peer, mark).some((c) => c.method === 'DELETE'));
    }
    // The list cannot be read: 502 as before, nothing deleted.
    {
      const clock = testClock();
      const mall = fakeMall({ accesses: [relationship()] });
      const peer = fakePeer({ now: clock.now });
      const { id, first } = await mintThenSettleAbsent({ clock, mall, peer });
      clock.t = first.access.expires + 30;
      peer.failing.list = true;
      const mark = peer.calls.length;
      const r = await run({ mall, peer, input: { id }, now: clock.now });
      assert.equal(r.status, 502, JSON.stringify(r));
      assert.equal(r.id, 'cmc-reach-peer-rejected');
      assert.ok(!callsSince(peer, mark).some((c) => c.method === 'DELETE'));
    }
  });

  it('[RRX4] the delete of the expired namesake fails: 503, the mint token given back, nothing created', async () => {
    const clock = testClock();
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer({ now: clock.now });
    const registry = fakeRegistry();
    const { id, first } = await mintThenSettleAbsent({ clock, mall, peer, registry });
    clock.t = first.access.expires + 30;
    peer.failing.childDelete = true;
    const mark = peer.calls.length;
    const refundsBefore = registry.log.filter((l) => l[0] === 'refund' && l[1] === 'mint').length;
    const r = await run({ mall, peer, registry, input: { id }, now: clock.now });
    assert.equal(r.status, 503, JSON.stringify(r));
    assert.equal(r.id, 'cmc-reach-peer-unreachable');
    assert.equal(callsSince(peer, mark).filter((c) => c.method === 'POST').length, 1, 'the refused create only');
    assert.deepEqual([...peer.children.keys()], [first.access.id]);
    assert.equal(registry.log.filter((l) => l[0] === 'refund' && l[1] === 'mint').length, refundsBefore + 1);
  });

  // The accepting core restates, below a carve-out of the grant, an entry
  // that matches the level asked (what `inheritCarveOuts` stores).
  const withRestated = (asked) => [...asked, { streamId: 'notes-private', level: 'none' }, { streamId: 'notes-private-shared', level: 'read' }];
  const NOTES = [{ streamId: 'notes', level: 'read' }];
  const writes = (peer, mark) => callsSince(peer, mark).filter((c) => c.method === 'POST' || c.method === 'DELETE').map((c) => c.method);

  it('[RRU1] a child stored with entries the call did not ask (a carve-out and a restated entry) is reused: no delete, no create, the same token, the mint token given back', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer({ storePermissions: withRestated });
    const registry = fakeRegistry();
    const id = await aliceId(mall);
    const first = await run({ mall, peer, registry, input: { id, permissions: NOTES } });
    assert.equal(first.ok, true, JSON.stringify(first));
    const mark = peer.calls.length;
    const again = await run({ mall, peer, registry, input: { id, permissions: NOTES } });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.reused, true);
    assert.equal(again.access.id, first.access.id);
    assert.equal(again.access.apiEndpoint, first.access.apiEndpoint);
    assert.deepEqual(writes(peer, mark), []);
    assert.equal(registry.log.filter((l) => l[0] === 'refund' && l[1] === 'mint').length, 1);
  });

  it('[RRU2] the owner narrowed or widened the child since: stale, deleted, minted once more; the call after that reuses', async () => {
    for (const change of [(p) => p.filter((x) => x.streamId !== 'notes-private-shared'), (p) => [...p, { streamId: 'vitals', level: 'read' }]]) {
      const mall = fakeMall({ accesses: [relationship()] });
      const peer = fakePeer({ storePermissions: withRestated });
      const id = await aliceId(mall);
      const first = await run({ mall, peer, input: { id, permissions: NOTES } });
      const stored = peer.children.get(first.access.id);
      stored.permissions = change(stored.permissions);
      let mark = peer.calls.length;
      const second = await run({ mall, peer, input: { id, permissions: NOTES } });
      assert.equal(second.reused, false);
      assert.notEqual(second.access.id, first.access.id);
      assert.deepEqual(writes(peer, mark), ['DELETE', 'POST']);
      mark = peer.calls.length;
      const third = await run({ mall, peer, input: { id, permissions: NOTES } });
      assert.equal(third.reused, true);
      assert.equal(third.access.id, second.access.id);
      assert.deepEqual(writes(peer, mark), []);
    }
  });

  it('[RRU3] the grant\'s bound changed since the mint: one re-mint, then reuse; a record without the two digests follows the earlier rule once, then carries them', async () => {
    {
      const bound = [{ streamId: 'notes', level: 'read' }, { streamId: 'vitals', level: 'contribute' }];
      const mall = fakeMall({ accesses: [relationship()] });
      const peer = fakePeer({ bound, storePermissions: withRestated });
      const id = await aliceId(mall);
      const first = await run({ mall, peer, input: { id, permissions: NOTES } });
      bound.push({ streamId: 'notes-private', level: 'none' });
      const second = await run({ mall, peer, input: { id, permissions: NOTES } });
      assert.equal(second.reused, false);
      assert.notEqual(second.access.id, first.access.id);
      const third = await run({ mall, peer, input: { id, permissions: NOTES } });
      assert.equal(third.reused, true);
      assert.equal(third.access.id, second.access.id);
    }
    {
      const mall = fakeMall({ accesses: [relationship()] });
      const peer = fakePeer({ storePermissions: withRestated });
      const id = await aliceId(mall);
      const first = await run({ mall, peer, input: { id, permissions: NOTES } });
      const record = reachRecords(mall)[0];
      delete record.content.storedDigest;
      delete record.content.boundDigest;
      const second = await run({ mall, peer, input: { id, permissions: NOTES } });
      assert.equal(second.reused, false, 'the earlier rule: the restated entry was not asked');
      assert.notEqual(second.access.id, first.access.id);
      assert.equal(typeof reachRecords(mall)[0].content.storedDigest, 'string');
      const third = await run({ mall, peer, input: { id, permissions: NOTES } });
      assert.equal(third.reused, true);
    }
  });

  it('[RRM13] no token and no endpoint in the ledger record nor in the audit record', async () => {
    const mall = fakeMall({ accesses: [relationship()] });
    const peer = fakePeer();
    const r = await run({ mall, peer, input: { id: await aliceId(mall) } });
    assert.equal(r.ok, true);
    const token = new URL(r.access.apiEndpoint).username;
    const records = [...mall._events.values()].filter((e) => e.type === 'cmc-internal/reach-cmc');
    assert.equal(records.length, 1);
    for (const text of [JSON.stringify(records), JSON.stringify(r.audit)]) {
      assert.ok(!text.includes(token), text);
      assert.ok(!text.includes('granttok'), text);
      assert.ok(!text.includes('alice'), text);
    }
  });
});
