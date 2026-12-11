/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Authoritative-detach + genuine-login-gate tests (pure module, fake mall).
 *
 * The single most important assertion here is the genuine-login gate BOTH ways:
 * a delegate-PAT-shaped access (personal + clientData.delegation) is REJECTED,
 * and a clean personal login (no delegation marker) is ACCEPTED. The teardown
 * tests then prove that an active detach destroys the PAT session, deletes the
 * PAT + control + capability accesses, deletes the anchor, and best-effort
 * notifies the delegate.
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const store = require('../src/store.ts');
const { fakeUpdateWithMerge } = require('./_fake-mall.cjs');
const detach = require('../src/detach.ts');

const USER_B = 'user-b-id';
const USER_A = 'user-a-id';
const NAME_A = 'alice';
const NAME_B = 'bob';
const HOST = 'core.example.com';
const HOST_SLUG = 'core-example-com';

function nowSeconds () { return 1_700_000_000; }

function makeFakeMall () {
  const events = new Map();
  const accesses = new Map();
  let eid = 0;
  let aid = 0;
  const endpoint = (userId, token) => 'https://' + token + '@' + HOST + '/' + userId + '/';
  function userEvents (userId) { if (!events.has(userId)) events.set(userId, []); return events.get(userId); }
  function userAccesses (userId) { if (!accesses.has(userId)) accesses.set(userId, []); return accesses.get(userId); }
  return {
    _events: events,
    _accesses: accesses,
    streams: { async create () { return {}; }, async delete () { return {}; } },
    events: {
      async create (userId, params) {
        const ev = { id: params.id ?? 'ev' + (++eid), streamIds: params.streamIds, type: params.type, time: params.time, content: params.content };
        userEvents(userId).push(ev);
        return ev;
      },
      async get (userId, params = {}) {
        let list = userEvents(userId).slice();
        if (Array.isArray(params.streams)) {
          const wanted = params.streams.flatMap((q) => (typeof q === 'string' ? [q] : (q?.any || [])));
          list = list.filter((e) => (e.streamIds || []).some((s) => wanted.includes(s)));
        }
        if (Array.isArray(params.types)) list = list.filter((e) => params.types.includes(e.type));
        return list;
      },
      async getOne (userId, eventId) {
        return userEvents(userId).find((e) => e.id === eventId) ?? null;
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
        const token = params.token ?? ('tok' + (++aid));
        const access = {
          id: 'acc' + (++aid),
          token,
          apiEndpoint: endpoint(userId, token),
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
        if (idx < 0) return null;
        const update = params.update || {};
        const merged = { ...list[idx], ...update };
        // The storage contract for an object on a JSON field: merged one level
        // into the stored object, a null entry removes the key.
        if (update.clientData != null && typeof update.clientData === 'object') {
          const clientData = { ...(list[idx].clientData || {}) };
          for (const [k, v] of Object.entries(update.clientData)) {
            if (v === null) delete clientData[k]; else clientData[k] = v;
          }
          merged.clientData = clientData;
        }
        list[idx] = merged;
        return merged;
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

const SELF_B = { username: NAME_B, host: HOST, hostSlug: HOST_SLUG };

async function seedActiveRelationship (mall, opts = {}) {
  const relId = opts.relId || 'rel-1';
  await store.createAnchor(mall, USER_B, {
    relId,
    delegate: { username: NAME_A, hostSlug: HOST_SLUG },
    status: C.STATUS.ACTIVE,
    requestedAt: nowSeconds(),
    activatedAt: nowSeconds(),
    notifyApiEndpoint: opts.notifyApiEndpoint ?? 'https://ntftoken@' + HOST + '/' + NAME_A + '/',
  }, nowSeconds);
  await store.mintMarkerAccess(mall, USER_B, {
    name: '__deleg-ctl-' + relId.substring(0, 8),
    clientDataDelegation: { kind: C.CLIENTDATA_KIND.CONTROL, relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG } },
    expires: null,
  });
  if (opts.withPat !== false) {
    await store.mintPersonalAccess(mall, USER_B, {
      name: 'delegation:' + NAME_A + '@' + HOST_SLUG,
      token: opts.patToken || 'sess-pat-1',
      clientDataDelegation: { kind: C.CLIENTDATA_KIND.DELEGATE_PAT, relId, delegate: { username: NAME_A, hostSlug: HOST_SLUG } },
    });
  }
  if (opts.withCapability) {
    await store.mintMarkerAccess(mall, USER_B, {
      name: '__deleg-inv-' + relId.substring(0, 8),
      clientDataDelegation: { kind: C.CLIENTDATA_KIND.INVITE_CAPABILITY, relId },
      expires: nowSeconds() + 3600,
    });
  }
  return relId;
}

function makeDeps (mall, spies = {}) {
  return {
    mall,
    now: nowSeconds,
    self: SELF_B,
    destroySession: async (token) => { (spies.destroyed ||= []).push(token); },
    resolveTarget: async (u) => ({ found: u.toLowerCase() === NAME_A, isSelf: true, userId: USER_A, hostSlug: HOST_SLUG, host: HOST }),
    deliverInvite: async (_t, payload) => { (spies.delivered ||= []).push(payload); return { ok: true, status: 200, body: {} }; },
    notifyDetach: async (endpoint, relId) => { (spies.notified ||= []).push({ endpoint, relId }); return { ok: true, status: 200, body: { ok: true } }; },
  };
}

function markersOf (mall, userId) {
  return (mall._accesses.get(userId) || []).map((a) => a.clientData?.delegation?.kind).filter(Boolean);
}

// ============================================================ genuine-login gate

describe('delegation genuine-login gate (isGenuineLoginAccess)', function () {
  it('ACCEPTS a clean personal login (no delegation marker)', function () {
    assert.equal(detach.isGenuineLoginAccess({ type: 'personal', clientData: null }), true);
    assert.equal(detach.isGenuineLoginAccess({ type: 'personal' }), true);
    assert.equal(detach.isGenuineLoginAccess({ type: 'personal', clientData: { some: 'thing' } }), true);
  });
  it('REJECTS a delegate PAT (personal + clientData.delegation marker)', function () {
    assert.equal(detach.isGenuineLoginAccess({ type: 'personal', clientData: { delegation: { kind: 'delegate-pat', relId: 'r' } } }), false);
  });
  it('REJECTS a control access and any non-personal token', function () {
    assert.equal(detach.isGenuineLoginAccess({ type: 'shared', clientData: { delegation: { kind: 'control', relId: 'r' } } }), false);
    assert.equal(detach.isGenuineLoginAccess({ type: 'shared', clientData: null }), false);
    assert.equal(detach.isGenuineLoginAccess({ type: 'app' }), false);
    assert.equal(detach.isGenuineLoginAccess(null), false);
    assert.equal(detach.isGenuineLoginAccess(undefined), false);
  });
});

// ============================================================ active teardown

describe('delegation detach — active teardown', function () {
  it('destroys the PAT session + deletes PAT/control/capability + anchor, then notifies A', async function () {
    const mall = makeFakeMall();
    await seedActiveRelationship(mall, { withCapability: true, patToken: 'sess-pat-xyz' });
    const spies = {};
    const deps = makeDeps(mall, spies);

    assert.deepEqual([...markersOf(mall, USER_B)].sort(), ['control', 'delegate-pat', 'invite-capability']);

    await detach.detachDelegate(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });

    assert.deepEqual(spies.destroyed, ['sess-pat-xyz'], 'the PAT backing session is destroyed by its token');
    assert.deepEqual(markersOf(mall, USER_B), [], 'PAT, control and capability accesses are all gone');
    const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
    assert.equal(anchor, null, 'the anchor is deleted');
    assert.equal((spies.notified || []).length, 1, 'A is notified once');
    assert.equal(spies.notified[0].relId, 'rel-1');
    assert.ok(spies.notified[0].endpoint.includes('ntftoken'), 'notify uses the anchor notify endpoint');
    assert.equal((spies.delivered || []).length, 0, 'no admin-key cancel on the active path');
  });

  it('[DSDF1] a delegate token session that cannot be ended is reported, the teardown goes on', async function () {
    const mall = makeFakeMall();
    await seedActiveRelationship(mall, { patToken: 'sess-pat-keep' });
    const warned = [];
    const deps = {
      ...makeDeps(mall),
      destroySession: async (token) => { throw new Error('session store down for ' + token); },
      logger: { warn: (msg, ctx) => warned.push({ msg, ctx }) },
    };
    await detach.detachDelegate(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.deepEqual(markersOf(mall, USER_B), [], 'the accesses are gone');
    const report = warned.find((w) => w.msg.includes('session'));
    assert.ok(report, JSON.stringify(warned));
    assert.equal(report.ctx.relId, 'rel-1');
    assert.equal(JSON.stringify(warned).includes('sess-pat-keep'), false, 'the token is not logged');
  });

  it('[DDCH1] revokes the accesses granted through the delegation, and only those', async function () {
    const mall = makeFakeMall();
    await seedActiveRelationship(mall);
    const delegate = { username: NAME_A, hostSlug: HOST_SLUG };
    const child = await mall.accesses.create(USER_B, {
      type: 'app', name: 'app-for-kid', clientData: { delegation: { kind: C.CLIENTDATA_KIND.DELEGATED_CHILD, relId: 'rel-1', delegate, viaAccessId: 'pat' } },
    });
    await mall.accesses.create(USER_B, {
      type: 'shared', name: 'shared-by-child', clientData: { delegation: { kind: C.CLIENTDATA_KIND.DELEGATED_CHILD, relId: 'rel-1', delegate, viaAccessId: child.id } },
    });
    await mall.accesses.create(USER_B, {
      type: 'app', name: 'other-relationship', clientData: { delegation: { kind: C.CLIENTDATA_KIND.DELEGATED_CHILD, relId: 'rel-other', delegate, viaAccessId: 'pat2' } },
    });
    await mall.accesses.create(USER_B, { type: 'app', name: 'granted-by-kid', clientData: { x: 1 } });

    const outcome = await detach.detachDelegate(makeDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });

    assert.equal(outcome.revokedChildAccesses, 2);
    const left = (await mall.accesses.get(USER_B)).map((a) => a.name).sort();
    assert.deepEqual(left, ['granted-by-kid', 'other-relationship']);
  });

  describe('[DDR] consent grants given through the delegation', function () {
    const delegate = { username: NAME_A, hostSlug: HOST_SLUG };
    const childMarker = (relId) => ({ kind: C.CLIENTDATA_KIND.DELEGATED_CHILD, relId, delegate, viaAccessId: 'pat' });
    const cmcGrant = (relId) => ({
      cmc: { role: 'counterparty', appCode: 'study', counterparty: { username: 'doctor', host: 'peer.example.com', apiEndpoint: 'https://bc@peer.example.com/doctor/' } },
      delegation: childMarker(relId),
    });

    it('[DDR01] a consent grant is deleted at detach and its requester is notified, after the deletion', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const grant = await mall.accesses.create(USER_B, { type: 'shared', name: 'consent-for-kid', clientData: cmcGrant('rel-1') });
      const deps = makeDeps(mall);
      const notices = [];
      deps.notifyConsentGrantsRevoked = async (userId, grants) => {
        const stillThere = (await mall.accesses.get(USER_B)).some((a) => a.id === grant.id);
        notices.push({ userId, ids: grants.map((g) => g.id), stillThere, endpoint: grants[0]?.clientData?.cmc?.counterparty?.apiEndpoint });
      };
      await detach.detachDelegate(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
      assert.deepEqual(notices, [{ userId: USER_B, ids: [grant.id], stillThere: false, endpoint: 'https://bc@peer.example.com/doctor/' }],
        'the requester notice gets the grant as it was (its endpoint), once it is deleted');
      assert.equal((await mall.accesses.get(USER_B)).some((a) => a.id === grant.id), false);
    });

    it('[DDR02] plain delegated accesses are deleted without a notice; another relationship\'s consent grant is untouched', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      await mall.accesses.create(USER_B, { type: 'app', name: 'app-for-kid', clientData: { delegation: childMarker('rel-1') } });
      await mall.accesses.create(USER_B, { type: 'shared', name: 'other-consent', clientData: cmcGrant('rel-other') });
      await mall.accesses.create(USER_B, { type: 'shared', name: 'owner-consent', clientData: { cmc: { role: 'counterparty' } } });
      const deps = makeDeps(mall);
      const notices = [];
      deps.notifyConsentGrantsRevoked = async (_u, grants) => { notices.push(grants.map((g) => g.name)); };
      const outcome = await detach.detachDelegate(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
      assert.deepEqual(notices, [], 'no consent grant of this relationship, no notice');
      assert.deepEqual(outcome, { revokedChildAccesses: 1, revokedConsentGrants: 0, keptConsentGrants: 0 });
      const left = (await mall.accesses.get(USER_B)).map((a) => a.name).sort();
      assert.deepEqual(left, ['other-consent', 'owner-consent']);
    });

    it('[DDR03] counts, and a failing notice does not stop the teardown', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      await mall.accesses.create(USER_B, { type: 'shared', name: 'consent-1', clientData: cmcGrant('rel-1') });
      await mall.accesses.create(USER_B, { type: 'shared', name: 'consent-2', clientData: cmcGrant('rel-1') });
      await mall.accesses.create(USER_B, { type: 'app', name: 'app-for-kid', clientData: { delegation: childMarker('rel-1') } });
      const deps = makeDeps(mall);
      deps.notifyConsentGrantsRevoked = async () => { throw new Error('peer unreachable'); };
      const outcome = await detach.detachDelegate(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
      assert.deepEqual(outcome, { revokedChildAccesses: 3, revokedConsentGrants: 2, keptConsentGrants: 0 });
      assert.deepEqual(await mall.accesses.get(USER_B), [], 'every access of the relationship is gone, control and PAT included');
      assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null);
    });
  });

  describe('[DDK] the owner\'s review: consent grants kept or dropped', function () {
    const delegate = { username: NAME_A, hostSlug: HOST_SLUG };
    const childMarker = (relId) => ({ kind: C.CLIENTDATA_KIND.DELEGATED_CHILD, relId, delegate, viaAccessId: 'pat' });

    /** A consent grant given through `relId`, with its accept event on B. */
    async function seedConsentGrant (mall, name, relId = 'rel-1') {
      const accept = await mall.events.create(USER_B, {
        streamIds: [':_cmc:apps:study:responses'],
        type: 'consent/accept-cmc',
        content: { status: 'completed', approvedBy: { delegate, relId } },
      });
      const grant = await mall.accesses.create(USER_B, {
        type: 'shared',
        name,
        clientData: {
          cmc: { role: 'counterparty', appCode: 'study', acceptEventId: accept.id, counterparty: { username: 'doctor', host: 'peer.example.com' } },
          delegation: childMarker(relId),
        },
      });
      return { grant, accept };
    }

    function detachWith (mall, keepAccessIds, spies = {}, onDestroySession = null) {
      const deps = makeDeps(mall, spies);
      if (onDestroySession != null) deps.destroySession = onDestroySession;
      deps.notifyConsentGrantsRevoked = async (_u, grants) => { (spies.revoked ||= []).push(...grants.map((g) => g.id)); };
      deps.logger = { warn: (msg) => { (spies.warned ||= []).push(msg); } };
      return detach.detachDelegate(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A, keepAccessIds });
    }

    async function assertUntouched (mall, before) {
      assert.deepEqual(await mall.accesses.get(USER_B), before, 'no access changed');
      assert.notEqual(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null, 'the relationship is still there');
    }

    it('[DDK01] a keep list that is not an array of ids is refused before anything is written', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const { grant } = await seedConsentGrant(mall, 'consent-1');
      const before = structuredClone(await mall.accesses.get(USER_B));
      for (const keepAccessIds of [grant.id, { id: grant.id }, [grant.id, 3], [''], [null]]) {
        await assert.rejects(detachWith(mall, keepAccessIds),
          (e) => e.id === 'delegation-invalid-keep-list' && e.httpStatus === 400, JSON.stringify(keepAccessIds));
      }
      await assertUntouched(mall, before);
    });

    it('[DDK02] a keep id that is not a consent grant of this relationship is refused, and nothing changes', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const { grant } = await seedConsentGrant(mall, 'consent-1');
      const { grant: otherRel } = await seedConsentGrant(mall, 'consent-other', 'rel-other');
      const plainChild = await mall.accesses.create(USER_B, { type: 'app', name: 'app-for-kid', clientData: { delegation: childMarker('rel-1') } });
      const ownerGrant = await mall.accesses.create(USER_B, { type: 'shared', name: 'owner-consent', clientData: { cmc: { role: 'counterparty' } } });
      const pat = await store.findMarkerAccess(mall, USER_B, 'rel-1', C.CLIENTDATA_KIND.DELEGATE_PAT);
      const before = structuredClone(await mall.accesses.get(USER_B));
      for (const foreign of [otherRel.id, plainChild.id, ownerGrant.id, pat.id, 'no-such-access']) {
        const spies = {};
        await assert.rejects(detachWith(mall, [grant.id, foreign], spies),
          (e) => e.id === 'delegation-invalid-keep-list' && e.httpStatus === 400 && e.data?.accessId === foreign, foreign);
        assert.deepEqual(spies.destroyed || [], [], 'the delegate session is not destroyed');
      }
      await assertUntouched(mall, before);
    });

    it('[DDK03] a kept grant loses the delegation marker, stays the requester\'s, and its accept event records the owner\'s confirmation', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const { grant, accept } = await seedConsentGrant(mall, 'consent-kept');
      const spies = {};
      const outcome = await detachWith(mall, [grant.id], spies);
      const kept = (await mall.accesses.get(USER_B)).find((a) => a.id === grant.id);
      assert.ok(kept != null, 'the kept grant still exists');
      assert.equal('delegation' in kept.clientData, false, 'the delegation marker is removed, not set to null');
      assert.deepEqual(kept.clientData.cmc, grant.clientData.cmc, 'the consent part is unchanged');
      assert.equal(kept.token, grant.token, 'the requester keeps its token');
      const event = await mall.events.getOne(USER_B, accept.id);
      assert.equal(event.content.ownerConfirmedAt, nowSeconds());
      assert.deepEqual(event.content.approvedBy, accept.content.approvedBy, 'who approved stays as history');
      assert.deepEqual(spies.revoked || [], [], 'the requester of a kept grant is told nothing');
      assert.deepEqual(outcome, { revokedChildAccesses: 0, revokedConsentGrants: 0, keptConsentGrants: 1 });
      assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null, 'the relationship itself is gone');
    });

    it('[DDK04] a grant not kept is deleted and its requester notified', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const { grant: keep } = await seedConsentGrant(mall, 'consent-kept');
      const { grant: drop } = await seedConsentGrant(mall, 'consent-dropped');
      const spies = {};
      const outcome = await detachWith(mall, [keep.id], spies);
      const left = (await mall.accesses.get(USER_B)).map((a) => a.id);
      assert.deepEqual(left, [keep.id]);
      assert.deepEqual(spies.revoked, [drop.id]);
      assert.deepEqual(outcome, { revokedChildAccesses: 1, revokedConsentGrants: 1, keptConsentGrants: 1 });
    });

    it('[DDK05] the other accesses granted through the delegation are deleted whatever the keep list', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const { grant } = await seedConsentGrant(mall, 'consent-kept');
      await mall.accesses.create(USER_B, { type: 'app', name: 'app-for-kid', clientData: { delegation: childMarker('rel-1') } });
      const outcome = await detachWith(mall, [grant.id]);
      assert.deepEqual((await mall.accesses.get(USER_B)).map((a) => a.name), ['consent-kept']);
      assert.deepEqual(outcome, { revokedChildAccesses: 1, revokedConsentGrants: 0, keptConsentGrants: 1 });
    });

    it('[DDK06] an empty or absent keep list drops every consent grant', async function () {
      for (const keepAccessIds of [[], undefined, null]) {
        const mall = makeFakeMall();
        await seedActiveRelationship(mall);
        const { grant: g1 } = await seedConsentGrant(mall, 'consent-1');
        const { grant: g2 } = await seedConsentGrant(mall, 'consent-2');
        const spies = {};
        const outcome = await detachWith(mall, keepAccessIds, spies);
        assert.deepEqual(await mall.accesses.get(USER_B), [], String(keepAccessIds));
        assert.deepEqual(spies.revoked, [g1.id, g2.id]);
        assert.deepEqual(outcome, { revokedChildAccesses: 2, revokedConsentGrants: 2, keptConsentGrants: 0 });
      }
    });

    it('[DDK07] a dropped grant\'s accept event records the withdrawal, a kept one\'s the confirmation only', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const { grant: keep, accept: keptAccept } = await seedConsentGrant(mall, 'consent-kept');
      const { accept: droppedAccept } = await seedConsentGrant(mall, 'consent-dropped');
      await detachWith(mall, [keep.id]);
      const dropped = await mall.events.getOne(USER_B, droppedAccept.id);
      assert.deepEqual(dropped.content.withdrawal, { at: nowSeconds(), by: 'delegation-detach', relId: 'rel-1' });
      assert.equal('ownerConfirmedAt' in dropped.content, false);
      assert.equal(dropped.content.status, 'completed', 'the rest of the content is unchanged');
      const kept = await mall.events.getOne(USER_B, keptAccept.id);
      assert.equal(kept.content.ownerConfirmedAt, nowSeconds());
      assert.equal('withdrawal' in kept.content, false);
    });

    it('[DDK08] a missing accept event is reported, and the teardown completes', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const { grant, accept } = await seedConsentGrant(mall, 'consent-dropped');
      await mall.events.delete(USER_B, accept);
      const spies = {};
      const outcome = await detachWith(mall, [], spies);
      assert.deepEqual(spies.revoked, [grant.id]);
      assert.equal(spies.warned?.length, 1);
      assert.deepEqual(outcome, { revokedChildAccesses: 1, revokedConsentGrants: 1, keptConsentGrants: 0 });
      assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null);
    });

    it('[DDK09] a pending invite with a keep list is refused and stays pending', async function () {
      const mall = makeFakeMall();
      await store.createAnchor(mall, USER_B, {
        relId: 'rel-2', delegate, status: C.STATUS.INVITE, requestedAt: nowSeconds(),
      }, nowSeconds);
      await assert.rejects(detachWith(mall, ['any-id']), (e) => e.id === 'delegation-invalid-keep-list');
      assert.notEqual(await store.findAnchorByRelId(mall, USER_B, 'rel-2'), null);
    });

    it('[DDK11] a keep id must be the grant\'s current one: with its serial once updated, bare when never updated', async function () {
      for (const [current, suffix, ok] of [
        [2, ':2', true], [null, '', true],
        [2, '', false], [2, ':1', false], [2, ':3', false], [null, ':1', false], [2, ':2 ', false], [2, ':02', false], [2, ':2:2', false],
      ]) {
        const label = current + ' named ' + JSON.stringify(suffix);
        const mall = makeFakeMall();
        await seedActiveRelationship(mall);
        const { grant } = await seedConsentGrant(mall, 'consent-1');
        if (current != null) (await mall.accesses.get(USER_B)).find((a) => a.id === grant.id).serial = current;
        const before = structuredClone(await mall.accesses.get(USER_B));
        assert.equal(before.find((a) => a.id === grant.id).serial, current ?? undefined, 'premise');
        const named = grant.id + suffix;
        if (ok) {
          const outcome = await detachWith(mall, [named]);
          assert.equal(outcome.keptConsentGrants, 1, label);
          continue;
        }
        await assert.rejects(detachWith(mall, [named]), (e) => {
          assert.equal(e.id, 'delegation-invalid-keep-list', label);
          assert.equal(e.httpStatus, 400);
          const isRef = /^(:[1-9][0-9]*)?$/.test(suffix);
          assert.deepEqual(e.data, isRef ? { accessId: named, currentSerial: current } : { accessId: named }, label);
          return true;
        });
        await assertUntouched(mall, before);
      }
    });

    it('[DDK12] a grant updated while the detach runs is not kept', async function () {
      for (const [from, to, kept] of [[1, 2, 0], [undefined, 1, 0], [1, 1, 1], [undefined, undefined, 1]]) {
        const mall = makeFakeMall();
        await seedActiveRelationship(mall);
        const { grant } = await seedConsentGrant(mall, 'consent-1');
        const row = async () => (await mall.accesses.get(USER_B)).find((a) => a.id === grant.id);
        if (from != null) (await row()).serial = from;
        const spies = {};
        // step (1) runs after the keep list was checked
        const outcome = await detachWith(mall, [grant.id + (from == null ? '' : ':' + from)], spies, async () => { if (to != null) (await row()).serial = to; });
        assert.equal(outcome.keptConsentGrants, kept, from + ' to ' + to);
        assert.deepEqual(spies.revoked || [], kept === 1 ? [] : [grant.id]);
      }
    });

    it('[DDKG1] a kept grant deleted while the detach runs (its marker update answers unknown-resource) is skipped: the teardown completes, nothing is confirmed for it', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const { grant, accept } = await seedConsentGrant(mall, 'consent-kept');
      const update = mall.accesses.update;
      mall.accesses.update = async (userId, params) => {
        if (params.id !== grant.id) return await update.call(mall.accesses, userId, params);
        throw Object.assign(new Error('no access ' + grant.id + ' to update'), { id: 'unknown-resource' });
      };
      const spies = {};
      const outcome = await detachWith(mall, [grant.id], spies);
      assert.equal(outcome.keptConsentGrants, 0);
      assert.equal((await mall.events.getOne(USER_B, accept.id)).content.ownerConfirmedAt, undefined);
      assert.deepEqual(spies.revoked || [], [], 'not one of the grants deleted here');
      assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null, 'the relationship itself is gone');
      // Any other failure still stops the detach.
      const mall2 = makeFakeMall();
      await seedActiveRelationship(mall2);
      const { grant: g2 } = await seedConsentGrant(mall2, 'consent-kept');
      mall2.accesses.update = async () => { throw new Error('storage down'); };
      await assert.rejects(detachWith(mall2, [g2.id]), /storage down/);
    });

    it('[DDK10] a grant minted while the delegate token is being removed is still swept', async function () {
      const mall = makeFakeMall();
      await seedActiveRelationship(mall);
      const { grant: early } = await seedConsentGrant(mall, 'consent-early');
      let late = null;
      const spies = {};
      // step (1) runs after the keep list was checked: an accept completing now
      // passes its post-mint check against the still-present token
      const outcome = await detachWith(mall, [], spies, async () => {
        late = (await seedConsentGrant(mall, 'consent-late')).grant;
      });
      assert.ok(late != null);
      assert.deepEqual(await mall.accesses.get(USER_B), [], 'no marked grant outlives the delegation');
      assert.deepEqual(spies.revoked, [early.id, late.id]);
      assert.deepEqual(outcome, { revokedChildAccesses: 2, revokedConsentGrants: 2, keptConsentGrants: 0 });
    });
  });

  it('tears down cleanly when no PAT was ever issued', async function () {
    const mall = makeFakeMall();
    await seedActiveRelationship(mall, { withPat: false });
    const spies = {};
    await detach.detachDelegate(makeDeps(mall, spies), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.deepEqual(spies.destroyed || [], [], 'no session to destroy');
    assert.deepEqual(markersOf(mall, USER_B), [], 'control access swept');
    assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null);
  });

  it('completes teardown even when the A-notify fails (mirror reconciles lazily)', async function () {
    const mall = makeFakeMall();
    await seedActiveRelationship(mall);
    const deps = makeDeps(mall);
    deps.notifyDetach = async () => { throw new Error('A unreachable'); };
    await detach.detachDelegate(deps, { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.deepEqual(markersOf(mall, USER_B), [], 'B teardown is authoritative regardless of A reachability');
    assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null);
  });
});

// ============================================================ pending-invite cancel

describe('delegation detach — pending invite cancel', function () {
  it('sweeps the capability + anchor and tells A to drop the mirror (admin-key cancel)', async function () {
    const mall = makeFakeMall();
    await store.createAnchor(mall, USER_B, {
      relId: 'rel-2', delegate: { username: NAME_A, hostSlug: HOST_SLUG }, status: C.STATUS.INVITE, requestedAt: nowSeconds(),
    }, nowSeconds);
    await store.mintMarkerAccess(mall, USER_B, {
      name: '__deleg-inv-rel-2', clientDataDelegation: { kind: C.CLIENTDATA_KIND.INVITE_CAPABILITY, relId: 'rel-2' }, expires: nowSeconds() + 3600,
    });
    const spies = {};
    await detach.detachDelegate(makeDeps(mall, spies), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.deepEqual(markersOf(mall, USER_B), [], 'capability swept');
    assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-2'), null, 'anchor removed');
    assert.equal((spies.delivered || []).length, 1, 'A notified via admin-key cancel');
    assert.equal(spies.delivered[0].action, 'cancel');
    assert.equal((spies.notified || []).length, 0, 'no notify-marker call at invite stage');
  });

  it('[DCRC2] a control access an accept minted after the anchor was read as pending is removed with it', async function () {
    const mall = makeFakeMall();
    await store.createAnchor(mall, USER_B, {
      relId: 'rel-3', delegate: { username: NAME_A, hostSlug: HOST_SLUG }, status: C.STATUS.INVITE, requestedAt: nowSeconds(),
    }, nowSeconds);
    await store.mintMarkerAccess(mall, USER_B, {
      name: '__deleg-ctl-rel-3', clientDataDelegation: { kind: C.CLIENTDATA_KIND.CONTROL, relId: 'rel-3', delegate: { username: NAME_A, hostSlug: HOST_SLUG } }, expires: null,
    });
    await detach.detachDelegate(makeDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A });
    assert.deepEqual(markersOf(mall, USER_B), [], 'no control access left without its anchor');
    assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-3'), null, 'anchor removed');
  });
});

// ============================================================ absent / idempotent

describe('delegation detach — absent relationship', function () {
  it('is a clean 404, not a crash', async function () {
    const mall = makeFakeMall();
    await assert.rejects(
      detach.detachDelegate(makeDeps(mall), { bUserId: USER_B, bUsername: NAME_B, delegateUsername: 'nobody' }),
      (e) => e.id === 'delegation-not-found' && e.httpStatus === 404);
  });
});

// ============================================================ A-side notify + dismiss

describe('delegation A-side detach-notify + stale dismissal', function () {
  async function seedMirror (mall, status) {
    await store.createMirror(mall, USER_A, {
      relId: 'rel-3',
      controlled: { username: NAME_B, hostSlug: HOST_SLUG },
      status,
      controlApiEndpoint: 'https://ctl@' + HOST + '/' + NAME_B + '/',
      requestedAt: nowSeconds(),
      activatedAt: nowSeconds(),
    }, nowSeconds);
    await store.mintMarkerAccess(mall, USER_A, {
      name: '__deleg-ntf-rel-3', clientDataDelegation: { kind: C.CLIENTDATA_KIND.NOTIFY, relId: 'rel-3' }, expires: null,
    });
  }

  it('handleDetachNotify drops the mirror + notify access (idempotent)', async function () {
    const mall = makeFakeMall();
    await seedMirror(mall, C.STATUS.ACTIVE);
    const res = await detach.handleDetachNotify({ mall, now: nowSeconds }, { aUserId: USER_A, relId: 'rel-3' });
    assert.deepEqual(res, { ok: true });
    assert.equal(await store.findMirrorByRelId(mall, USER_A, 'rel-3'), null, 'mirror gone');
    assert.deepEqual(markersOf(mall, USER_A), [], 'notify access gone');
    // idempotent
    assert.deepEqual(await detach.handleDetachNotify({ mall, now: nowSeconds }, { aUserId: USER_A, relId: 'rel-3' }), { ok: true });
  });

  it('dismissControlledMirror removes a stale mirror but refuses a live one', async function () {
    const mall = makeFakeMall();
    await seedMirror(mall, C.STATUS.ACTIVE);
    await assert.rejects(
      detach.dismissControlledMirror(mall, USER_A, NAME_B),
      (e) => e.id === 'delegation-mirror-not-stale' && e.httpStatus === 409);
    // flip to stale then dismiss
    const mirror = await store.findMirrorByControlled(mall, USER_A, NAME_B);
    await store.updateMirrorContent(mall, USER_A, mirror, { status: C.STATUS.STALE });
    await detach.dismissControlledMirror(mall, USER_A, NAME_B);
    assert.equal(await store.findMirrorByControlled(mall, USER_A, NAME_B), null, 'stale mirror dismissed');
    assert.deepEqual(markersOf(mall, USER_A), [], 'notify access cleaned up');
  });

  it('dismissControlledMirror on an unknown relationship is a clean 404', async function () {
    const mall = makeFakeMall();
    await assert.rejects(
      detach.dismissControlledMirror(mall, USER_A, 'ghost'),
      (e) => e.id === 'delegation-not-found' && e.httpStatus === 404);
  });
});

describe('[DSM] delegation store: a patch lands on the event as stored at write time', function () {
  it('[DSM01] patchEventContent keeps a field written after the caller\'s read, next to the patch', async function () {
    const mall = makeFakeMall();
    const accept = await mall.events.create(USER_B, { streamIds: ['s'], type: 'consent/accept-cmc', time: 1, content: { status: 'completed' } });
    // An update lands right after patchEventContent's own read.
    const getOne = mall.events.getOne;
    let edited = false;
    mall.events.getOne = async function (userId, eventId) {
      const copy = structuredClone(await getOne.call(this, userId, eventId));
      if (!edited && eventId === accept.id) {
        edited = true;
        await mall.events.update(USER_B, { id: accept.id, content: { status: 'completed', note: 'edited' } });
      }
      return copy;
    };
    const written = await store.patchEventContent(mall, USER_B, accept.id, { withdrawal: { at: 2 } }, 2);
    assert.equal(written, true);
    const stored = await mall.events.getOne(USER_B, accept.id);
    assert.equal(stored.content.note, 'edited', 'the concurrent edit survives');
    assert.deepEqual(stored.content.withdrawal, { at: 2 });
    assert.equal(stored.modified, 2);
    assert.equal(await store.patchEventContent(mall, USER_B, 'missing', { x: 1 }, 2), false, 'a missing event is reported, not thrown');
  });

  it('[DSM02] updateAnchorContent patches the stored anchor, not the caller\'s stale copy', async function () {
    const mall = makeFakeMall();
    const anchor = await store.createAnchor(mall, USER_B, { relId: 'rel-m', status: C.STATUS.INVITE }, nowSeconds);
    const staleCopy = structuredClone(anchor);
    await store.updateAnchorContent(mall, USER_B, anchor, { patSessionId: 'sess-1' });
    await store.updateAnchorContent(mall, USER_B, staleCopy, { status: C.STATUS.ACTIVE });
    const stored = await store.findAnchorByRelId(mall, USER_B, 'rel-m');
    assert.equal(stored.content.patSessionId, 'sess-1', 'the first writer\'s field survives the second');
    assert.equal(stored.content.status, C.STATUS.ACTIVE);
  });

  it('[DSM03] a patch records the change: modified = the given time or the write time, modifiedBy = system', async function () {
    const mall = makeFakeMall();
    const anchor = await store.createAnchor(mall, USER_B, { relId: 'rel-s', status: C.STATUS.INVITE }, nowSeconds);
    await mall.events.update(USER_B, { ...(await mall.events.getOne(USER_B, anchor.id)), modified: 1, modifiedBy: 'acc-x' });
    const before = Date.now() / 1000;
    await store.updateAnchorContent(mall, USER_B, anchor, { status: C.STATUS.ACTIVE });
    let stored = await mall.events.getOne(USER_B, anchor.id);
    assert.ok(stored.modified >= before, 'modified is the write time');
    assert.equal(stored.modifiedBy, 'system');
    await store.patchEventContent(mall, USER_B, anchor.id, { note: 'x' }, 2);
    stored = await mall.events.getOne(USER_B, anchor.id);
    assert.equal(stored.modified, 2, 'a given time is kept');
    assert.equal(stored.modifiedBy, 'system');
  });
});

// ================================================= release (delegate deleted)

describe('[DREL] release of one relationship when its delegate account is deleted', function () {
  async function seedSecondDelegate (mall) {
    await store.createAnchor(mall, USER_B, {
      relId: 'rel-2', delegate: { username: 'carol', hostSlug: HOST_SLUG }, status: C.STATUS.ACTIVE, requestedAt: nowSeconds(),
    }, nowSeconds);
    await store.mintMarkerAccess(mall, USER_B, {
      name: '__deleg-ctl-rel-2', clientDataDelegation: { kind: C.CLIENTDATA_KIND.CONTROL, relId: 'rel-2', delegate: { username: 'carol', hostSlug: HOST_SLUG } },
    });
  }

  it('[DREL1] removes the token, its session, the control access, what was granted and the anchor of THAT relationship only', async function () {
    const mall = makeFakeMall();
    await seedActiveRelationship(mall, { patToken: 'sess-pat-rel', withCapability: true });
    await seedSecondDelegate(mall);
    const granted = await mall.accesses.create(USER_B, {
      type: 'app',
      name: 'app-by-delegate',
      clientData: { delegation: { kind: C.CLIENTDATA_KIND.DELEGATED_CHILD, relId: 'rel-1', delegate: { username: NAME_A, hostSlug: HOST_SLUG }, viaAccessId: 'pat' } },
    });
    const spies = {};

    const outcome = await detach.releaseRelationship(makeDeps(mall, spies), {
      bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', delegateUsername: NAME_A, delegateUserId: USER_A,
    });

    assert.equal(outcome.released, true);
    assert.equal(outcome.revokedChildAccesses, 1);
    assert.deepEqual(spies.destroyed, ['sess-pat-rel'], 'the token\'s session is destroyed');
    const left = await mall.accesses.get(USER_B);
    assert.equal(left.some((a) => a.id === granted.id), false, 'what the delegate granted is revoked');
    assert.deepEqual(left.map((a) => a.clientData?.delegation?.relId), ['rel-2'], 'only the other delegate\'s control access remains');
    assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null, 'the anchor is gone');
    assert.ok(await store.findAnchorByRelId(mall, USER_B, 'rel-2'), 'the other relationship stands');
  });

  it('[DREL2] a delegate name or account id that is not the anchor\'s is refused and nothing changes', async function () {
    const mall = makeFakeMall();
    await seedActiveRelationship(mall);
    const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
    await store.updateAnchorContent(mall, USER_B, anchor, { delegate: { username: NAME_A, hostSlug: HOST_SLUG, userId: USER_A } });
    const before = markersOf(mall, USER_B).sort();

    await assert.rejects(
      detach.releaseRelationship(makeDeps(mall), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', delegateUsername: 'mallory' }),
      (e) => e.id === 'delegation-delegate-mismatch');
    await assert.rejects(
      detach.releaseRelationship(makeDeps(mall), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-1', delegateUsername: NAME_A, delegateUserId: 'another-account-id' }),
      (e) => e.id === 'delegation-delegate-mismatch');

    assert.deepEqual(markersOf(mall, USER_B).sort(), before);
    assert.ok(await store.findAnchorByRelId(mall, USER_B, 'rel-1'));
  });

  it('[DREL3] a relationship already gone is reported, not thrown', async function () {
    const mall = makeFakeMall();
    const outcome = await detach.releaseRelationship(makeDeps(mall), { bUserId: USER_B, bUsername: NAME_B, relId: 'rel-x', delegateUsername: NAME_A });
    assert.deepEqual(outcome, { released: false });
  });
});

// ======================================== retire (delegate found gone)

describe('[DRET] retirement of a relationship whose delegate account is gone', function () {
  const delegate = { username: NAME_A, hostSlug: HOST_SLUG };
  const childMarker = { kind: C.CLIENTDATA_KIND.DELEGATED_CHILD, relId: 'rel-1', delegate, viaAccessId: 'pat' };
  async function seed (mall) {
    await seedActiveRelationship(mall, { patToken: 'sess-pat-ret', withCapability: true });
    const plain = await mall.accesses.create(USER_B, { type: 'app', name: 'app-by-delegate', clientData: { delegation: childMarker } });
    const consent = await mall.accesses.create(USER_B, {
      type: 'shared', name: 'consent-by-delegate', clientData: { cmc: { role: 'counterparty', appCode: 'study' }, delegation: childMarker },
    });
    return { plain, consent };
  }

  it('[DRET1] the token, its session, the control access, the capability and a non-consent grant are gone; the anchor is stale; a consent grant stays with its marker', async function () {
    const mall = makeFakeMall();
    const { plain, consent } = await seed(mall);
    const spies = {};
    const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
    const outcome = await detach.retireRelationship({ mall, destroySession: makeDeps(mall, spies).destroySession }, { bUserId: USER_B, anchor });
    assert.deepEqual(outcome, { retiredChildAccesses: 1, keptConsentGrants: 1 });
    assert.deepEqual(spies.destroyed, ['sess-pat-ret']);
    const left = await mall.accesses.get(USER_B);
    assert.deepEqual(left.map((a) => a.id), [consent.id], 'only the consent grant remains');
    assert.equal(left[0].clientData.delegation.relId, 'rel-1', 'it keeps its marker, for the owner\'s review');
    assert.equal(left.some((a) => a.id === plain.id), false);
    assert.equal((await store.findAnchorByRelId(mall, USER_B, 'rel-1')).content.status, C.STATUS.STALE);
  });

  it('[DRET2] idempotent: a second run on the retired anchor changes nothing and does not throw', async function () {
    const mall = makeFakeMall();
    await seed(mall);
    const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
    await detach.retireRelationship({ mall }, { bUserId: USER_B, anchor });
    const before = JSON.stringify(await mall.accesses.get(USER_B));
    const stale = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
    const again = await detach.retireRelationship({ mall }, { bUserId: USER_B, anchor: stale });
    assert.deepEqual(again, { retiredChildAccesses: 0, keptConsentGrants: 1 });
    assert.equal(JSON.stringify(await mall.accesses.get(USER_B)), before);
    assert.equal((await store.findAnchorByRelId(mall, USER_B, 'rel-1')).content.status, C.STATUS.STALE);
  });

  it('[DRET3] the owner\'s detach after a retire completes: the consent grant kept or dropped per keepAccessIds, the anchor deleted', async function () {
    for (const keep of [true, false]) {
      const mall = makeFakeMall();
      const { consent } = await seed(mall);
      await detach.retireRelationship({ mall }, { bUserId: USER_B, anchor: await store.findAnchorByRelId(mall, USER_B, 'rel-1') });
      const outcome = await detach.detachDelegate(makeDeps(mall), {
        bUserId: USER_B, bUsername: NAME_B, delegateUsername: NAME_A, ...(keep ? { keepAccessIds: [consent.id] } : {}),
      });
      assert.equal(outcome.keptConsentGrants, keep ? 1 : 0);
      assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null, 'the anchor is deleted: the name can be invited again');
      const left = await mall.accesses.get(USER_B);
      assert.deepEqual(left.map((a) => a.id), keep ? [consent.id] : []);
      if (keep) assert.equal(left[0].clientData.delegation, undefined, 'a kept grant becomes the owner\'s own');
    }
  });

  it('[DRET4] the anchor deleted while the check ran (a release or a detach landing): no throw, what is left of the credentials is removed', async function () {
    const mall = makeFakeMall();
    const { plain, consent } = await seed(mall);
    const anchor = await store.findAnchorByRelId(mall, USER_B, 'rel-1');
    await store.deleteAnchor(mall, USER_B, anchor);
    const outcome = await detach.retireRelationship({ mall }, { bUserId: USER_B, anchor });
    assert.deepEqual(outcome, { retiredChildAccesses: 1, keptConsentGrants: 1 });
    const left = (await mall.accesses.get(USER_B)).map((a) => a.id);
    assert.deepEqual(left, [consent.id]);
    assert.equal(left.includes(plain.id), false);
    assert.equal(await store.findAnchorByRelId(mall, USER_B, 'rel-1'), null, 'not written back');
  });

  it('[DRET5] a grant minted by a granted access while the first ones are deleted is retired too', async function () {
    const mall = makeFakeMall();
    const { plain } = await seed(mall);
    const del = mall.accesses.delete.bind(mall.accesses);
    let late = null;
    mall.accesses.delete = async (userId, params) => {
      const r = await del(userId, params);
      if (params.id === plain.id && late == null) {
        late = await mall.accesses.create(USER_B, { type: 'app', name: 'app-by-app', clientData: { delegation: childMarker } });
      }
      return r;
    };
    const outcome = await detach.retireRelationship({ mall }, { bUserId: USER_B, anchor: await store.findAnchorByRelId(mall, USER_B, 'rel-1') });
    assert.ok(late != null, 'premise: a grant minted during the deletions');
    assert.deepEqual(outcome, { retiredChildAccesses: 2, keptConsentGrants: 1 });
    assert.equal((await mall.accesses.get(USER_B)).some((a) => a.id === late.id), false);
  });
});
