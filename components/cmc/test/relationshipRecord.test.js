/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: the relationship record (`consent/relationship-cmc`).
 *
 * [CMCRL] covers the record the requester side keeps per accepted
 * relationship: written on accept (single-use and open-link), one per
 * counterparty, ended by every teardown path, revived by a re-accept, kept
 * ordered against a late end, healed by the member mint, and moved to the
 * next id when the owner deleted it.
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const V = require('../src/validators.ts');
const RR = require('../src/relationshipRecord.ts');
const hooks = require('../src/hooks.ts');
const { CmcErrorIds } = require('../src/errorIds.ts');
const { handleIncomingAccept } = require('../src/handleIncomingAccept.ts');
const { handleRevoke } = require('../src/handleRevoke.ts');
const { handleIncomingRevoke } = require('../src/handleIncomingRevoke.ts');
const { createAccessesDeletePostHook } = require('../src/accessesDeleteHook.ts');
const { resolveMintTarget } = require('../src/handleMemberAccess.ts');
const { dispatch } = require('../src/dispatch.ts');

const SCOPE = ':_cmc:apps:my-app:study-a';
const SELF = { username: 'requester', host: 'example.com' };
const ALICE = { username: 'alice', host: 'alice.example.org' };
const BOB = { username: 'bob', host: 'bob.example.org' };

/** An in-memory events store with the mall's id semantics: a deleted event keeps its id. */
function eventStore () {
  const rows = new Map();
  return {
    rows,
    async getOne (_userId, id) { const r = rows.get(id); return r == null ? null : structuredClone(r); },
    async create (_userId, params) {
      if (params.id != null && rows.has(params.id)) {
        const e = new Error('An item with the same identifier already exists'); e.id = 'item-already-exists'; throw e;
      }
      const id = params.id ?? 'ev-' + (rows.size + 1);
      rows.set(id, { ...structuredClone(params), id });
      return { ...params, id };
    },
    async updateWithMerge (_userId, id, merge) {
      const r = rows.get(id);
      if (r == null) throw new Error('unknown event ' + id);
      const next = merge(structuredClone(r));
      if (next == null) return null;
      rows.set(id, { ...next, id });
      return next;
    },
    remove (id) { rows.set(id, { id, deleted: 1 }); },
  };
}

/**
 * A requester-side mall: capabilities (one per invite) with their offer
 * copies, the relationship accesses minted by the accepts, and the store.
 */
function requesterMall (invites) {
  const store = eventStore();
  const accesses = [];
  const capabilities = invites.map((inv) => ({
    id: 'cap-acc-' + inv.capabilityId,
    clientData: { cmc: { kind: 'capability', capabilityId: inv.capabilityId, requestEventId: inv.inviteEventId, capability: { mode: inv.mode, state: 'open' } } },
  }));
  const offers = invites.map((inv) => ({
    id: 'offer-' + inv.capabilityId,
    type: C.ET_REQUEST,
    streamIds: [C.offerStreamIdFor(inv.capabilityId)],
    content: { originStreamId: SCOPE, request: { features: { chat: true, systemMessaging: true } } },
  }));
  let minted = 0;
  const mall = {
    store,
    accesses: {
      list: accesses,
      async create (_userId, params) {
        const a = { id: 'acc-back-' + (++minted), type: 'shared', createdBy: 'system', apiEndpoint: 'https://back-tok@requester.example.com/', ...structuredClone(params) };
        accesses.push(a);
        return a;
      },
      async get () { return [...capabilities, ...accesses]; },
      async getOne (_userId, { id }) { return [...capabilities, ...accesses].find((a) => a.id === id) ?? null; },
      async update (_userId, params) {
        const a = [...capabilities, ...accesses].find((x) => x.id === params.id);
        if (a == null) return null;
        Object.assign(a, structuredClone(params.update));
        return a;
      },
      async delete (_userId, { id }) {
        const i = accesses.findIndex((a) => a.id === id);
        if (i >= 0) accesses.splice(i, 1);
      },
    },
    events: {
      getOne: store.getOne,
      updateWithMerge: store.updateWithMerge,
      async get (_userId, params) {
        const any = params?.streams?.[0]?.any ?? [];
        return offers.filter((o) => o.streamIds.some((s) => any.includes(s)));
      },
      async create (userId, params) {
        if (params.type === C.ET_RELATIONSHIP) return store.create(userId, params);
        return { id: 'other-' + Math.random(), ...params };
      },
    },
    streams: { async create (_userId, params) { return { id: params.id }; } },
  };
  return mall;
}

let acceptSeq = 0;
function acceptThrough (capabilityId, from, token = 'grant-tok') {
  acceptSeq += 1;
  return {
    id: 'accept-' + acceptSeq,
    type: C.ET_ACCEPT,
    streamIds: [':_cmc:_internal:responses:' + capabilityId],
    createdBy: 'cap-acc-' + capabilityId + ' caller-1',
    created: Date.now() / 1000 + acceptSeq / 1000,
    content: { grantedAccess: { apiEndpoint: 'https://' + token + '@' + from.host + '/' }, from, capabilityId },
  };
}

async function accept (mall, capabilityId, from, token) {
  const notified = [];
  const r = await handleIncomingAccept({
    userId: 'u1',
    acceptEvent: acceptThrough(capabilityId, from, token),
    selfIdentity: SELF,
    deps: { mall, notifyEventChanged: (u, e) => notified.push(e.id) },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  return { r, notified };
}

function recordOf (mall, who) {
  return mall.store.rows.get(RR.recordIdOf(SCOPE, who));
}

function fakeFetch () {
  const calls = [];
  return {
    calls,
    fetch (url, init) {
      calls.push({ url, init });
      return Promise.resolve({ status: 201, ok: true, headers: { get: () => null }, async json () { return {}; }, async text () { return '{}'; } });
    },
  };
}

describe('[CMCRL] cmc relationship record', () => {
  describe('[CMCRL-W] written on accept', () => {
    it('[RLRC1] an open-link accept writes one live record on the scope stream, with identities and state only', async () => {
      const mall = requesterMall([{ capabilityId: 'cap-open', inviteEventId: 'invite-open', mode: 'open-link' }]);
      const { r, notified } = await accept(mall, 'cap-open', ALICE);
      const id = RR.recordIdOf(SCOPE, ALICE);
      assert.match(id, /^cmcrl_[0-9a-f]{32}$/);
      const rec = mall.store.rows.get(id);
      assert.equal(rec.type, C.ET_RELATIONSHIP);
      assert.deepEqual(rec.streamIds, [SCOPE]);
      assert.equal(rec.createdBy, 'system');
      assert.deepEqual(rec.content, {
        counterparty: ALICE,
        scopeStreamId: SCOPE,
        appCode: 'my-app',
        inviteEventId: 'invite-open',
        mode: 'open-link',
        membership: false,
        features: { chat: true, systemMessaging: true, reach: false },
        delegable: false,
        state: 'live',
        acceptedAt: rec.content.acceptedAt,
      });
      assert.equal(typeof rec.content.acceptedAt, 'number');
      assert.equal(V.validate(C.ET_RELATIONSHIP, rec.content).valid, true);
      const serialized = JSON.stringify(rec);
      for (const secret of ['tok', '@', r.backChannelAccessId, 'https://']) {
        assert.equal(serialized.includes(secret), false, 'the record holds no ' + secret + ': ' + serialized);
      }
      assert.ok(notified.includes(id), 'apps are told');
      assert.equal(mall.store.rows.size, 1, 'one record');
    });

    it('[RLRC2] two accepters of one open link: two records', async () => {
      const mall = requesterMall([{ capabilityId: 'cap-open', inviteEventId: 'invite-open', mode: 'open-link' }]);
      await accept(mall, 'cap-open', ALICE);
      await accept(mall, 'cap-open', BOB);
      assert.equal(recordOf(mall, ALICE).content.counterparty.username, 'alice');
      assert.equal(recordOf(mall, BOB).content.counterparty.username, 'bob');
      assert.notEqual(RR.recordIdOf(SCOPE, ALICE), RR.recordIdOf(SCOPE, BOB));
      assert.equal(mall.store.rows.size, 2);
    });

    it('[RLRC3] a single-use accept writes it too', async () => {
      const mall = requesterMall([{ capabilityId: 'cap-one', inviteEventId: 'invite-one', mode: 'single-use' }]);
      await accept(mall, 'cap-one', ALICE);
      const rec = recordOf(mall, ALICE);
      assert.equal(rec.content.mode, 'single-use');
      assert.equal(rec.content.inviteEventId, 'invite-one');
      assert.equal(rec.content.state, 'live');
    });
  });

  describe('[CMCRL-E] ended by every teardown', () => {
    async function liveRelationship () {
      const mall = requesterMall([{ capabilityId: 'cap-one', inviteEventId: 'invite-one', mode: 'single-use' }]);
      await accept(mall, 'cap-one', ALICE);
      const access = mall.accesses.list[0];
      assert.equal(recordOf(mall, ALICE).content.state, 'live');
      return { mall, access };
    }

    it('[RLRC4] an own revoke marks it ended by self', async () => {
      const { mall, access } = await liveRelationship();
      const { fetch } = fakeFetch();
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: { id: 'rev-1', type: C.ET_REVOKE, streamIds: [SCOPE], content: { accessId: access.id } },
        selfIdentity: SELF,
        deps: { mall, fetch, triggerAccess: { canDeleteAccess: () => true } },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      const rec = recordOf(mall, ALICE);
      assert.equal(rec.content.state, 'ended');
      assert.equal(rec.content.endedBy, 'self');
      assert.equal(typeof rec.content.endedAt, 'number');
      assert.equal(rec.modifiedBy, 'system');
    });

    it('[RLRC5] a revoke received from the counterparty marks it ended by the counterparty', async () => {
      const { mall, access } = await liveRelationship();
      const r = await handleIncomingRevoke({
        userId: 'u1',
        event: { id: 'in-rev-1', type: C.ET_REVOKE, streamIds: [C.NS_INBOX], createdBy: access.id, content: { accessId: 'their-id', from: ALICE } },
        deps: { mall },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.ok(r.deletedAccessIds.includes(access.id));
      const rec = recordOf(mall, ALICE);
      assert.equal(rec.content.state, 'ended');
      assert.equal(rec.content.endedBy, 'counterparty');
    });

    it('[RLRC6] accesses.delete marks it ended by self', async () => {
      const { mall, access } = await liveRelationship();
      await mall.accesses.delete('u1', { id: access.id });
      const { fetch } = fakeFetch();
      const hook = createAccessesDeletePostHook({ mall, fetch });
      await hook('u1', [access]);
      const rec = recordOf(mall, ALICE);
      assert.equal(rec.content.state, 'ended');
      assert.equal(rec.content.endedBy, 'self');
    });

    it('[RLRCC] an accepter-side grant (no capabilityId key) has no record and its end touches none', async () => {
      const { mall } = await liveRelationship();
      const grant = { id: 'acc-grant', type: 'shared', clientData: { cmc: { role: 'counterparty', scopeStreamId: SCOPE, counterparty: ALICE } } };
      const r = await RR.recordEnd({ userId: 'u1', access: grant, endedBy: 'self', deps: { mall } });
      assert.equal(r.skipped, 'not-requester-side');
      assert.equal(recordOf(mall, ALICE).content.state, 'live');
    });
  });

  describe('[CMCRL-R] revived, ordered, healed, moved', () => {
    it('[RLRC7] a re-accept revives the same event; a re-pairing keeps it live with the new invite', async () => {
      const mall = requesterMall([
        { capabilityId: 'cap-1', inviteEventId: 'invite-1', mode: 'single-use' },
        { capabilityId: 'cap-2', inviteEventId: 'invite-2', mode: 'single-use' },
        { capabilityId: 'cap-3', inviteEventId: 'invite-3', mode: 'single-use' },
      ]);
      await accept(mall, 'cap-1', ALICE, 'grant-a');
      const id = RR.recordIdOf(SCOPE, ALICE);
      // Re-pairing: the same account accepts another invite on the scope.
      await accept(mall, 'cap-2', ALICE, 'grant-b');
      assert.equal(mall.store.rows.size, 1, 'the same record');
      assert.equal(mall.store.rows.get(id).content.inviteEventId, 'invite-2');
      assert.equal(mall.store.rows.get(id).content.state, 'live');
      // Ended, then accepted again: the same event id, live again, no end fields.
      const end = await RR.recordEnd({ userId: 'u1', access: mall.accesses.list[0], endedBy: 'self', deps: { mall, now: () => Date.now() / 1000 } });
      assert.equal(end.written, 'updated', JSON.stringify(end));
      assert.equal(mall.store.rows.get(id).content.state, 'ended');
      await mall.accesses.delete('u1', { id: mall.accesses.list[0].id });
      // Through a new invite: a consumed single-use link takes no other accept.
      await accept(mall, 'cap-3', ALICE, 'grant-c');
      const rec = mall.store.rows.get(id);
      assert.equal(mall.store.rows.size, 1);
      assert.equal(rec.content.state, 'live');
      assert.equal(rec.content.endedAt, undefined);
      assert.equal(rec.content.endedBy, undefined);
      assert.equal(rec.content.inviteEventId, 'invite-3');
    });

    it('[RLRC8] an end older than the latest accept is not applied', async () => {
      const mall = requesterMall([]);
      const deps = { mall, now: () => 1000 };
      const w = await RR.recordAccept({ userId: 'u1', scopeStreamId: SCOPE, appCode: 'my-app', counterparty: ALICE, inviteEventId: null, mode: null, membership: false, features: { chat: false, systemMessaging: true }, deps });
      assert.equal(w.written, 'created');
      const late = await RR.endRecord({ userId: 'u1', scopeStreamId: SCOPE, counterparty: ALICE, endedBy: 'counterparty', deps: { mall, now: () => 999 } });
      assert.equal(late.skipped, 'accepted-since');
      assert.equal(recordOf(mall, ALICE).content.state, 'live');
      const on = await RR.endRecord({ userId: 'u1', scopeStreamId: SCOPE, counterparty: ALICE, endedBy: 'counterparty', deps: { mall, now: () => 1001 } });
      assert.equal(on.written, 'updated');
      const again = await RR.endRecord({ userId: 'u1', scopeStreamId: SCOPE, counterparty: ALICE, endedBy: 'self', deps: { mall, now: () => 1002 } });
      assert.equal(again.skipped, 'already-ended', 'the first end stands');
      assert.equal(recordOf(mall, ALICE).content.endedBy, 'counterparty');
      // Skipped: an accept whose scope could not be resolved.
      const unknown = await RR.recordAccept({ userId: 'u1', scopeStreamId: ':_cmc:apps:unknown', appCode: 'unknown', counterparty: BOB, inviteEventId: null, mode: null, membership: false, features: { chat: true, systemMessaging: true }, deps });
      assert.equal(unknown.skipped, 'scope-unknown');
    });

    it('[RLRCA] a member mint that finds no relationship marks a stale live record ended (unknown)', async () => {
      const TEAM = ':_cmc:apps:practice:team-a';
      const mall = requesterMall([]);
      await RR.recordAccept({ userId: 'g1', scopeStreamId: TEAM, appCode: 'practice', counterparty: ALICE, inviteEventId: 'inv', mode: 'open-link', membership: false, features: { chat: false, systemMessaging: true }, deps: { mall } });
      const membership = { id: 'acc-membership', type: 'shared', clientData: { cmc: { role: C.ROLE_MEMBER, scopeStreamId: TEAM, counterparty: { username: 'dr-amy', host: 'member.example.com' } } } };
      const gate = await resolveMintTarget({
        userId: 'g1',
        membershipAccess: membership,
        triggerStreamIds: [TEAM],
        content: { counterparty: ALICE },
        deps: { mall, options: { ...C.MEMBER_ACCESS_CONFIG_DEFAULTS } },
      });
      assert.equal(gate.ok, false);
      assert.equal(gate.reason, CmcErrorIds.MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND);
      const rec = mall.store.rows.get(RR.recordIdOf(TEAM, ALICE));
      assert.equal(rec.content.state, 'ended');
      assert.equal(rec.content.endedBy, 'unknown');

      // A case variant of a patient the group holds finds the relationship:
      // the live record is never reached by the self-heal.
      const mall2 = requesterMall([]);
      await RR.recordAccept({ userId: 'g1', scopeStreamId: TEAM, appCode: 'practice', counterparty: ALICE, inviteEventId: 'inv', mode: 'open-link', membership: false, features: { chat: false, systemMessaging: true }, deps: { mall: mall2 } });
      mall2.accesses.list.push({ id: 'acc-alice', type: 'shared', clientData: { cmc: { role: 'counterparty', scopeStreamId: TEAM, capabilityId: null, counterparty: { ...ALICE } } } });
      for (const username of ['ALICE', 'Alice']) {
        const g = await resolveMintTarget({
          userId: 'g1',
          membershipAccess: membership,
          triggerStreamIds: [TEAM],
          content: { counterparty: { username, host: ALICE.host } },
          deps: { mall: mall2, options: { ...C.MEMBER_ACCESS_CONFIG_DEFAULTS } },
        });
        assert.equal(g.ok, false);
        assert.equal(g.detail?.reason, 'handshake-incomplete', username + ': the relationship is found: ' + JSON.stringify(g));
        assert.equal(mall2.store.rows.get(RR.recordIdOf(TEAM, ALICE)).content.state, 'live', username);
      }
      // A stored record that names another counterparty is never ended through
      // this id: the lookup passes over it (it is that counterparty's record).
      const id = RR.recordIdOf(TEAM, ALICE);
      mall2.store.rows.get(id).content.counterparty = { username: 'mallory', host: ALICE.host };
      const mismatch = await RR.endRecord({ userId: 'g1', scopeStreamId: TEAM, counterparty: ALICE, endedBy: 'unknown', deps: { mall: mall2 } });
      assert.equal(mismatch.skipped, 'no-record');
      assert.equal(mall2.store.rows.get(id).content.state, 'live');
    });

    it('[RLRCB] a record the owner deleted keeps its id: the next accept writes at the next id, which the lookup then finds', async () => {
      const mall = requesterMall([
        { capabilityId: 'cap-one', inviteEventId: 'invite-one', mode: 'single-use' },
        { capabilityId: 'cap-two', inviteEventId: 'invite-two', mode: 'single-use' },
      ]);
      await accept(mall, 'cap-one', ALICE);
      const base = RR.recordIdOf(SCOPE, ALICE);
      mall.store.remove(base);
      await RR.recordEnd({ userId: 'u1', access: mall.accesses.list[0], endedBy: 'self', deps: { mall } });
      await mall.accesses.delete('u1', { id: mall.accesses.list[0].id });
      await accept(mall, 'cap-two', ALICE, 'grant-z');
      const next = RR.recordIdOf(SCOPE, ALICE, 1);
      assert.equal(next, base + '_1');
      assert.equal(mall.store.rows.get(next).content.state, 'live');
      const found = await RR.findRecord({ mall }, 'u1', SCOPE, ALICE);
      assert.equal(found.record.eventId, next);
      // Every id taken: nothing written, said in the outcome.
      for (let n = 1; n <= 3; n++) mall.store.remove(RR.recordIdOf(SCOPE, ALICE, n));
      const none = await RR.recordAccept({ userId: 'u1', scopeStreamId: SCOPE, appCode: 'my-app', counterparty: ALICE, inviteEventId: null, mode: null, membership: false, features: { chat: true, systemMessaging: true }, deps: { mall } });
      assert.equal(none.skipped, 'ids-taken');
    });

    it('[RLRCE] the deletion record at the base id removed past its retention: the live record at the next id is still the one found, ended, revived and narrowed', async () => {
      const mall = requesterMall([
        { capabilityId: 'cap-one', inviteEventId: 'invite-one', mode: 'single-use' },
        { capabilityId: 'cap-two', inviteEventId: 'invite-two', mode: 'single-use' },
      ]);
      await accept(mall, 'cap-one', ALICE);
      const base = RR.recordIdOf(SCOPE, ALICE);
      mall.store.remove(base);
      await mall.accesses.delete('u1', { id: mall.accesses.list[0].id });
      await accept(mall, 'cap-two', ALICE, 'grant-z');
      const next = RR.recordIdOf(SCOPE, ALICE, 1);
      assert.equal(mall.store.rows.get(next).content.state, 'live');
      // The purge removes the deletion record: the base id holds nothing.
      mall.store.rows.delete(base);
      const found = await RR.findRecord({ mall }, 'u1', SCOPE, ALICE);
      assert.equal(found.record?.eventId, next, 'the record at the next id is found');
      assert.equal(found.freeId, null);
      // reach turned off on that record
      mall.store.rows.get(next).content.features.reach = true;
      const access = mall.accesses.list[0];
      const off = await RR.recordReachOff({ userId: 'u1', access, deps: { mall } });
      assert.equal(off.eventId, next, JSON.stringify(off));
      assert.equal(off.written, 'updated');
      assert.equal(mall.store.rows.get(next).content.features.reach, false);
      // ended
      const end = await RR.recordEnd({ userId: 'u1', access, endedBy: 'self', deps: { mall } });
      assert.equal(end.eventId, next, JSON.stringify(end));
      assert.equal(mall.store.rows.get(next).content.state, 'ended');
      // revived in place: no second record at the free base id
      const again = await RR.recordAccept({ userId: 'u1', scopeStreamId: SCOPE, appCode: 'my-app', counterparty: ALICE, inviteEventId: null, mode: null, membership: false, features: { chat: true, systemMessaging: true }, deps: { mall } });
      assert.deepEqual([again.eventId, again.written], [next, 'updated'], JSON.stringify(again));
      assert.equal(mall.store.rows.get(next).content.state, 'live');
      assert.equal(mall.store.rows.has(base), false, 'no second record');
      // With no record at any id, the first free id is where a new one goes.
      mall.store.rows.delete(next);
      const empty = await RR.findRecord({ mall }, 'u1', SCOPE, ALICE);
      assert.deepEqual(empty, { record: null, freeId: base });
    });
  });

  describe('[CMCRL-S] two identities with one slug', () => {
    it('[SLGCC] each keeps its own record: none is rewritten or ended through the other', async () => {
      const DOTTED = { username: 'bob', host: 'a.b-c' };
      const DASHED = { username: 'bob', host: 'a-b.c' };
      assert.equal(RR.recordIdOf(SCOPE, DOTTED), RR.recordIdOf(SCOPE, DASHED), 'one record id for both');
      const mall = requesterMall([]);
      const base = { userId: 'u1', scopeStreamId: SCOPE, appCode: 'my-app', inviteEventId: null, mode: null, membership: false, features: { chat: true, systemMessaging: true }, deps: { mall } };
      const first = await RR.recordAccept({ ...base, counterparty: DOTTED });
      assert.equal(first.eventId, RR.recordIdOf(SCOPE, DOTTED));
      const second = await RR.recordAccept({ ...base, counterparty: DASHED });
      assert.equal(second.written, 'created');
      assert.equal(second.eventId, RR.recordIdOf(SCOPE, DASHED, 1));
      assert.deepEqual(mall.store.rows.get(first.eventId).content.counterparty, DOTTED, 'the first record is unchanged');

      // Ending one never ends the other.
      const ended = await RR.endRecord({ userId: 'u1', scopeStreamId: SCOPE, counterparty: DASHED, endedBy: 'self', endedAt: Date.now() / 1000 + 10, deps: { mall } });
      assert.equal(ended.eventId, second.eventId);
      assert.equal(mall.store.rows.get(first.eventId).content.state, 'live');
      assert.equal(mall.store.rows.get(second.eventId).content.state, 'ended');

      // The same identity accepting again after its end: updated in place, live.
      const again = await RR.recordAccept({ ...base, counterparty: DASHED, deps: { mall, now: () => Date.now() / 1000 + 20 } });
      assert.equal(again.eventId, second.eventId);
      assert.equal(again.written, 'updated');
      assert.equal(mall.store.rows.get(second.eventId).content.state, 'live');
      assert.equal(mall.store.rows.size, 2);
    });
  });

  describe('[CMCRL-G] server-owned', () => {
    it('[RLRCD] a client create of the record is refused for every token; dispatch ignores the type', async () => {
      const errors = {
        forbidden (message, details) { const e = new Error(message); e.details = details; return e; },
        invalidOperation (message, details) { const e = new Error(message); e.details = details; return e; },
      };
      const guard = hooks.createMemberRevokeWriteGuardHook({ errors });
      const err = await new Promise((resolve) => guard({ newEvent: { type: C.ET_RELATIONSHIP, streamIds: [SCOPE], content: {} }, access: { isPersonal: () => true } }, {}, {}, resolve));
      assert.equal(err?.details?.id, CmcErrorIds.PROTECTED_EVENT_WRITE);
      const r = await dispatch({ userId: 'u1', event: { id: 'x', type: C.ET_RELATIONSHIP, streamIds: [SCOPE], content: {} }, deps: { mall: { events: {} }, selfIdentityFor: () => SELF } });
      assert.equal(r.status, 'skipped');
      assert.equal(r.reason, 'server-record');
    });
  });
});
