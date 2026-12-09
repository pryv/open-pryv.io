/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Attach-handshake orchestration tests.
 *
 * The orchestration is pure: it reaches storage through an injected mall and
 * reaches the peer core through injected delivery functions. These tests wire a
 * single in-memory fake mall holding BOTH accounts (B and A) keyed by userId,
 * and inject delivery functions that dispatch straight to the plugin's own
 * controlled-side / system handlers against that same store — simulating the
 * two cores of a same-platform cross-core handshake without any HTTP.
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

let seq = 0;
function nowSeconds () { return 1_700_000_000; }
function idGen () { return 'rel' + (++seq); }

// ---- fake mall (streams + events + accesses), shared by both accounts -------

function makeFakeMall () {
  const events = new Map(); // userId -> [event]
  const accesses = new Map(); // userId -> [access]
  let eid = 0;
  let aid = 0;
  const nameFor = (userId) => (userId === USER_B ? NAME_B : NAME_A);

  function userEvents (userId) { if (!events.has(userId)) events.set(userId, []); return events.get(userId); }
  function userAccesses (userId) { if (!accesses.has(userId)) accesses.set(userId, []); return accesses.get(userId); }

  return {
    _events: events,
    _accesses: accesses,
    streams: {
      async create () { return {}; },       // parents are no-ops in the fake
      async delete () { return {}; },
    },
    events: {
      async create (userId, params) {
        const ev = { id: params.id ?? 'ev' + (++eid), streamIds: params.streamIds, type: params.type, time: params.time, content: params.content };
        userEvents(userId).push(ev);
        return ev;
      },
      async get (userId, params = {}) {
        let list = userEvents(userId).slice();
        if (Array.isArray(params.streams)) {
          // Accept both the normalized mall shape [{ any: [id] }] and a bare id list.
          const wanted = params.streams.flatMap((q) => (typeof q === 'string' ? [q] : (q?.any || [])));
          list = list.filter((e) => (e.streamIds || []).some((s) => wanted.includes(s)));
        }
        if (Array.isArray(params.types)) list = list.filter((e) => params.types.includes(e.type));
        return list;
      },
      async update (userId, params) {
        const list = userEvents(userId);
        const idx = list.findIndex((e) => e.id === params.id);
        if (idx >= 0) list[idx] = { ...list[idx], ...params, content: params.content ?? list[idx].content };
        return list[idx];
      },
      async updateWithMerge (userId, eventId, merge, transaction, opts) { return fakeUpdateWithMerge(this, userId, eventId, merge, transaction, opts); },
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
          permissions: params.permissions || [],
          clientData: params.clientData || null,
          expires: params.expires ?? null,
        };
        userAccesses(userId).push(access);
        return access;
      },
      async get (userId) { return userAccesses(userId).slice(); },
      async update (userId, params) {
        const list = userAccesses(userId);
        const idx = list.findIndex((a) => a.id === params.id);
        if (idx >= 0) list[idx] = { ...list[idx], ...(params.update || {}) };
        return list[idx];
      },
      async delete (userId, params) {
        const list = userAccesses(userId);
        const idx = list.findIndex((a) => a.id === params.id);
        if (idx >= 0) list.splice(idx, 1);
        return {};
      },
    },
  };
}

// ---- injected delivery wiring (simulates the two cores) ---------------------

function resolveTargetFor (usernameToUserId) {
  return async function resolveTarget (username) {
    const userId = usernameToUserId[username.toLowerCase()];
    return { found: userId != null, isSelf: true, userId, hostSlug: HOST_SLUG, host: HOST };
  };
}

function makeDeliverInvite (mall, usernameToUserId, opts = {}) {
  return async function deliverInvite (_target, payload) {
    if (opts.fail) return { ok: false, status: 503, body: null };
    const res = await attach.handleSystemInvite(
      { mall, now: nowSeconds, resolveLocalUserId: async (u) => usernameToUserId[u.toLowerCase()] ?? null },
      payload);
    return { ok: true, status: 200, body: res };
  };
}

function makeCallControlledSide (mall, controlledUserId) {
  return async function callControlledSide (_endpoint, action, body) {
    const deps = { mall, now: nowSeconds };
    if (action === 'accept-response') {
      const res = await attach.handleAcceptResponse(deps, { bUserId: controlledUserId, ...body });
      return { ok: true, status: 200, body: res };
    }
    if (action === 'accept-complete') {
      const res = await attach.handleAcceptComplete(deps, { bUserId: controlledUserId, ...body });
      return { ok: true, status: 200, body: res };
    }
    const res = await attach.handleRefuseResponse(deps, { bUserId: controlledUserId, ...body });
    return { ok: true, status: 200, body: res };
  };
}

const SELF_B = { username: NAME_B, host: HOST, hostSlug: HOST_SLUG };
const SELF_A = { username: NAME_A, host: HOST, hostSlug: HOST_SLUG };
const usernameMap = { [NAME_B]: USER_B, [NAME_A]: USER_A };

function requestDeps (mall, opts) {
  return {
    mall,
    now: nowSeconds,
    idGen,
    self: SELF_B,
    inviteTtlSeconds: 3600,
    resolveTarget: resolveTargetFor(usernameMap),
    deliverInvite: makeDeliverInvite(mall, usernameMap, opts),
  };
}
function acceptDeps (mall) {
  return { mall, now: nowSeconds, idGen, self: SELF_A, callControlledSide: makeCallControlledSide(mall, USER_B) };
}

async function anchorFor (mall, relDelegate) {
  return store.findAnchorByDelegate(mall, USER_B, relDelegate);
}
async function markerOf (mall, userId, relId, kind) {
  return store.findMarkerAccess(mall, userId, relId, kind);
}

// ------------------------------------------------------------------- tests

describe('delegation attach handshake', function () {
  beforeEach(function () { seq = 0; });

  it('requestAttach creates a pending anchor + capability and mirrors it on A', async function () {
    const mall = makeFakeMall();
    const res = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.equal(res.status, C.STATUS.INVITE);
    assert.equal(res.delegate.username, NAME_A);

    const anchor = await anchorFor(mall, NAME_A);
    assert.ok(anchor, 'anchor exists on B');
    assert.equal(anchor.content.status, C.STATUS.INVITE);

    const cap = await markerOf(mall, USER_B, res.relId, C.CLIENTDATA_KIND.INVITE_CAPABILITY);
    assert.ok(cap, 'invite capability minted on B');

    const mirror = await store.findMirrorByRelId(mall, USER_A, res.relId);
    assert.ok(mirror, 'mirror created on A');
    assert.equal(mirror.content.status, C.STATUS.INVITE);
    assert.ok(mirror.content.capabilityUrl, 'mirror carries the capability url during invite');
  });

  it('rejects a duplicate request to the same delegate', async function () {
    const mall = makeFakeMall();
    await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await assert.rejects(
      attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A }),
      (e) => e.id === 'delegation-already-exists');
  });

  it('rejects self-delegation and unknown delegate', async function () {
    const mall = makeFakeMall();
    await assert.rejects(
      attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_B }),
      (e) => e.id === 'delegation-self-not-allowed');
    await assert.rejects(
      attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: 'nobody' }),
      (e) => e.id === 'delegation-unknown-username');
  });

  it('rolls back atomically when invite delivery fails', async function () {
    const mall = makeFakeMall();
    await assert.rejects(
      attach.requestAttach(requestDeps(mall, { fail: true }), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A }),
      (e) => e.id === 'delegation-delivery-failed');
    const anchor = await anchorFor(mall, NAME_A);
    assert.equal(anchor, null, 'anchor rolled back');
    const caps = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation != null);
    assert.equal(caps.length, 0, 'capability rolled back');
  });

  it('[DPTC2] an invite delivery that throws answers 503 without its detail: no capability token reaches the caller', async function () {
    const mall = makeFakeMall();
    let capabilityUrl = null;
    const deps = {
      ...requestDeps(mall),
      deliverInvite: async (_target, payload) => {
        capabilityUrl = payload.capabilityUrl;
        throw new Error('fetch failed while posting ' + JSON.stringify(payload));
      },
    };
    await assert.rejects(
      attach.requestAttach(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A }),
      (e) => {
        assert.deepEqual([e.id, e.httpStatus], ['delegation-delivery-failed', 503]);
        const answered = JSON.stringify({ message: e.message, data: e.data ?? null });
        const capabilityToken = new URL(capabilityUrl).username;
        assert.ok(capabilityToken.length > 0, 'premise: the payload carried a capability with its token');
        assert.equal(answered.includes(capabilityToken), false, answered);
        assert.equal(answered.includes('fetch failed'), false, answered);
        return true;
      });
  });

  it('[DPTC3] an accept whose controlled-side call throws answers 503 without its detail: no capability nor notify token reaches the caller', async function () {
    const mall = makeFakeMall();
    await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    const sent = [];
    const deps = {
      ...acceptDeps(mall),
      callControlledSide: async (endpoint, _action, body) => {
        sent.push(endpoint, body.notifyApiEndpoint);
        throw new Error('connect ECONNREFUSED ' + endpoint + ' ' + body.notifyApiEndpoint);
      },
    };
    await assert.rejects(
      attach.acceptAttach(deps, { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B }),
      (e) => {
        assert.deepEqual([e.id, e.httpStatus], ['delegation-delivery-failed', 503]);
        const answered = JSON.stringify({ message: e.message, data: e.data ?? null });
        for (const url of sent) {
          const token = new URL(url).username;
          assert.ok(token.length > 0, 'premise: ' + url + ' carries a token');
          assert.equal(answered.includes(token), false, answered);
        }
        assert.equal(answered.includes('ECONNREFUSED'), false, answered);
        return true;
      });
  });

  it('accept drives the full lifecycle invite -> active with capability GC', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });

    const acc = await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    assert.equal(acc.status, C.STATUS.ACTIVE);

    const anchor = await anchorFor(mall, NAME_A);
    assert.equal(anchor.content.status, C.STATUS.ACTIVE);
    assert.ok(anchor.content.controlAccessId, 'control access recorded on anchor');
    assert.ok(anchor.content.notifyApiEndpoint, 'notify endpoint stored for teardown mirror-sync');

    const control = await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.CONTROL);
    assert.ok(control, 'control access minted on B');
    const cap = await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.INVITE_CAPABILITY);
    assert.equal(cap, null, 'invite capability GC-ed after activation');

    const mirror = await store.findMirrorByRelId(mall, USER_A, req.relId);
    assert.equal(mirror.content.status, C.STATUS.ACTIVE);
    assert.ok(mirror.content.controlApiEndpoint, 'A stores the control endpoint');
    assert.equal(mirror.content.capabilityUrl, undefined, 'capability url scrubbed at accept');

    const notify = await markerOf(mall, USER_A, req.relId, C.CLIENTDATA_KIND.NOTIFY);
    assert.ok(notify, 'notify access minted on A');
  });

  it('accept is idempotent — re-accept returns active without a second control access', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    const again = await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    assert.equal(again.status, C.STATUS.ACTIVE);
    const controls = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.CONTROL && a.clientData.delegation.relId === req.relId);
    assert.equal(controls.length, 1, 'exactly one control access');
  });

  it('refuse tears down both sides of a pending invite', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await attach.refuseAttach(acceptDeps(mall), { aUserId: USER_A, controlledUsername: NAME_B });

    assert.equal(await anchorFor(mall, NAME_A), null, 'B anchor deleted');
    assert.equal(await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.INVITE_CAPABILITY), null, 'B capability GC-ed');
    assert.equal(await store.findMirrorByRelId(mall, USER_A, req.relId), null, 'A mirror deleted');
  });

  it('cancelInvite removes a pending request and its mirror', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    const cancelDeps = { mall, now: nowSeconds, self: SELF_B, resolveTarget: resolveTargetFor(usernameMap), deliverInvite: makeDeliverInvite(mall, usernameMap) };
    await attach.cancelInvite(cancelDeps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.equal(await anchorFor(mall, NAME_A), null, 'anchor removed');
    assert.equal(await store.findMirrorByRelId(mall, USER_A, req.relId), null, 'mirror removed');
  });

  it('cancelInvite refuses to remove an ACTIVE relationship', async function () {
    const mall = makeFakeMall();
    await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    const cancelDeps = { mall, now: nowSeconds, self: SELF_B, resolveTarget: resolveTargetFor(usernameMap), deliverInvite: makeDeliverInvite(mall, usernameMap) };
    await assert.rejects(
      attach.cancelInvite(cancelDeps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A }),
      (e) => e.id === 'delegation-not-active');
  });

  it('lists reflect status through each transition and never leak secrets', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });

    let delegates = (await attach.listDelegates(mall, USER_B, nowSeconds())).delegates;
    assert.equal(delegates.length, 1);
    assert.equal(delegates[0].status, C.STATUS.INVITE);

    let controlled = (await attach.listControlled(mall, USER_A, nowSeconds())).controlled;
    assert.equal(controlled.length, 1);
    assert.equal(controlled[0].status, C.STATUS.INVITE);
    // No capability url / control endpoint / token leaked.
    assert.equal(JSON.stringify(controlled).includes('capabilityUrl'), false);
    assert.equal(JSON.stringify(controlled).includes('controlApiEndpoint'), false);
    assert.equal(JSON.stringify(controlled).includes('tok'), false);

    await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    delegates = (await attach.listDelegates(mall, USER_B, nowSeconds())).delegates;
    assert.equal(delegates[0].status, C.STATUS.ACTIVE);
    controlled = (await attach.listControlled(mall, USER_A, nowSeconds())).controlled;
    assert.equal(controlled[0].status, C.STATUS.ACTIVE);
    assert.equal(JSON.stringify(controlled).includes('controlApiEndpoint'), false, 'active mirror still hides control endpoint');
    assert.equal(controlled[0].relId, req.relId);
  });

  it('crash-window re-accept heals the anchor and never mints a second control access', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    // Simulate a crash AFTER the control access was minted but BEFORE the anchor
    // flip: the control row exists, the anchor is still `invite`.
    const control = await store.mintMarkerAccess(mall, USER_B, {
      name: '__deleg-ctl-' + req.relId.substring(0, 8),
      clientDataDelegation: { kind: C.CLIENTDATA_KIND.CONTROL, relId: req.relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG } },
      expires: null,
    });
    const res = await attach.handleAcceptResponse({ mall, now: nowSeconds }, {
      bUserId: USER_B, relId: req.relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG },
    });
    assert.equal(res.controlApiEndpoint, control.apiEndpoint, 're-accept returns the SAME control endpoint');
    const anchor = await anchorFor(mall, NAME_A);
    assert.equal(anchor.content.status, C.STATUS.ACTIVE, 'anchor healed to active');
    assert.equal(anchor.content.controlAccessId, control.id, 'anchor points at the existing control access');
    const controls = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.CONTROL && a.clientData.delegation.relId === req.relId);
    assert.equal(controls.length, 1, 'exactly one control access for the relId');
  });

  it('cross-core lost response: invite capability survives and re-accept returns the same endpoint', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });

    // A calls B; B commits (control minted + anchor active) but the response is
    // lost in transit → acceptAttach reports a delivery failure and leaves A's
    // mirror at `invite`. Crucially B must NOT have GC-ed the invite capability
    // (D1) — it is the only credential a cross-core re-accept has.
    let firstCall = true;
    const lossyDeps = {
      mall,
      now: nowSeconds,
      idGen,
      self: SELF_A,
      callControlledSide: async (endpoint, action, body) => {
        if (action === 'accept-response' && firstCall) {
          firstCall = false;
          await attach.handleAcceptResponse({ mall, now: nowSeconds }, { bUserId: USER_B, ...body });
          throw new Error('network reset after B committed');
        }
        return makeCallControlledSide(mall, USER_B)(endpoint, action, body);
      },
    };
    await assert.rejects(
      attach.acceptAttach(lossyDeps, { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B }),
      (e) => e.id === 'delegation-delivery-failed');

    assert.ok(await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.INVITE_CAPABILITY), 'invite capability survived the lost response');
    const bAnchor = await anchorFor(mall, NAME_A);
    assert.equal(bAnchor.content.status, C.STATUS.ACTIVE, 'B committed the activation');

    // Re-accept: B re-returns the SAME endpoint via the surviving capability.
    const again = await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    assert.equal(again.status, C.STATUS.ACTIVE);
    const mirror = await store.findMirrorByRelId(mall, USER_A, req.relId);
    assert.equal(mirror.content.status, C.STATUS.ACTIVE);
    const controls = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.CONTROL && a.clientData.delegation.relId === req.relId);
    assert.equal(controls.length, 1, 'still exactly one control access');
    assert.equal(mirror.content.controlApiEndpoint, controls[0].apiEndpoint, 'A stored the SAME control endpoint B minted');
  });

  it('same-core accept rejects an expired invite capability', async function () {
    const mall = makeFakeMall();
    // ttl -1 → the invite capability is minted already-expired.
    const req = await attach.requestAttach({ ...requestDeps(mall), inviteTtlSeconds: -1 }, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await assert.rejects(
      attach.handleAcceptResponse({ mall, now: nowSeconds }, {
        bUserId: USER_B, relId: req.relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG },
      }),
      (e) => e.id === 'delegation-invite-expired');
  });

  it('accept rejects a delegate-identity mismatch and stamps the anchor values', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });

    // Mismatched username → rejected, no control minted.
    await assert.rejects(
      attach.handleAcceptResponse({ mall, now: nowSeconds }, {
        bUserId: USER_B, relId: req.relId, delegate: { username: 'mallory', hostSlug: HOST_SLUG },
      }),
      (e) => e.id === 'delegation-delegate-mismatch');
    assert.equal(await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.CONTROL), null, 'no control minted on mismatch');

    // Correct username (case-insensitive) but tampered hostSlug → accepted, and
    // the control marker carries the ANCHOR's values, never the caller's.
    const res = await attach.handleAcceptResponse({ mall, now: nowSeconds }, {
      bUserId: USER_B, relId: req.relId, delegate: { username: NAME_A.toUpperCase(), hostSlug: 'evil-host' },
    });
    assert.ok(res.controlApiEndpoint);
    const control = await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.CONTROL);
    assert.equal(control.clientData.delegation.delegate.username, NAME_A, 'stamped anchor username');
    assert.equal(control.clientData.delegation.delegate.hostSlug, HOST_SLUG, 'stamped anchor hostSlug, not caller-supplied');
  });

  it('accept cleans up the minted control access when the anchor flip fails', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });

    // Simulate the anchor being deleted concurrently (accept racing cancelInvite):
    // the flip throws. The just-minted control access must be swept — no orphan.
    const failingMall = {
      ...mall,
      events: { ...mall.events, update: async () => { throw new Error('anchor gone'); } },
    };
    await assert.rejects(
      attach.handleAcceptResponse({ mall: failingMall, now: nowSeconds }, {
        bUserId: USER_B, relId: req.relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG },
      }),
      (e) => /anchor gone/.test(String(e.message)));
    const controls = (await mall.accesses.get(USER_B)).filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.CONTROL && a.clientData.delegation.relId === req.relId);
    assert.equal(controls.length, 0, 'no orphan control access left behind');
  });

  it('refuseResponse is a no-op on an already-active anchor', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    // A replayed / stale refuse must not tear down an activated relationship.
    await attach.handleRefuseResponse({ mall, now: nowSeconds }, { bUserId: USER_B, relId: req.relId });
    const anchor = await anchorFor(mall, NAME_A);
    assert.equal(anchor.content.status, C.STATUS.ACTIVE, 'anchor stays active');
    assert.ok(await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.CONTROL), 'control access untouched');
  });
});

describe('[DAID] the delegate account id on the anchor', function () {
  beforeEach(function () { seq = 0; });

  it('[DAID1] a same-core request records it, and an accept for another account of the name is refused', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    const anchor = await anchorFor(mall, NAME_A);
    assert.equal(anchor.content.delegate.userId, USER_A, 'the delegate account id is recorded at request');

    await assert.rejects(
      attach.handleAcceptResponse({ mall, now: nowSeconds }, {
        bUserId: USER_B, relId: req.relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG, userId: 'later-account-of-that-name' },
      }),
      (e) => e.id === 'delegation-delegate-mismatch');
    assert.equal(await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.CONTROL), null, 'no control minted');
    assert.equal((await anchorFor(mall, NAME_A)).content.status, C.STATUS.INVITE, 'the invite is still pending');

    // The invited account itself is accepted (its core sends its id).
    const acc = await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    assert.equal(acc.status, C.STATUS.ACTIVE);
    const control = await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.CONTROL);
    assert.equal(control.clientData.delegation.delegate.userId, undefined, 'the id stays on the anchor, out of the control marker');
  });

  it('[DAID2] a cross-core request learns it with the accept', async function () {
    const mall = makeFakeMall();
    const deps = {
      ...requestDeps(mall),
      resolveTarget: async () => ({ found: true, isSelf: false, hostSlug: 'peer-example-com', host: 'peer.example.com' }),
    };
    await attach.requestAttach(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.equal((await anchorFor(mall, NAME_A)).content.delegate.userId, undefined, 'unknown before the accept');

    await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    const anchor = await anchorFor(mall, NAME_A);
    assert.equal(anchor.content.status, C.STATUS.ACTIVE);
    assert.equal(anchor.content.delegate.userId, USER_A, 'recorded from the accept');
    assert.equal(anchor.content.delegate.hostSlug, 'peer-example-com', 'the rest of the delegate record is kept');
  });

  it('[DAID3] a stale relationship blocks a new request to that name and is never revived', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    const anchor = await anchorFor(mall, NAME_A);
    await store.updateAnchorContent(mall, USER_B, anchor, { status: C.STATUS.STALE });

    await assert.rejects(
      attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A }),
      (e) => e.id === 'delegation-already-exists' && e.data?.status === C.STATUS.STALE);
    await assert.rejects(
      attach.handleAcceptResponse({ mall, now: nowSeconds }, {
        bUserId: USER_B, relId: req.relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG, userId: USER_A },
      }),
      (e) => e.id === 'delegation-not-active');
    assert.equal((await anchorFor(mall, NAME_A)).content.status, C.STATUS.STALE, 'still stale');
  });
});

describe('[DACK] the host\'s say on an accept', function () {
  beforeEach(function () { seq = 0; });

  const REFUSED = 'refused by the host';
  /** An accept check answering `answers[i]` at its i-th ask (null: go), recording what it was asked. */
  function hostCheck (answers) {
    const asked = [];
    const check = async (input) => {
      asked.push(input);
      return answers[asked.length - 1] ?? null;
    };
    return { asked, check };
  }
  const controlsOf = async (mall, relId) => (await mall.accesses.get(USER_B))
    .filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.CONTROL && a.clientData.delegation.relId === relId);
  async function nothingLeft (mall, relId) {
    assert.deepEqual(await controlsOf(mall, relId), [], 'no control access');
    assert.equal(await markerOf(mall, USER_B, relId, C.CLIENTDATA_KIND.INVITE_CAPABILITY), null, 'no invite capability');
    assert.equal(await anchorFor(mall, NAME_A), null, 'no anchor');
  }
  const acceptOn = (mall, acceptCheck, relId) => attach.handleAcceptResponse({ mall, now: nowSeconds, acceptCheck }, {
    bUserId: USER_B, relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG }
  });

  it('[DACK1] refused before the mint: nothing minted, the invite withdrawn, 410', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A, purpose: 'some-purpose' });
    const host = hostCheck([REFUSED]);
    await assert.rejects(acceptOn(mall, host.check, req.relId), (e) => e.httpStatus === 410 && e.message === REFUSED);
    assert.equal(host.asked.length, 1);
    assert.equal(host.asked[0].purpose, 'some-purpose', 'the purpose read from the anchor');
    assert.equal(host.asked[0].activated, false);
    await nothingLeft(mall, req.relId);
  });

  it('[DACK2] an accept interrupted before the flip is not healed against a refusal', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    // Minted, the anchor still `invite` (a stop between the mint and the flip).
    await store.mintMarkerAccess(mall, USER_B, {
      name: '__deleg-ctl-' + req.relId.substring(0, 8),
      clientDataDelegation: { kind: C.CLIENTDATA_KIND.CONTROL, relId: req.relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG } },
      expires: null
    });
    const host = hostCheck([REFUSED]);
    await assert.rejects(acceptOn(mall, host.check, req.relId), (e) => e.httpStatus === 410);
    await nothingLeft(mall, req.relId);
  });

  it('[DACK3] refused once active (the purpose ended between the two asks): the activation is undone, 410', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    const host = hostCheck([null, REFUSED]);
    await assert.rejects(acceptOn(mall, host.check, req.relId), (e) => e.httpStatus === 410);
    assert.deepEqual(host.asked.map((a) => a.activated), [false, true]);
    await nothingLeft(mall, req.relId);
  });

  it('[DACK4] a check that fails once active undoes the activation only: the invite stays, a repeated accept succeeds', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    let calls = 0;
    const failing = async () => { if (++calls === 2) throw new Error('host check failed'); return null; };
    await assert.rejects(acceptOn(mall, failing, req.relId), /host check failed/);
    assert.deepEqual(await controlsOf(mall, req.relId), [], 'no control access');
    const anchor = await anchorFor(mall, NAME_A);
    assert.equal(anchor?.content.status, C.STATUS.INVITE, 'the anchor back to invite');
    assert.equal(anchor.content.controlAccessId ?? null, null);
    assert.ok(await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.INVITE_CAPABILITY), 'the invite capability kept');
    const again = await acceptOn(mall, hostCheck([]).check, req.relId);
    assert.ok(again.controlApiEndpoint);
    assert.equal((await anchorFor(mall, NAME_A)).content.status, C.STATUS.ACTIVE);
    assert.equal((await controlsOf(mall, req.relId)).length, 1);
  });

  it('[DACK6] a settled re-accept is not asked again', async function () {
    const mall2 = makeFakeMall();
    const req2 = await attach.requestAttach(requestDeps(mall2), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    const host = hostCheck([]);
    const first = await acceptOn(mall2, host.check, req2.relId);
    assert.equal(host.asked.length, 2);
    const again = await acceptOn(mall2, host.check, req2.relId);
    assert.equal(again.controlApiEndpoint, first.controlApiEndpoint);
    assert.equal(host.asked.length, 2, 'the re-accept of an active anchor is not asked');
  });

  it('[DACK7] a refusal whose capability removal fails still answers 410, the anchor removed first', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    const capability = await markerOf(mall, USER_B, req.relId, C.CLIENTDATA_KIND.INVITE_CAPABILITY);
    const failingDelete = {
      ...mall,
      accesses: {
        ...mall.accesses,
        delete: async (userId, params) => {
          if (params.id === capability.id) throw new Error('capability removal failed');
          return await mall.accesses.delete(userId, params);
        }
      }
    };
    const warned = [];
    const deps = { mall: failingDelete, now: nowSeconds, acceptCheck: hostCheck([null, REFUSED]).check, logger: { warn: (msg, ctx) => warned.push({ msg, ctx }) } };
    await assert.rejects(attach.handleAcceptResponse(deps, { bUserId: USER_B, relId: req.relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG } }),
      (e) => e.httpStatus === 410 && e.message === REFUSED);
    assert.deepEqual(await controlsOf(mall, req.relId), [], 'no control access');
    assert.equal(await anchorFor(mall, NAME_A), null, 'no anchor: nothing reads as active');
    assert.equal(warned.length, 1, JSON.stringify(warned));
    assert.equal(warned[0].ctx.relId, req.relId);
  });

  it('[DACK8] an anchor activated by a concurrent accept since it was read is settled, not asked', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    const first = await acceptOn(mall, hostCheck([]).check, req.relId);
    // This accept read the anchor before the other one flipped it.
    let stale = true;
    const lagging = {
      ...mall,
      events: {
        ...mall.events,
        get: async (userId, params) => {
          const list = await mall.events.get(userId, params);
          if (!stale) return list;
          stale = false;
          return list.map((e) => (e.type === C.ET_ANCHOR ? { ...e, content: { ...e.content, status: C.STATUS.INVITE } } : e));
        }
      }
    };
    const host = hostCheck([REFUSED, REFUSED]);
    const res = await acceptOn(lagging, host.check, req.relId);
    assert.equal(res.controlApiEndpoint, first.controlApiEndpoint);
    assert.equal(host.asked.length, 0, 'not asked');
    assert.equal((await anchorFor(mall, NAME_A)).content.status, C.STATUS.ACTIVE);
  });

  it('[DACK5] the delegate side drops its mirror and notify access when the invite is refused (410)', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    const host = hostCheck([REFUSED]);
    const deps = {
      ...acceptDeps(mall),
      callControlledSide: async (_endpoint, action, body) => {
        try {
          const res = await attach.handleAcceptResponse({ mall, now: nowSeconds, acceptCheck: host.check }, { bUserId: USER_B, ...body });
          return { ok: true, status: 200, body: res };
        } catch (err) {
          return { ok: false, status: err.httpStatus, body: { id: err.id } };
        }
      }
    };
    await assert.rejects(attach.acceptAttach(deps, { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B }), (e) => e.httpStatus === 410);
    assert.equal(await store.findMirrorByRelId(mall, USER_A, req.relId), null, 'no mirror left');
    assert.equal(await markerOf(mall, USER_A, req.relId, C.CLIENTDATA_KIND.NOTIFY), null, 'no notify access left');
  });
});

describe('[DCRC] races and answers around a pending invite', function () {
  beforeEach(function () { seq = 0; });

  const controlsOf = async (mall, relId) => (await mall.accesses.get(USER_B))
    .filter((a) => a.clientData?.delegation?.kind === C.CLIENTDATA_KIND.CONTROL && a.clientData.delegation.relId === relId);
  const cancelDepsOn = (mall, opts) => ({ mall, now: nowSeconds, self: SELF_B, resolveTarget: resolveTargetFor(usernameMap), deliverInvite: makeDeliverInvite(mall, usernameMap, opts) });
  /** The controlled side as the host wires it: a refusal answered as `{ id }` with its status. */
  function hostCallControlledSide (mall) {
    const direct = makeCallControlledSide(mall, USER_B);
    return async (endpoint, action, body) => {
      try {
        return await direct(endpoint, action, body);
      } catch (err) {
        if (typeof err?.id === 'string' && typeof err?.httpStatus === 'number') return { ok: false, status: err.httpStatus, body: { id: err.id } };
        throw err;
      }
    };
  }

  it('[DCRC1] a cancel whose anchor read came before a concurrent accept leaves no control access', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    // The accept runs entirely between the cancel's anchor read and the rest of it.
    let raced = false;
    const cancelMall = {
      ...mall,
      accesses: {
        ...mall.accesses,
        get: async (userId, params) => {
          if (!raced) {
            raced = true;
            await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
            assert.equal((await controlsOf(mall, req.relId)).length, 1, 'premise: the accept minted the control access');
          }
          return await mall.accesses.get(userId, params);
        },
      },
    };
    await attach.cancelInvite(cancelDepsOn(cancelMall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.ok(raced, 'premise: the accept ran inside the cancel');
    assert.equal(await anchorFor(mall, NAME_A), null, 'anchor removed');
    assert.deepEqual(await controlsOf(mall, req.relId), [], 'no control access left without its anchor');
  });

  it('[DA404] a request the controlled account no longer holds (its cancel did not reach the delegate) is dropped by the delegate\'s accept', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await attach.cancelInvite(cancelDepsOn(mall, { fail: true }), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.ok(await store.findMirrorByRelId(mall, USER_A, req.relId), 'premise: the mirror lingers on the delegate');
    const deps = { ...acceptDeps(mall), callControlledSide: hostCallControlledSide(mall) };
    await assert.rejects(attach.acceptAttach(deps, { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B }),
      (e) => e.id === 'delegation-invite-expired' && e.httpStatus === 410);
    assert.equal(await store.findMirrorByRelId(mall, USER_A, req.relId), null, 'mirror dropped');
    assert.equal(await markerOf(mall, USER_A, req.relId, C.CLIENTDATA_KIND.NOTIFY), null, 'notify access dropped');
  });

  it('[DA405] another 4xx keeps the mirror', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    for (const answer of [{ status: 404, body: { id: 'unknown-resource' } }, { status: 404, body: null }, { status: 403, body: { id: 'forbidden' } }]) {
      const deps = { ...acceptDeps(mall), callControlledSide: async () => ({ ok: false, ...answer }) };
      await assert.rejects(attach.acceptAttach(deps, { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B }),
        (e) => e.httpStatus === 410);
      assert.ok(await store.findMirrorByRelId(mall, USER_A, req.relId), 'mirror kept on ' + JSON.stringify(answer));
    }
  });

  it('[DSTM1] cancelling a stale relationship is refused with a message that does not call it active', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    await store.updateAnchorContent(mall, USER_B, await store.findAnchorByRelId(mall, USER_B, req.relId), { status: C.STATUS.STALE });
    await assert.rejects(attach.cancelInvite(cancelDepsOn(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A }),
      (e) => e.id === 'delegation-not-active' && e.httpStatus === 409 && !e.message.includes('is active'));
  });

  it('[DCOL1] the losing accept of a collision keeps the winner\'s activation and does not undo it', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    const delegate = { username: NAME_A, hostSlug: HOST_SLUG };
    let winner = null;
    // The winning accept runs, then the loser's mint collides on the unique index.
    const losingMall = {
      ...mall,
      accesses: {
        ...mall.accesses,
        create: async (userId, params) => {
          if (params.clientData?.delegation?.kind === C.CLIENTDATA_KIND.CONTROL && winner == null) {
            winner = await attach.handleAcceptResponse({ mall, now: nowSeconds }, { bUserId: USER_B, relId: req.relId, delegate, notifyApiEndpoint: 'https://ntf-winner@a.example/alice/' });
            throw Object.assign(new Error('duplicate'), { id: 'item-already-exists' });
          }
          return await mall.accesses.create(userId, params);
        },
      },
    };
    let asks = 0;
    const failingOnceActive = async (input) => { asks++; if (input.activated) throw new Error('host check failed'); return null; };
    const loser = await attach.handleAcceptResponse({ mall: losingMall, now: () => nowSeconds() + 60, acceptCheck: failingOnceActive },
      { bUserId: USER_B, relId: req.relId, delegate, notifyApiEndpoint: 'https://ntf-loser@a.example/alice/' });
    assert.equal(loser.controlApiEndpoint, winner.controlApiEndpoint, 'the same endpoint');
    assert.equal(asks, 1, 'asked before the mint only: the flip was not this call\'s');
    assert.equal((await controlsOf(mall, req.relId)).length, 1, 'the winner\'s control access kept');
    const anchor = await anchorFor(mall, NAME_A);
    assert.equal(anchor.content.status, C.STATUS.ACTIVE);
    assert.equal(anchor.content.activatedAt, winner.activatedAt, 'the winner\'s activation time');
    assert.equal(anchor.content.notifyApiEndpoint, 'https://ntf-winner@a.example/alice/', 'the winner\'s notify endpoint');
  });
});

describe('[DIGN] removals of something already gone', function () {
  function mallDeleting (err) {
    return { accesses: { delete: async () => { throw err; } }, events: {} };
  }

  it('[DIGN1] an access removal refused as unknown-resource succeeds', async function () {
    for (const err of [Object.assign(new Error('x'), { id: 'unknown-resource' }), Object.assign(new Error('x'), { data: { id: 'unknown-referenced-resource' } })]) {
      await store.deleteAccessById(mallDeleting(err), USER_B, 'acc1');
    }
  });

  it('[DIGN2] any other failure is thrown, whatever its message says', async function () {
    for (const message of ['unknown error', 'access not found in cache', 'boom']) {
      await assert.rejects(store.deleteAccessById(mallDeleting(new Error(message)), USER_B, 'acc1'), (e) => e.message === message);
    }
  });
});

describe('[DLOR] delegation relationship origin (attach path)', function () {
  beforeEach(function () { seq = 0; });

  it('[DLOR2] an attached relationship is recorded and listed as "attached" on both sides, before and after the accept', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.equal((await anchorFor(mall, NAME_A)).content.origin, C.ORIGIN.ATTACHED, 'stored on the anchor at the request');
    assert.equal((await store.findMirrorByRelId(mall, USER_A, req.relId)).content.origin, C.ORIGIN.ATTACHED, 'stored on the mirror at the invite');
    assert.equal((await attach.listDelegates(mall, USER_B, nowSeconds())).delegates[0].origin, C.ORIGIN.ATTACHED);
    assert.equal((await attach.listControlled(mall, USER_A, nowSeconds())).controlled[0].origin, C.ORIGIN.ATTACHED);

    // The fake clock never moves: requested and activated at the same instant,
    // which the rule for older records would read as "created". The stored
    // origin decides.
    await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    const delegates = (await attach.listDelegates(mall, USER_B, nowSeconds())).delegates;
    const controlled = (await attach.listControlled(mall, USER_A, nowSeconds())).controlled;
    assert.equal(delegates[0].status, C.STATUS.ACTIVE);
    assert.equal(delegates[0].requestedAt, delegates[0].activatedAt, 'same instant under the fake clock');
    assert.equal(delegates[0].origin, C.ORIGIN.ATTACHED);
    assert.equal(controlled[0].origin, C.ORIGIN.ATTACHED);
  });

  it('[DLOR3] an invite recorded without an origin gets "attached" stored when it is accepted', async function () {
    const mall = makeFakeMall();
    const req = await attach.requestAttach(requestDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    // As written before the origin was stored.
    const anchor = await anchorFor(mall, NAME_A);
    delete anchor.content.origin;
    const mirror = await store.findMirrorByRelId(mall, USER_A, req.relId);
    delete mirror.content.origin;

    await attach.acceptAttach(acceptDeps(mall), { aUserId: USER_A, aUsername: NAME_A, controlledUsername: NAME_B });
    assert.equal((await anchorFor(mall, NAME_A)).content.origin, C.ORIGIN.ATTACHED);
    assert.equal((await store.findMirrorByRelId(mall, USER_A, req.relId)).content.origin, C.ORIGIN.ATTACHED);
  });

  it('[DLOR4] records without a stored origin are read with the rule requestedAt === activatedAt', async function () {
    const mall = makeFakeMall();
    const t = 1_700_000_000;
    const anchors = [
      { relId: 'r-created', delegate: { username: 'd1', hostSlug: HOST_SLUG }, status: C.STATUS.ACTIVE, requestedAt: t, activatedAt: t },
      { relId: 'r-attached', delegate: { username: 'd2', hostSlug: HOST_SLUG }, status: C.STATUS.ACTIVE, requestedAt: t, activatedAt: t + 30 },
      { relId: 'r-invite', delegate: { username: 'd3', hostSlug: HOST_SLUG }, status: C.STATUS.INVITE, requestedAt: t },
      { relId: 'r-stale-created', delegate: { username: 'd4', hostSlug: HOST_SLUG }, status: C.STATUS.STALE, requestedAt: t, activatedAt: t },
      // A stored origin wins over the rule; an unknown stored value does not.
      { relId: 'r-stored', delegate: { username: 'd5', hostSlug: HOST_SLUG }, status: C.STATUS.ACTIVE, origin: C.ORIGIN.ATTACHED, requestedAt: t, activatedAt: t },
      { relId: 'r-bogus', delegate: { username: 'd6', hostSlug: HOST_SLUG }, status: C.STATUS.ACTIVE, origin: 'other', requestedAt: t, activatedAt: t },
    ];
    for (const a of anchors) await store.createAnchor(mall, USER_B, a, nowSeconds);
    const mirrors = [
      { relId: 'm-created', controlled: { username: 'c1', hostSlug: HOST_SLUG }, status: C.STATUS.ACTIVE, requestedAt: t, activatedAt: t },
      { relId: 'm-attached', controlled: { username: 'c2', hostSlug: HOST_SLUG }, status: C.STATUS.ACTIVE, requestedAt: t, activatedAt: t + 1 },
      { relId: 'm-no-times', controlled: { username: 'c3', hostSlug: HOST_SLUG }, status: C.STATUS.INVITE },
    ];
    for (const m of mirrors) await store.createMirror(mall, USER_A, m, nowSeconds);

    const byRel = (list) => Object.fromEntries(list.map((x) => [x.relId, x.origin]));
    assert.deepEqual(byRel((await attach.listDelegates(mall, USER_B, nowSeconds())).delegates), {
      'r-created': 'created',
      'r-attached': 'attached',
      'r-invite': 'attached',
      'r-stale-created': 'created',
      'r-stored': 'attached',
      'r-bogus': 'created',
    });
    assert.deepEqual(byRel((await attach.listControlled(mall, USER_A, nowSeconds())).controlled), {
      'm-created': 'created',
      'm-attached': 'attached',
      'm-no-times': 'attached',
    });
  });
});
