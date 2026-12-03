/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Pending delegation invites: they expire, expired ones are deleted at the
 * next write of the account that holds them, and the pending invites an
 * account receives or sends are bounded. The fake mall holds both accounts
 * and applies the query as the stores do (content conditions, time order,
 * skip, limit).
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const attach = require('../src/attach.ts');
const store = require('../src/store.ts');
const { fakeUpdateWithMerge } = require('./_fake-mall.cjs');

const USER_B = 'user-b-id';
const USER_A = 'user-a-id';
const NAME_B = 'bob';
const NAME_A = 'alice';
const HOST = 'core.example.com';
const HOST_SLUG = 'core-example-com';
const DAY = 86400;
const T0 = 1_700_000_000;

function makeMall () {
  const events = new Map();
  const accesses = new Map();
  let aid = 0;
  const nameFor = (userId) => (userId === USER_B ? NAME_B : userId === USER_A ? NAME_A : userId);
  const userEvents = (u) => { if (!events.has(u)) events.set(u, []); return events.get(u); };
  const userAccesses = (u) => { if (!accesses.has(u)) accesses.set(u, []); return accesses.get(u); };
  function matches (e, params) {
    if (Array.isArray(params.streams)) {
      const wanted = params.streams.flatMap((q) => (typeof q === 'string' ? [q] : (q?.any || [])));
      if (!(e.streamIds || []).some((s) => wanted.includes(s))) return false;
    }
    if (Array.isArray(params.types) && !params.types.includes(e.type)) return false;
    for (const cond of params.content || []) {
      let v = e.content;
      for (const p of cond.path) v = v?.[p];
      if (cond.op !== 'eq' || v !== cond.value) return false;
    }
    return true;
  }
  return {
    _events: events,
    _accesses: accesses,
    streams: { async create () { return {}; } },
    events: {
      async create (userId, params) {
        const ev = { id: params.id, streamIds: params.streamIds, type: params.type, time: params.time, content: params.content };
        userEvents(userId).push(ev);
        return ev;
      },
      async get (userId, params = {}) {
        const dir = params.sortAscending ? 1 : -1;
        const list = userEvents(userId).filter((e) => matches(e, params))
          .sort((a, b) => dir * ((a.time - b.time) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
        const skip = params.skip ?? 0;
        return list.slice(skip, params.limit != null ? skip + params.limit : undefined);
      },
      async getOne (userId, id) { return userEvents(userId).find((e) => e.id === id) ?? null; },
      async update (userId, params) {
        const list = userEvents(userId);
        const idx = list.findIndex((e) => e.id === params.id);
        if (idx >= 0) list[idx] = { ...list[idx], ...params };
        return list[idx];
      },
      async updateWithMerge (userId, eventId, merge, transaction, o) { return fakeUpdateWithMerge(this, userId, eventId, merge, transaction, o); },
      async delete (userId, params) {
        const list = userEvents(userId);
        const idx = list.findIndex((e) => e.id === params.id);
        if (idx >= 0) list.splice(idx, 1);
        return {};
      },
    },
    accesses: {
      async create (userId, params) {
        const token = 'tok' + (++aid);
        const access = {
          id: 'acc' + aid,
          token,
          apiEndpoint: 'https://' + token + '@' + HOST + '/' + nameFor(userId) + '/',
          type: params.type,
          name: params.name,
          clientData: params.clientData || null,
          expires: params.expires ?? null,
        };
        userAccesses(userId).push(access);
        return access;
      },
      async get (userId) { return userAccesses(userId).slice(); },
      async delete (userId, params) {
        const list = userAccesses(userId);
        const idx = list.findIndex((a) => a.id === params.id);
        if (idx >= 0) list.splice(idx, 1);
        return {};
      },
    },
  };
}

/** A mutable clock (unix seconds). */
function clock (start = T0) {
  let t = start;
  const now = () => t;
  now.set = (v) => { t = v; };
  return now;
}

let seq = 0;
const idGen = () => 'rel' + String(++seq).padStart(5, '0');
const usernameMap = { [NAME_B]: USER_B, [NAME_A]: USER_A };

function resolveTarget (map) {
  return async (username) => {
    const userId = map[username.toLowerCase()];
    return { found: userId != null, isSelf: true, userId, hostSlug: HOST_SLUG, host: HOST };
  };
}

function systemInviteDeps (mall, now, map = usernameMap, extra = {}) {
  return { mall, now, resolveLocalUserId: async (u) => map[u.toLowerCase()] ?? null, ...extra };
}

function requestDeps (mall, now, opts = {}) {
  const map = opts.map ?? usernameMap;
  return {
    mall,
    now,
    idGen,
    self: { username: NAME_B, host: HOST, hostSlug: HOST_SLUG },
    inviteTtlSeconds: opts.ttl ?? 30 * DAY,
    resolveTarget: resolveTarget(map),
    deliverInvite: opts.deliverInvite ?? (async (_target, payload) => {
      try {
        const res = await attach.handleSystemInvite(systemInviteDeps(mall, now, map, opts.systemExtra), payload);
        return { ok: true, status: 200, body: res };
      } catch (err) {
        if (err?.httpStatus != null) return { ok: false, status: err.httpStatus, body: { id: err.id } };
        throw err;
      }
    }),
    ...(opts.extra || {}),
  };
}

function acceptDeps (mall, now) {
  return {
    mall,
    now,
    idGen,
    self: { username: NAME_A, host: HOST, hostSlug: HOST_SLUG },
    callControlledSide: async (_endpoint, action, body) => {
      const deps = { mall, now };
      if (action === 'accept-response') return { ok: true, status: 200, body: await attach.handleAcceptResponse(deps, { bUserId: USER_B, ...body }) };
      if (action === 'accept-complete') return { ok: true, status: 200, body: await attach.handleAcceptComplete(deps, { bUserId: USER_B, ...body }) };
      return { ok: true, status: 200, body: await attach.handleRefuseResponse(deps, { bUserId: USER_B, ...body }) };
    },
  };
}

/** A mirror as an earlier release wrote it: no `expiresAt`, written at `time`. */
function pushLegacyMirror (mall, userId, n, time, extra = {}) {
  const list = mall._events.get(userId) ?? [];
  mall._events.set(userId, list);
  list.push({
    id: 'legacy' + String(n).padStart(5, '0'),
    streamIds: [C.controlledStreamId()],
    type: C.ET_MIRROR,
    time,
    content: { relId: 'legacy-rel-' + n, controlled: { username: 'legacy-' + n, hostSlug: HOST_SLUG }, status: C.STATUS.INVITE, requestedAt: time, ...extra },
  });
}

const mirrorsOf = (mall, userId) => (mall._events.get(userId) ?? []).filter((e) => e.type === C.ET_MIRROR);
const anchorsOf = (mall, userId) => (mall._events.get(userId) ?? []).filter((e) => e.type === C.ET_ANCHOR);
const markers = (mall, userId, kind) => (mall._accesses.get(userId) ?? []).filter((a) => a.clientData?.delegation?.kind === kind);

describe('[DEXP] pending delegation invites expire', function () {
  beforeEach(function () { seq = 0; });

  it('[DEXP1] the mirror stores the invite\'s expiry, at most 30 days ahead; none given means 30 days', async function () {
    const mall = makeMall();
    const now = clock();
    const deps = systemInviteDeps(mall, now);
    const base = { action: 'create', controlled: { username: 'carol', hostSlug: HOST_SLUG }, delegateUsername: NAME_A };
    await attach.handleSystemInvite(deps, { ...base, relId: 'r1', expiresAt: T0 + 3600 });
    await attach.handleSystemInvite(deps, { ...base, relId: 'r2', controlled: { username: 'dave', hostSlug: HOST_SLUG }, expiresAt: T0 + 90 * DAY });
    await attach.handleSystemInvite(deps, { ...base, relId: 'r3', controlled: { username: 'erin', hostSlug: HOST_SLUG } });
    const byRel = Object.fromEntries(mirrorsOf(mall, USER_A).map((m) => [m.content.relId, m.content.expiresAt]));
    assert.deepEqual(byRel, { r1: T0 + 3600, r2: T0 + 30 * DAY, r3: T0 + 30 * DAY });
  });

  it('[DEXP2] an invite written by an earlier release expires 30 days after it was made: not listed, accept answers 410 and removes it', async function () {
    const mall = makeMall();
    const now = clock(T0 + 31 * DAY);
    pushLegacyMirror(mall, USER_A, 1, T0, { capabilityUrl: undefined });
    await store.mintMarkerAccess(mall, USER_A, { name: 'n', clientDataDelegation: { kind: C.CLIENTDATA_KIND.NOTIFY, relId: 'legacy-rel-1' } });
    assert.deepEqual((await attach.listControlled(mall, USER_A, now())).controlled, []);
    await assert.rejects(attach.acceptAttach(acceptDeps(mall, now), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: 'legacy-1' }),
      (e) => e.id === 'delegation-invite-expired' && e.httpStatus === 410);
    assert.equal(mirrorsOf(mall, USER_A).length, 0, 'the expired invite is removed');
    assert.equal(markers(mall, USER_A, C.CLIENTDATA_KIND.NOTIFY).length, 0, 'with its notify access');
  });

  it('[DEXP3] the next invite received deletes expired ones (oldest first, at most 200) and their notify accesses', async function () {
    const mall = makeMall();
    const now = clock(T0 + 40 * DAY);
    for (let i = 0; i < 250; i++) pushLegacyMirror(mall, USER_A, i, T0 + i);
    await store.mintMarkerAccess(mall, USER_A, { name: 'n0', clientDataDelegation: { kind: C.CLIENTDATA_KIND.NOTIFY, relId: 'legacy-rel-0' } });
    await store.mintMarkerAccess(mall, USER_A, { name: 'n249', clientDataDelegation: { kind: C.CLIENTDATA_KIND.NOTIFY, relId: 'legacy-rel-249' } });
    await attach.handleSystemInvite(systemInviteDeps(mall, now), {
      action: 'create', relId: 'fresh', controlled: { username: 'carol', hostSlug: HOST_SLUG }, delegateUsername: NAME_A, expiresAt: now() + DAY,
    });
    const left = mirrorsOf(mall, USER_A).map((m) => m.content.relId);
    assert.equal(left.length, 51, '200 expired deleted, 50 left, the new one written');
    assert.ok(left.includes('fresh'));
    assert.ok(!left.includes('legacy-rel-0') && left.includes('legacy-rel-249'), 'the oldest go first');
    assert.deepEqual(markers(mall, USER_A, C.CLIENTDATA_KIND.NOTIFY).map((a) => a.clientData.delegation.relId), ['legacy-rel-249']);
  });

  it('[DEXP4] a new request deletes the sender\'s expired invite and capability, so the same delegate can be asked again', async function () {
    const mall = makeMall();
    const now = clock();
    const first = await attach.requestAttach(requestDeps(mall, now, { ttl: 3600 }), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await assert.rejects(attach.requestAttach(requestDeps(mall, now, { ttl: 3600 }), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A }),
      (e) => e.id === 'delegation-already-exists', 'pending: still a duplicate');
    now.set(T0 + 3601);
    const second = await attach.requestAttach(requestDeps(mall, now, { ttl: 3600 }), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.notEqual(second.relId, first.relId);
    assert.deepEqual(anchorsOf(mall, USER_B).map((a) => a.content.relId), [second.relId], 'the expired anchor is gone');
    assert.deepEqual(markers(mall, USER_B, C.CLIENTDATA_KIND.INVITE_CAPABILITY).map((a) => a.clientData.delegation.relId), [second.relId], 'its capability too');
    // The delegate holds both invites until its next write; accept takes the live one.
    const accepted = await attach.acceptAttach(acceptDeps(mall, now), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    assert.equal(accepted.relId, second.relId);
  });

  it('[DEXP5] an expired invite sent for an account transfer is kept: the transfer flow withdraws it itself', async function () {
    const mall = makeMall();
    const now = clock();
    const map = { ...usernameMap, carol: 'user-c-id' };
    const transfer = await attach.requestAttach(requestDeps(mall, now, { ttl: 3600, map }),
      { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A, purpose: C.PURPOSE_ACCOUNT_TRANSFER });
    now.set(T0 + 2 * 3600);
    await attach.requestAttach(requestDeps(mall, now, { ttl: 3600, map }), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: 'carol' });
    const relIds = anchorsOf(mall, USER_B).map((a) => a.content.relId);
    assert.ok(relIds.includes(transfer.relId), 'the transfer invite is kept');
    assert.equal(markers(mall, USER_B, C.CLIENTDATA_KIND.INVITE_CAPABILITY).length, 2);
    // Listed for the owner, though expired.
    assert.ok((await attach.listDelegates(mall, USER_B, now())).delegates.some((d) => d.relId === transfer.relId));
  });

  it('[DEXP8] a request written by an earlier release (no expiry of its own) expires with its capability, else 30 days after it', async function () {
    const mall = makeMall();
    const now = T0 + 40 * DAY;
    const list = [];
    mall._events.set(USER_B, list);
    const anchor = (rel, requestedAt) => {
      list.push({ id: 'a-' + rel, streamIds: [C.delegatesStreamId()], type: C.ET_ANCHOR, time: requestedAt, content: { relId: rel, delegate: { username: 'd-' + rel, hostSlug: HOST_SLUG }, status: C.STATUS.INVITE, requestedAt } });
    };
    const capability = (rel, expires) => store.mintMarkerAccess(mall, USER_B, { name: 'cap-' + rel, clientDataDelegation: { kind: C.CLIENTDATA_KIND.INVITE_CAPABILITY, relId: rel }, expires });
    anchor('cap-expired', now - DAY); await capability('cap-expired', now - 1);
    anchor('cap-live-old', now - 35 * DAY); await capability('cap-live-old', now + DAY);
    anchor('no-cap-recent', now - DAY);
    anchor('no-cap-old', now - 31 * DAY);
    anchor('cap-no-expiry-old', now - 31 * DAY); await capability('cap-no-expiry-old', null);
    anchor('cap-undeletable', now - DAY); const kept = await capability('cap-undeletable', now - 1);
    const realDelete = mall.accesses.delete;
    mall.accesses.delete = async (userId, params) => {
      if (params.id === kept.id) throw new Error('injected delete failure');
      return realDelete(userId, params);
    };
    const rows = await store.listAnchorsStored(mall, USER_B, { status: C.STATUS.INVITE, sortAscending: true });
    const deleted = await store.sweepExpiredInvites('anchor', mall, USER_B, rows, now);
    assert.deepEqual([...deleted].sort(), ['a-cap-expired', 'a-cap-no-expiry-old', 'a-no-cap-old']);
    assert.deepEqual(anchorsOf(mall, USER_B).map((a) => a.content.relId).sort(), ['cap-live-old', 'cap-undeletable', 'no-cap-recent'],
      'a live capability keeps an old request; a recent one without capability stays; an undeletable capability keeps its request');
    assert.deepEqual(markers(mall, USER_B, C.CLIENTDATA_KIND.INVITE_CAPABILITY).map((a) => a.clientData.delegation.relId).sort(), ['cap-live-old', 'cap-undeletable']);
  });

  it('[DEXP6] an expired invite can still be refused', async function () {
    const mall = makeMall();
    const now = clock();
    await attach.requestAttach(requestDeps(mall, now, { ttl: 3600 }), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    now.set(T0 + 2 * 3600);
    await attach.refuseAttach(acceptDeps(mall, now), { aUserId: USER_A, controlledUsername: NAME_B });
    assert.equal(mirrorsOf(mall, USER_A).length, 0);
    assert.equal(anchorsOf(mall, USER_B).length, 0, 'the sender\'s side is told');
  });
});

describe('[DCAP] pending delegation invites are bounded', function () {
  const CAP = 3;
  const recipients = { ...usernameMap };
  for (let i = 0; i < 10; i++) recipients['sender-' + i] = 'user-s' + i;

  beforeEach(function () { seq = 0; });

  /** `count` accounts invite alice (each one invite, as the one-per-name rule allows). */
  async function inviteAlice (mall, now, from, count, opts = {}) {
    const out = [];
    for (let i = from; i < from + count; i++) {
      out.push(await attach.requestAttach(requestDeps(mall, now, { map: recipients, systemExtra: { maxPendingInvitesReceived: CAP }, ...opts }),
        { bUserId: 'user-s' + i, bUsername: 'sender-' + i, delegateUsername: NAME_A, ...(opts.purpose ? { purpose: opts.purpose } : {}) }));
    }
    return out;
  }

  it('[DCAP1] past the cap, the invite is refused 429 and nothing is left on either account', async function () {
    const mall = makeMall();
    const now = clock();
    await inviteAlice(mall, now, 0, CAP);
    await assert.rejects(inviteAlice(mall, now, CAP, 1), (e) => {
      assert.deepEqual([e.id, e.httpStatus, e.data], ['delegation-too-many-pending-invites', 429, { side: 'received' }]);
      return true;
    });
    assert.equal(anchorsOf(mall, 'user-s' + CAP).length, 0, 'no anchor on the sender');
    assert.equal(markers(mall, 'user-s' + CAP, C.CLIENTDATA_KIND.INVITE_CAPABILITY).length, 0, 'no capability on the sender');
    assert.equal(mirrorsOf(mall, USER_A).length, CAP, 'no mirror on the recipient');
  });

  it('[DCAP2] once an invite is refused, a new one passes', async function () {
    const mall = makeMall();
    const now = clock();
    await inviteAlice(mall, now, 0, CAP);
    await attach.refuseAttach(acceptDeps(mall, now), { aUserId: USER_A, controlledUsername: 'sender-0' });
    await inviteAlice(mall, now, CAP, 1);
    assert.equal(mirrorsOf(mall, USER_A).length, CAP);
  });

  it('[DCAP3] a replay of a recorded invite answers ok at the cap', async function () {
    const mall = makeMall();
    const now = clock();
    await inviteAlice(mall, now, 0, CAP);
    const recorded = mirrorsOf(mall, USER_A)[0].content;
    const res = await attach.handleSystemInvite(systemInviteDeps(mall, now, recipients, { maxPendingInvitesReceived: CAP }), {
      action: 'create', relId: recorded.relId, controlled: recorded.controlled, delegateUsername: NAME_A, expiresAt: now() + DAY,
    });
    assert.deepEqual(res, { ok: true });
  });

  it('[DCAP4] a refusal by the delegate core without the cap id stays a 503 delivery failure', async function () {
    const mall = makeMall();
    const now = clock();
    const deps = requestDeps(mall, now, { deliverInvite: async () => ({ ok: false, status: 429, body: { id: 'too-many-requests' } }) });
    await assert.rejects(attach.requestAttach(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A }),
      (e) => e.id === 'delegation-delivery-failed' && e.httpStatus === 503 && e.data.peerStatus === 429);
  });

  it('[DCAP5] the answer of another core (`{ error: { id } }`) maps too', async function () {
    const mall = makeMall();
    const now = clock();
    const deps = requestDeps(mall, now, {
      deliverInvite: async () => ({ ok: false, status: 429, body: { error: { id: 'delegation-too-many-pending-invites', message: 'x' } } }),
    });
    await assert.rejects(attach.requestAttach(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A }),
      (e) => e.id === 'delegation-too-many-pending-invites' && e.httpStatus === 429 && e.data.side === 'received');
    assert.equal(anchorsOf(mall, USER_B).length, 0, 'rolled back');
  });

  it('[DCAP6] an invite sent for an account transfer passes at the cap', async function () {
    const mall = makeMall();
    const now = clock();
    await inviteAlice(mall, now, 0, CAP);
    await inviteAlice(mall, now, CAP, 1, { purpose: C.PURPOSE_ACCOUNT_TRANSFER });
    assert.equal(mirrorsOf(mall, USER_A).length, CAP + 1);
  });

  it('[DCAP7] expired invites do not count', async function () {
    const mall = makeMall();
    const now = clock();
    await inviteAlice(mall, now, 0, CAP, { ttl: 3600 });
    now.set(T0 + 7200);
    await inviteAlice(mall, now, CAP, 1);
    assert.equal(mirrorsOf(mall, USER_A).length, 1, 'the expired ones were deleted by the new invite');
  });

  it('[DCAP14] a full read of pending invites refuses, whatever the cap', async function () {
    const mall = makeMall();
    const now = clock();
    for (let i = 0; i < C.READ_PAGE; i++) pushLegacyMirror(mall, USER_A, i, now() - 10);
    await assert.rejects(attach.handleSystemInvite(systemInviteDeps(mall, now, recipients, { maxPendingInvitesReceived: 500 }), {
      action: 'create', relId: 'one-more', controlled: { username: 'carol', hostSlug: HOST_SLUG }, delegateUsername: NAME_A, expiresAt: now() + DAY,
    }), (e) => e.id === 'delegation-too-many-pending-invites' && e.httpStatus === 429);
  });
});

describe('[DCAP] pending delegation requests an account sends are bounded', function () {
  const CAP = 3;
  const delegates = { [NAME_B]: USER_B };
  for (let i = 0; i < 10; i++) delegates['delegate-' + i] = 'user-d' + i;

  beforeEach(function () { seq = 0; });

  async function ask (mall, now, i, opts = {}) {
    let delivered = 0;
    const deps = requestDeps(mall, now, { map: delegates, extra: { maxPendingInvitesSent: CAP }, ...opts });
    const deliver = deps.deliverInvite;
    deps.deliverInvite = async (target, payload) => { delivered++; return await deliver(target, payload); };
    const res = await attach.requestAttach(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: 'delegate-' + i, ...(opts.purpose ? { purpose: opts.purpose } : {}) });
    return { res, delivered };
  }

  it('[DCAP10] past the cap, the request is refused before anything is written or delivered', async function () {
    const mall = makeMall();
    const now = clock();
    for (let i = 0; i < CAP; i++) await ask(mall, now, i);
    let delivered = 0;
    const deps = requestDeps(mall, now, { map: delegates, extra: { maxPendingInvitesSent: CAP }, deliverInvite: async () => { delivered++; return { ok: true, status: 200, body: {} }; } });
    await assert.rejects(attach.requestAttach(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: 'delegate-' + CAP }), (e) => {
      assert.deepEqual([e.id, e.httpStatus, e.data], ['delegation-too-many-pending-invites', 429, { side: 'sent', limit: CAP }]);
      return true;
    });
    assert.equal(delivered, 0);
    assert.equal(anchorsOf(mall, USER_B).length, CAP);
    assert.equal(markers(mall, USER_B, C.CLIENTDATA_KIND.INVITE_CAPABILITY).length, CAP);
  });

  it('[DCAP11] cancelling a request frees a slot', async function () {
    const mall = makeMall();
    const now = clock();
    for (let i = 0; i < CAP; i++) await ask(mall, now, i);
    await attach.cancelInvite({ mall, now, self: { username: NAME_B, host: HOST, hostSlug: HOST_SLUG }, resolveTarget: resolveTarget(delegates), deliverInvite: async () => ({ ok: true, status: 200, body: {} }) },
      { bUserId: USER_B, bUsername: NAME_B, delegateUsername: 'delegate-0' });
    const { res } = await ask(mall, now, CAP);
    assert.equal(res.status, C.STATUS.INVITE);
  });

  it('[DCAP12] a request sent for an account transfer passes at the cap and is not counted', async function () {
    const mall = makeMall();
    const now = clock();
    await ask(mall, now, 0, { purpose: C.PURPOSE_ACCOUNT_TRANSFER });
    for (let i = 1; i <= CAP; i++) await ask(mall, now, i);
    await assert.rejects(ask(mall, now, CAP + 1), (e) => e.id === 'delegation-too-many-pending-invites');
    const { res } = await ask(mall, now, CAP + 2, { purpose: C.PURPOSE_ACCOUNT_TRANSFER });
    assert.equal(res.status, C.STATUS.INVITE);
  });
});
