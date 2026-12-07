/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin, group accounts: the `member` role and the membership offer.
 *
 * [CMCMB] covers what a membership offer may ask, the `member` role's
 * admission across the hooks (a peer for protocol deliveries, a local actor
 * for triggers), the patient-side admission of the member stamp on
 * accesses.create and the guard against stripping it on update, and the
 * accept that mints a membership access.
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const V = require('../src/validators.ts');
const { CmcErrorIds } = require('../src/errorIds.ts');
const hooks = require('../src/hooks.ts');
const { createInboxWriteHook } = require('../src/inboxWriteHook.ts');
const { dispatch } = require('../src/dispatch.ts');
const { selectRelationshipAccess } = require('../src/relationshipKey.ts');
const { handleAccept } = require('../src/handleAccept.ts');
const { handleIncomingAccept } = require('../src/handleIncomingAccept.ts');
const { handleRevoke } = require('../src/handleRevoke.ts');
const { handleIncomingRevoke } = require('../src/handleIncomingRevoke.ts');
const { handleSystemAlert } = require('../src/handleSystem.ts');
const { handleChat } = require('../src/handleChat.ts');
const { handleIncomingBackChannel } = require('../src/handleIncomingBackChannel.ts');
const { createAccessesDeletePostHook } = require('../src/accessesDeleteHook.ts');
const { assertOutboundUrl, fakeUpdateWithMerge } = require('./_fake-assertions.cjs');

function fakeErrors () {
  const captured = [];
  return {
    captured,
    factory: {
      invalidOperation (message, details) {
        const e = new Error(message); e.details = details; e.kind = 'invalidOperation'; captured.push(e); return e;
      },
      forbidden (message, details) {
        const e = new Error(message); e.details = details; e.kind = 'forbidden'; captured.push(e); return e;
      },
    },
  };
}

function run (mw, context, params, result) {
  return new Promise((resolve) => { mw(context, params, result, (err) => resolve(err)); });
}

function fakeFetch (responses) {
  const calls = [];
  let idx = 0;
  return {
    fetch (url, init) {
      assertOutboundUrl(url, init);
      calls.push({ url, init });
      const spec = Array.isArray(responses) ? responses[idx++] : responses;
      if (spec instanceof Error) return Promise.reject(spec);
      return Promise.resolve({
        status: spec.status,
        ok: spec.status >= 200 && spec.status < 300,
        async json () { return spec.body; },
        async text () { return JSON.stringify(spec.body); },
      });
    },
    calls,
  };
}

const MEMBER_ID = { username: 'dr-amy', host: 'member.example.com' };
const GROUP_ID = { username: 'practice', host: 'group.example.com' };
const TEAM_A = ':_cmc:apps:practice:team-a';

const MEMBERSHIP_ACCESS = {
  id: 'acc-membership',
  type: 'shared',
  clientData: {
    cmc: {
      role: 'member',
      appCode: 'practice',
      scopeStreamId: TEAM_A,
      counterparty: { ...MEMBER_ID, apiEndpoint: 'https://member-bc-tok@member.example.com/', remoteCollectorStreamId: TEAM_A + ':collectors:practice--group-example-com' },
      membership: { approvedBy: null, requestedScopes: [TEAM_A] },
    },
  },
};

const MEMBERSHIP_OFFER_REQUEST = {
  title: { en: 'Join team A' },
  description: { en: 'd' },
  consent: { en: 'c' },
  membership: true,
  permissions: [{ streamId: TEAM_A, level: 'contribute' }],
};

describe('[CMCMB] cmc group accounts: the member role and the membership offer', () => {
  // The accept validates account-stream permissions, which needs the
  // account-stream schema a live server loads at start.
  before(async () => {
    require('test-helpers/src/api-server-tests-config.ts');
    await require('business/src/system-streams/index.ts').init();
  });

  describe('[CMCMB-OFFER] what a membership offer may ask', () => {
    it('[MB01] request.membership is a boolean; the admissible offer validates', () => {
      assert.equal(V.validate('consent/request-cmc', { to: null, request: MEMBERSHIP_OFFER_REQUEST }).valid, true);
      const bad = V.validate('consent/request-cmc', { to: null, request: { ...MEMBERSHIP_OFFER_REQUEST, membership: 'yes' } });
      assert.equal(bad.valid, false);
      assert.ok(bad.errors.some((e) => e.includes('membership')));
    });

    it('[MB02] the inbox, the star, a chats leaf, manage, a feature permission and a delegable type are violations', () => {
      const cases = [
        { permissions: [{ streamId: ':_cmc:inbox', level: 'read' }] },
        { permissions: [{ streamId: '*', level: 'read' }] },
        { permissions: [{ streamId: TEAM_A + ':chats', level: 'read' }] },
        { permissions: [{ streamId: TEAM_A + ':collectors:x--y', level: 'contribute' }] },
        { permissions: [{ streamId: TEAM_A, level: 'manage' }] },
        { permissions: [{ streamId: TEAM_A, level: 'create-only' }] },
        { permissions: [{ streamId: TEAM_A, level: 'read' }, { feature: 'selfRevoke', setting: 'forbidden' }] },
        { permissions: [{ streamId: TEAM_A, level: 'read' }], accessType: 'app' },
        { permissions: [{ streamId: TEAM_A + ' victim', level: 'read' }] },
        { permissions: [{ streamId: TEAM_A + '\tvictim', level: 'read' }] },
      ];
      for (const c of cases) {
        const violations = V.membershipOfferViolations({ ...MEMBERSHIP_OFFER_REQUEST, ...c });
        assert.ok(violations.length > 0, 'expected a violation for ' + JSON.stringify(c));
      }
      assert.deepEqual(V.membershipOfferViolations({ ...MEMBERSHIP_OFFER_REQUEST, accessType: 'shared' }), []);
      assert.deepEqual(V.membershipOfferViolations({ ...MEMBERSHIP_OFFER_REQUEST, permissions: [{ streamId: TEAM_A, level: 'read' }] }), []);
    });

    it('[MB03] the offer hook refuses a violation with cmc-membership-permissions-invalid and forces allowUserChoice + chat off', async () => {
      const { factory } = fakeErrors();
      const mw = hooks.createMembershipOfferHook({ errors: factory });
      const refused = { newEvent: { type: 'consent/request-cmc', content: { to: null, request: { ...MEMBERSHIP_OFFER_REQUEST, permissions: [{ streamId: ':_cmc:inbox', level: 'read' }] } } } };
      const err = await run(mw, refused, {}, {});
      assert.equal(err?.details?.id, CmcErrorIds.MEMBERSHIP_PERMISSIONS_INVALID);

      const ctx = { newEvent: { type: 'consent/request-cmc', content: { to: null, request: { ...MEMBERSHIP_OFFER_REQUEST, allowUserChoice: false, features: { chat: true, systemMessaging: true } } } } };
      assert.equal(await run(mw, ctx, {}, {}), undefined);
      assert.equal(ctx.newEvent.content.request.allowUserChoice, true);
      assert.deepEqual(ctx.newEvent.content.request.features, { chat: false, systemMessaging: true });

      // An ordinary offer is left as sent.
      const plain = { newEvent: { type: 'consent/request-cmc', content: { to: null, request: { ...MEMBERSHIP_OFFER_REQUEST, membership: false, allowUserChoice: false } } } };
      assert.equal(await run(mw, plain, {}, {}), undefined);
      assert.equal(plain.newEvent.content.request.allowUserChoice, false);
    });

    it('[MB04] a client write of consent/member-revoke-cmc is refused for every token, personal included', async () => {
      const { factory } = fakeErrors();
      const mw = hooks.createMemberRevokeWriteGuardHook({ errors: factory });
      const err = await run(mw, { newEvent: { type: 'consent/member-revoke-cmc', content: {} }, access: { isPersonal: () => true } }, {}, {});
      assert.equal(err?.kind, 'forbidden');
      assert.equal(err?.details?.id, CmcErrorIds.PROTECTED_EVENT_WRITE);
      assert.equal(await run(mw, { newEvent: { type: 'consent/member-access-cmc', content: {} } }, {}, {}), undefined);
    });
  });

  describe('[CMCMB-STAMP] the member stamp on the patient core', () => {
    const GRANT = {
      id: 'acc-grant',
      type: 'app',
      clientData: {
        cmc: {
          role: 'counterparty',
          appCode: 'practice',
          scopeStreamId: TEAM_A,
          counterparty: { ...GROUP_ID, apiEndpoint: 'https://group-bc-tok@group.example.com/', remoteChatStreamId: TEAM_A + ':chats:x', remoteCollectorStreamId: TEAM_A + ':collectors:x' },
          backChannelApiEndpoint: 'https://group-bc-tok@group.example.com/',
        },
      },
    };
    const PAYLOAD = { role: 'member-child', member: { ...MEMBER_ID } };

    it('[MB10] a delegable grant may create a child with exactly the member stamp; the stored stamp is built from the grant, field by field, with no URL userinfo', async () => {
      const { factory } = fakeErrors();
      const mw = hooks.createAccessCreateForgePreventionHook({ errors: factory });
      const params = { type: 'shared', permissions: [], clientData: { cmc: PAYLOAD, other: 1 } };
      assert.equal(await run(mw, { access: GRANT }, params, {}), undefined);
      assert.deepEqual(params.clientData, {
        other: 1,
        cmc: {
          role: 'member-child',
          member: MEMBER_ID,
          group: GROUP_ID,
          viaAccessId: 'acc-grant',
          scopeStreamId: TEAM_A,
          appCode: 'practice',
        },
      });
      const serialized = JSON.stringify(params.clientData);
      assert.equal(serialized.includes('tok'), false, 'no token from the grant reaches the child: ' + serialized);
      assert.equal(/[a-z]+:\/\/[^/]*@/.test(serialized), false, 'no URL with userinfo in the child clientData');
    });

    it('[MB11] the stamp is refused for a non-delegable grant, a non-grant caller and a personal token (cmc-clientdata-cmc-forbidden)', async () => {
      const { factory } = fakeErrors();
      const mw = hooks.createAccessCreateForgePreventionHook({ errors: factory });
      for (const access of [
        { ...GRANT, type: 'shared' },
        { id: 'x', type: 'app', clientData: {} },
        { id: 'p', type: 'personal', isPersonal: () => true },
        { ...GRANT, clientData: { cmc: { ...GRANT.clientData.cmc, role: 'member' } } },
        undefined,
      ]) {
        const err = await run(mw, { access }, { clientData: { cmc: PAYLOAD } }, {});
        assert.equal(err?.details?.id, CmcErrorIds.CLIENTDATA_CMC_FORBIDDEN, JSON.stringify(access));
      }
    });

    it('[MB12] a payload that is not exactly the member stamp is refused with cmc-member-stamp-invalid', async () => {
      const { factory } = fakeErrors();
      const mw = hooks.createAccessCreateForgePreventionHook({ errors: factory });
      const bad = [
        { role: 'counterparty', member: MEMBER_ID },
        { role: 'member-child', member: MEMBER_ID, group: GROUP_ID },
        { role: 'member-child', member: { username: 'a' } },
        { role: 'member-child', member: { ...MEMBER_ID, apiEndpoint: 'https://t@x/' } },
        { role: 'member-child', member: { username: '', host: 'h' } },
        { role: 'member-child', member: { username: 'a'.repeat(201), host: 'h' } },
        { role: 'member-child', member: { username: 'dr amy', host: 'h' } },
        { role: 'member-child', member: { username: 'amy\n<script>', host: 'h' } },
        { role: 'member-child', member: { username: 'amy', host: 'h\x7f' } },
        { role: 'member-child', member: { username: 'amy\u202e', host: 'h' } },
        { role: 'member-child', member: { username: 'a\u200bmy', host: 'h' } },
        { role: 'member-child', member: { username: 'amy\x85', host: 'h' } },
        { role: 'member-child', member: { username: '\u2066amy', host: 'h' } },
        { role: 'member-child', member: { username: 'amy', host: 'h\ufeff' } },
        { role: 'member-child' },
        'member-child',
      ];
      for (const cmc of bad) {
        const err = await run(mw, { access: GRANT }, { clientData: { cmc } }, {});
        assert.equal(err?.details?.id, CmcErrorIds.MEMBER_STAMP_INVALID, JSON.stringify(cmc));
      }
      // A stamped child holds named data streams only.
      for (const permissions of [[{ streamId: '*', level: 'read' }], [{ streamId: ':_cmc:inbox', level: 'read' }]]) {
        const err = await run(mw, { access: GRANT }, { permissions, clientData: { cmc: PAYLOAD } }, {});
        assert.equal(err?.details?.id, CmcErrorIds.MEMBER_STAMP_INVALID, JSON.stringify(permissions));
      }
    });

    it('[MB13] an update that would remove the stamp ({ cmc: null }, { clientData: null }) is refused; other clientData keys and an untouched clientData pass', async () => {
      const { factory } = fakeErrors();
      const guard = hooks.createAccessUpdateStampGuardHook({ errors: factory });
      const target = { id: 'child', clientData: { cmc: { role: 'member-child' } } };
      for (const clientData of [{ cmc: null }, null, { cmc: undefined }]) {
        const err = await run(guard, {}, { id: 'child', update: { clientData }, targetAccess: target }, {});
        assert.equal(err?.details?.id, CmcErrorIds.CLIENTDATA_CMC_FORBIDDEN, JSON.stringify(clientData));
      }
      assert.equal(await run(guard, {}, { id: 'child', update: { clientData: { other: 1 } }, targetAccess: target }, {}), undefined, 'another key merges beside the stamp');
      assert.equal(await run(guard, {}, { id: 'child', update: { name: 'n' }, targetAccess: target }, {}), undefined);
      assert.equal(await run(guard, {}, { id: 'plain', update: { clientData: null }, targetAccess: { id: 'plain', clientData: { x: 1 } } }, {}), undefined);
    });
  });

  describe('[CMCMB-PEER] a member is a peer for protocol deliveries', () => {
    it('[MB20] the inbox admits a membership access for the inbox types and stamps content.from from its identity', async () => {
      const { factory } = fakeErrors();
      const mw = createInboxWriteHook({ errors: factory });
      for (const type of C.EVENT_TYPES_INBOX) {
        const ctx = { newEvent: { streamIds: [':_cmc:inbox'], type, content: { from: { username: 'forged', host: 'evil' }, accessId: 'x' } }, access: MEMBERSHIP_ACCESS };
        assert.equal(await run(mw, ctx, {}, {}), undefined, type);
        assert.deepEqual(ctx.newEvent.content.from, MEMBER_ID);
      }
      const err = await run(mw, { newEvent: { streamIds: [':_cmc:inbox'], type: 'consent/accept-cmc', content: {} }, access: MEMBERSHIP_ACCESS }, {}, {});
      assert.equal(err?.details?.id, 'cmc-event-type-not-allowed');
    });

    it('[MB21] a member\'s chat off a patient chat stream, a user alert or ack are refused with cmc-member-channel-not-supported; a scope request passes', async () => {
      const { factory } = fakeErrors();
      const gate = hooks.createCounterpartyFeatureGateHook({ errors: factory });
      for (const type of [C.ET_CHAT, C.ET_SYSTEM_ALERT, C.ET_SYSTEM_ACK]) {
        const err = await run(gate, { newEvent: { type, streamIds: [TEAM_A + ':collectors:x'] }, access: MEMBERSHIP_ACCESS }, {}, {});
        assert.equal(err?.kind, 'forbidden', type);
        assert.equal(err?.details?.id, CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED, type);
      }
      assert.equal(await run(gate, { newEvent: { type: C.ET_SYSTEM_SCOPE_REQUEST }, access: MEMBERSHIP_ACCESS }, {}, {}), undefined);
      // The member stamp on a from-carrying write comes from the membership.
      const stamp = hooks.createCounterpartyFromStampingHook({ errors: factory });
      const ctx = { newEvent: { type: C.ET_SYSTEM_SCOPE_REQUEST, streamIds: [TEAM_A + ':collectors:x'], content: { from: { username: 'forged', host: 'evil' } } }, access: MEMBERSHIP_ACCESS };
      assert.equal(await run(stamp, ctx, {}, {}), undefined);
      assert.deepEqual(ctx.newEvent.content.from, MEMBER_ID);
    });

    it('[MB22] dispatch treats an event a membership access wrote as peer-delivered (no outbound ping-pong)', async () => {
      const calls = [];
      const mall = {
        accesses: { async get () { return [MEMBERSHIP_ACCESS]; } },
        events: {
          async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); },
          async getOne () { return { id: 'ev1', type: C.ET_SYSTEM_SCOPE_REQUEST, content: {} }; },
          async update (u, e) { calls.push(e); },
        },
      };
      const { fetch, calls: outbound } = fakeFetch({ status: 201, body: {} });
      const r = await dispatch({
        userId: 'group',
        event: { id: 'ev1', type: C.ET_SYSTEM_SCOPE_REQUEST, streamIds: [TEAM_A + ':collectors:x'], createdBy: 'acc-membership caller-1', content: { newPermissions: [{ streamId: 'a', level: 'read' }] } },
        deps: { mall, fetch, selfIdentityFor: () => GROUP_ID, enqueueRetries: false },
      });
      assert.deepEqual({ status: r.status, reason: r.reason }, { status: 'skipped', reason: 'cmc-incoming-from-peer' });
      assert.equal(outbound.length, 0);
    });

    it('[MB23] selectRelationshipAccess takes a list of roles; the group resolves a membership with both', () => {
      const accesses = [MEMBERSHIP_ACCESS, { id: 'other', clientData: { cmc: { role: 'counterparty', scopeStreamId: TEAM_A, counterparty: { username: 'pat', host: 'p.example.com' } } } }];
      const key = { username: MEMBER_ID.username, hostSlug: 'member-example-com' };
      assert.equal(selectRelationshipAccess({ accesses, counterparty: key, scopeStreamId: TEAM_A }), null, 'counterparty only by default');
      assert.equal(selectRelationshipAccess({ accesses, role: C.RELATIONSHIP_ROLES, counterparty: key, scopeStreamId: TEAM_A })?.id, 'acc-membership');
      assert.equal(selectRelationshipAccess({ accesses, role: 'member', counterparty: key, scopeStreamId: TEAM_A })?.id, 'acc-membership');
    });

    it('[MB24] the member\'s back-channel delivery stamps the membership access on the group side', async () => {
      const updates = [];
      const mall = { accesses: { async get () { return [{ ...MEMBERSHIP_ACCESS, clientData: { cmc: { ...MEMBERSHIP_ACCESS.clientData.cmc, counterparty: MEMBER_ID } } }]; }, async update (u, p) { updates.push(p); return null; } } };
      const r = await handleIncomingBackChannel({
        userId: 'group',
        event: { type: C.ET_BACK_CHANNEL, streamIds: [':_cmc:inbox'], content: { from: MEMBER_ID, apiEndpoint: 'https://bc-tok@member.example.com/', remoteCollectorStreamId: TEAM_A + ':collectors:practice--group-example-com', scopeStreamId: TEAM_A } },
        deps: { mall },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(updates[0].id, 'acc-membership');
      assert.equal(updates[0].update.clientData.cmc.role, 'member', 'the role is kept');
      assert.equal(updates[0].update.peerEndpoints.counterparty, 'https://bc-tok@member.example.com/');
      assert.equal(updates[0].update.clientData.cmc.counterparty.apiEndpoint, 'https://member.example.com/');
    });

    it('[MB25] one account holding both roles under one scope: a back-channel stamps the access it was written with, and a revoke tears down same-role siblings only', async () => {
      const both = { username: 'staff', host: 'member.example.com' };
      const membership = { id: 'acc-m', created: 2, clientData: { cmc: { role: 'member', scopeStreamId: TEAM_A, counterparty: both } } };
      const patientRel = { id: 'acc-p', created: 1, clientData: { cmc: { role: 'counterparty', scopeStreamId: TEAM_A, counterparty: both } } };
      const updates = [];
      const mall = { accesses: { async get () { return [membership, patientRel]; }, async update (u, p) { updates.push(p); return null; } } };
      const content = { from: both, apiEndpoint: 'https://g@patient.example.com/', scopeStreamId: TEAM_A, remoteCollectorStreamId: TEAM_A + ':collectors:x' };
      let r = await handleIncomingBackChannel({ userId: 'group', event: { type: C.ET_BACK_CHANNEL, streamIds: [':_cmc:inbox'], createdBy: 'acc-p caller', content }, deps: { mall } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(updates[0].id, 'acc-p', 'bound to the writer, not the newest same-identity access');
      r = await handleIncomingBackChannel({ userId: 'group', event: { type: C.ET_BACK_CHANNEL, streamIds: [':_cmc:inbox'], createdBy: 'acc-m', content }, deps: { mall } });
      assert.equal(updates[1].id, 'acc-m');
      const deleted = [];
      const mall2 = { accesses: { async get () { return [membership, patientRel]; }, async delete (u, p) { deleted.push(p.id); } }, events: { async updateWithMerge () { return null; }, async getOne () { return null; }, async update () {} } };
      const rr = await handleIncomingRevoke({ userId: 'group', event: { type: C.ET_REVOKE, streamIds: [':_cmc:inbox'], createdBy: 'acc-m', content: {} }, deps: { mall: mall2 } });
      assert.deepEqual(rr.deletedAccessIds, ['acc-m'], 'the patient relationship of the same person stays');
    });
  });

  describe('[CMCMB-CHAT] a member replies on a patient chat stream of its teams', () => {
    const PATIENT_ID = { username: 'pat', host: 'patient.example.com' };
    const PATIENT_SLUG = 'pat--patient-example-com';
    const MEMBER_SLUG = 'dr-amy--member-example-com';
    const PATIENT_CHAT = TEAM_A + ':chats:' + PATIENT_SLUG;
    // The membership as the request sees it: its AccessLogic answers the level.
    const membershipWith = (levelOk, over = {}) => ({ ...MEMBERSHIP_ACCESS, canUpdateEventsOnStream: async (s) => levelOk && s.startsWith(TEAM_A), ...over });
    const RELATIONSHIP = {
      id: 'acc-rel',
      type: 'shared',
      clientData: { cmc: { role: 'counterparty', appCode: 'practice', scopeStreamId: TEAM_A, features: { chat: true, systemMessaging: true }, counterparty: { ...PATIENT_ID, apiEndpoint: 'https://patient.example.com/', remoteChatStreamId: TEAM_A + ':chats:practice--group-example-com' } } },
      peerEndpoints: { counterparty: 'https://grant-tok@patient.example.com/' },
    };
    const OTHER_MEMBERSHIP = { id: 'acc-other-m', clientData: { cmc: { role: 'member', scopeStreamId: TEAM_A, counterparty: { username: 'dr-bob', host: 'member.example.com' } } } };
    function chatBudget (allowed = Infinity) {
      const taken = [];
      return {
        taken,
        async reserve (kind, id) { taken.push([kind, id]); return taken.length <= allowed ? { ok: true } : { ok: false, retryAfterSeconds: 7 }; },
      };
    }
    function errorsWith429 () {
      const e = fakeErrors();
      e.factory.tooManyAttempts = (retryAfterSeconds, options) => { const err = new Error(options.message); err.details = options.data; err.kind = 'tooManyAttempts'; err.retryAfterSeconds = retryAfterSeconds; return err; };
      return e;
    }
    const gateMall = { accesses: { async get () { return [MEMBERSHIP_ACCESS, OTHER_MEMBERSHIP, RELATIONSHIP]; } } };

    it('[MBCH1] the gate passes a member\'s chat on a patient chat stream under its team and takes one chat token', async () => {
      const { factory } = errorsWith429();
      const registry = chatBudget();
      const gate = hooks.createCounterpartyFeatureGateHook({ errors: factory, registry, mall: gateMall });
      const err = await run(gate, { user: { id: 'group' }, newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'hello' } }, access: membershipWith(true) }, {}, {});
      assert.equal(err, undefined, String(err?.message));
      assert.deepEqual(registry.taken, [['chat', 'acc-membership']]);
    });

    it('[MBCH2] still refused: the member\'s own slug, another membership, two streams, an alert, an ack, a chat update, a create-only membership', async () => {
      const { factory } = errorsWith429();
      const registry = chatBudget();
      const gate = hooks.createCounterpartyFeatureGateHook({ errors: factory, registry, mall: gateMall });
      const cases = [
        [{ type: C.ET_CHAT, streamIds: [TEAM_A + ':chats:' + MEMBER_SLUG] }, membershipWith(true), 'own-chat-stream'],
        [{ type: C.ET_CHAT, streamIds: [TEAM_A + ':chats:dr-bob--member-example-com'] }, membershipWith(true), 'chat-to-a-membership'],
        [{ type: C.ET_CHAT, streamIds: [PATIENT_CHAT, TEAM_A] }, membershipWith(true), 'one-chat-stream-only'],
        [{ type: C.ET_CHAT, streamIds: [PATIENT_CHAT] }, membershipWith(false), 'contribute-required'],
        [{ type: C.ET_CHAT, streamIds: [PATIENT_CHAT] }, { ...MEMBERSHIP_ACCESS }, 'contribute-required'],
        [{ type: C.ET_SYSTEM_ALERT, streamIds: [PATIENT_CHAT] }, membershipWith(true), undefined],
        [{ type: C.ET_SYSTEM_ACK, streamIds: [PATIENT_CHAT] }, membershipWith(true), undefined],
      ];
      for (const [newEvent, access, reason] of cases) {
        const err = await run(gate, { user: { id: 'group' }, newEvent: { ...newEvent, content: { content: 'x' } }, access }, {}, {});
        assert.equal(err?.kind, 'forbidden', JSON.stringify(newEvent));
        assert.equal(err?.details?.id, CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED, JSON.stringify(newEvent));
        assert.equal(err?.details?.reason, reason, JSON.stringify(newEvent));
      }
      // An update of a chat (the merged event, the stored one loaded): refused.
      const upd = await run(gate, { user: { id: 'group' }, oldEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT] }, newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'edited' } }, access: membershipWith(true) }, {}, {});
      assert.equal(upd?.details?.id, CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED);
      assert.deepEqual(registry.taken, [], 'no token taken for a refused write');
    });

    it('[MCHC1] the member\'s own chat stream is refused whatever the case of its stamped user name (no mall wired)', async () => {
      const { factory } = errorsWith429();
      const registry = chatBudget();
      const gate = hooks.createCounterpartyFeatureGateHook({ errors: factory, registry });
      const cmc = MEMBERSHIP_ACCESS.clientData.cmc;
      const mixedCase = membershipWith(true, { clientData: { ...MEMBERSHIP_ACCESS.clientData, cmc: { ...cmc, counterparty: { ...cmc.counterparty, username: 'Dr-Amy' } } } });
      const err = await run(gate, { user: { id: 'group' }, newEvent: { type: C.ET_CHAT, streamIds: [TEAM_A + ':chats:' + MEMBER_SLUG], content: { content: 'x' } }, access: mixedCase }, {}, {});
      assert.equal(err?.details?.id, CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED);
      assert.equal(err?.details?.reason, 'own-chat-stream');
      assert.deepEqual(registry.taken, []);
    });

    it('[MBCH3] stamp: sentBy set from the membership; the client\'s from and sentBy removed', async () => {
      const { factory } = fakeErrors();
      const early = hooks.createChatServerOwnedFieldsHook();
      const stamp = hooks.createCounterpartyFromStampingHook({ errors: factory });
      const ctx = { newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'hi', from: { ...PATIENT_ID }, sentBy: { username: 'someone-else', host: 'x' } } }, access: MEMBERSHIP_ACCESS };
      assert.equal(await run(early, ctx, {}, {}), undefined);
      assert.deepEqual(ctx.newEvent.content, { content: 'hi' }, 'nothing of the client\'s left before the content validation');
      assert.equal(await run(stamp, ctx, {}, {}), undefined);
      assert.deepEqual(ctx.newEvent.content, { content: 'hi', sentBy: MEMBER_ID });
    });

    it('[MBCH4] sentBy dropped for app and personal writers on create; kept from storage on update', async () => {
      const { factory } = fakeErrors();
      const early = hooks.createChatServerOwnedFieldsHook();
      const stamp = hooks.createCounterpartyFromStampingHook({ errors: factory });
      for (const access of [{ id: 'app', type: 'app' }, { id: 'p', type: 'personal', isPersonal: () => true }, undefined]) {
        const ctx = { newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'hi', sentBy: MEMBER_ID } }, access };
        await run(early, ctx, {}, {});
        assert.equal(ctx.newEvent.content.sentBy, undefined, JSON.stringify(access));
        ctx.newEvent.content.sentBy = MEMBER_ID;
        await run(stamp, ctx, {}, {});
        assert.equal(ctx.newEvent.content.sentBy, undefined, 'the stamping hook drops it too: ' + JSON.stringify(access));
      }
      const { preserveServerOwnedContent } = require('../src/acceptServerOwnedFieldsHook.ts');
      const stored = { type: C.ET_CHAT, content: { content: 'hi', sentBy: MEMBER_ID } };
      assert.deepEqual(preserveServerOwnedContent(stored, { type: C.ET_CHAT, content: { content: 'edited', sentBy: { username: 'x', host: 'y' } } }), { content: 'edited', sentBy: MEMBER_ID });
      assert.deepEqual(preserveServerOwnedContent({ type: C.ET_CHAT, content: { content: 'hi' } }, { type: C.ET_CHAT, content: { content: 'edited', sentBy: MEMBER_ID } }), { content: 'edited' });
    });

    it('[MBCH5] dispatch takes a member\'s chat as outbound: handleChat delivers { from: group, sentBy, content } through the group\'s relationship', async () => {
      const mall = {
        accesses: { async get () { return [MEMBERSHIP_ACCESS, RELATIONSHIP]; } },
        events: { async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); }, async getOne () { return { id: 'ch1', type: C.ET_CHAT, content: { content: 'how are you?' } }; }, async update () {} },
      };
      const { fetch, calls } = fakeFetch({ status: 201, body: { event: { id: 'remote-1' } } });
      const r = await dispatch({
        userId: 'group',
        event: { id: 'ch1', type: C.ET_CHAT, streamIds: [PATIENT_CHAT], createdBy: 'acc-membership', content: { content: 'how are you?', sentBy: MEMBER_ID } },
        deps: { mall, fetch, selfIdentityFor: () => GROUP_ID, enqueueRetries: false },
      });
      assert.equal(r.status, 'completed', JSON.stringify(r));
      assert.equal(calls.length, 1);
      const sent = JSON.parse(calls[0].init.body);
      assert.deepEqual(sent.streamIds, [TEAM_A + ':chats:practice--group-example-com']);
      assert.deepEqual(sent.content, { from: GROUP_ID, content: 'how are you?', sentBy: MEMBER_ID });
      // An owner's chat carries no sentBy (nor a malformed one).
      const { fetch: fetch2, calls: calls2 } = fakeFetch({ status: 201, body: {} });
      await handleChat({
        userId: 'group',
        triggerEvent: { id: 'ch2', type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'x', sentBy: { username: 'a b', host: 'h' } } },
        selfIdentity: GROUP_ID,
        deps: { mall, fetch: fetch2 },
      });
      assert.equal(JSON.parse(calls2[0].init.body).content.sentBy, undefined);
    });

    it('[MBCH6] patient core: a counterparty keeps a valid sentBy and has from stamped; a malformed one is dropped before the content validation', async () => {
      const { factory } = fakeErrors();
      const early = hooks.createChatServerOwnedFieldsHook();
      const stamp = hooks.createCounterpartyFromStampingHook({ errors: factory });
      const GRANT = { id: 'acc-grant', clientData: { cmc: { role: 'counterparty', counterparty: { ...GROUP_ID } } } };
      const ok = { newEvent: { type: C.ET_CHAT, streamIds: [':_cmc:apps:practice:team-a:chats:practice--group-example-com'], content: { content: 'hi', from: { username: 'forged', host: 'x' }, sentBy: MEMBER_ID } }, access: GRANT };
      await run(early, ok, {}, {});
      await run(stamp, ok, {}, {});
      assert.deepEqual(ok.newEvent.content, { content: 'hi', from: GROUP_ID, sentBy: MEMBER_ID });
      for (const bad of [{ username: 'dr amy', host: 'h' }, { username: 'a' }, { username: 'a', host: 'h', extra: 1 }, 'dr-amy', { username: 'a\u202e', host: 'h' }, { username: '', host: 'h' }]) {
        const ctx = { newEvent: { type: C.ET_CHAT, streamIds: ok.newEvent.streamIds, content: { content: 'hi', sentBy: bad } }, access: GRANT };
        await run(early, ctx, {}, {});
        assert.equal('sentBy' in ctx.newEvent.content, false, JSON.stringify(bad));
        assert.equal(V.validate(C.ET_CHAT, ctx.newEvent.content).valid, true);
      }
    });

    it('[MBCHA] a peer\'s sentBy naming one of this account\'s own members, or the account itself, is dropped (a patient cannot write as a member)', async () => {
      const early = hooks.createChatServerOwnedFieldsHook({ mall: gateMall });
      const PATIENT_BACK_CHANNEL = { id: 'acc-rel', clientData: { cmc: { role: 'counterparty', counterparty: { ...PATIENT_ID } } } };
      const deliver = async (sentBy) => {
        const ctx = { user: { id: 'group', username: GROUP_ID.username }, newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'hi', sentBy } }, access: PATIENT_BACK_CHANNEL };
        assert.equal(await run(early, ctx, {}, {}), undefined);
        return ctx.newEvent.content.sentBy;
      };
      assert.equal(await deliver({ ...MEMBER_ID }), undefined, 'a member of this group');
      assert.equal(await deliver({ username: 'DR-AMY', host: MEMBER_ID.host }), undefined, 'a member of this group, case variant');
      assert.equal(await deliver({ username: 'dr-bob', host: 'member.example.com' }), undefined, 'another member of this group');
      assert.equal(await deliver({ ...GROUP_ID }), undefined, 'the account itself');
      assert.deepEqual(await deliver({ username: 'nurse-x', host: 'elsewhere.example.org' }), { username: 'nurse-x', host: 'elsewhere.example.org' }, 'anyone else is the peer\'s statement, kept');
    });

    it('[CPWR1] a counterparty access updates, trashes or deletes only the channel messages it wrote (createdBy, any serial or caller id)', async () => {
      const { factory } = fakeErrors();
      const updGuard = hooks.createEventUpdateGuardHook({ errors: factory });
      const delGuard = hooks.createEventDeleteGuardHook({ errors: factory });
      const PEER = { id: 'acc-peer', type: 'shared', clientData: { cmc: { role: 'counterparty', counterparty: { ...PATIENT_ID } } } };
      const chat = (createdBy, over = {}) => ({ id: 'ev1', type: C.ET_CHAT, streamIds: [PATIENT_CHAT], createdBy, content: { content: 'hi', from: { ...PATIENT_ID } }, ...over });
      const update = (old) => run(updGuard, { user: { id: 'group' }, oldEvent: old, newEvent: { ...old, description: 'x' }, access: PEER }, {}, {});
      const del = (old) => run(delGuard, { user: { id: 'group' }, oldEvent: old, access: PEER }, {}, {});
      for (const createdBy of ['acc-peer', 'acc-peer:3', 'acc-peer caller-x', 'acc-peer:2 caller-x']) {
        assert.equal(await update(chat(createdBy)), undefined, createdBy);
        assert.equal(await del(chat(createdBy)), undefined, createdBy);
      }
      const others = [
        chat('acc-membership', { content: { content: 'hi', sentBy: { ...MEMBER_ID } } }),
        chat('owner-personal'),
        chat(undefined),
        chat('acc-peer-other'),
        { id: 'ev2', type: C.ET_SYSTEM_ALERT, streamIds: [TEAM_A + ':collectors:pat--patient-example-com'], createdBy: 'owner', content: { level: 'info' } },
        { id: 'ev3', type: 'note/txt', streamIds: [PATIENT_CHAT], createdBy: 'owner', content: 'x' },
      ];
      for (const old of others) {
        const u = await update(old);
        assert.equal(u?.kind, 'forbidden', JSON.stringify(old));
        assert.equal(u?.details?.id, CmcErrorIds.COUNTERPARTY_NOT_AUTHOR);
        const d = await del(old);
        assert.equal(d?.details?.id, CmcErrorIds.COUNTERPARTY_NOT_AUTHOR, JSON.stringify(old));
      }
      // Not a channel event (a data event through a consent grant), or another writer: unchanged.
      const data = { id: 'ev4', type: 'mass/kg', streamIds: ['vitals'], createdBy: 'patient-app', content: 70 };
      assert.equal(await update(data), undefined);
      assert.equal(await del(data), undefined);
      for (const access of [{ id: 'app', type: 'app' }, { isPersonal: () => true }]) {
        assert.equal(await run(delGuard, { oldEvent: chat('someone'), access }, {}, {}), undefined);
      }
      // Moving someone else's data event into a chat stream is judged as a channel write.
      const moved = await run(updGuard, { oldEvent: data, newEvent: { ...data, streamIds: [PATIENT_CHAT] }, access: PEER }, {}, {});
      assert.equal(moved?.details?.id, CmcErrorIds.COUNTERPARTY_NOT_AUTHOR);
    });

    it('[MBCH7] a member cannot delete or trash a chat message; the owner\'s token is unchanged', async () => {
      const { factory } = fakeErrors();
      const guard = hooks.createEventDeleteGuardHook({ errors: factory });
      const err = await run(guard, { oldEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT] }, access: MEMBERSHIP_ACCESS }, {}, {});
      assert.equal(err?.details?.id, CmcErrorIds.PROTECTED_EVENT_WRITE);
      assert.equal(await run(guard, { oldEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT] }, access: { id: 'app', type: 'app' } }, {}, {}), undefined);
      assert.equal(await run(guard, { oldEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT] }, access: { isPersonal: () => true } }, {}, {}), undefined);
    });

    it('[MBCH8] past the membership\'s chat budget: 429 cmc-member-chat-rate-limited with Retry-After', async () => {
      const { factory } = errorsWith429();
      const { MemberMintRegistry, memberMintLimitsFromConfig } = require('../src/memberMintRegistry.ts');
      const limits = memberMintLimitsFromConfig({ get: (k) => ({ 'cmc:memberAccess:chatBurst': 2, 'cmc:memberAccess:chatRatePerMinute': 1 })[k] });
      assert.deepEqual(limits.chat, { burst: 2, perMinute: 1 });
      const defaults = memberMintLimitsFromConfig({ get: () => undefined });
      assert.deepEqual(defaults.chat, { burst: 120, perMinute: 60 });
      const registry = new MemberMintRegistry({ limits, maxInFlightPerMembership: 1 });
      const gate = hooks.createCounterpartyFeatureGateHook({ errors: factory, registry, mall: gateMall });
      const ctx = () => ({ user: { id: 'group' }, newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'x' } }, access: membershipWith(true) });
      assert.equal(await run(gate, ctx(), {}, {}), undefined);
      assert.equal(await run(gate, ctx(), {}, {}), undefined);
      const err = await run(gate, ctx(), {}, {});
      assert.equal(err?.kind, 'tooManyAttempts');
      assert.equal(err?.details?.id, CmcErrorIds.MEMBER_CHAT_RATE_LIMITED);
      assert.ok(err.retryAfterSeconds >= 1);
    });

    describe('[CMCMB-SENTBY] the group\'s member attribution setting', () => {
      const P = require('../src/memberPseudonym.ts');
      // A group account's plugin-internal events, per account: a create on a
      // taken id fails as the mall does.
      function keyMall () {
        const byUser = new Map();
        const calls = { creates: 0, streams: [] };
        const store = (userId) => { if (!byUser.has(userId)) byUser.set(userId, new Map()); return byUser.get(userId); };
        return {
          calls,
          byUser,
          streams: { async create (userId, params) { calls.streams.push(params.id); return params; } },
          events: {
            async getOne (userId, id) { return store(userId).get(id) ?? null; },
            async create (userId, params) {
              calls.creates += 1;
              if (store(userId).has(params.id)) { const e = new Error('An event with id "' + params.id + '" already exists'); e.id = 'item-already-exists'; throw e; }
              store(userId).set(params.id, { ...params });
              return { ...params };
            },
            async get () { return []; },
            async update () {},
            async updateWithMerge () { return null; },
          },
        };
      }
      function stampingFor (mode, mall = keyMall(), over = {}) {
        const { factory } = fakeErrors();
        return {
          mall,
          stamp: hooks.createCounterpartyFromStampingHook({ errors: factory, mall, memberAttributionOf: async () => mode, ...over }),
        };
      }
      async function stampAs (stamp, { groupId = 'group', access = MEMBERSHIP_ACCESS, stream = PATIENT_CHAT, content = { content: 'hi' } } = {}) {
        const ctx = { user: { id: groupId }, newEvent: { type: C.ET_CHAT, streamIds: [stream], content: { ...content } }, access };
        const err = await run(stamp, ctx, {}, {});
        return { err, content: ctx.newEvent.content };
      }
      async function deliver (storedContent) {
        const mall = { accesses: { async get () { return [MEMBERSHIP_ACCESS, RELATIONSHIP]; } } };
        const { fetch, calls } = fakeFetch({ status: 201, body: { event: { id: 'remote-1' } } });
        const r = await handleChat({
          userId: 'group',
          triggerEvent: { id: 'ch1', type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: storedContent },
          selfIdentity: GROUP_ID,
          deps: { mall, fetch },
        });
        assert.equal(r.ok, true, JSON.stringify(r));
        return calls[0].init.body;
      }
      const membershipOf = (id, identity) => ({ ...MEMBERSHIP_ACCESS, id, clientData: { cmc: { ...MEMBERSHIP_ACCESS.clientData.cmc, counterparty: { ...MEMBERSHIP_ACCESS.clientData.cmc.counterparty, ...identity } } } });

      it('[SBPS1] mode absent or member: the stamp and the forward are unchanged', async () => {
        const cases = [
          hooks.createCounterpartyFromStampingHook({ errors: fakeErrors().factory }),
          stampingFor('member').stamp,
          stampingFor(undefined).stamp,
          stampingFor(null).stamp,
        ];
        for (const stamp of cases) {
          const { err, content } = await stampAs(stamp);
          assert.equal(err, undefined, String(err?.message));
          assert.deepEqual(content, { content: 'hi', sentBy: MEMBER_ID });
          assert.deepEqual(JSON.parse(await deliver(content)).content, { from: GROUP_ID, content: 'hi', sentBy: MEMBER_ID });
        }
      });

      it('[SBPS2] pseudonym: the group\'s copy keeps the account with the pseudonym; the delivered body carries the pseudonym only', async () => {
        const { stamp, mall } = stampingFor('pseudonym');
        const { err, content } = await stampAs(stamp);
        assert.equal(err, undefined, String(err?.message));
        assert.equal(content.sentBy.username, MEMBER_ID.username);
        assert.equal(content.sentBy.host, MEMBER_ID.host);
        assert.equal(content.sentBy.disclosure, 'pseudonym');
        assert.match(content.sentBy.pseudonym, /^mp_[A-Za-z0-9_-]{22}$/);
        assert.deepEqual(Object.keys(content.sentBy).sort(), ['disclosure', 'host', 'pseudonym', 'username']);
        assert.equal(V.validate(C.ET_CHAT, content).valid, true);
        // The key: one internal event at its fixed id, in the ledger stream.
        const keyEvent = mall.byUser.get('group').get(P.PSEUDONYM_KEY_EVENT_ID);
        assert.equal(keyEvent.type, P.ET_PSEUDONYM_KEY);
        assert.deepEqual(keyEvent.streamIds, [C.NS_INTERNAL_MEMBERS]);
        assert.ok(mall.calls.streams.includes(C.NS_INTERNAL_MEMBERS), 'the ledger stream is ensured');
        const body = await deliver(content);
        assert.deepEqual(JSON.parse(body).content, { from: GROUP_ID, content: 'hi', sentBy: { pseudonym: content.sentBy.pseudonym } });
        assert.equal(body.includes(MEMBER_ID.username), false, 'the member\'s account never leaves the group\'s core');
        assert.equal(body.includes(MEMBER_ID.host), false);
      });

      it('[SBPS3] none: the group\'s copy records it; the delivered body has no sentBy', async () => {
        const { stamp, mall } = stampingFor('none');
        const { err, content } = await stampAs(stamp);
        assert.equal(err, undefined, String(err?.message));
        assert.deepEqual(content.sentBy, { ...MEMBER_ID, disclosure: 'none' });
        assert.equal(mall.calls.creates, 0, 'no key is made for none');
        const body = await deliver(content);
        assert.equal('sentBy' in JSON.parse(body).content, false);
        assert.equal(body.includes(MEMBER_ID.username), false);
      });

      it('[SBPS4] the pseudonym is stable for a member across memberships and patients, differs between members and between groups', async () => {
        const { stamp } = stampingFor('pseudonym');
        const pseudo = async (access, groupId = 'group', stream = PATIENT_CHAT) => (await stampAs(stamp, { access, groupId, stream })).content.sentBy.pseudonym;
        const first = await pseudo(MEMBERSHIP_ACCESS);
        assert.equal(await pseudo(membershipOf('acc-membership-2', {})), first, 'a second membership of the same member');
        assert.equal(await pseudo(membershipOf('acc-membership-3', { username: 'DR-AMY' })), first, 'username case');
        assert.equal(await pseudo(MEMBERSHIP_ACCESS, 'group', TEAM_A + ':chats:pat2--patient-example-com'), first, 'another patient');
        assert.notEqual(await pseudo(membershipOf('acc-bob', { username: 'dr-bob' })), first, 'another member');
        assert.notEqual(await pseudo(MEMBERSHIP_ACCESS, 'other-group'), first, 'another group (another key)');
        // Recomputable by the group from its key.
        const key = await P.groupKeyOf({ mall: stampingFor('pseudonym').mall }, 'g');
        assert.equal(P.pseudonymOf(key, MEMBER_ID), P.pseudonymOf(key, { username: 'Dr-Amy', host: MEMBER_ID.host }));
      });

      it('[SBPS5] delivery follows the stored record, not the setting: a message written under none is delivered without sentBy after the setting changed', async () => {
        let mode = 'none';
        const { stamp } = stampingFor(undefined, keyMall(), { memberAttributionOf: async () => mode });
        const { content } = await stampAs(stamp);
        mode = 'member';
        assert.equal('sentBy' in JSON.parse(await deliver(content)).content, false, 'the retry re-dispatches the stored event');
        // And the other way round: a message written under member keeps the name.
        const written = (await stampAs(stamp)).content;
        mode = 'none';
        assert.deepEqual(JSON.parse(await deliver(written)).content.sentBy, MEMBER_ID);
        // A stored record of any other shape forwards nothing.
        for (const stored of [{ ...MEMBER_ID, disclosure: 'pseudonym' }, { ...MEMBER_ID, disclosure: 'other' }, { pseudonym: 'mp_AAAAAAAAAAAAAAAAAAAAAA' }]) {
          assert.equal('sentBy' in JSON.parse(await deliver({ content: 'hi', sentBy: stored })).content, false, JSON.stringify(stored));
        }
      });

      it('[SBPS6] a setting or a key that cannot be read refuses the create: nothing stamped, nothing delivered', async () => {
        const failing = [
          stampingFor(undefined, keyMall(), { memberAttributionOf: async () => { throw new Error('storage down'); } }).stamp,
          stampingFor('pseudonym', { ...keyMall(), events: { ...keyMall().events, getOne: undefined } }).stamp,
          stampingFor('pseudonym', (() => { const m = keyMall(); m.events.create = async () => { throw new Error('disk full'); }; return m; })()).stamp,
          stampingFor('pseudonym', (() => { const m = keyMall(); m.events.getOne = async () => { throw new Error('read failed'); }; return m; })()).stamp,
          hooks.createCounterpartyFromStampingHook({ errors: fakeErrors().factory, memberAttributionOf: async () => 'pseudonym' }),
        ];
        for (const stamp of failing) {
          const { err, content } = await stampAs(stamp);
          assert.ok(err != null, 'refused');
          assert.equal(err.details?.id, 'unexpected-error');
          assert.equal('sentBy' in content, false);
        }
        // With the API's errors factory: an unexpected error.
        const withUnexpected = hooks.createCounterpartyFromStampingHook({
          errors: { ...fakeErrors().factory, unexpectedError (cause) { const e = new Error('unexpected'); e.kind = 'unexpectedError'; e.cause = cause; return e; } },
          memberAttributionOf: async () => { throw new Error('storage down'); },
        });
        assert.equal((await stampAs(withUnexpected)).err?.kind, 'unexpectedError');
      });

      it('[SBPS7] the receiving core keeps a well-formed { pseudonym } and drops a malformed one, one with extra keys, and a delivered disclosure', async () => {
        const { factory } = fakeErrors();
        const PATIENT_SIDE = { user: { id: 'pat', username: 'pat' } };
        const GRANT = { id: 'acc-grant', clientData: { cmc: { role: 'counterparty', counterparty: { ...GROUP_ID } } } };
        const patientMall = { accesses: { async get () { return [GRANT]; } } };
        const receive = async (sentBy, deps = { mall: patientMall }) => {
          const early = hooks.createChatServerOwnedFieldsHook(deps);
          const stamp = hooks.createCounterpartyFromStampingHook({ errors: factory });
          const ctx = { ...PATIENT_SIDE, newEvent: { type: C.ET_CHAT, streamIds: [':_cmc:apps:practice:team-a:chats:practice--group-example-com'], content: { content: 'hi', sentBy } }, access: GRANT };
          assert.equal(await run(early, ctx, {}, {}), undefined);
          assert.equal(await run(stamp, ctx, {}, {}), undefined);
          return ctx.newEvent.content;
        };
        const good = { pseudonym: 'mp_abc-DEF_ghi01234567890' };
        assert.deepEqual(await receive(good), { content: 'hi', from: GROUP_ID, sentBy: good });
        for (const bad of [{ pseudonym: 'mp_short' }, { pseudonym: 'dr-amy' }, { pseudonym: good.pseudonym, extra: 1 }, { pseudonym: good.pseudonym, disclosure: 'pseudonym' },
          { ...MEMBER_ID, disclosure: 'none' }, { ...MEMBER_ID, pseudonym: good.pseudonym }, { disclosure: 'none' }]) {
          const content = await receive(bad);
          assert.equal('sentBy' in content, false, JSON.stringify(bad));
        }
        // A catalogue in force that does not accept it (a core not yet on 1.6.0): dropped, not refused.
        assert.equal('sentBy' in await receive(good, { mall: patientMall, acceptsPseudonymSentBy: async () => false }), false);
        assert.deepEqual((await receive(good, { mall: patientMall, acceptsPseudonymSentBy: async () => true })).sentBy, good);
        // The account shape is unchanged.
        assert.deepEqual((await receive({ ...MEMBER_ID }, { mall: patientMall, acceptsPseudonymSentBy: async () => false })).sentBy, MEMBER_ID);
      });

      it('[SBPS8] a receiving account that is a group drops a peer\'s { pseudonym }: a member access, or (no membership left) its pseudonym key or a ledger record', async () => {
        const PATIENT_BACK_CHANNEL = { id: 'acc-rel', clientData: { cmc: { role: 'counterparty', counterparty: { ...PATIENT_ID } } } };
        const receive = async (mall) => {
          const early = hooks.createChatServerOwnedFieldsHook({ mall });
          const ctx = { user: { id: 'group', username: GROUP_ID.username }, newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'hi', sentBy: { pseudonym: 'mp_abc-DEF_ghi01234567890' } } }, access: PATIENT_BACK_CHANNEL };
          assert.equal(await run(early, ctx, {}, {}), undefined);
          return 'sentBy' in ctx.newEvent.content;
        };
        assert.equal(await receive(gateMall), false, 'a member access');
        const noMembers = { async get () { return [PATIENT_BACK_CHANNEL]; } };
        const keyEvent = { id: P.PSEUDONYM_KEY_EVENT_ID, type: P.ET_PSEUDONYM_KEY, streamIds: [C.NS_INTERNAL_MEMBERS], content: { key: 'k' } };
        assert.equal(await receive({ accesses: noMembers, events: { async getOne (u, id) { return id === P.PSEUDONYM_KEY_EVENT_ID ? keyEvent : null; }, async get () { return []; } } }), false, 'its key');
        assert.equal(await receive({ accesses: noMembers, events: { async getOne () { return null; }, async get () { return [{ id: 'led-1', type: C.ET_MEMBER_LEDGER }]; } } }), false, 'a ledger record');
        // Not a group: no member access, no key, no ledger (or a stream not created yet).
        assert.equal(await receive({ accesses: noMembers, events: { async getOne () { return null; }, async get () { throw new Error('unknown stream'); } } }), true);
        assert.equal(await receive({ accesses: noMembers, events: { async getOne () { return { id: P.PSEUDONYM_KEY_EVENT_ID, type: 'note/txt' }; }, async get () { return []; } } }), true, 'an id not holding a key');
      });

      it('[SBPSB] a stored mode present but unknown reads as none (fails closed); absent or null reads as member', async () => {
        assert.equal(P.memberAttributionOfValue(undefined), 'member');
        assert.equal(P.memberAttributionOfValue(null), 'member');
        for (const v of ['everything', 'Member', 3, {}, ['member']]) assert.equal(P.memberAttributionOfValue(v), 'none', JSON.stringify(v));
        const { content } = await stampAs(stampingFor('everything').stamp);
        assert.deepEqual(content.sentBy, { ...MEMBER_ID, disclosure: 'none' });
        assert.equal('sentBy' in JSON.parse(await deliver(content)).content, false);
        const { effectiveGroupSettings } = require('business/src/cmcGroupSettings.ts');
        for (const stored of [undefined, null, {}, { memberAttribution: null }]) assert.deepEqual(effectiveGroupSettings(stored), { memberAttribution: 'member' }, JSON.stringify(stored));
        for (const stored of [{ memberAttribution: 'everything' }, 'member', ['member'], 7]) assert.deepEqual(effectiveGroupSettings(stored), { memberAttribution: 'none' }, JSON.stringify(stored));
        assert.deepEqual(effectiveGroupSettings({ memberAttribution: 'pseudonym' }), { memberAttribution: 'pseudonym' });
      });

      it('[SBPSC] a counterparty reader gets a chat\'s sentBy in its forwarded shape only; any other reader or event is unchanged', () => {
        const COUNTERPARTY = { id: 'acc-rel', clientData: { cmc: { role: 'counterparty' } } };
        const pseudonym = 'mp_abc-DEF_ghi01234567890';
        const ev = (sentBy, type = C.ET_CHAT) => ({ id: 'e1', type, streamIds: [PATIENT_CHAT], content: { content: 'hi', ...(sentBy !== undefined ? { sentBy } : {}) } });
        const read = (event, access = COUNTERPARTY) => hooks.chatEventForReader(access, event);
        assert.deepEqual(read(ev({ ...MEMBER_ID, disclosure: 'pseudonym', pseudonym })).content, { content: 'hi', sentBy: { pseudonym } });
        assert.deepEqual(read(ev({ ...MEMBER_ID, disclosure: 'none' })).content, { content: 'hi' });
        assert.deepEqual(read(ev({ ...MEMBER_ID, disclosure: 'other' })).content, { content: 'hi' });
        assert.deepEqual(read(ev({ ...MEMBER_ID, extra: 1 })).content, { content: 'hi' });
        // Unchanged (same object): the account shape, a delivered pseudonym, no sentBy, another type, another reader.
        for (const e of [ev({ ...MEMBER_ID }), ev({ pseudonym }), ev(undefined), ev({ ...MEMBER_ID, disclosure: 'none' }, 'note/txt')]) assert.equal(read(e), e);
        const stored = ev({ ...MEMBER_ID, disclosure: 'none' });
        for (const access of [MEMBERSHIP_ACCESS, { id: 'app', type: 'app' }, { isPersonal: () => true }, undefined, null]) assert.equal(hooks.chatEventForReader(access, stored), stored);
        // The stored event is not mutated.
        const s = ev({ ...MEMBER_ID, disclosure: 'pseudonym', pseudonym });
        read(s);
        assert.equal(s.content.sentBy.username, MEMBER_ID.username);
      });

      it('[SBPSD] a pseudonym the peer refuses as invalid content (an older catalogue) is sent once more without sentBy; nothing else is resent', async () => {
        const mall = { accesses: { async get () { return [MEMBERSHIP_ACCESS, RELATIONSHIP]; } } };
        const refusal = { status: 400, body: { error: { id: 'invalid-parameters-format', message: 'The event content\'s format is invalid.' } } };
        const pseudonym = 'mp_abc-DEF_ghi01234567890';
        const send = async (storedSentBy, responses) => {
          const { fetch, calls } = fakeFetch(responses);
          const r = await handleChat({
            userId: 'group',
            triggerEvent: { id: 'ch1', type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'hi', sentBy: storedSentBy } },
            selfIdentity: GROUP_ID,
            deps: { mall, fetch },
          });
          return { r, bodies: calls.map((c) => JSON.parse(c.init.body).content) };
        };
        const resent = await send({ ...MEMBER_ID, disclosure: 'pseudonym', pseudonym }, [refusal, { status: 201, body: { event: { id: 'r1' } } }]);
        assert.equal(resent.r.ok, true, JSON.stringify(resent.r));
        assert.deepEqual(resent.bodies, [{ from: GROUP_ID, content: 'hi', sentBy: { pseudonym } }, { from: GROUP_ID, content: 'hi' }]);
        // Refused again: one resend only, the failure is reported.
        const twice = await send({ ...MEMBER_ID, disclosure: 'pseudonym', pseudonym }, [refusal, refusal, { status: 201, body: {} }]);
        assert.equal(twice.r.ok, false);
        assert.equal(twice.bodies.length, 2);
        // The account shape, or another refusal: not resent.
        assert.equal((await send({ ...MEMBER_ID }, [refusal, { status: 201, body: {} }])).bodies.length, 1);
        assert.equal((await send({ ...MEMBER_ID, disclosure: 'pseudonym', pseudonym }, [{ status: 403, body: { error: { id: 'forbidden' } } }, { status: 201, body: {} }])).bodies.length, 1);
        assert.equal((await send({ ...MEMBER_ID, disclosure: 'pseudonym', pseudonym }, [{ status: 400, body: { error: { id: 'invalid-operation' } } }, { status: 201, body: {} }])).bodies.length, 1);
      });

      it('[SBPS9] the key: created once under a create race, at a non-client id; not readable or writable through the API guards', async () => {
        const mall = keyMall();
        const [a, b, c] = await Promise.all([P.groupKeyOf({ mall }, 'group'), P.groupKeyOf({ mall }, 'group'), P.groupKeyOf({ mall }, 'group')]);
        assert.ok(a.equals(b) && b.equals(c), 'every worker gets the stored key');
        assert.equal(mall.byUser.get('group').size, 1);
        assert.equal(a.length, 32);
        assert.equal((await P.groupKeyOf({ mall }, 'group')).equals(a), true, 'read back');
        // A taken id that is not a key: refused rather than a fresh key.
        const squat = keyMall();
        squat.byUser.set('g', new Map([[P.PSEUDONYM_KEY_EVENT_ID, { id: P.PSEUDONYM_KEY_EVENT_ID, type: 'note/txt', streamIds: [C.NS_INTERNAL_MEMBERS], content: 'x' }]]));
        await assert.rejects(P.groupKeyOf({ mall: squat }, 'g'));
        // Not a cuid: events.create refuses it from a client.
        assert.equal(/^c[a-z0-9]{24}$/.test(P.PSEUDONYM_KEY_EVENT_ID), false);
        const keyEvent = mall.byUser.get('group').get(P.PSEUDONYM_KEY_EVENT_ID);
        const { factory } = fakeErrors();
        factory.unknownResource = (resource, id) => { const e = new Error('unknown ' + resource); e.kind = 'unknownResource'; e.details = { id }; return e; };
        const getOne = hooks.createEventGetOneInternalGuardHook({ errors: factory });
        for (const access of [{ isPersonal: () => true }, { id: 'app', type: 'app' }, MEMBERSHIP_ACCESS]) {
          const ctx = { event: { ...keyEvent }, access };
          assert.equal((await run(getOne, ctx, { id: P.PSEUDONYM_KEY_EVENT_ID }, {}))?.kind, 'unknownResource', JSON.stringify(access));
          assert.equal(ctx.event, undefined);
        }
        const params = { streams: [C.NS_INTERNAL_MEMBERS, { any: [C.NS_INTERNAL_MEMBERS, 'diary'] }] };
        await run(hooks.createEventsGetInternalGuardHook(), {}, params, {});
        assert.deepEqual(params.streams, [{ any: ['diary'] }]);
        const writeGuard = hooks.createInternalWriteGuardHook({ errors: factory });
        for (const access of [{ id: 'app', type: 'app' }, MEMBERSHIP_ACCESS]) {
          const err = await run(writeGuard, { newEvent: { type: P.ET_PSEUDONYM_KEY, streamIds: [C.NS_INTERNAL_MEMBERS], content: { key: 'x' } }, access }, {}, {});
          assert.equal(err?.details?.id, CmcErrorIds.PROTECTED_EVENT_WRITE);
        }
        const updGuard = hooks.createEventUpdateGuardHook({ errors: factory });
        const updErr = await run(updGuard, { oldEvent: { ...keyEvent }, newEvent: { ...keyEvent, content: { key: 'y' } }, access: { id: 'app', type: 'app' } }, {}, {});
        assert.equal(updErr?.details?.id, CmcErrorIds.PROTECTED_EVENT_WRITE);
      });

      it('[SBPSA] a client sentBy with pseudonym or disclosure is dropped on create; an update keeps the stored object', async () => {
        const early = hooks.createChatServerOwnedFieldsHook();
        const { stamp } = stampingFor('pseudonym');
        const forged = { username: 'dr-bob', host: 'member.example.com', disclosure: 'none', pseudonym: 'mp_abc-DEF_ghi01234567890' };
        const ctx = { user: { id: 'group' }, newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'hi', sentBy: forged } }, access: MEMBERSHIP_ACCESS };
        await run(early, ctx, {}, {});
        assert.equal('sentBy' in ctx.newEvent.content, false);
        await run(stamp, ctx, {}, {});
        assert.equal(ctx.newEvent.content.sentBy.username, MEMBER_ID.username, 'stamped from the membership');
        assert.notEqual(ctx.newEvent.content.sentBy.pseudonym, forged.pseudonym);
        for (const access of [{ id: 'app', type: 'app' }, { id: 'p', type: 'personal', isPersonal: () => true }]) {
          const c = { newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'hi', sentBy: { pseudonym: forged.pseudonym } } }, access };
          await run(early, c, {}, {});
          assert.equal('sentBy' in c.newEvent.content, false, JSON.stringify(access));
        }
        const { preserveServerOwnedContent } = require('../src/acceptServerOwnedFieldsHook.ts');
        const storedSentBy = { ...MEMBER_ID, disclosure: 'pseudonym', pseudonym: 'mp_abc-DEF_ghi01234567890' };
        assert.deepEqual(preserveServerOwnedContent({ type: C.ET_CHAT, content: { content: 'hi', sentBy: storedSentBy } }, { type: C.ET_CHAT, content: { content: 'edited', sentBy: { ...MEMBER_ID } } }), { content: 'edited', sentBy: storedSentBy });
        // A member's update (refused by the gate anyway) does not re-stamp the stored record.
        const upd = { user: { id: 'group' }, oldEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'hi', sentBy: storedSentBy } }, newEvent: { type: C.ET_CHAT, streamIds: [PATIENT_CHAT], content: { content: 'edited', sentBy: storedSentBy } }, access: MEMBERSHIP_ACCESS };
        await run(stamp, upd, {}, {});
        assert.deepEqual(upd.newEvent.content.sentBy, storedSentBy);
      });
    });
  });

  describe('[CMCMB-ACCEPT] accepting a membership', () => {
    const MEMBERSHIP_OFFER = {
      id: 'evt-offer-m',
      type: 'consent/request-cmc',
      streamIds: [':_cmc:_internal:offer:cap-m'],
      content: {
        request: { ...MEMBERSHIP_OFFER_REQUEST, permissions: [{ streamId: TEAM_A, level: 'contribute' }, { streamId: ':_cmc:apps:practice:team-b', level: 'contribute' }], features: { chat: true } },
        requesterMeta: { username: MEMBER_ID.username, appId: 'practice' },
        requesterUsername: MEMBER_ID.username,
        requesterHost: MEMBER_ID.host,
        originStreamId: TEAM_A,
        capabilityId: 'cap-m',
      },
    };
    function fakeMall () {
      const calls = { accessesCreated: [], streamsCreated: [] };
      return {
        calls,
        accesses: {
          async create (u, p) { calls.accessesCreated.push(p); return { id: 'acc-m', token: 't', apiEndpoint: 'https://t@group.example.com/', ...p }; },
          async get () { return []; },
          async delete () {},
        },
        events: { async updateWithMerge () { return null; }, async update () {} },
        streams: { async create (u, p) { calls.streamsCreated.push(p.id); return { id: p.id }; } },
      };
    }

    it('[MB30] the owner accepts a team: the access is a shared member-role access without chat, the membership record names the requested scopes, the teams exist, the delivered accept is marked', async () => {
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch([{ status: 200, body: { events: [MEMBERSHIP_OFFER] } }, { status: 201, body: { event: { id: 'r' } } }]);
      const r = await handleAccept({
        userId: 'group',
        triggerEvent: { id: 'evt-acc-m', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:practice'], content: { capabilityUrl: 'https://Tok@member.example.com/', grantedPermissions: [{ streamId: TEAM_A, level: 'contribute' }], features: { chat: true } } },
        selfIdentity: GROUP_ID,
        // No triggerAccess: the tree-aware consent guard needs a live mall
        // (covered by the api-server suite); the pure subset rule still runs.
        deps: { mall, fetch },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      const created = mall.calls.accessesCreated[0];
      assert.equal(created.type, 'shared');
      assert.equal(created.clientData.cmc.role, 'member');
      assert.deepEqual(created.clientData.cmc.membership, { approvedBy: null, requestedScopes: [TEAM_A, ':_cmc:apps:practice:team-b'] });
      assert.deepEqual(created.clientData.cmc.features, { chat: false, systemMessaging: true });
      assert.ok(created.permissions.some((p) => p.streamId === TEAM_A && p.level === 'contribute'));
      assert.equal(created.permissions.some((p) => p.streamId === ':_cmc:apps:practice:team-b'), false, 'the administrator narrowed to team A');
      assert.equal(created.permissions.some((p) => p.streamId === ':_cmc:inbox' && p.level === 'create-only'), true);
      assert.equal(created.permissions.some((p) => /:chats/.test(p.streamId)), false, 'no chat channel for a membership');
      assert.ok(mall.calls.streamsCreated.includes(TEAM_A), 'the granted team is provisioned: ' + mall.calls.streamsCreated.join(','));
      assert.ok(mall.calls.streamsCreated.includes(':_cmc:apps:practice'));
      const delivered = JSON.parse(calls[1].init.body);
      assert.equal(delivered.content.membership, true);
      assert.deepEqual(r.features, { chat: false, systemMessaging: true });
    });

    it('[MB36] the member\'s account id stamped on the offer reaches the membership record; a malformed or absent one gives none', async () => {
      // This core confirms the stated id: the verified username resolves to it.
      const recorded = async (requesterUserId, { memberAccountOf = async () => ({ userId: requesterUserId }), verifyCounterparty } = {}) => {
        const mall = fakeMall();
        const content = { ...MEMBERSHIP_OFFER.content, requesterUserId };
        if (requesterUserId === undefined) delete content.requesterUserId;
        const { fetch } = fakeFetch([{ status: 200, body: { events: [{ ...MEMBERSHIP_OFFER, content }] } }, { status: 201, body: { event: { id: 'r' } } }]);
        const r = await handleAccept({
          userId: 'group',
          triggerEvent: { id: 'evt-acc-m36', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:practice'], content: { capabilityUrl: 'https://Tok@member.example.com/' } },
          selfIdentity: GROUP_ID,
          deps: { mall, fetch, memberAccountOf, ...(verifyCounterparty != null ? { verifyCounterparty } : {}) },
        });
        assert.equal(r.ok, true, JSON.stringify(r));
        return mall.calls.accessesCreated[0].clientData.cmc.membership;
      };
      assert.deepEqual(await recorded('member-account-id'), { approvedBy: null, requestedScopes: [TEAM_A, ':_cmc:apps:practice:team-b'], memberUserId: 'member-account-id' });
      for (const bad of [undefined, null, '', 42, { id: 'x' }, 'x'.repeat(101), 'a b', 'a/b', 'id‮']) {
        assert.equal('memberUserId' in (await recorded(bad)), false, JSON.stringify(bad));
      }
      assert.equal((await recorded('x'.repeat(100))).memberUserId, 'x'.repeat(100));
      assert.equal((await recorded('c.id_-9')).memberUserId, 'c.id_-9');
    });

    it('[CSPFA] a stated account id is recorded only for a member of this platform whose username this core resolves to it', async () => {
      const recordedWith = async (deps) => {
        const mall = fakeMall();
        const content = { ...MEMBERSHIP_OFFER.content, requesterUserId: 'member-account-id' };
        const { fetch } = fakeFetch([{ status: 200, body: { events: [{ ...MEMBERSHIP_OFFER, content }] } }, { status: 201, body: { event: { id: 'r' } } }]);
        const seen = [];
        const r = await handleAccept({
          userId: 'group',
          triggerEvent: { id: 'evt-acc-cspfa', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:practice'], content: { capabilityUrl: 'https://Tok@member.example.com/' } },
          selfIdentity: GROUP_ID,
          deps: { mall, fetch, ...deps, memberAccountOf: deps.memberAccountOf != null ? async (u) => { seen.push(u); return await deps.memberAccountOf(u); } : undefined },
        });
        assert.equal(r.ok, true, JSON.stringify(r));
        return { membership: mall.calls.accessesCreated[0].clientData.cmc.membership, seen };
      };
      const verifiedVia = (via) => async ({ claimed }) => ({ ok: true, identity: { username: claimed.username.toLowerCase(), host: claimed.host }, endpointIdentity: 'https://member.example.com', via });
      // Same platform, on this core, resolved to the stated id: recorded; the lookup is by the verified username.
      let out = await recordedWith({ verifyCounterparty: verifiedVia('local'), memberAccountOf: async () => ({ userId: 'member-account-id' }) });
      assert.equal(out.membership.memberUserId, 'member-account-id');
      assert.deepEqual(out.seen, [MEMBER_ID.username]);
      // Same platform, another core (which alone knows the id, and stamped the offer it serves).
      out = await recordedWith({ verifyCounterparty: verifiedVia('local'), memberAccountOf: async () => ({ onOtherCore: true }) });
      assert.equal(out.membership.memberUserId, 'member-account-id');
      // Another platform (service information or a pin): never, whatever the offer states.
      for (const via of ['service-info', 'pinned']) {
        out = await recordedWith({ verifyCounterparty: verifiedVia(via), memberAccountOf: async () => ({ userId: 'member-account-id' }) });
        assert.equal('memberUserId' in out.membership, false, via);
        assert.deepEqual(out.seen, [], 'no lookup for ' + via);
      }
      // Another id on this core, an account the platform does not know, a failed lookup, no lookup wired.
      for (const memberAccountOf of [async () => ({ userId: 'someone-else' }), async () => null, async () => { throw new Error('down'); }, undefined]) {
        out = await recordedWith({ verifyCounterparty: verifiedVia('local'), memberAccountOf });
        assert.equal('memberUserId' in out.membership, false);
      }
    });

    it('[MB35] any offer asking a stream the plugin manages on the accepter\'s account fails the accept with cmc-offer-stream-not-offerable, minting nothing', async () => {
      const mall = fakeMall();
      const offer = { ...MEMBERSHIP_OFFER, content: { ...MEMBERSHIP_OFFER.content, request: { ...MEMBERSHIP_OFFER.content.request, membership: false, permissions: [{ streamId: 'fertility', level: 'read' }, { streamId: ':_cmc:inbox', level: 'read' }] } } };
      const { fetch } = fakeFetch([{ status: 200, body: { events: [offer] } }]);
      const r = await handleAccept({
        userId: 'group',
        triggerEvent: { id: 'evt-acc-p', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:practice'], content: { capabilityUrl: 'https://Tok@member.example.com/' } },
        selfIdentity: GROUP_ID,
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, CmcErrorIds.OFFER_STREAM_NOT_OFFERABLE);
      assert.ok(r.detail.errors[0].includes(':_cmc:inbox'));
      assert.equal(mall.calls.accessesCreated.length, 0);
    });

    it('[MB31] an offer that asks more than a membership may hold fails the accept with cmc-membership-permissions-invalid, minting nothing', async () => {
      const mall = fakeMall();
      const offer = { ...MEMBERSHIP_OFFER, content: { ...MEMBERSHIP_OFFER.content, request: { ...MEMBERSHIP_OFFER.content.request, accessType: 'app' } } };
      const { fetch } = fakeFetch([{ status: 200, body: { events: [offer] } }]);
      const r = await handleAccept({
        userId: 'group',
        triggerEvent: { id: 'evt-acc-m', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:practice'], content: { capabilityUrl: 'https://Tok@member.example.com/' } },
        selfIdentity: GROUP_ID,
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, CmcErrorIds.MEMBERSHIP_PERMISSIONS_INVALID);
      assert.equal(mall.calls.accessesCreated.length, 0);
    });

    it('[MB32] a delegate administrator\'s accept records approvedBy with the delegate identity and the relationship', async () => {
      const mall = fakeMall();
      mall.accesses.getOne = async (u, { id }) => (id === 'pat-1' ? { id: 'pat-1', clientData: { delegation: { kind: 'delegate-pat', relId: 'rel-1', delegate: { username: 'carer', hostSlug: 'x' } } } } : null);
      const { fetch } = fakeFetch([{ status: 200, body: { events: [MEMBERSHIP_OFFER] } }, { status: 201, body: {} }]);
      const lineage = { kind: 'delegated-child', relId: 'rel-1', delegate: { username: 'carer', hostSlug: 'x', secret: 'never' }, viaAccessId: 'pat-1' };
      const r = await handleAccept({
        userId: 'group',
        triggerEvent: { id: 'evt-acc-m', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:practice'], content: { capabilityUrl: 'https://Tok@member.example.com/', approvedBy: { relId: 'rel-1' } } },
        selfIdentity: GROUP_ID,
        deps: {
          mall,
          fetch,
          triggerAccess: { canCreateAccess: async () => true },
          lineageOf: (access) => (access?.id === 'pat-1' ? { kind: 'delegate-pat', relId: 'rel-1', delegate: lineage.delegate, viaAccessId: 'pat-1' } : lineage),
          relationshipExists: async () => true,
        },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      const created = mall.calls.accessesCreated[0];
      assert.deepEqual(created.clientData.cmc.membership.approvedBy, { delegate: { username: 'carer', hostSlug: 'x' }, relId: 'rel-1' });
      assert.equal(created.clientData.delegation.relId, 'rel-1');
    });

    it('[MB34] a delegate administrator cannot approve their own membership', async () => {
      const mall = fakeMall();
      mall.accesses.getOne = async (u, { id }) => (id === 'pat-1' ? { id: 'pat-1', clientData: { delegation: { kind: 'delegate-pat', relId: 'rel-1', delegate: { username: 'carer', hostSlug: 'member-example-com' } } } } : null);
      const { fetch } = fakeFetch([{ status: 200, body: { events: [{ ...MEMBERSHIP_OFFER, content: { ...MEMBERSHIP_OFFER.content, requesterUsername: 'carer', requesterHost: 'member.example.com' } }] } }]);
      const lineage = { kind: 'delegated-child', relId: 'rel-1', delegate: { username: 'carer', hostSlug: 'member-example-com' }, viaAccessId: 'pat-1' };
      const r = await handleAccept({
        userId: 'group',
        triggerEvent: { id: 'evt-acc-m', type: 'consent/accept-cmc', streamIds: [':_cmc:apps:practice'], content: { capabilityUrl: 'https://Tok@member.example.com/', approvedBy: { relId: 'rel-1' } } },
        selfIdentity: GROUP_ID,
        deps: {
          mall,
          fetch,
          relationshipExists: async () => true,
          triggerAccess: { canCreateAccess: async () => true },
          lineageOf: (access) => (access?.id === 'pat-1' ? { kind: 'delegate-pat', relId: 'rel-1', delegate: lineage.delegate, viaAccessId: 'pat-1' } : lineage),
        },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, CmcErrorIds.MEMBERSHIP_PERMISSIONS_INVALID);
      assert.equal(mall.calls.accessesCreated.length, 0);
    });

    it('[MB33] the member side marks its inbox mirror from its own copy of the offer, never from the delivered accept alone when a copy exists', async () => {
      async function mirrorOf (requestEvent, delivered) {
        const created = [];
        const mall = {
          accesses: { async create (u, p) { return { id: 'bc', apiEndpoint: 'https://b@m/', ...p }; }, async get () { return []; } },
          events: {
            async get () { return requestEvent ? [requestEvent] : []; },
            async getOne (u, id) { return requestEvent?.id === id ? requestEvent : null; },
            async create (u, p) { created.push(p); return { id: 'm' }; },
            async updateWithMerge () { return null; },
          },
          streams: { async create (u, p) { return { id: p.id }; } },
        };
        await handleIncomingAccept({
          userId: 'member',
          acceptEvent: { id: 'acc', type: 'consent/accept-cmc', streamIds: [':_cmc:_internal:responses:cap-m'], content: { grantedAccess: { apiEndpoint: 'https://g@group.example.com/' }, from: GROUP_ID, originalEventId: 'req', requesterOriginStreamId: TEAM_A, ...delivered } },
          selfIdentity: MEMBER_ID,
          deps: { mall },
        });
        return created.find((e) => e.streamIds?.includes(':_cmc:inbox'))?.content;
      }
      const membershipRequest = { id: 'req', type: 'consent/request-cmc', streamIds: [':_cmc:_internal:offer:cap-m'], content: { request: MEMBERSHIP_OFFER_REQUEST } };
      assert.equal((await mirrorOf(membershipRequest, {})).membership, true);
      const plainRequest = { ...membershipRequest, content: { request: { ...MEMBERSHIP_OFFER_REQUEST, membership: false } } };
      assert.equal((await mirrorOf(plainRequest, { membership: true })).membership, undefined, 'the delivered claim does not override our copy');
      assert.equal((await mirrorOf(null, { membership: true })).membership, true, 'without a copy the delivered value decides');
    });
  });

  describe('[CMCMB-END] a membership ends like a relationship', () => {
    function revokeMall (accesses) {
      const calls = { deleted: [] };
      return {
        calls,
        accesses: { async get () { return accesses.filter((a) => !calls.deleted.includes(a.id)); }, async delete (u, p) { calls.deleted.push(p.id); } },
        events: { async updateWithMerge () { return null; }, async getOne () { return null; }, async update () {} },
      };
    }

    it('[MB40] the group revokes a membership by access id: the membership access is deleted and the member told through its back-channel', async () => {
      const mall = revokeMall([MEMBERSHIP_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'group',
        triggerEvent: { id: 'rv', type: 'consent/revoke-cmc', streamIds: [TEAM_A], content: { accessId: 'acc-membership' } },
        selfIdentity: GROUP_ID,
        // The group's personal token wrote the revoke.
        deps: { mall, fetch, triggerAccess: { canDeleteAccess: () => true } },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(mall.calls.deleted, ['acc-membership']);
      assert.equal(r.peerNotified, true);
      assert.ok(calls[0].url.startsWith('https://member.example.com/'));
    });

    it('[MB41] a member leaving delivers its revoke through the membership access: the incoming handler deletes that access', async () => {
      const mall = revokeMall([MEMBERSHIP_ACCESS]);
      const r = await handleIncomingRevoke({
        userId: 'group',
        event: { id: 'in', type: 'consent/revoke-cmc', streamIds: [':_cmc:inbox'], createdBy: 'acc-membership', content: { accessId: 'their-bc' } },
        deps: { mall },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.deepEqual(r.deletedAccessIds, ['acc-membership']);
    });

    it('[MB42] a raw delete of a membership access notifies the member like any relationship access', async () => {
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const hook = createAccessesDeletePostHook({ fetch });
      const [res] = await hook('group', [MEMBERSHIP_ACCESS]);
      assert.deepEqual({ attempted: res.attempted, peerNotified: res.peerNotified }, { attempted: true, peerNotified: true });
      const body = JSON.parse(calls[0].init.body);
      assert.equal(body.type, 'consent/revoke-cmc');
      assert.equal(body.content.accessId, 'acc-membership');
    });

    it('[MB43] an alert to a member is delivered through the membership access; a chat toward a member is refused with cmc-member-channel-not-supported', async () => {
      const slug = MEMBER_ID.username + '--member-example-com';
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const alert = await handleSystemAlert({
        userId: 'group',
        triggerEvent: { id: 'al', type: C.ET_SYSTEM_ALERT, streamIds: [TEAM_A + ':collectors:' + slug], content: { level: 'info', title: { en: 't' }, body: { en: 'b' } } },
        selfIdentity: GROUP_ID,
        deps: { mall: { accesses: { async get () { return [MEMBERSHIP_ACCESS]; } } }, fetch },
      });
      assert.equal(alert.ok, true, JSON.stringify(alert));
      const chat = await handleChat({
        userId: 'group',
        triggerEvent: { id: 'ch', type: C.ET_CHAT, streamIds: [TEAM_A + ':chats:' + slug], content: { content: 'hi' } },
        selfIdentity: GROUP_ID,
        deps: { mall: { accesses: { async get () { return [MEMBERSHIP_ACCESS]; } } }, fetch },
      });
      assert.equal(chat.ok, false);
      assert.equal(chat.reason, CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED);
    });
  });
});
