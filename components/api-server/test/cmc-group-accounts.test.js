/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC group accounts, in-process integration.
 *
 * [CMCGA] runs three accounts on one core through the fetch shim: a group
 * (a practice), a member (a practitioner) and a patient. It covers the
 * membership (a member's request accepted by the group's owner or by a
 * delegate administrator, the rule on what a membership may ask), the
 * member access mint on the patient's account (the token answered once,
 * usable on the patient's core, the stamp the patient core completes, the
 * reuse and the re-mint, every refusal, a patient core of an older release),
 * offboarding by every path (the group revokes, the member leaves, a plain
 * delete, a detached administrator) with the sweep record, and the deletion
 * record every CMC teardown now leaves (readable with includeDeletions, the
 * webhooks and aliases released, a re-accept minting a fresh access).
 *
 * Set CMC_MINT_LATENCY_LOG=<file> to append the measured same-core mint
 * latency (milliseconds) to that file.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const fs = require('node:fs');
const C = require('cmc');
const { injectTestConfigSnapshot } = require('test-helpers');
const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const POLL_INTERVAL_MS = 100;
const POLL_TIMEOUT_MS = 10_000;
const TEST_HOST = 'x.pryv.me';
const APP = 'practice';
const APP_ROOT = ':_cmc:apps:' + APP;

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function ensureStream (path, token, params) {
  const res = await coreRequest.post(path).set('Authorization', token).send(params);
  if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
    throw new Error('ensureStream(' + params.id + ') failed: ' + res.status + ' ' + JSON.stringify(res.body));
  }
}

async function pollUntil (label, fn, timeoutMs = POLL_TIMEOUT_MS) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v != null && v !== false) return v;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('poll timeout: ' + label);
}

describe('[CMCGA] cmc group accounts (in-process integration)', function () {
  this.timeout(90_000);

  let group, member, patient, admin;
  let originalFetch;
  let fixtures;

  before(async function () {
    await initTests();
    await initCore();
    // The shared in-process core registers a fixed method-family list whose
    // first-booting caller decides the set; the delegations family is needed
    // here (api.register overwrites idempotently).
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    await require('api-server/src/methods/accountGroupSettings.ts').default(global.app.api);
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    fixtures = getNewFixture();
    group = await makeActor('practice-' + cuid().slice(-8));
    member = await makeActor('amy-' + cuid().slice(-8));
    patient = await makeActor('pat-' + cuid().slice(-8));
    admin = await makeActor('carer-' + cuid().slice(-8));
    await ensureStream(patient.streamsPath, patient.token, { id: 'vitals', name: 'Vitals' });
    await ensureStream(patient.streamsPath, patient.token, { id: 'notes', name: 'Notes' });
    await ensureStream(patient.streamsPath, patient.token, { id: 'private', name: 'Private' });
  });

  after(async function () {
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
      fixture: u,
      streamsPath: '/' + username + '/streams',
      eventsPath: '/' + username + '/events',
      accessesPath: '/' + username + '/accesses',
      accessInfoPath: '/' + username + '/access-info',
      webhooksPath: '/' + username + '/webhooks',
      delegationsPath: '/' + username + '/delegations',
    };
  }

  async function accessesOf (actor, token = actor.token, query = {}) {
    const res = await coreRequest.get(actor.accessesPath).set('Authorization', token).query(query);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  async function tokenLivesOn (owner, token) {
    const res = await coreRequest.get(owner.accessInfoPath).set('Authorization', token);
    return res.status === 200 ? res.body : null;
  }

  async function pollTokenDead (owner, token, label) {
    await pollUntil(label + ': the token still authenticates on ' + owner.username, async () => (await tokenLivesOn(owner, token)) == null);
  }

  /**
   * The member asks to join `team` of the group; `accepter` (the owner's
   * token or a delegate PAT) approves `granted`. Returns the membership
   * access as the group sees it (back-channel stamped) and the member's
   * token on it.
   */
  async function joinGroup (team, { accepterToken = group.token, granted, who = member } = {}) {
    const teamStream = APP_ROOT + ':' + team;
    await ensureStream(who.streamsPath, who.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    await ensureStream(who.streamsPath, who.token, { id: teamStream, parentId: APP_ROOT, name: team });
    const reqRes = await coreRequest.post(who.eventsPath).set('Authorization', who.token).send({
      streamIds: [teamStream],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: {
          title: { en: 'Join ' + team },
          description: { en: 'membership request' },
          consent: { en: 'Let me in.' },
          membership: true,
          permissions: [{ streamId: teamStream, level: 'contribute' }],
          features: { chat: false, systemMessaging: true },
        },
        requesterMeta: { username: who.username, appId: APP, displayName: 'Member of ' + team },
      },
    });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const capabilityUrl = reqRes.body.event.content.capabilityUrl;
    await ensureStream(group.streamsPath, group.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    const accRes = await coreRequest.post(group.eventsPath).set('Authorization', accepterToken).send({
      streamIds: [APP_ROOT],
      type: 'consent/accept-cmc',
      content: { capabilityUrl, accessName: 'member-' + team + '-' + Date.now(), ...(granted != null ? { grantedPermissions: granted } : {}) },
    });
    assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
    // The mirror of THIS request (several joins land in the same inbox).
    const requestEventId = reqRes.body.event.id;
    const mirror = await pollUntil('membership accept in the member inbox', async () => {
      const r = await coreRequest.get(who.eventsPath).set('Authorization', who.token)
        .query({ streams: [':_cmc:inbox'], types: ['consent/accept-cmc'], limit: 100 });
      return (r.body?.events || []).find((e) => e.content?.inviteEventId === requestEventId && e.content?.from?.username === group.username &&
        e.content?.membership === true && typeof e.content?.grantedAccess?.apiEndpoint === 'string' && e.content.grantedAccess.apiEndpoint.includes('@'));
    });
    const membershipToken = new URL(mirror.content.grantedAccess.apiEndpoint).username;
    const membershipAccess = await pollUntil('membership access stamped with the member back-channel', async () => {
      const { accesses } = await accessesOf(group);
      return accesses.find((a) => a.clientData?.cmc?.role === 'member' && a.token === membershipToken &&
        typeof a.clientData.cmc.counterparty?.apiEndpoint === 'string');
    });
    return { teamStream, membershipToken, membershipAccess, acceptEventId: accRes.body.event.id, mirror };
  }

  /**
   * A patient invite published on the group's team stream (by the member,
   * through the membership) and accepted by the patient. Returns the group's
   * relationship access (its grant endpoint stamped) and the patient's grant.
   */
  async function invitePatient (teamStream, inviterToken, { accessType = 'app', permissions, sub, chat = false } = {}) {
    const inviteStream = sub != null ? teamStream + ':' + sub : teamStream;
    if (sub != null) await ensureStream(group.streamsPath, inviterToken, { id: inviteStream, parentId: teamStream, name: sub });
    const reqRes = await coreRequest.post(group.eventsPath).set('Authorization', inviterToken).send({
      streamIds: [inviteStream],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: {
          title: { en: 'Share your vitals' },
          description: { en: 'patient invite' },
          consent: { en: 'I consent.' },
          accessType,
          permissions: permissions ?? [{ streamId: 'vitals', level: 'contribute' }, { streamId: 'notes', level: 'read' }],
          features: { chat },
        },
        requesterMeta: { username: group.username, appId: APP },
      },
    });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const capabilityUrl = reqRes.body.event.content.capabilityUrl;
    await ensureStream(patient.streamsPath, patient.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    const accRes = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
      streamIds: [APP_ROOT],
      type: 'consent/accept-cmc',
      content: { capabilityUrl, accessName: 'grant-' + inviteStream.split(':').pop() + '-' + Date.now() },
    });
    assert.strictEqual(accRes.status, 201, JSON.stringify(accRes.body));
    const relationship = await pollUntil('group relationship access with the grant endpoint', async () => {
      const { accesses } = await accessesOf(group);
      return accesses.find((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === patient.username &&
        a.clientData.cmc.scopeStreamId === inviteStream && typeof a.clientData.cmc.counterparty.apiEndpoint === 'string');
    });
    // The grant endpoint with its token is server-only: never in the API result.
    assert.ok(!relationship.clientData.cmc.counterparty.apiEndpoint.includes('@'), relationship.clientData.cmc.counterparty.apiEndpoint);
    const grant = await pollUntil('patient grant with the back-channel stamped', async () => {
      const { accesses } = await accessesOf(patient);
      return accesses.find((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === group.username &&
        a.clientData.cmc.scopeStreamId === inviteStream && typeof a.clientData.cmc.counterparty.apiEndpoint === 'string');
    });
    return { inviteStream, relationship, grant, patientAcceptEventId: accRes.body.event.id };
  }

  async function mint (teamStream, membershipToken, content = {}, { streamId } = {}) {
    const t0 = Date.now();
    const res = await coreRequest.post(group.eventsPath).set('Authorization', membershipToken).send({
      streamIds: [streamId ?? teamStream],
      type: 'consent/member-access-cmc',
      content: { counterparty: { username: patient.username, host: TEST_HOST }, ...content },
    });
    return { res, ms: Date.now() - t0 };
  }

  async function sweepRecordFor (membershipAccessId, reason) {
    return await pollUntil('sweep record ' + reason + ' for ' + membershipAccessId, async () => {
      const r = await coreRequest.get(group.eventsPath).set('Authorization', group.token)
        .query({ streams: [APP_ROOT], types: ['consent/member-revoke-cmc'], limit: 100 });
      return (r.body?.events || []).find((e) => e.content?.membershipAccessId === membershipAccessId && e.content?.reason === reason &&
        (e.content?.status === 'completed' || e.content?.status === 'failed'));
    });
  }

  describe('[CMCGA-JOIN] joining a group', function () {
    it('[GA01] a membership request accepted by the owner mints a member-role access with its record; the member cannot accept consents for the group', async function () {
      const { membershipAccess, membershipToken, teamStream, mirror } = await joinGroup('team-join');
      assert.strictEqual(membershipAccess.type, 'shared');
      // The member's account id, stamped by the member's core on its request.
      assert.deepStrictEqual(membershipAccess.clientData.cmc.membership, { approvedBy: null, requestedScopes: [teamStream], memberUserId: member.fixture.attrs.id });
      assert.deepStrictEqual(membershipAccess.clientData.cmc.features, { chat: false, systemMessaging: true, reach: false });
      assert.deepStrictEqual(membershipAccess.clientData.cmc.counterparty.username, member.username);
      // The name the member gave when asking, kept through the back-channel stamp.
      assert.strictEqual(membershipAccess.clientData.cmc.counterparty.displayName, 'Member of team-join');
      assert.ok(membershipAccess.permissions.some((p) => p.streamId === teamStream && p.level === 'contribute'));
      assert.ok(!membershipAccess.permissions.some((p) => /:chats/.test(p.streamId)), 'no chat channel');
      assert.strictEqual(mirror.content.membership, true);
      // The team exists on the group account, provisioned by the approval.
      const teams = await coreRequest.get(group.streamsPath).set('Authorization', group.token).query({ parentId: APP_ROOT });
      assert.ok(JSON.stringify(teams.body).includes(teamStream), 'the granted team is provisioned: ' + JSON.stringify(teams.body));
      // Not exempt from the personal-token gate.
      const acc = await coreRequest.post(group.eventsPath).set('Authorization', membershipToken).send({
        streamIds: [teamStream], type: 'consent/accept-cmc', content: { capabilityUrl: 'https://x@y.example.com/' },
      });
      assert.strictEqual(acc.status, 400, JSON.stringify(acc.body));
      assert.strictEqual(acc.body.error?.data?.id, C.CmcErrorIds.ACCEPT_REQUIRES_PERSONAL_TOKEN);
      // No alert channel to the group.
      const collectors = membershipAccess.permissions.find((p) => /:collectors:/.test(p.streamId))?.streamId;
      assert.ok(collectors != null, 'the membership holds the collectors channel');
      const alert = await coreRequest.post(group.eventsPath).set('Authorization', membershipToken).send({
        streamIds: [collectors], type: 'notification/alert-cmc', content: { level: 'info', title: { en: 't' }, body: { en: 'b' } },
      });
      assert.strictEqual(alert.status, 403, JSON.stringify(alert.body));
      assert.strictEqual(alert.body.error?.data?.id, C.CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED);
    });

    it('[GA02] a membership offer asking for the inbox or a delegable access is refused at write', async function () {
      const teamStream = APP_ROOT + ':team-bad';
      await ensureStream(member.streamsPath, member.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
      await ensureStream(member.streamsPath, member.token, { id: teamStream, parentId: APP_ROOT, name: 'team-bad' });
      for (const request of [
        { permissions: [{ streamId: ':_cmc:inbox', level: 'read' }] },
        { permissions: [{ streamId: teamStream, level: 'contribute' }], accessType: 'app' },
        { permissions: [{ streamId: teamStream, level: 'manage' }] },
      ]) {
        const res = await coreRequest.post(member.eventsPath).set('Authorization', member.token).send({
          streamIds: [teamStream],
          type: 'consent/request-cmc',
          content: { to: null, capabilityRequested: true, request: { title: { en: 't' }, description: { en: 'd' }, consent: { en: 'c' }, membership: true, ...request }, requesterMeta: { username: member.username, appId: APP } },
        });
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.data?.id, C.CmcErrorIds.MEMBERSHIP_PERMISSIONS_INVALID, JSON.stringify(request));
      }
    });
  });

  describe('[CMCGA-MINT] a member access on the patient account', function () {
    let m, p;
    before(async function () {
      m = await joinGroup('team-mint');
      p = await invitePatient(m.teamStream, m.membershipToken);
    });

    it('[GA10] the member asks and receives, once, an endpoint that works on the patient core; the patient core completes the stamp; the record holds no token', async function () {
      const { res, ms } = await mint(m.teamStream, m.membershipToken);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      if (process.env.CMC_MINT_LATENCY_LOG) fs.appendFileSync(process.env.CMC_MINT_LATENCY_LOG, 'same-core mint latency ms: ' + ms + '\n');
      const ma = res.body.memberAccess;
      assert.ok(ma != null, 'memberAccess in the response: ' + JSON.stringify(res.body));
      assert.strictEqual(ma.attribution, 'stamped');
      assert.match(ma.name, /^cmc-member--/);
      assert.ok(typeof ma.expires === 'number' && ma.expires > Date.now() / 1000 + 80_000, 'about a day');
      const childToken = new URL(ma.apiEndpoint).username;
      assert.ok(childToken.length > 0);
      const event = res.body.event;
      assert.strictEqual(event.content.status, 'completed', JSON.stringify(event.content));
      assert.deepStrictEqual(event.content.memberAccess, { accessId: ma.accessId, name: ma.name, expires: ma.expires, attribution: 'stamped' });
      assert.deepStrictEqual(event.content.member, { username: member.username, host: TEST_HOST });
      assert.strictEqual(event.content.relationshipAccessId, p.relationship.id);
      assert.strictEqual(JSON.stringify(event).includes(childToken), false, 'the stored trigger holds no token');
      const stored = (await coreRequest.get(group.eventsPath + '/' + event.id).set('Authorization', group.token)).body.event;
      assert.strictEqual(JSON.stringify(stored).includes(childToken), false);
      assert.strictEqual(stored.content.status, 'completed');

      // On the patient core: the token reads what was offered, nothing more,
      // and is attributed to the member and the group.
      const info = await tokenLivesOn(patient, childToken);
      assert.ok(info != null, 'the child authenticates on the patient core');
      const stamp = info.clientData?.cmc;
      assert.deepStrictEqual(stamp, {
        role: 'member-child',
        member: { username: member.username, host: TEST_HOST },
        group: { username: group.username, host: TEST_HOST },
        viaAccessId: p.grant.id,
        scopeStreamId: p.inviteStream,
        appCode: APP,
      });
      assert.strictEqual(/[a-z]+:\/\/[^/\s"]*@/.test(JSON.stringify(info.clientData)), false, 'no endpoint in the child clientData');
      const ok = await coreRequest.get(patient.eventsPath).set('Authorization', childToken).query({ streams: ['vitals'] });
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      const no = await coreRequest.get(patient.eventsPath).set('Authorization', childToken).query({ streams: ['private'] });
      assert.notStrictEqual(no.status, 200, 'a stream outside the offer is refused');
      const noAccesses = await coreRequest.get(patient.accessesPath).set('Authorization', childToken);
      assert.strictEqual(noAccesses.status, 403, 'a shared child cannot call accesses.*');
      const { accesses } = await accessesOf(patient);
      const child = accesses.find((a) => a.id === ma.accessId);
      assert.strictEqual(child.createdBy, p.grant.id, 'the child is created by the grant');
      assert.strictEqual(child.type, 'shared');
    });

    it('[GA11] a second ask reuses the same child; different permissions re-mint it', async function () {
      const a = (await mint(m.teamStream, m.membershipToken)).res;
      const b = (await mint(m.teamStream, m.membershipToken)).res;
      assert.strictEqual(a.status, 201, JSON.stringify(a.body));
      assert.strictEqual(b.status, 201, JSON.stringify(b.body));
      assert.strictEqual(b.body.memberAccess.accessId, a.body.memberAccess.accessId, 'reused');
      assert.strictEqual(new URL(b.body.memberAccess.apiEndpoint).username, new URL(a.body.memberAccess.apiEndpoint).username, 'the token is re-read');
      const c = (await mint(m.teamStream, m.membershipToken, { permissions: [{ streamId: 'vitals', level: 'contribute' }], expireAfter: 3600 })).res;
      assert.strictEqual(c.status, 201, JSON.stringify(c.body));
      assert.notStrictEqual(c.body.memberAccess.accessId, a.body.memberAccess.accessId, 're-minted');
      assert.ok(c.body.memberAccess.expires < Date.now() / 1000 + 3700);
      assert.strictEqual(await tokenLivesOn(patient, new URL(a.body.memberAccess.apiEndpoint).username), null, 'the stale child is deleted');
    });

    it('[GA12] every refusal at write carries its id; an ask beyond the grant and a non-delegable grant fail the trigger', async function () {
      const cases = [
        [{ token: group.token }, C.CmcErrorIds.MEMBER_ACCESS_NOT_MEMBER],
        [{ content: { scopeStreamId: APP_ROOT + ':team-other' } }, C.CmcErrorIds.MEMBER_ACCESS_SCOPE_OUTSIDE_MEMBERSHIP],
        [{ content: { counterparty: { username: 'nobody-' + cuid().slice(-6), host: TEST_HOST } } }, C.CmcErrorIds.MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND],
        [{ content: { expireAfter: 10 } }, C.CmcErrorIds.MEMBER_ACCESS_EXPIRY_OUT_OF_RANGE],
        [{ content: { permissions: [{ streamId: ':_cmc:inbox', level: 'read' }] } }, C.CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET],
      ];
      for (const [over, id] of cases) {
        const { res } = await mint(m.teamStream, over.token ?? m.membershipToken, over.content ?? {});
        assert.strictEqual(res.status, 400, id + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.data?.id, id, JSON.stringify(res.body));
      }
      // Well formed but beyond the grant: judged against the grant as read, the trigger fails.
      for (const permissions of [[{ streamId: 'notes', level: 'contribute' }], [{ streamId: 'private', level: 'read' }]]) {
        const { res } = await mint(m.teamStream, m.membershipToken, { permissions });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        assert.strictEqual(res.body.memberAccess, undefined);
        assert.strictEqual(res.body.event.content.status, 'failed', JSON.stringify(res.body.event.content));
        assert.strictEqual(res.body.event.content.failure?.reason, C.CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET);
        assert.deepStrictEqual(res.body.event.content.failure?.detail, permissions[0]);
      }
      // A plain shared grant: the patient core cannot mint through it.
      const m2 = await joinGroup('team-shared');
      await invitePatient(m2.teamStream, m2.membershipToken, { accessType: 'shared' });
      const { res } = await mint(m2.teamStream, m2.membershipToken);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body.memberAccess, undefined);
      assert.strictEqual(res.body.event.content.status, 'failed');
      assert.strictEqual(res.body.event.content.failure?.reason, C.CmcErrorIds.MEMBER_ACCESS_GRANT_NOT_DELEGABLE);
    });

    it('[GA14] a member access never outlives the membership: a membership with an end date caps the child, a shortened one re-mints within the new bound', async function () {
      const m4 = await joinGroup('team-exp');
      await invitePatient(m4.teamStream, m4.membershipToken);
      const end = Math.floor(Date.now() / 1000) + 3600;
      const upd = await coreRequest.put(group.accessesPath + '/' + m4.membershipAccess.id).set('Authorization', group.token).send({ expireAfter: 3600 });
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
      const first = (await mint(m4.teamStream, m4.membershipToken)).res;
      assert.strictEqual(first.status, 201, JSON.stringify(first.body));
      assert.ok(first.body.memberAccess.expires <= end + 5, 'capped at the membership: ' + first.body.memberAccess.expires + ' <= ' + end);
      const shorter = Math.floor(Date.now() / 1000) + 1800;
      // An updated access is addressed by the id the last answer returned (its serial).
      const upd2 = await coreRequest.put(group.accessesPath + '/' + upd.body.access.id).set('Authorization', group.token).send({ expireAfter: 1800 });
      assert.strictEqual(upd2.status, 200, JSON.stringify(upd2.body));
      const second = (await mint(m4.teamStream, m4.membershipToken)).res;
      assert.strictEqual(second.status, 201, JSON.stringify(second.body));
      assert.notStrictEqual(second.body.memberAccess.accessId, first.body.memberAccess.accessId, 're-minted within the new bound');
      assert.ok(second.body.memberAccess.expires <= shorter + 5);
      assert.strictEqual(await tokenLivesOn(patient, new URL(first.body.memberAccess.apiEndpoint).username), null, 'the longer child is gone');
      // A membership with less than minTtl left refuses.
      const upd3 = await coreRequest.put(group.accessesPath + '/' + upd2.body.access.id).set('Authorization', group.token).send({ expireAfter: 30 });
      assert.strictEqual(upd3.status, 200, JSON.stringify(upd3.body));
      const third = (await mint(m4.teamStream, m4.membershipToken)).res;
      assert.strictEqual(third.status, 400);
      assert.strictEqual(third.body.error?.data?.id, C.CmcErrorIds.MEMBER_ACCESS_EXPIRY_OUT_OF_RANGE);
    });

    it('[GA15] a member asks for named data streams only: a star grant yields no default (the trigger fails) and a star ask is refused at write', async function () {
      const m5 = await joinGroup('team-star');
      await invitePatient(m5.teamStream, m5.membershipToken, { permissions: [{ streamId: '*', level: 'read' }] });
      let r = (await mint(m5.teamStream, m5.membershipToken, { permissions: [{ streamId: '*', level: 'read' }] })).res;
      assert.strictEqual(r.status, 400);
      assert.strictEqual(r.body.error?.data?.id, C.CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET);
      r = (await mint(m5.teamStream, m5.membershipToken)).res;
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
      assert.strictEqual(r.body.memberAccess, undefined);
      assert.strictEqual(r.body.event.content.status, 'failed');
      assert.strictEqual(r.body.event.content.failure?.reason, C.CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET);
      assert.deepStrictEqual(r.body.event.content.failure?.detail, { reason: 'grant-has-no-data-stream' }, 'no named data stream is granted');
    });

    it('[GA1C] a grant holding a stream at create-only: the default child writes there and cannot read it, and reads what the grant reads', async function () {
      await ensureStream(patient.streamsPath, patient.token, { id: 'received', name: 'Received' });
      const m6 = await joinGroup('team-co');
      await invitePatient(m6.teamStream, m6.membershipToken, {
        permissions: [{ streamId: 'received', level: 'create-only' }, { streamId: 'notes', level: 'read' }],
      });
      const { res } = await mint(m6.teamStream, m6.membershipToken);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const ma = res.body.memberAccess;
      assert.ok(ma != null, JSON.stringify(res.body));
      const childToken = new URL(ma.apiEndpoint).username;
      const { accesses } = await accessesOf(patient);
      const child = accesses.find((a) => a.id === ma.accessId);
      assert.ok(child.permissions.some((x) => x.streamId === 'received' && x.level === 'create-only'), JSON.stringify(child.permissions));
      assert.ok(child.permissions.some((x) => x.streamId === 'notes' && x.level === 'read'), JSON.stringify(child.permissions));
      const write = await coreRequest.post(patient.eventsPath).set('Authorization', childToken)
        .send({ streamIds: ['received'], type: 'note/txt', content: 'from the practice' });
      assert.strictEqual(write.status, 201, JSON.stringify(write.body));
      const readBack = await coreRequest.get(patient.eventsPath).set('Authorization', childToken).query({ streams: ['received'] });
      assert.strictEqual(readBack.status, 403, JSON.stringify(readBack.body));
      const notes = await coreRequest.get(patient.eventsPath).set('Authorization', childToken).query({ streams: ['notes'] });
      assert.strictEqual(notes.status, 200, JSON.stringify(notes.body));
      // Asking more than create-only there fails the trigger.
      const more = (await mint(m6.teamStream, m6.membershipToken, { permissions: [{ streamId: 'received', level: 'read' }] })).res;
      assert.strictEqual(more.status, 201, JSON.stringify(more.body));
      assert.strictEqual(more.body.event.content.status, 'failed');
      assert.strictEqual(more.body.event.content.failure?.reason, C.CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET);
      assert.deepStrictEqual(more.body.event.content.failure?.detail, { streamId: 'received', level: 'read' });
    });

    it('[GA13] a patient core of an older release refuses the stamp: the access is minted name-only', async function () {
      const m3 = await joinGroup('team-old');
      await invitePatient(m3.teamStream, m3.membershipToken);
      const shim = globalThis.fetch;
      let refused = 0;
      globalThis.fetch = async (url, init) => {
        const u = new URL(url);
        if ((init?.method ?? 'GET') === 'POST' && u.pathname.endsWith('/accesses') && typeof init?.body === 'string' && init.body.includes('"cmc"')) {
          refused += 1;
          return { status: 400, ok: false, async json () { return { error: { id: 'invalid-operation', data: { id: 'cmc-clientdata-cmc-forbidden' } } }; }, async text () { return ''; } };
        }
        return shim(url, init);
      };
      try {
        const { res } = await mint(m3.teamStream, m3.membershipToken);
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        assert.strictEqual(refused, 1);
        assert.strictEqual(res.body.memberAccess.attribution, 'name-only');
        const info = await tokenLivesOn(patient, new URL(res.body.memberAccess.apiEndpoint).username);
        assert.ok(info != null);
        assert.strictEqual(info.clientData?.cmc, undefined, 'no stamp');
        assert.match(info.name, /^cmc-member--/);
      } finally {
        globalThis.fetch = shim;
      }
    });

    /** The patient changes its consent: `newPermissions` (the data streams) replaces what the grant holds. */
    async function scopeUpdate (pr, newPermissions) {
      const collector = pr.grant.permissions.find((x) => /:collectors:/.test(x.streamId)).streamId;
      const res = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
        streamIds: [collector], type: 'consent/scope-update-cmc', content: { accessId: pr.grant.id, newPermissions },
      });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const settled = await pollUntil('scope update settled', async () => {
        const c = (await coreRequest.get(patient.eventsPath + '/' + res.body.event.id).set('Authorization', patient.token)).body.event.content;
        return c.status === 'completed' || c.status === 'failed' ? c : null;
      });
      assert.strictEqual(settled.status, 'completed', JSON.stringify(settled));
    }

    const reads = async (token, streamId) => (await coreRequest.get(patient.eventsPath).set('Authorization', token).query({ streams: [streamId] })).status === 200;

    function assertFailed (res, reason, detail) {
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body.memberAccess, undefined);
      assert.strictEqual(res.body.event.content.status, 'failed', JSON.stringify(res.body.event.content));
      assert.strictEqual(res.body.event.content.failure?.reason, reason, JSON.stringify(res.body.event.content.failure));
      if (detail !== undefined) assert.deepStrictEqual(res.body.event.content.failure.detail, detail);
    }

    it('[GAB1] the patient widens its consent by a scope update: the member asks on the added stream and the access reads it', async function () {
      const mw = await joinGroup('team-widen');
      const pw = await invitePatient(mw.teamStream, mw.membershipToken);
      const asked = { permissions: [{ streamId: 'private', level: 'read' }] };
      assertFailed((await mint(mw.teamStream, mw.membershipToken, asked)).res, C.CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, { streamId: 'private', level: 'read' });
      await scopeUpdate(pw, [{ streamId: 'vitals', level: 'contribute' }, { streamId: 'notes', level: 'read' }, { streamId: 'private', level: 'read' }]);
      const { res } = await mint(mw.teamStream, mw.membershipToken, asked);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body.event.content.status, 'completed', JSON.stringify(res.body.event.content));
      const token = new URL(res.body.memberAccess.apiEndpoint).username;
      assert.ok(await reads(token, 'private'), 'the access reads the stream the patient added');
      assert.ok(!(await reads(token, 'vitals')), 'and nothing it did not ask');
      // The default now covers the added stream too.
      const def = (await mint(mw.teamStream, mw.membershipToken)).res;
      assert.strictEqual(def.body.event.content.status, 'completed', JSON.stringify(def.body.event.content));
      const defToken = new URL(def.body.memberAccess.apiEndpoint).username;
      assert.ok(await reads(defToken, 'private') && await reads(defToken, 'notes') && await reads(defToken, 'vitals'));
    });

    it('[GAB2] the patient narrows its consent: an ask on the withdrawn stream fails the trigger; the default holds what is left only', async function () {
      const mn = await joinGroup('team-narrow');
      const pn = await invitePatient(mn.teamStream, mn.membershipToken);
      await scopeUpdate(pn, [{ streamId: 'notes', level: 'read' }]);
      assertFailed((await mint(mn.teamStream, mn.membershipToken, { permissions: [{ streamId: 'vitals', level: 'read' }] })).res,
        C.CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, { streamId: 'vitals', level: 'read' });
      const { res } = await mint(mn.teamStream, mn.membershipToken);
      assert.strictEqual(res.body.event.content.status, 'completed', JSON.stringify(res.body.event.content));
      const { accesses } = await accessesOf(patient);
      const child = accesses.find((a) => a.id === res.body.memberAccess.accessId);
      assert.deepStrictEqual(child.permissions.filter((x) => x.level !== 'none').map((x) => x.streamId + ':' + x.level), ['notes:read']);
    });

    it('[GAB3] a stream the grant masks (none under a granted parent) cannot be asked; the default access reads the parent and not the masked stream', async function () {
      await ensureStream(patient.streamsPath, patient.token, { id: 'journal', name: 'Journal' });
      await ensureStream(patient.streamsPath, patient.token, { id: 'journal-private', parentId: 'journal', name: 'Journal private' });
      const hidden = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token)
        .send({ streamIds: ['journal-private'], type: 'note/txt', content: 'masked ' + cuid() });
      assert.strictEqual(hidden.status, 201, JSON.stringify(hidden.body));
      const mm = await joinGroup('team-mask');
      const pm = await invitePatient(mm.teamStream, mm.membershipToken, { permissions: [{ streamId: 'journal', level: 'read' }] });
      // The patient masks a sub-stream of what it granted.
      const grant = (await accessesOf(patient)).accesses.find((a) => a.id.split(':')[0] === pm.grant.id.split(':')[0]);
      const upd = await coreRequest.put(patient.accessesPath + '/' + grant.id).set('Authorization', patient.token)
        .send({ permissions: [...grant.permissions, { streamId: 'journal-private', level: 'none' }] });
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
      assertFailed((await mint(mm.teamStream, mm.membershipToken, { permissions: [{ streamId: 'journal-private', level: 'read' }] })).res,
        C.CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, { streamId: 'journal-private', level: 'read' });
      const { res } = await mint(mm.teamStream, mm.membershipToken);
      assert.strictEqual(res.body.event.content.status, 'completed', JSON.stringify(res.body.event.content));
      const token = new URL(res.body.memberAccess.apiEndpoint).username;
      assert.ok(await reads(token, 'journal'));
      assert.ok(!(await reads(token, 'journal-private')), 'the masked stream is not readable');
      const viaParent = await coreRequest.get(patient.eventsPath).set('Authorization', token).query({ streams: ['journal'], limit: 100 });
      assert.strictEqual(viaParent.body.events.some((e) => e.id === hidden.body.event.id), false, 'nor through its parent');
      const { accesses } = await accessesOf(patient);
      const child = accesses.find((a) => a.id === res.body.memberAccess.accessId);
      assert.ok(child.permissions.some((x) => x.streamId === 'journal-private' && x.level === 'none'), 'the patient core carves the mask out: ' + JSON.stringify(child.permissions));
    });

    it('[GAB4] the patient widens the grant by a plain accesses.update whose notice to the group is lost: the member mints on the added stream all the same', async function () {
      const mu = await joinGroup('team-upd');
      const pu = await invitePatient(mu.teamStream, mu.membershipToken);
      const grant = (await accessesOf(patient)).accesses.find((a) => a.id.split(':')[0] === pu.grant.id.split(':')[0]);
      // The notice reaches the group in-process (same core): its write on the
      // group's account fails, as a delivery that is lost.
      const groupUserId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(group.username);
      const mall = await require('mall').getMall();
      const origCreate = mall.events.create;
      let lost = 0;
      mall.events.create = function (userId, event, ...rest) {
        if (userId === groupUserId && event?.type === 'consent/scope-update-cmc') {
          lost += 1;
          return Promise.reject(new Error('lost'));
        }
        return origCreate.call(this, userId, event, ...rest);
      };
      try {
        const upd = await coreRequest.put(patient.accessesPath + '/' + grant.id).set('Authorization', patient.token)
          .send({ permissions: [...grant.permissions, { streamId: 'private', level: 'read' }] });
        assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
        await pollUntil('the notice to the group was attempted', async () => lost > 0);
      } finally {
        mall.events.create = origCreate;
      }
      const { res } = await mint(mu.teamStream, mu.membershipToken, { permissions: [{ streamId: 'private', level: 'read' }] });
      assert.strictEqual(res.body.event.content.status, 'completed', JSON.stringify(res.body.event.content));
      assert.ok(await reads(new URL(res.body.memberAccess.apiEndpoint).username, 'private'));
    });

    it('[GAB5] a relationship with no scope update on either side: the default and an explicit ask are bounded by the grant as accepted', async function () {
      const updates = (await coreRequest.get(patient.eventsPath).set('Authorization', patient.token).query({ types: ['consent/scope-update-cmc'], limit: 500 })).body.events ?? [];
      assert.strictEqual(updates.some((e) => String(e.content?.accessId ?? '').split(':')[0] === p.grant.id.split(':')[0]), false, 'premise: no scope update of this grant');
      const def = (await mint(m.teamStream, m.membershipToken)).res;
      assert.strictEqual(def.body.event.content.status, 'completed', JSON.stringify(def.body.event.content));
      const token = new URL(def.body.memberAccess.apiEndpoint).username;
      assert.ok(await reads(token, 'vitals') && await reads(token, 'notes') && !(await reads(token, 'private')));
      const explicit = (await mint(m.teamStream, m.membershipToken, { permissions: [{ streamId: 'vitals', level: 'contribute' }] })).res;
      assert.strictEqual(explicit.body.event.content.status, 'completed', JSON.stringify(explicit.body.event.content));
    });

    it('[GAB6] a grant deleted on the patient core while the group still holds the relationship: the ask fails peer-rejected, nothing is minted, the new-access budget is whole', async function () {
      const md = await joinGroup('team-gone');
      const pd = await invitePatient(md.teamStream, md.membershipToken);
      await invitePatient(md.teamStream, group.token, { sub: 'ward' });
      // Deleted below the routes: the group is not told.
      const patientUserId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(patient.username);
      const cmcMall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
      await cmcMall.accesses.delete(patientUserId, { id: pd.grant.id.split(':')[0] });
      const restore = injectTestConfigSnapshot({ cmc: { memberAccess: { mintBurst: 1, ratePerMinute: 1 } } });
      try {
        const { res } = await mint(md.teamStream, md.membershipToken, { scopeStreamId: md.teamStream });
        assertFailed(res, C.CmcErrorIds.MEMBER_ACCESS_PEER_REJECTED);
        const detail = res.body.event.content.failure.detail;
        assert.ok([401, 403].includes(detail.httpStatus) && ['invalid-access-token', 'forbidden'].includes(detail.peerErrorId), JSON.stringify(detail));
        const { accesses } = await accessesOf(patient, patient.token, { includeExpired: true });
        assert.strictEqual(accesses.some((a) => a.createdBy?.split(':')[0] === pd.grant.id.split(':')[0]), false, 'nothing minted through the deleted grant');
        // The one new-access token of the burst came back: another patient relationship still mints.
        const ward = (await mint(md.teamStream, md.membershipToken, { scopeStreamId: md.teamStream + ':ward' })).res;
        assert.strictEqual(ward.status, 201, JSON.stringify(ward.body));
        assert.strictEqual(ward.body.event.content.status, 'completed', JSON.stringify(ward.body.event.content));
      } finally {
        restore();
      }
    });
  });

  describe('[CMCGA-BUDGET] the budgets of a membership', function () {
    let restore = null;
    afterEach(function () {
      if (restore != null) { restore(); restore = null; }
    });
    function budget (memberAccess) {
      restore = injectTestConfigSnapshot({ cmc: { memberAccess } });
    }

    it('[GA16] a re-ask answered with the live access does not spend the mint budget; a new patient past it is refused 429 with Retry-After', async function () {
      const mb = await joinGroup('team-budget');
      await invitePatient(mb.teamStream, mb.membershipToken);
      // A second relationship with the patient, under a sub-team (the owner
      // creates the sub-team stream and publishes that invite).
      await invitePatient(mb.teamStream, group.token, { sub: 'ward' });
      budget({ mintBurst: 1, ratePerMinute: 1 });
      const first = (await mint(mb.teamStream, mb.membershipToken, { scopeStreamId: mb.teamStream })).res;
      assert.strictEqual(first.status, 201, JSON.stringify(first.body));
      const again = (await mint(mb.teamStream, mb.membershipToken, { scopeStreamId: mb.teamStream })).res;
      assert.strictEqual(again.status, 201, 'a re-ask is answered: ' + JSON.stringify(again.body));
      assert.strictEqual(again.body.memberAccess?.accessId, first.body.memberAccess.accessId, 'reused');
      const other = (await mint(mb.teamStream, mb.membershipToken, { scopeStreamId: mb.teamStream + ':ward' })).res;
      assert.strictEqual(other.status, 429, JSON.stringify(other.body));
      assert.strictEqual(other.body.error?.id, 'too-many-attempts');
      assert.strictEqual(other.body.error?.data?.id, C.CmcErrorIds.MEMBER_ACCESS_RATE_LIMITED);
      const retryAfter = Number(other.headers['retry-after']);
      assert.ok(retryAfter >= 1 && retryAfter <= 60, 'Retry-After: ' + other.headers['retry-after']);
      assert.strictEqual(other.body.error.data.retryAfterSeconds, retryAfter);
      // A refusal of the gate itself stays a 400, without Retry-After.
      const invalid = (await mint(mb.teamStream, mb.membershipToken, { scopeStreamId: mb.teamStream, expireAfter: 10 })).res;
      assert.strictEqual(invalid.status, 400, JSON.stringify(invalid.body));
      assert.strictEqual(invalid.headers['retry-after'], undefined);
      // Admitted on its live record, the access turns out to be gone (the
      // patient deleted it): a new one would be needed, the budget is spent,
      // the trigger fails with the wait in milliseconds.
      const del = await coreRequest.delete(patient.accessesPath + '/' + first.body.memberAccess.accessId).set('Authorization', patient.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      const gone = (await mint(mb.teamStream, mb.membershipToken, { scopeStreamId: mb.teamStream })).res;
      assert.strictEqual(gone.status, 201, JSON.stringify(gone.body));
      assert.strictEqual(gone.body.memberAccess, undefined);
      assert.strictEqual(gone.body.event.content.status, 'failed');
      assert.strictEqual(gone.body.event.content.failure?.reason, C.CmcErrorIds.MEMBER_ACCESS_RATE_LIMITED);
      assert.ok(gone.body.event.content.failure.detail.retryAfterMs >= 1000, JSON.stringify(gone.body.event.content.failure));
    });

    it('[GA1A] an ask whose create fails after the gate (its event id is taken) leaves the patient free to ask again and the new-access budget whole', async function () {
      const mb = await joinGroup('team-fail');
      await invitePatient(mb.teamStream, mb.membershipToken);
      budget({ mintBurst: 1, ratePerMinute: 1 });
      const takenId = cuid();
      const note = await coreRequest.post(group.eventsPath).set('Authorization', group.token)
        .send({ id: takenId, streamIds: [mb.teamStream], type: 'note/txt', content: 'taken' });
      assert.strictEqual(note.status, 201, JSON.stringify(note.body));
      const dup = await coreRequest.post(group.eventsPath).set('Authorization', mb.membershipToken).send({
        id: takenId, streamIds: [mb.teamStream], type: 'consent/member-access-cmc', content: { counterparty: { username: patient.username, host: TEST_HOST } },
      });
      assert.strictEqual(dup.body.error?.id, 'item-already-exists', JSON.stringify(dup.body));
      const next = (await mint(mb.teamStream, mb.membershipToken)).res;
      assert.strictEqual(next.status, 201, 'not in flight, not rate-limited: ' + JSON.stringify(next.body));
      assert.ok(next.body.memberAccess?.accessId, 'minted with the one token: ' + JSON.stringify(next.body));
    });

    it('[GA1B] a member asks again after the previous access expired and the ledger pass settled its record: the expired access of the same name is deleted, a new one is minted', async function () {
      const mb = await joinGroup('team-remint');
      const p = await invitePatient(mb.teamStream, mb.membershipToken);
      const first = (await mint(mb.teamStream, mb.membershipToken)).res;
      assert.strictEqual(first.status, 201, JSON.stringify(first.body));
      const old = first.body.memberAccess;
      // The access expires on the patient core; the ledger pass marks its
      // record absent (as runLedgerPass does), the child stays there under
      // its name.
      const users = await require('business/src/users/index.ts').getUsersRepository();
      const patientUser = { id: await users.getUserIdForUsername(patient.username), username: patient.username };
      const storageLayer = await require('storage').getStorageLayer();
      await new Promise((resolve, reject) => storageLayer.accesses.updateOne(patientUser, { id: old.accessId },
        { expires: Date.now() / 1000 - 60 }, (err) => (err != null ? reject(err) : resolve())));
      const groupUserId = await users.getUserIdForUsername(group.username);
      const mall = await require('mall').getMall();
      const record = await C.memberLedger.findRecord({ mall }, groupUserId, mb.membershipAccess.id, p.relationship.id);
      assert.ok(record != null && record.state === 'live', 'the pair has a live record');
      assert.ok(await C.memberLedger.setState({ mall }, groupUserId, record.eventId, 'absent', record.childAccessId), 'settled');

      const again = (await mint(mb.teamStream, mb.membershipToken)).res;
      assert.strictEqual(again.status, 201, JSON.stringify(again.body));
      assert.strictEqual(again.body.event.content.status, 'completed', JSON.stringify(again.body.event.content));
      const fresh = again.body.memberAccess;
      assert.notStrictEqual(fresh.accessId, old.accessId, 'a new access');
      assert.strictEqual(fresh.name, old.name, 'under the same name');
      const listed = (await accessesOf(patient, patient.token, { includeExpired: true })).accesses;
      assert.strictEqual(listed.some((a) => a.id === old.accessId), false, 'the expired one is deleted');
      assert.ok(await tokenLivesOn(patient, new URL(fresh.apiEndpoint).username), 'the new one opens the patient account');
    });

    it('[GA19] on the storage engine, a deleted ledger record keeps its id: read by id with `deleted` set, a create at the id refused; the pair\'s record is then kept at a random id', async function () {
      const userId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(group.username);
      const mall = await require('mall').getMall();
      const ledger = C.memberLedger;
      const deps = { mall };
      const m = 'm' + cuid();
      const r = 'r' + cuid();
      const rec = {
        membershipAccessId: m,
        member: { username: member.username, host: TEST_HOST },
        relationshipAccessId: r,
        counterparty: { username: patient.username, host: TEST_HOST },
        scopeStreamId: APP_ROOT,
        childAccessId: 'c1',
        childName: 'n',
        expires: Date.now() / 1000 - 10,
        attribution: 'stamped',
        state: 'deleted',
        stateChangedAt: 1,
      };
      const id = await ledger.writeRecord(deps, userId, rec);
      assert.strictEqual(id, ledger.pairEventIdOf(m, r));
      assert.strictEqual((await ledger.findRecord(deps, userId, m, r))?.eventId, id);
      await mall.events.delete(userId, { id, type: C.ET_MEMBER_LEDGER, streamIds: [C.NS_INTERNAL_MEMBERS] });
      const tomb = await mall.events.getOne(userId, id);
      assert.ok(tomb != null && tomb.deleted != null, 'the id still reads, as deleted: ' + JSON.stringify(tomb));
      await assert.rejects(
        mall.events.create(userId, { id, streamIds: [C.NS_INTERNAL_MEMBERS], type: C.ET_MEMBER_LEDGER, time: Date.now() / 1000, content: {} }),
        (err) => C.provisioning.isAlreadyExistsError(err)
      );
      const again = await ledger.writeRecord(deps, userId, { ...rec, childAccessId: 'c2', state: 'live', expires: Date.now() / 1000 + 3600 });
      assert.ok(typeof again === 'string' && again !== id);
      assert.strictEqual((await ledger.findRecord(deps, userId, m, r))?.childAccessId, 'c2');
      await mall.events.delete(userId, { id: again, type: C.ET_MEMBER_LEDGER, streamIds: [C.NS_INTERNAL_MEMBERS] });
    });

    it('[MBCHB] a member\'s chat past the membership\'s chat budget is refused 429 cmc-member-chat-rate-limited with Retry-After (the events.create wiring)', async function () {
      const mb = await joinGroup('team-chat-budget');
      const p = await invitePatient(mb.teamStream, mb.membershipToken, { chat: true });
      budget({ chatBurst: 1, chatRatePerMinute: 1 });
      const groupChat = p.inviteStream + ':chats:' + C.slug.counterpartySlug({ username: patient.username, host: TEST_HOST });
      const write = () => coreRequest.post(group.eventsPath).set('Authorization', mb.membershipToken)
        .send({ streamIds: [groupChat], type: 'message/chat-cmc', content: { content: 'hello ' + cuid().slice(-6) } });
      const first = await write();
      assert.strictEqual(first.status, 201, JSON.stringify(first.body));
      const second = await write();
      assert.strictEqual(second.status, 429, JSON.stringify(second.body));
      assert.strictEqual(second.body.error?.data?.id, C.CmcErrorIds.MEMBER_CHAT_RATE_LIMITED);
      assert.ok(Number(second.headers['retry-after']) >= 1, 'Retry-After: ' + second.headers['retry-after']);
      const stored = await coreRequest.get(group.eventsPath).set('Authorization', group.token)
        .query({ streams: [groupChat], types: ['message/chat-cmc'], limit: 50 });
      assert.strictEqual(stored.body.events.length, 1, 'the refused chat is not stored');
    });

    it('[GA17] every ask spends the request budget, a re-ask too', async function () {
      const mb = await joinGroup('team-asks');
      await invitePatient(mb.teamStream, mb.membershipToken);
      budget({ mintBurst: 2, ratePerMinute: 1, askBurst: 2, askRatePerMinute: 1 });
      const a = (await mint(mb.teamStream, mb.membershipToken)).res;
      const b = (await mint(mb.teamStream, mb.membershipToken)).res;
      assert.deepStrictEqual([a.status, b.status], [201, 201], JSON.stringify(b.body));
      assert.strictEqual(b.body.memberAccess.accessId, a.body.memberAccess.accessId);
      const c = (await mint(mb.teamStream, mb.membershipToken)).res;
      assert.strictEqual(c.status, 429, JSON.stringify(c.body));
      assert.strictEqual(c.body.error?.data?.id, C.CmcErrorIds.MEMBER_ACCESS_RATE_LIMITED);
      assert.match(c.body.error.message, /member access requests/);
    });

    it('[GA18] a pass over many patients loads the group\'s accesses once per ask, and a second pass reads no ledger page', async function () {
      this.timeout(180_000);
      const N = 12;
      const CONCURRENCY = 4;
      const mb = await joinGroup('team-pass');
      const scopes = [];
      for (let i = 0; i < N; i++) {
        const { inviteStream } = await invitePatient(mb.teamStream, group.token, { sub: 'p' + i });
        scopes.push(inviteStream);
      }
      const groupUserId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(group.username);
      const storageLayer = await require('storage').getStorageLayer();
      const mall = await require('mall').getMall();
      const counts = { accessesLoads: 0, ledgerPages: 0 };
      const origFind = storageLayer.accesses.find;
      storageLayer.accesses.find = function (user, query, ...rest) {
        if ((user?.id ?? user) === groupUserId && query != null && Object.keys(query).length === 0) counts.accessesLoads += 1;
        return origFind.call(this, user, query, ...rest);
      };
      const origGet = mall.events.get;
      mall.events.get = function (userId, params, ...rest) {
        if (userId === groupUserId && JSON.stringify(params?.streams ?? null).includes(':_cmc:_internal:members')) counts.ledgerPages += 1;
        return origGet.call(this, userId, params, ...rest);
      };
      async function pass () {
        const out = new Array(N);
        let next = 0;
        await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
          while (next < N) {
            const i = next++;
            out[i] = (await mint(mb.teamStream, mb.membershipToken, { scopeStreamId: scopes[i] })).res;
          }
        }));
        return out;
      }
      try {
        const firstPass = await pass();
        for (const r of firstPass) assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(counts.accessesLoads, N, 'one load of the group\'s accesses per ask');
        // The asks in flight before the first scan settled scan too, then none.
        assert.ok(counts.ledgerPages <= CONCURRENCY, 'the ledger is scanned until one scan saw it: ' + counts.ledgerPages);
        counts.accessesLoads = 0;
        counts.ledgerPages = 0;
        const secondPass = await pass();
        for (let i = 0; i < N; i++) {
          assert.strictEqual(secondPass[i].status, 201, JSON.stringify(secondPass[i].body));
          assert.strictEqual(secondPass[i].body.memberAccess.accessId, firstPass[i].body.memberAccess.accessId, 'reused');
        }
        assert.strictEqual(counts.accessesLoads, N);
        assert.strictEqual(counts.ledgerPages, 0, 'every record read by its id');
      } finally {
        storageLayer.accesses.find = origFind;
        mall.events.get = origGet;
      }
    });
  });

  describe('[CMCGA-END] offboarding by every path', function () {
    async function liveChild (m, p) {
      const { res } = await mint(m.teamStream, m.membershipToken);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const token = new URL(res.body.memberAccess.apiEndpoint).username;
      assert.ok((await tokenLivesOn(patient, token)) != null, 'premise: the child works');
      return { token, accessId: res.body.memberAccess.accessId };
    }

    it('[GA20] the group revokes the membership: the child dies on the patient core, the sweep is recorded, the member is told', async function () {
      const m = await joinGroup('team-rev');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      const rev = await coreRequest.post(group.eventsPath).set('Authorization', group.token).send({
        streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: m.membershipAccess.id },
      });
      assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
      await pollTokenDead(patient, child.token, 'GA20');
      const sweep = await sweepRecordFor(m.membershipAccess.id, 'revoke');
      assert.strictEqual(sweep.content.status, 'completed', JSON.stringify(sweep.content));
      assert.deepStrictEqual(sweep.content.member, { username: member.username, host: TEST_HOST });
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: child.accessId, result: 'deleted' }]);
      assert.deepStrictEqual(sweep.content.residuals, []);
      assert.strictEqual(JSON.stringify(sweep).includes(child.token), false);
      await pollTokenDead(group, m.membershipToken, 'GA20 membership');
      // The member's back-channel to the group is gone too.
      await pollUntil('member back-channel deleted', async () => {
        const { accesses } = await accessesOf(member);
        return !accesses.some((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === group.username && a.clientData.cmc.scopeStreamId === m.teamStream);
      });
    });

    /** One accesses.update by the account owner; the access as accesses.get now returns it. */
    async function updated (owner, accessId, change) {
      const res = await coreRequest.put(owner.accessesPath + '/' + accessId).set('Authorization', owner.token).send(change);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body.access;
    }

    it('[CSERG1] the group removes a member whose membership was updated (named as accesses.get returns it): the child dies, the sweep is recorded', async function () {
      const m = await joinGroup('team-ser-rev');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      const membership = await updated(group, m.membershipAccess.id, { name: 'renamed ' + cuid() });
      assert.strictEqual(membership.id, m.membershipAccess.id + ':1', 'premise: a versioned id');
      const rev = await coreRequest.post(group.eventsPath).set('Authorization', group.token).send({
        streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: membership.id },
      });
      assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
      await pollTokenDead(group, m.membershipToken, 'CSERG1 membership');
      await pollTokenDead(patient, child.token, 'CSERG1 child');
      const sweep = await sweepRecordFor(m.membershipAccess.id, 'revoke');
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: child.accessId, result: 'deleted' }]);
    });

    it('[CSERG2] a membership narrowed by accesses.update: the children of the team it no longer holds die, the sweep is recorded; the others live', async function () {
      const m = await joinGroup('team-ser-narrow');
      const kept = await invitePatient(m.teamStream, group.token, { sub: 'kept' });
      const dropped = await invitePatient(m.teamStream, group.token, { sub: 'dropped' });
      const childOf = async (p) => {
        const { res } = await mint(m.teamStream, m.membershipToken, { scopeStreamId: p.inviteStream });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        return { token: new URL(res.body.memberAccess.apiEndpoint).username, accessId: res.body.memberAccess.accessId };
      };
      const keptChild = await childOf(kept);
      const droppedChild = await childOf(dropped);
      const permissions = m.membershipAccess.permissions.map((x) => x.streamId === m.teamStream ? { ...x, streamId: kept.inviteStream } : x);
      await updated(group, m.membershipAccess.id, { permissions });
      await pollTokenDead(patient, droppedChild.token, 'CSERG2 child');
      const sweep = await sweepRecordFor(m.membershipAccess.id, 'narrowed');
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: droppedChild.accessId, result: 'deleted' }]);
      assert.ok((await tokenLivesOn(patient, keptChild.token)) != null, 'the child of the team still held lives');
    });

    it('[CSERG5] a membership narrowed without a sweep (as on an earlier release): any later update of it, a rename, sweeps', async function () {
      const m = await joinGroup('team-ser-late');
      const p = await invitePatient(m.teamStream, group.token, { sub: 'dropped' });
      const keptTeam = await invitePatient(m.teamStream, group.token, { sub: 'kept' });
      const { res } = await mint(m.teamStream, m.membershipToken, { scopeStreamId: p.inviteStream });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const childToken = new URL(res.body.memberAccess.apiEndpoint).username;
      const { fromCallback } = require('utils');
      const userId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(group.username);
      const permissions = m.membershipAccess.permissions.map((x) => x.streamId === m.teamStream ? { ...x, streamId: keptTeam.inviteStream } : x);
      // Written below the API: no hook runs.
      const storage = await require('storage').getStorageLayer();
      await fromCallback((cb) => storage.accesses.updateOne({ id: userId }, { id: m.membershipAccess.id }, { permissions }, cb));
      assert.ok((await tokenLivesOn(patient, childToken)) != null, 'premise: the child lives');
      await updated(group, m.membershipAccess.id, { name: 'renamed ' + cuid() });
      await pollTokenDead(patient, childToken, 'CSERG5 child');
      const sweep = await sweepRecordFor(m.membershipAccess.id, 'narrowed');
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: res.body.memberAccess.accessId, result: 'deleted' }]);
    });

    it('[CSERG6] the patient narrows its consent by a scope update: the member access made through it is narrowed too, deleted when nothing is left', async function () {
      const m = await joinGroup('team-ser-scope');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      const reads = async (streamId) => (await coreRequest.get(patient.eventsPath).set('Authorization', child.token).query({ streams: [streamId] })).status === 200;
      assert.ok(await reads('vitals') && await reads('notes'), 'premise');
      const collector = p.grant.permissions.find((x) => /:collectors:/.test(x.streamId)).streamId;
      const narrow = async (streamId) => {
        const res = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
          streamIds: [collector], type: 'consent/scope-update-cmc', content: { accessId: p.grant.id, newPermissions: [{ streamId, level: 'read' }] },
        });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        await pollUntil('scope update ' + streamId, async () => (await coreRequest.get(patient.eventsPath + '/' + res.body.event.id).set('Authorization', patient.token)).body.event.content.status === 'completed');
      };
      await narrow('notes');
      assert.ok(await reads('notes'), 'what the consent still covers');
      assert.ok(!(await reads('vitals')), 'what it no longer covers');
      const listed = (await accessesOf(patient)).accesses.find((a) => a.id.split(':')[0] === child.accessId);
      assert.strictEqual(listed.id, child.accessId + ':1', 'as a new version');
      await ensureStream(patient.streamsPath, patient.token, { id: 'elsewhere', name: 'elsewhere' });
      await narrow('elsewhere');
      assert.strictEqual(await tokenLivesOn(patient, child.token), null, 'no reach left: deleted');
    });

    it('[CSERG7] a member access that could not be narrowed: the scope update fails, retryable; asked again, it narrows it', async function () {
      const m = await joinGroup('team-ser-retry');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      const reads = async (streamId) => (await coreRequest.get(patient.eventsPath).set('Authorization', child.token).query({ streams: [streamId] })).status === 200;
      const collector = p.grant.permissions.find((x) => /:collectors:/.test(x.streamId)).streamId;
      const storage = (await require('storage').getStorageLayer()).accesses;
      const original = storage.updateVersioned;
      let failures = 1;
      storage.updateVersioned = function (u, target, update, cb) {
        if (target.id === child.accessId && failures-- > 0) return cb(new Error('storage down'));
        return original.call(this, u, target, update, cb);
      };
      const ask = async () => {
        const res = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
          streamIds: [collector], type: 'consent/scope-update-cmc', content: { accessId: p.grant.id, newPermissions: [{ streamId: 'notes', level: 'read' }] },
        });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        return await pollUntil('scope update settled', async () => {
          const c = (await coreRequest.get(patient.eventsPath + '/' + res.body.event.id).set('Authorization', patient.token)).body.event.content;
          return c.status === 'completed' || c.status === 'failed' ? c : null;
        });
      };
      try {
        const first = await ask();
        assert.strictEqual(first.status, 'failed', JSON.stringify(first));
        assert.strictEqual(first.failure.reason, 'cmc-scope-update-narrowing-incomplete');
        assert.deepStrictEqual(first.failure.detail.accessIds, [child.accessId]);
        assert.strictEqual(first.applied, undefined);
        assert.ok(await reads('vitals'), 'premise: still wider');
        const again = await ask();
        assert.strictEqual(again.status, 'completed', JSON.stringify(again));
        assert.ok(!(await reads('vitals')) && await reads('notes'));
      } finally {
        storage.updateVersioned = original;
      }
    });

    it('[CSERG3] a member access the patient updated on its own core: the offboarding still deletes it, and the ask that finds it records its base id', async function () {
      const m = await joinGroup('team-ser-child');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      await updated(patient, child.accessId, { name: 'renamed by the patient ' + cuid() });
      const again = (await mint(m.teamStream, m.membershipToken)).res;
      assert.strictEqual(again.status, 201, JSON.stringify(again.body));
      assert.strictEqual(new URL(again.body.memberAccess.apiEndpoint).username, child.token, 'the same access is handed back');
      assert.strictEqual(again.body.memberAccess.accessId, child.accessId);
      await updated(patient, child.accessId + ':1', { name: 'renamed again ' + cuid() });
      const rev = await coreRequest.post(group.eventsPath).set('Authorization', group.token).send({
        streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: m.membershipAccess.id },
      });
      assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
      await pollTokenDead(patient, child.token, 'CSERG3 child');
      const sweep = await sweepRecordFor(m.membershipAccess.id, 'revoke');
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: child.accessId, result: 'deleted' }]);
      assert.deepStrictEqual(sweep.content.residuals, []);
    });

    it('[CSERG4] the member leaves naming its updated back-channel as accesses.get returns it', async function () {
      const m = await joinGroup('team-ser-leave');
      const { accesses } = await accessesOf(member);
      const backChannel = accesses.find((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === group.username && a.clientData.cmc.scopeStreamId === m.teamStream);
      const listed = await updated(member, backChannel.id, { name: 'renamed ' + cuid() });
      const rev = await coreRequest.post(member.eventsPath).set('Authorization', member.token).send({
        streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: listed.id },
      });
      assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
      await pollTokenDead(group, m.membershipToken, 'CSERG4 membership');
    });

    it('[GA21] the member leaves (revokes its back-channel): the group deletes the membership and sweeps', async function () {
      const m = await joinGroup('team-leave');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      const { accesses } = await accessesOf(member);
      const backChannel = accesses.find((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === group.username && a.clientData.cmc.scopeStreamId === m.teamStream);
      assert.ok(backChannel != null);
      const rev = await coreRequest.post(member.eventsPath).set('Authorization', member.token).send({
        streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: backChannel.id },
      });
      assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
      await pollTokenDead(patient, child.token, 'GA21');
      await pollTokenDead(group, m.membershipToken, 'GA21 membership');
      const sweep = await sweepRecordFor(m.membershipAccess.id, 'revoke');
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: child.accessId, result: 'deleted' }]);
    });

    it('[HRAP5] the member leaves with an app token holding its app scope (no personal token): the group deletes the membership and sweeps', async function () {
      const m = await joinGroup('team-app-leave');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      const { accesses } = await accessesOf(member);
      const backChannel = accesses.find((a) => a.clientData?.cmc?.role === 'counterparty' && a.clientData.cmc.counterparty?.username === group.username && a.clientData.cmc.scopeStreamId === m.teamStream);
      assert.ok(backChannel != null);
      assert.strictEqual(backChannel.createdBy, 'system', 'premise: an app could not delete it by the accesses.delete rule');
      // The member's app, as an OAuth-style grant would give it: contribute on its app scope.
      const appToken = cuid();
      await member.fixture.access({ token: appToken, type: 'app', name: 'member-app-' + cuid().slice(-6), permissions: [{ streamId: APP_ROOT, level: 'contribute' }] });
      const rev = await coreRequest.post(member.eventsPath).set('Authorization', appToken).send({
        streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: backChannel.id },
      });
      assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
      await pollUntil('the revoke trigger completed', async () => {
        const r = await coreRequest.get(member.eventsPath + '/' + rev.body.event.id).set('Authorization', member.token);
        return r.body.event?.content?.status === 'completed';
      });
      await pollTokenDead(group, m.membershipToken, 'HRAP5 membership');
      await pollTokenDead(patient, child.token, 'HRAP5 child');
      const sweep = await sweepRecordFor(m.membershipAccess.id, 'revoke');
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: child.accessId, result: 'deleted' }]);
      // The member's own record of the membership turned ended.
      const recordId = C.relationshipRecord.recordIdOf(m.teamStream, { username: group.username, host: TEST_HOST });
      const record = (await coreRequest.get(member.eventsPath + '/' + recordId).set('Authorization', member.token)).body.event;
      assert.strictEqual(record?.content?.membership, true, JSON.stringify(record));
      assert.strictEqual(record.content.state, 'ended');
      assert.strictEqual(record.content.endedBy, 'self');
    });

    it('[GA22] a plain accesses.delete of the membership sweeps, the sweep record\'s stamps notify the group\'s scoped listeners; a deletion record stays, readable with includeDeletions', async function () {
      const m = await joinGroup('team-del');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      const { pubsub } = require('messages');
      const signals = [];
      const off = pubsub.scopedNotifications.onAndGetRemovable(group.username, (payload) => { signals.push(payload); });
      let sweep;
      try {
        const del = await coreRequest.delete(group.accessesPath + '/' + m.membershipAccess.id).set('Authorization', group.token);
        assert.strictEqual(del.status, 200, JSON.stringify(del.body));
        await pollTokenDead(patient, child.token, 'GA22');
        sweep = await sweepRecordFor(m.membershipAccess.id, 'accesses.delete');
        // The sweep is dispatched outside any request: its stamps are notified like an API write of the record.
        await pollUntil('the sweep record signalled completed', async () =>
          signals.some((s) => s.event?.id === sweep.id && s.event?.content?.status === 'completed'));
      } finally {
        off();
      }
      const forSweep = signals.filter((s) => s.event?.id === sweep.id);
      assert.ok(forSweep.every((s) => s.kind === 'events' && s.changeType === 'change' && s.event.type === 'consent/member-revoke-cmc'), JSON.stringify(forSweep));
      assert.deepStrictEqual(forSweep[0].event.streamIds, sweep.streamIds);
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: child.accessId, result: 'deleted' }]);
      const { accessDeletions } = await accessesOf(group, group.token, { includeDeletions: true });
      const record = accessDeletions.find((d) => d.id === m.membershipAccess.id);
      assert.ok(record != null, 'the membership keeps its deletion record');
      assert.ok(typeof record.deleted === 'number');
      assert.strictEqual(record.token, undefined);
      // The child, deleted by the sweep through the grant, keeps its record on the patient side.
      const patientDeletions = (await accessesOf(patient, patient.token, { includeDeletions: true })).accessDeletions;
      const childRecord = patientDeletions.find((d) => d.id === child.accessId);
      assert.ok(childRecord != null, 'the swept child keeps its name: ' + JSON.stringify(patientDeletions.map((d) => d.id)));
      assert.match(childRecord.name, /^cmc-member--/);
    });

    it('[GA23] a membership a delegate administrator approved ends with the delegation; the sweep says detach', async function () {
      // The carer becomes a delegate of the group account.
      const reqRes = await coreRequest.post(group.delegationsPath + '/attach-request').set('Authorization', group.token).send({ delegateUsername: admin.username });
      assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
      const accRes = await coreRequest.post(admin.delegationsPath + '/controlled/' + group.username + '/accept').set('Authorization', admin.token).send({});
      assert.strictEqual(accRes.status, 200, JSON.stringify(accRes.body));
      const tokRes = await coreRequest.post(admin.delegationsPath + '/controlled/' + group.username + '/token').set('Authorization', admin.token).send({});
      assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));
      const pat = tokRes.body.token;
      const m = await joinGroup('team-deleg', { accepterToken: pat });
      assert.deepStrictEqual(m.membershipAccess.clientData.cmc.membership.approvedBy?.delegate?.username, admin.username);
      assert.strictEqual(typeof m.membershipAccess.clientData.delegation?.relId, 'string', 'the membership carries the delegation lineage');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      const det = await coreRequest.delete(group.delegationsPath + '/delegates/' + admin.username).set('Authorization', group.token);
      assert.strictEqual(det.status, 200, JSON.stringify(det.body));
      await pollTokenDead(group, m.membershipToken, 'GA23 membership');
      await pollTokenDead(patient, child.token, 'GA23 child');
      const sweep = await sweepRecordFor(m.membershipAccess.id, 'detach');
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: child.accessId, result: 'deleted' }]);
    });

    it('[GA24] the patient withdraws: the grant and the children die on the patient core; the member cannot mint any more', async function () {
      const m = await joinGroup('team-pat');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const child = await liveChild(m, p);
      const collectors = p.grant.permissions.find((x) => /:collectors:/.test(x.streamId))?.streamId;
      const rev = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
        streamIds: [collectors ?? APP_ROOT], type: 'consent/revoke-cmc', content: { accessId: p.grant.id },
      });
      assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
      await pollTokenDead(patient, child.token, 'GA24');
      assert.strictEqual(await tokenLivesOn(patient, p.grant.token), null, 'the grant is gone');
      await pollUntil('group relationship deleted', async () => {
        const { accesses } = await accessesOf(group);
        return !accesses.some((a) => a.id === p.relationship.id);
      });
      const { res } = await mint(m.teamStream, m.membershipToken);
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error?.data?.id, C.CmcErrorIds.MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND);
      // Both sides keep a deletion record of their half.
      const patientDeletions = (await accessesOf(patient, patient.token, { includeDeletions: true })).accessDeletions;
      assert.ok(patientDeletions.some((d) => d.id === p.grant.id), 'the grant keeps its deletion record');
      assert.ok(patientDeletions.some((d) => d.id === child.accessId), 'the cascaded child keeps its deletion record');
      const groupDeletions = (await accessesOf(group, group.token, { includeDeletions: true })).accessDeletions;
      assert.ok(groupDeletions.some((d) => d.id === p.relationship.id), 'the back-channel keeps its deletion record');
    });
  });

  describe('[CMCGA-DEL] every CMC teardown is the route deletion', function () {
    it('[GA30] a consent revoke deletes the webhooks of the grant and releases the alias of a sub-access, and a re-accept mints a fresh grant', async function () {
      const m = await joinGroup('team-side');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      // A webhook the grant owns on the patient account.
      const wh = await coreRequest.post(patient.webhooksPath).set('Authorization', p.grant.token).send({ url: 'https://example.com/hook-' + cuid().slice(-6) });
      assert.strictEqual(wh.status, 201, JSON.stringify(wh.body));
      // A sub-access the grant created with an alias.
      const sub = await coreRequest.post(patient.accessesPath).set('Authorization', p.grant.token)
        .send({ name: 'sub-' + cuid().slice(-6), type: 'shared', randomAlias: true, permissions: [{ streamId: 'notes', level: 'read' }] });
      assert.strictEqual(sub.status, 201, JSON.stringify(sub.body));
      const { alias, token: subToken, id: subId } = sub.body.access;
      assert.ok(alias != null);
      assert.strictEqual((await coreRequest.get('/' + alias + '/access-info').set('Authorization', subToken)).status, 200);

      const collectors = p.grant.permissions.find((x) => /:collectors:/.test(x.streamId))?.streamId;
      const rev = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
        streamIds: [collectors ?? APP_ROOT], type: 'consent/revoke-cmc', content: { accessId: p.grant.id },
      });
      assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
      await pollTokenDead(patient, subToken, 'GA30 sub-access');
      // The alias is released after the delete and the cache bust: poll it too
      // (the token can already be dead, 403, while the alias still resolves).
      let aliasStatus = null;
      for (let i = 0; i < 50 && aliasStatus !== 404; i++) {
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, 100));
        aliasStatus = (await coreRequest.get('/' + alias + '/access-info').set('Authorization', subToken)).status;
      }
      assert.strictEqual(aliasStatus, 404, 'the alias no longer resolves');
      const hooks = await coreRequest.get(patient.webhooksPath).set('Authorization', patient.token);
      assert.strictEqual(hooks.status, 200);
      assert.ok(!hooks.body.webhooks.some((h) => h.id === wh.body.webhook.id), 'the grant\'s webhook is deleted');
      const deletions = (await accessesOf(patient, patient.token, { includeDeletions: true })).accessDeletions;
      assert.ok(deletions.some((d) => d.id === subId), 'the sub-access keeps its deletion record');

      // A re-accept mints a fresh grant rather than healing the deleted row.
      const again = await invitePatient(m.teamStream, m.membershipToken);
      assert.notStrictEqual(again.grant.id, p.grant.id);
      assert.notStrictEqual(again.relationship.id, p.relationship.id, 'the group side mints a fresh back-channel too');
      assert.ok((await tokenLivesOn(patient, again.grant.token)) != null);
      const { res } = await mint(m.teamStream, m.membershipToken);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body.memberAccess?.attribution, 'stamped');
    });

    it('[GA31] an app token may delete the shared accesses it created only', async function () {
      const appToken = cuid();
      const appId = cuid();
      await patient.fixture.access({ id: appId, token: appToken, type: 'app', permissions: [{ streamId: 'notes', level: 'manage' }] });
      const planted = cuid();
      await patient.fixture.access({ id: planted, token: cuid(), type: 'app', name: 'planted-' + planted.slice(-6), createdBy: appId, permissions: [{ streamId: 'notes', level: 'read' }] });
      const own = await coreRequest.post(patient.accessesPath).set('Authorization', appToken).send({ name: 'own-' + cuid().slice(-6), type: 'shared', permissions: [{ streamId: 'notes', level: 'read' }] });
      assert.strictEqual(own.status, 201, JSON.stringify(own.body));
      const refused = await coreRequest.delete(patient.accessesPath + '/' + planted).set('Authorization', appToken);
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      const ok = await coreRequest.delete(patient.accessesPath + '/' + own.body.access.id).set('Authorization', appToken);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    });
  });

  describe('[CMCGA-ROSTER] the relationship record', function () {
    it('[RLRC9] a membership reads the record with events.get and events.getOne, another team does not; only the server writes it', async function () {
      const m = await joinGroup('team-roster');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const recordId = C.relationshipRecord.recordIdOf(m.teamStream, { username: patient.username, host: TEST_HOST });
      // Listed on the invite's stream through the membership.
      const listed = await pollUntil('the record on the team stream', async () => {
        const r = await coreRequest.get(group.eventsPath).set('Authorization', m.membershipToken)
          .query({ streams: [m.teamStream], types: ['consent/relationship-cmc'], limit: 100 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        return (r.body.events || []).find((e) => e.id === recordId);
      });
      assert.strictEqual(listed.createdBy, 'system');
      assert.deepStrictEqual(listed.streamIds, [m.teamStream]);
      const c = listed.content;
      assert.deepStrictEqual(c.counterparty, { username: patient.username, host: TEST_HOST });
      assert.strictEqual(c.scopeStreamId, m.teamStream);
      assert.strictEqual(c.appCode, APP);
      assert.strictEqual(c.mode, 'single-use');
      assert.strictEqual(c.membership, false);
      assert.strictEqual(c.state, 'live');
      assert.strictEqual(typeof c.acceptedAt, 'number');
      assert.strictEqual(typeof c.inviteEventId, 'string');
      assert.strictEqual(JSON.stringify(listed).includes(p.relationship.id), false, 'no access id in the record');
      assert.strictEqual(/https?:\/\//.test(JSON.stringify(listed.content)), false, 'no endpoint in the record');
      // Read by its id (not a cuid) through the public route.
      const one = await coreRequest.get(group.eventsPath + '/' + recordId).set('Authorization', m.membershipToken);
      assert.strictEqual(one.status, 200, JSON.stringify(one.body));
      assert.strictEqual(one.body.event.id, recordId);
      // A membership of another team reads nothing of it, not even that it
      // exists: its id is computable, so it answers as a missing one.
      const other = await joinGroup('team-roster-other');
      const otherOne = await coreRequest.get(group.eventsPath + '/' + recordId).set('Authorization', other.membershipToken);
      assert.strictEqual(otherOne.status, 404, JSON.stringify(otherOne.body));
      assert.strictEqual(otherOne.body.error?.id, 'unknown-resource', JSON.stringify(otherOne.body));
      const otherList = await coreRequest.get(group.eventsPath).set('Authorization', other.membershipToken)
        .query({ streams: [m.teamStream], types: ['consent/relationship-cmc'] });
      assert.notStrictEqual(otherList.status, 200, JSON.stringify(otherList.body));

      // Writes: refused for a membership, an app token and (create) the owner.
      const appToken = cuid();
      await group.fixture.access({ token: appToken, type: 'app', permissions: [{ streamId: APP_ROOT, level: 'manage' }] });
      const protectedRefusal = (res, label) => {
        assert.strictEqual(res.status, 403, label + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.data?.id, 'cmc-protected-event-write', label);
      };
      for (const [label, token] of [['membership', m.membershipToken], ['app', appToken], ['personal', group.token]]) {
        const created = await coreRequest.post(group.eventsPath).set('Authorization', token)
          .send({ streamIds: [m.teamStream], type: 'consent/relationship-cmc', content: { ...c, counterparty: { username: 'forged', host: TEST_HOST } } });
        protectedRefusal(created, 'create ' + label);
      }
      for (const [label, token] of [['membership', m.membershipToken], ['app', appToken]]) {
        protectedRefusal(await coreRequest.put(group.eventsPath + '/' + recordId).set('Authorization', token)
          .send({ content: { ...c, state: 'ended' } }), 'update ' + label);
        protectedRefusal(await coreRequest.delete(group.eventsPath + '/' + recordId).set('Authorization', token), 'delete ' + label);
      }
      // The owner's update keeps the stored content.
      const own = await coreRequest.put(group.eventsPath + '/' + recordId).set('Authorization', group.token)
        .send({ content: { ...c, state: 'ended', counterparty: { username: 'forged', host: TEST_HOST } }, description: 'kept by the owner' });
      assert.strictEqual(own.status, 200, JSON.stringify(own.body));
      assert.deepStrictEqual(own.body.event.content, c);
      assert.strictEqual(own.body.event.description, 'kept by the owner');
    });

    it('[RLRCE] the patient withdraws: the record on the group turns ended by the counterparty', async function () {
      const m = await joinGroup('team-roster-end');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const recordId = C.relationshipRecord.recordIdOf(m.teamStream, { username: patient.username, host: TEST_HOST });
      const read = async () => (await coreRequest.get(group.eventsPath + '/' + recordId).set('Authorization', m.membershipToken)).body.event;
      await pollUntil('record live', async () => (await read())?.content?.state === 'live');
      const collectors = p.grant.permissions.find((x) => /:collectors:/.test(x.streamId))?.streamId;
      const rev = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
        streamIds: [collectors ?? APP_ROOT], type: 'consent/revoke-cmc', content: { accessId: p.grant.id },
      });
      assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
      const ended = await pollUntil('record ended', async () => {
        const e = await read();
        return e?.content?.state === 'ended' ? e : null;
      });
      assert.strictEqual(ended.content.endedBy, 'counterparty');
      assert.ok(ended.content.endedAt >= ended.content.acceptedAt);
      assert.strictEqual(ended.modifiedBy, 'system');
    });
  });

  describe('[CMCGA-REVOKE] who may end a relationship, judged by AccessLogic itself', function () {
    async function revokeTriggers (accessId) {
      const r = await coreRequest.get(group.eventsPath).set('Authorization', group.token)
        .query({ streams: [APP_ROOT], types: ['consent/revoke-cmc'], limit: 200 });
      return (r.body.events || []).filter((e) => e.content?.accessId === accessId);
    }
    function refusedAtWrite (res, label) {
      assert.strictEqual(res.status, 403, label + ': ' + JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.id, 'cmc-revoke-forbidden', label);
    }

    it('[HRAP6] a create-only app on the scope and a manage app naming a membership are refused 403 at write; a membership\'s revoke never ends the patient relationship it names', async function () {
      const m = await joinGroup('team-revoke-neg');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const createOnly = cuid();
      await group.fixture.access({ token: createOnly, type: 'app', name: 'co-' + cuid().slice(-6), permissions: [{ streamId: m.teamStream, level: 'create-only' }] });
      refusedAtWrite(await coreRequest.post(group.eventsPath).set('Authorization', createOnly)
        .send({ streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: p.relationship.id } }), 'create-only app');
      const manager = cuid();
      await group.fixture.access({ token: manager, type: 'app', name: 'mg-' + cuid().slice(-6), permissions: [{ streamId: APP_ROOT, level: 'manage' }] });
      refusedAtWrite(await coreRequest.post(group.eventsPath).set('Authorization', manager)
        .send({ streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: m.membershipAccess.id } }), 'manage app naming a membership');
      assert.deepStrictEqual(await revokeTriggers(p.relationship.id), [], 'nothing stored');
      assert.deepStrictEqual(await revokeTriggers(m.membershipAccess.id), [], 'nothing stored');
      // A membership is a peer: its revoke is the member leaving (it ends the
      // membership it arrived through), never the access its content names.
      const viaMembership = await coreRequest.post(group.eventsPath).set('Authorization', m.membershipToken)
        .send({ streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: p.relationship.id } });
      assert.strictEqual(viaMembership.status, 201, JSON.stringify(viaMembership.body));
      await pollTokenDead(group, m.membershipToken, 'HRAP6 membership');
      const { accesses } = await accessesOf(group);
      assert.ok(accesses.some((a) => a.id === p.relationship.id), 'the patient relationship is kept');
    });

    it('[HRAP7] an app holding `*` at contribute ends a relationship of any scope (the inbox and internal carve-outs do not cover scope streams)', async function () {
      const m = await joinGroup('team-revoke-star');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const star = cuid();
      await group.fixture.access({ token: star, type: 'app', name: 'star-' + cuid().slice(-6), permissions: [{ streamId: '*', level: 'contribute' }] });
      const res = await coreRequest.post(group.eventsPath).set('Authorization', star)
        .send({ streamIds: [m.teamStream], type: 'consent/revoke-cmc', content: { accessId: p.relationship.id } });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      await pollUntil('the relationship deleted', async () => {
        const { accesses } = await accessesOf(group);
        return !accesses.some((a) => a.id === p.relationship.id);
      });
    });
  });

  describe('[CMCGA-RECORD-ENGINE] the record\'s id ladder on the storage engine', function () {
    it('[RLRCF] a record the owner deleted keeps its id on this engine: the next accept writes at the next id, which the lookup finds', async function () {
      const userId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(group.username);
      const mall = await require('mall').getMall();
      const RR = C.relationshipRecord;
      const deps = { mall };
      const cp = { username: 'rlrcf-' + cuid().slice(-8), host: TEST_HOST };
      const values = { userId, scopeStreamId: APP_ROOT, appCode: APP, counterparty: cp, inviteEventId: null, mode: null, membership: false, features: { chat: false, systemMessaging: true }, deps };
      const first = await RR.recordAccept(values);
      assert.strictEqual(first.written, 'created', JSON.stringify(first));
      const base = RR.recordIdOf(APP_ROOT, cp);
      assert.strictEqual(first.eventId, base);
      await mall.events.delete(userId, { id: base, type: C.ET_RELATIONSHIP, streamIds: [APP_ROOT] });
      const tomb = await mall.events.getOne(userId, base);
      assert.ok(tomb != null && tomb.deleted != null, 'the id still reads, as deleted: ' + JSON.stringify(tomb));
      const second = await RR.recordAccept(values);
      assert.strictEqual(second.written, 'created', JSON.stringify(second));
      assert.strictEqual(second.eventId, base + '_1');
      assert.strictEqual((await RR.findRecord(deps, userId, APP_ROOT, cp)).record?.eventId, base + '_1');
      const third = await RR.recordAccept(values);
      assert.strictEqual(third.written, 'updated');
      assert.strictEqual(third.eventId, base + '_1');
    });
  });

  describe('[CMCGA-CHAT] a member replies on a patient chat', function () {
    it('[MBCH9] the reply lands on the patient from the group with sentBy the member; the patient\'s answer is read by a second member; another team is refused', async function () {
      const m = await joinGroup('team-chat');
      const member2 = await makeActor('bea-' + cuid().slice(-8));
      const m2 = await joinGroup('team-chat', { who: member2 });
      const p = await invitePatient(m.teamStream, m.membershipToken, { chat: true });
      const patientSlug = C.slug.counterpartySlug({ username: patient.username, host: TEST_HOST });
      const groupSlug = C.slug.counterpartySlug({ username: group.username, host: TEST_HOST });
      const groupChat = p.inviteStream + ':chats:' + patientSlug;
      const patientChat = p.inviteStream + ':chats:' + groupSlug;
      const reply = await coreRequest.post(group.eventsPath).set('Authorization', m.membershipToken).send({
        streamIds: [groupChat],
        type: 'message/chat-cmc',
        content: { content: 'Your results are in.', from: { username: patient.username, host: TEST_HOST }, sentBy: { username: 'someone-else', host: TEST_HOST } },
      });
      assert.strictEqual(reply.status, 201, JSON.stringify(reply.body));
      assert.deepStrictEqual(reply.body.event.content.sentBy, { username: member.username, host: TEST_HOST });
      assert.strictEqual(reply.body.event.content.from, undefined, 'no from on the member\'s write');
      // On the patient's account: from the group, sent by the member.
      const arrived = await pollUntil('the reply on the patient chat stream', async () => {
        const r = await coreRequest.get(patient.eventsPath).set('Authorization', patient.token)
          .query({ streams: [patientChat], types: ['message/chat-cmc'], limit: 20 });
        return (r.body.events || []).find((e) => e.content?.content === 'Your results are in.');
      });
      assert.deepStrictEqual(arrived.content.from, { username: group.username, host: TEST_HOST });
      assert.deepStrictEqual(arrived.content.sentBy, { username: member.username, host: TEST_HOST });
      assert.strictEqual(arrived.createdBy.split(' ')[0], p.grant.id, 'written through the group\'s grant');
      const trigger = await pollUntil('the reply trigger completed', async () => {
        const r = await coreRequest.get(group.eventsPath + '/' + reply.body.event.id).set('Authorization', m.membershipToken);
        return r.body.event?.content?.status === 'completed' ? r.body.event : null;
      });
      assert.strictEqual(trigger.createdBy.split(' ')[0], m.membershipAccess.id);
      // The patient answers: a second member of the team reads it.
      const answer = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
        streamIds: [patientChat], type: 'message/chat-cmc', content: { content: 'Thank you!' },
      });
      assert.strictEqual(answer.status, 201, JSON.stringify(answer.body));
      const seen = await pollUntil('the answer read by the second member', async () => {
        const r = await coreRequest.get(group.eventsPath).set('Authorization', m2.membershipToken)
          .query({ streams: [groupChat], types: ['message/chat-cmc'], limit: 20 });
        return (r.body.events || []).find((e) => e.content?.content === 'Thank you!');
      });
      assert.deepStrictEqual(seen.content.from, { username: patient.username, host: TEST_HOST });
      // The member cannot edit nor delete its reply.
      const edit = await coreRequest.put(group.eventsPath + '/' + reply.body.event.id).set('Authorization', m.membershipToken)
        .send({ content: { content: 'edited' } });
      assert.strictEqual(edit.status, 403, JSON.stringify(edit.body));
      assert.strictEqual(edit.body.error?.data?.id, C.CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED);
      const del = await coreRequest.delete(group.eventsPath + '/' + reply.body.event.id).set('Authorization', m.membershipToken);
      assert.strictEqual(del.status, 403, JSON.stringify(del.body));
      assert.strictEqual(del.body.error?.data?.id, 'cmc-protected-event-write');
      // A member of another team, which can neither read the chat stream nor
      // write to it: the stream's id is computable (scope and counterparty),
      // so it is answered as an absent stream, never as a refusal.
      const other = await joinGroup('team-chat-other');
      const refused = await coreRequest.post(group.eventsPath).set('Authorization', other.membershipToken).send({
        streamIds: [groupChat], type: 'message/chat-cmc', content: { content: 'not mine' },
      });
      assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error?.id, 'unknown-referenced-resource');
      assert.deepStrictEqual(refused.body.error?.data, { streamIds: [groupChat] });
    });
  });

  describe('[CMCGA-SENTBY] what a member\'s reply discloses to the patient (the group\'s setting)', function () {
    const PSEUDONYM_RE = /^mp_[A-Za-z0-9_-]{22}$/;
    const settingsPath = (actor) => '/' + actor.username + '/account/group-settings';
    const getSettings = (actor, token = actor.token) => coreRequest.get(settingsPath(actor)).set('Authorization', token);
    const setSettings = (actor, body, token = actor.token) => coreRequest.put(settingsPath(actor)).set('Authorization', token).send(body);
    // One membership and one patient chat for the whole block.
    let chat = null;
    async function chatSetup () {
      if (chat != null) return chat;
      const m = await joinGroup('team-sentby');
      const p = await invitePatient(m.teamStream, m.membershipToken, { chat: true });
      const patientSlug = C.slug.counterpartySlug({ username: patient.username, host: TEST_HOST });
      const groupSlug = C.slug.counterpartySlug({ username: group.username, host: TEST_HOST });
      chat = { m, p, groupChat: p.inviteStream + ':chats:' + patientSlug, patientChat: p.inviteStream + ':chats:' + groupSlug };
      return chat;
    }
    async function memberReply (text) {
      const { m, groupChat } = await chatSetup();
      const reply = await coreRequest.post(group.eventsPath).set('Authorization', m.membershipToken).send({
        streamIds: [groupChat], type: 'message/chat-cmc', content: { content: text },
      });
      assert.strictEqual(reply.status, 201, JSON.stringify(reply.body));
      return reply.body.event;
    }
    async function arrivedOnPatient (text) {
      const { patientChat } = await chatSetup();
      return await pollUntil('the reply on the patient chat stream: ' + text, async () => {
        const r = await coreRequest.get(patient.eventsPath).set('Authorization', patient.token)
          .query({ streams: [patientChat], types: ['message/chat-cmc'], limit: 50 });
        return (r.body.events || []).find((e) => e.content?.content === text);
      });
    }

    after(async function () {
      // The group is shared with the other blocks: back to the default.
      await setSettings(group, { memberAttribution: 'member' });
    });

    it('[MSBA1] account.getGroupSettings answers the default; set and get round trip; another value is refused', async function () {
      const fresh = await makeActor('grp-' + cuid().slice(-8));
      const res = await getSettings(fresh);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(res.body.groupSettings, { memberAttribution: 'member' });
      for (const value of ['pseudonym', 'none', 'member']) {
        const set = await setSettings(fresh, { memberAttribution: value });
        assert.strictEqual(set.status, 200, JSON.stringify(set.body));
        assert.deepStrictEqual(set.body.groupSettings, { memberAttribution: value });
        assert.deepStrictEqual((await getSettings(fresh)).body.groupSettings, { memberAttribution: value });
      }
      for (const body of [{ memberAttribution: 'everyone' }, {}, { memberAttribution: 'none', other: 1 }, { memberAttribution: null }]) {
        const bad = await setSettings(fresh, body);
        assert.strictEqual(bad.status, 400, JSON.stringify(body) + ' ' + JSON.stringify(bad.body));
        assert.strictEqual(bad.body.error?.id, 'invalid-parameters-format', JSON.stringify(bad.body));
      }
      assert.deepStrictEqual((await getSettings(fresh)).body.groupSettings, { memberAttribution: 'member' }, 'a refused set changes nothing');
    });

    it('[MSBA2] only the owner or a delegate administrator: a membership, an app and a shared access are refused', async function () {
      const { m } = await chatSetup();
      const appRes = await coreRequest.post(group.accessesPath).set('Authorization', group.token)
        .send({ name: 'sb-app-' + cuid().slice(-6), type: 'app', permissions: [{ streamId: '*', level: 'manage' }] });
      assert.strictEqual(appRes.status, 201, JSON.stringify(appRes.body));
      const sharedRes = await coreRequest.post(group.accessesPath).set('Authorization', group.token)
        .send({ name: 'sb-shared-' + cuid().slice(-6), type: 'shared', permissions: [{ streamId: m.teamStream, level: 'read' }] });
      assert.strictEqual(sharedRes.status, 201, JSON.stringify(sharedRes.body));
      for (const [label, token] of [['membership', m.membershipToken], ['app', appRes.body.access.token], ['shared', sharedRes.body.access.token]]) {
        const get = await getSettings(group, token);
        assert.strictEqual(get.status, 403, label + ' ' + JSON.stringify(get.body));
        assert.strictEqual(get.body.error?.id, 'forbidden');
        const set = await setSettings(group, { memberAttribution: 'none' }, token);
        assert.strictEqual(set.status, 403, label + ' ' + JSON.stringify(set.body));
        assert.strictEqual(set.body.error?.id, 'forbidden');
      }
      assert.deepStrictEqual((await getSettings(group)).body.groupSettings, { memberAttribution: 'member' });
      // A delegate administrator of another group sets it.
      const grp = await makeActor('grp-' + cuid().slice(-8));
      const carer = await makeActor('carer-' + cuid().slice(-8));
      const reqRes = await coreRequest.post(grp.delegationsPath + '/attach-request').set('Authorization', grp.token).send({ delegateUsername: carer.username });
      assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
      const accRes = await coreRequest.post(carer.delegationsPath + '/controlled/' + grp.username + '/accept').set('Authorization', carer.token).send({});
      assert.strictEqual(accRes.status, 200, JSON.stringify(accRes.body));
      const tokRes = await coreRequest.post(carer.delegationsPath + '/controlled/' + grp.username + '/token').set('Authorization', carer.token).send({});
      assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));
      const set = await setSettings(grp, { memberAttribution: 'pseudonym' }, tokRes.body.token);
      assert.strictEqual(set.status, 200, JSON.stringify(set.body));
      assert.deepStrictEqual((await getSettings(grp, tokRes.body.token)).body.groupSettings, { memberAttribution: 'pseudonym' });
      assert.deepStrictEqual((await getSettings(grp)).body.groupSettings, { memberAttribution: 'pseudonym' });
      // The field's history names the delegate token's access as the author.
      const info = await coreRequest.get(grp.accessInfoPath).set('Authorization', tokRes.body.token);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      const delegateAccessId = info.body.id ?? info.body.access?.id;
      assert.strictEqual(typeof delegateAccessId, 'string', JSON.stringify(info.body));
      const history = await require('storages').userAccountStorage.getAccountFieldHistory(grp.fixture.attrs.id, 'cmcGroup');
      assert.strictEqual(history[0].value?.memberAttribution, 'pseudonym');
      assert.strictEqual(history[0].createdBy, delegateAccessId);
    });

    it('[MSBA3] pseudonym end to end: the patient\'s event holds the pseudonym only; the group\'s copy maps it to the member; the key stays internal', async function () {
      await chatSetup();
      assert.strictEqual((await setSettings(group, { memberAttribution: 'pseudonym' })).status, 200);
      const reply = await memberReply('Pseudonymous reply.');
      const sentBy = reply.content.sentBy;
      assert.strictEqual(sentBy.username, member.username);
      assert.strictEqual(sentBy.host, TEST_HOST);
      assert.strictEqual(sentBy.disclosure, 'pseudonym');
      assert.match(sentBy.pseudonym, PSEUDONYM_RE);
      const arrived = await arrivedOnPatient('Pseudonymous reply.');
      assert.deepStrictEqual(arrived.content.sentBy, { pseudonym: sentBy.pseudonym });
      assert.deepStrictEqual(arrived.content.from, { username: group.username, host: TEST_HOST });
      assert.strictEqual(JSON.stringify(arrived).includes(member.username), false, 'no trace of the member\'s account on the patient\'s event');
      // Stable: a second reply carries the same pseudonym.
      const again = await memberReply('Second pseudonymous reply.');
      assert.strictEqual(again.content.sentBy.pseudonym, sentBy.pseudonym);
      // The group maps it back with a plain query on its own chat stream.
      const { groupChat } = await chatSetup();
      const own = await coreRequest.get(group.eventsPath).set('Authorization', group.token)
        .query({ streams: [groupChat], types: ['message/chat-cmc'], limit: 50 });
      const mapped = (own.body.events || []).filter((e) => e.content?.sentBy?.pseudonym === sentBy.pseudonym);
      assert.ok(mapped.length >= 2, JSON.stringify(own.body));
      assert.ok(mapped.every((e) => e.content.sentBy.username === member.username));
      // The key event: not listed, not readable by id, even with the owner's token.
      const listed = await coreRequest.get(group.eventsPath).set('Authorization', group.token)
        .query({ types: ['cmc-internal/pseudonym-key-cmc'], limit: 50 });
      assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
      assert.deepStrictEqual(listed.body.events, []);
      const byId = await coreRequest.get(group.eventsPath + '/cmcpk_v1').set('Authorization', group.token);
      assert.strictEqual(byId.status, 404, JSON.stringify(byId.body));
      const write = await coreRequest.post(group.eventsPath).set('Authorization', group.token)
        .send({ id: 'cmcpk_v1', streamIds: [':_cmc:_internal:members'], type: 'cmc-internal/pseudonym-key-cmc', content: { key: 'x' } });
      assert.ok([400, 409].includes(write.status), JSON.stringify(write.body));
      const unnamed = await coreRequest.post(group.eventsPath).set('Authorization', group.token)
        .send({ streamIds: [':_cmc:_internal:members'], type: 'cmc-internal/pseudonym-key-cmc', content: { key: 'x' } });
      assert.strictEqual(unnamed.status, 403, JSON.stringify(unnamed.body));
      const again2 = await memberReply('Third pseudonymous reply.');
      assert.strictEqual(again2.content.sentBy.pseudonym, sentBy.pseudonym, 'the key is unchanged');
    });

    it('[MSBA4] none end to end: the patient\'s event has no sentBy; the group\'s copy records the member and the mode', async function () {
      await chatSetup();
      assert.strictEqual((await setSettings(group, { memberAttribution: 'none' })).status, 200);
      const reply = await memberReply('Unattributed reply.');
      assert.deepStrictEqual(reply.content.sentBy, { username: member.username, host: TEST_HOST, disclosure: 'none' });
      const arrived = await arrivedOnPatient('Unattributed reply.');
      assert.strictEqual('sentBy' in arrived.content, false, JSON.stringify(arrived.content));
      assert.strictEqual(JSON.stringify(arrived).includes(member.username), false);
      // Back to member: a new reply names the member again.
      assert.strictEqual((await setSettings(group, { memberAttribution: 'member' })).status, 200);
      await memberReply('Named reply.');
      assert.deepStrictEqual((await arrivedOnPatient('Named reply.')).content.sentBy, { username: member.username, host: TEST_HOST });
    });

    it('[MSBA5] every change is a version of the account field, never account data; both methods are audited', async function () {
      const { pollUntil: pollFor } = require('test-helpers');
      const fresh = await makeActor('grp-' + cuid().slice(-8));
      for (const value of ['pseudonym', 'none']) assert.strictEqual((await setSettings(fresh, { memberAttribution: value })).status, 200);
      assert.strictEqual((await getSettings(fresh)).status, 200);
      const storage = require('storages').userAccountStorage;
      const history = await storage.getAccountFieldHistory(fresh.fixture.attrs.id, 'cmcGroup');
      assert.deepStrictEqual(history.map((h) => h.value?.memberAttribution), ['none', 'pseudonym']);
      assert.ok(history.every((h) => typeof h.createdBy === 'string' && h.createdBy.length > 0));
      const account = await coreRequest.get('/' + fresh.username + '/account').set('Authorization', fresh.token);
      assert.strictEqual(account.status, 200, JSON.stringify(account.body));
      assert.strictEqual(JSON.stringify(account.body).includes('memberAttribution'), false, 'not account data');
      for (const methodId of ['account.setGroupSettings', 'account.getGroupSettings']) {
        const trail = async () => (await coreRequest.get(fresh.eventsPath).set('Authorization', fresh.token)
          .query({ streams: JSON.stringify([':_audit:action-' + methodId]), limit: 20 })).body.events ?? [];
        const events = await pollFor(trail, (list) => list.length >= 1, { timeoutMs: 5000 });
        assert.ok(events.length >= 1, methodId + ' ' + JSON.stringify(events));
      }
    });

    it('[MSBA6] the bundled catalogue accepts the three sentBy shapes and still refuses an empty or malformed one', async function () {
      const { TypeRepository } = require('business').types;
      const repo = new TypeRepository();
      const ok = async (sentBy) => { await repo.validate({ type: 'message/chat-cmc', content: { content: 'x', ...(sentBy !== undefined ? { sentBy } : {}) } }); };
      await ok(undefined);
      await ok({ username: 'dr-amy', host: TEST_HOST });
      await ok({ pseudonym: 'mp_abc-DEF_ghi01234567890' });
      await ok({ username: 'dr-amy', host: TEST_HOST, disclosure: 'pseudonym', pseudonym: 'mp_abc-DEF_ghi01234567890' });
      await ok({ username: 'dr-amy', host: TEST_HOST, disclosure: 'none' });
      for (const bad of [{}, { username: 'dr-amy' }, { pseudonym: 'dr-amy' }, { disclosure: 'none' }, { username: 'a', host: 'h', disclosure: 'member' },
        { username: 'dr-amy', pseudonym: 'mp_abc-DEF_ghi01234567890' }, { username: 'dr-amy', host: TEST_HOST, disclosure: 'pseudonym' },
        { pseudonym: 'mp_abc-DEF_ghi01234567890', disclosure: 'pseudonym' }]) {
        await assert.rejects(ok(bad), JSON.stringify(bad));
      }
    });

    it('[MSBA7] the patient\'s back-channel access reads the group\'s copies with the forwarded sentBy only (get, write response, getOne with history); member mode unchanged', async function () {
      const { p, groupChat } = await chatSetup();
      // The group's relationship access toward the patient: its token is the
      // patient side's back-channel (`contribute` on this chat stream).
      const backChannel = p.relationship.token;
      assert.strictEqual(typeof backChannel, 'string');
      assert.strictEqual(p.relationship.clientData.cmc.role, 'counterparty');
      const leaks = (x) => { const s = JSON.stringify(x); return s.includes(member.username) || s.includes('"disclosure"'); };
      // The replies written under pseudonym or none (the owner's view says which): none of them leaks.
      const leaksAny = async (events) => {
        const own = await coreRequest.get(group.eventsPath).set('Authorization', group.token)
          .query({ streams: [groupChat], types: ['message/chat-cmc'], limit: 100 });
        const hidden = new Set((own.body.events || []).filter((e) => e.content?.sentBy?.disclosure != null).map((e) => e.id));
        assert.ok(hidden.size > 0);
        return events.filter((e) => hidden.has(e.id)).some(leaks) || JSON.stringify(events).includes('"disclosure"');
      };
      const readStream = async () => {
        const r = await coreRequest.get(group.eventsPath).set('Authorization', backChannel)
          .query({ streams: [groupChat], types: ['message/chat-cmc'], limit: 100 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        return r.body.events;
      };
      for (const mode of ['pseudonym', 'none']) {
        assert.strictEqual((await setSettings(group, { memberAttribution: mode })).status, 200);
        const reply = await memberReply('Back-channel read, ' + mode + '.');
        const events = await readStream();
        const seen = events.find((e) => e.id === reply.id);
        assert.ok(seen != null, 'the back-channel reads the stream');
        if (mode === 'pseudonym') assert.deepStrictEqual(seen.content.sentBy, { pseudonym: reply.content.sentBy.pseudonym });
        else assert.strictEqual('sentBy' in seen.content, false, JSON.stringify(seen.content));
        assert.strictEqual(await leaksAny(events), false, 'events.get: ' + mode);
        const upd = await coreRequest.put(group.eventsPath + '/' + reply.id).set('Authorization', backChannel).send({ description: 'read' });
        if (upd.status === 200) assert.strictEqual(leaks(upd.body.event), false, 'events.update response: ' + mode);
        const one = await coreRequest.get(group.eventsPath + '/' + reply.id).set('Authorization', backChannel).query({ includeHistory: true });
        assert.strictEqual(one.status, 200, JSON.stringify(one.body));
        assert.strictEqual(leaks(one.body), false, 'events.getOne: ' + mode);
        // The owner's token reads the full record.
        const own = await coreRequest.get(group.eventsPath + '/' + reply.id).set('Authorization', group.token);
        assert.strictEqual(own.body.event.content.sentBy.username, member.username);
        assert.strictEqual(own.body.event.content.sentBy.disclosure, mode);
      }
      assert.strictEqual((await setSettings(group, { memberAttribution: 'member' })).status, 200);
      const named = await memberReply('Back-channel read, member.');
      const seen = (await readStream()).find((e) => e.id === named.id);
      assert.deepStrictEqual(seen.content.sentBy, { username: member.username, host: TEST_HOST }, 'member mode: unchanged');
      // The patient's own API view holds no token toward the group's core: neither its accesses nor its inbox.
      const tokenUrl = /https?:\/\/[^"/@\s]+@/;
      const patientAccesses = await accessesOf(patient);
      assert.strictEqual(JSON.stringify(patientAccesses).includes(backChannel), false, 'the back-channel token is not in the patient\'s accesses');
      const inbox = await coreRequest.get(patient.eventsPath).set('Authorization', patient.token).query({ streams: [':_cmc:inbox'], limit: 200 });
      assert.strictEqual(inbox.status, 200, JSON.stringify(inbox.body));
      assert.strictEqual(JSON.stringify(inbox.body.events).includes(backChannel), false, 'the back-channel token is not in the patient\'s inbox');
      const grantView = patientAccesses.accesses.find((a) => a.id === p.grant.id);
      assert.strictEqual(tokenUrl.test(JSON.stringify(grantView.clientData)), false, JSON.stringify(grantView.clientData));
    });

    it('[MSBAB] the patient\'s back-channel cannot update, trash or delete a group member\'s reply on the group\'s copy; nothing changes', async function () {
      const { p } = await chatSetup();
      const backChannel = p.relationship.token;
      const reply = await memberReply('Not yours to edit.');
      const replyPath = group.eventsPath + '/' + reply.id;
      const upd = await coreRequest.put(replyPath).set('Authorization', backChannel).send({ description: 'edited by the peer' });
      assert.strictEqual(upd.status, 403, JSON.stringify(upd.body));
      assert.strictEqual(upd.body.error?.id, 'forbidden');
      assert.strictEqual(upd.body.error?.data?.id, 'cmc-counterparty-not-author');
      const contentEdit = await coreRequest.put(replyPath).set('Authorization', backChannel).send({ content: { content: 'rewritten' } });
      assert.strictEqual(contentEdit.status, 403, JSON.stringify(contentEdit.body));
      const del = await coreRequest.delete(replyPath).set('Authorization', backChannel);
      assert.strictEqual(del.status, 403, JSON.stringify(del.body));
      assert.strictEqual(del.body.error?.data?.id, 'cmc-counterparty-not-author');
      const stored = (await coreRequest.get(replyPath).set('Authorization', group.token)).body.event;
      assert.strictEqual(stored.description, undefined);
      assert.strictEqual(stored.content.content, 'Not yours to edit.');
      assert.strictEqual(stored.content.from, undefined, 'no from stamped on the member\'s reply');
      assert.strictEqual(stored.trashed, undefined);
      assert.deepStrictEqual(stored.content.sentBy, reply.content.sentBy);
    });

    it('[MSBAC] a peer edits the messages it delivered, on both sides: the patient\'s answer on the group\'s copy, the group\'s reply on the patient\'s copy; not the other side\'s', async function () {
      const { p, groupChat, patientChat } = await chatSetup();
      const answer = await coreRequest.post(patient.eventsPath).set('Authorization', patient.token).send({
        streamIds: [patientChat], type: 'message/chat-cmc', content: { content: 'Answer to edit.' },
      });
      assert.strictEqual(answer.status, 201, JSON.stringify(answer.body));
      // The delivered copy on the group's account, written by the back-channel.
      const delivered = await pollUntil('the answer on the group\'s chat stream', async () => {
        const r = await coreRequest.get(group.eventsPath).set('Authorization', group.token)
          .query({ streams: [groupChat], types: ['message/chat-cmc'], limit: 100 });
        return (r.body.events || []).find((e) => e.content?.content === 'Answer to edit.');
      });
      assert.strictEqual(delivered.createdBy.split(' ')[0].split(':')[0], p.relationship.id.split(':')[0]);
      const own = await coreRequest.put(group.eventsPath + '/' + delivered.id).set('Authorization', p.relationship.token)
        .send({ content: { content: 'Answer, edited.' } });
      assert.strictEqual(own.status, 200, JSON.stringify(own.body));
      assert.strictEqual(own.body.event.content.content, 'Answer, edited.');
      assert.deepStrictEqual(own.body.event.content.from, { username: patient.username, host: TEST_HOST });
      // Patient side: the group's reply was delivered through the group's grant, which may edit it...
      const reply = await memberReply('Reply to edit on the patient side.');
      const onPatient = await pollUntil('the reply on the patient\'s chat stream', async () => {
        const r = await coreRequest.get(patient.eventsPath).set('Authorization', patient.token)
          .query({ streams: [patientChat], types: ['message/chat-cmc'], limit: 100 });
        return (r.body.events || []).find((e) => e.content?.content === 'Reply to edit on the patient side.');
      });
      assert.ok(reply.id != null);
      const grantEdit = await coreRequest.put(patient.eventsPath + '/' + onPatient.id).set('Authorization', p.grant.token).send({ description: 'edited by its writer' });
      assert.strictEqual(grantEdit.status, 200, JSON.stringify(grantEdit.body));
      // ...but not the patient's own message.
      const notOwn = await coreRequest.put(patient.eventsPath + '/' + answer.body.event.id).set('Authorization', p.grant.token).send({ description: 'not mine' });
      assert.strictEqual(notOwn.status, 403, JSON.stringify(notOwn.body));
      assert.strictEqual(notOwn.body.error?.data?.id, 'cmc-counterparty-not-author');
      const notOwnDel = await coreRequest.delete(patient.eventsPath + '/' + answer.body.event.id).set('Authorization', p.grant.token);
      assert.strictEqual(notOwnDel.status, 403, JSON.stringify(notOwnDel.body));
      // The peer's own delivered message can be trashed by its writer.
      const trash = await coreRequest.delete(group.eventsPath + '/' + delivered.id).set('Authorization', p.relationship.token);
      assert.strictEqual(trash.status, 200, JSON.stringify(trash.body));
    });

    it('[MSBA8] the pseudonym key: no update or delete by id with the owner\'s token; a `*` manage app neither lists, reads nor updates it', async function () {
      await chatSetup();
      assert.strictEqual((await setSettings(group, { memberAttribution: 'pseudonym' })).status, 200);
      const first = await memberReply('Key check reply.');
      const keyPath = group.eventsPath + '/cmcpk_v1';
      const put = await coreRequest.put(keyPath).set('Authorization', group.token).send({ content: { key: 'x' } });
      assert.strictEqual(put.status, 404, JSON.stringify(put.body));
      const del = await coreRequest.delete(keyPath).set('Authorization', group.token);
      assert.strictEqual(del.status, 404, JSON.stringify(del.body));
      const appRes = await coreRequest.post(group.accessesPath).set('Authorization', group.token)
        .send({ name: 'sb-star-' + cuid().slice(-6), type: 'app', permissions: [{ streamId: '*', level: 'manage' }] });
      assert.strictEqual(appRes.status, 201, JSON.stringify(appRes.body));
      const app = appRes.body.access.token;
      const listed = await coreRequest.get(group.eventsPath).set('Authorization', app).query({ types: ['cmc-internal/pseudonym-key-cmc'], limit: 50 });
      assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
      assert.deepStrictEqual(listed.body.events, []);
      assert.strictEqual((await coreRequest.get(keyPath).set('Authorization', app)).status, 404);
      const appPut = await coreRequest.put(keyPath).set('Authorization', app).send({ content: { key: 'x' } });
      assert.ok([403, 404].includes(appPut.status), JSON.stringify(appPut.body));
      const after = await memberReply('Key check reply, after.');
      assert.strictEqual(after.content.sentBy.pseudonym, first.content.sentBy.pseudonym, 'the key is unchanged');
      assert.strictEqual((await setSettings(group, { memberAttribution: 'member' })).status, 200);
    });

    it('[MSBA9] on the storage engine, concurrent first uses of a group\'s key converge on one key', async function () {
      const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
      const mall = await buildMallForCmc();
      const fresh = await makeActor('grp-' + cuid().slice(-8));
      const userId = fresh.fixture.attrs.id;
      const keys = await Promise.all([0, 1, 2, 3, 4, 5].map(() => C.memberPseudonym.groupKeyOf({ mall }, userId)));
      for (const k of keys) assert.ok(k.equals(keys[0]), 'one key');
      assert.ok((await C.memberPseudonym.groupKeyOf({ mall }, userId)).equals(keys[0]), 'read back');
      const member1 = { username: 'dr-amy', host: TEST_HOST };
      assert.strictEqual(C.memberPseudonym.pseudonymOf(keys[0], member1), C.memberPseudonym.pseudonymOf(keys[5], member1));
    });

    it('[MSBAA] a core whose catalogue predates the pseudonym stores a delivered { pseudonym } without it (201), never refuses it', async function () {
      const { p, patientChat } = await chatSetup();
      const pseudonym = 'mp_abc-DEF_ghi01234567890';
      const deliver = (text) => coreRequest.post(patient.eventsPath).set('Authorization', p.grant.token)
        .send({ streamIds: [patientChat], type: 'message/chat-cmc', content: { content: text, sentBy: { pseudonym } } });
      const now = await deliver('With the pseudonym.');
      assert.strictEqual(now.status, 201, JSON.stringify(now.body));
      assert.deepStrictEqual(now.body.event.content.sentBy, { pseudonym });
      // The catalogue in force: the `sentBy` of the catalogue 1.5.0 (the member's account only).
      const seed = require('business/src/types/event-types.default.json');
      const older = {
        type: 'object',
        properties: { username: { type: 'string', minLength: 1 }, host: { type: 'string', minLength: 1 } },
        required: ['username', 'host']
      };
      const current = seed.types['message/chat-cmc'];
      seed.types['message/chat-cmc'] = { ...current, properties: { ...current.properties, sentBy: older } };
      try {
        const then = await deliver('Without the pseudonym.');
        assert.strictEqual(then.status, 201, JSON.stringify(then.body));
        assert.strictEqual('sentBy' in then.body.event.content, false, JSON.stringify(then.body.event.content));
        assert.deepStrictEqual(then.body.event.content.from, { username: group.username, host: TEST_HOST });
      } finally {
        seed.types['message/chat-cmc'] = current;
      }
    });
  });

  describe('[CMCGA-ERASE] the group account is deleted while a member access lives on a patient core', function () {
    // Last in the file: it erases the group, so it takes a fresh one.
    let adminKey;
    before(async function () {
      await require('api-server/src/methods/auth/delete.ts').default(global.app.api);
      adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
      group = await makeActor('practice-erase-' + cuid().slice(-8));
    });

    it('[GA41] a team stream deleted for good narrows the memberships covering it: the children minted under it die on the patient core, the record says narrowed on the parent and names the stream', async function () {
      const m = await joinGroup('team-gone');
      await invitePatient(m.teamStream, m.membershipToken);
      const { res } = await mint(m.teamStream, m.membershipToken);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const childToken = new URL(res.body.memberAccess.apiEndpoint).username;
      assert.ok((await tokenLivesOn(patient, childToken)) != null, 'premise: the child works');
      const path = group.streamsPath + '/' + encodeURIComponent(m.teamStream);
      const trash = await coreRequest.delete(path).set('Authorization', group.token);
      assert.strictEqual(trash.status, 200, JSON.stringify(trash.body));
      assert.ok((await tokenLivesOn(patient, childToken)) != null, 'trashing is not a narrowing');
      // A refused deletion (the stream holds events and mergeEventsWithParent is missing) narrows nothing.
      const refused = await coreRequest.delete(path).set('Authorization', group.token);
      assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
      await sleep(500);
      assert.ok((await tokenLivesOn(patient, childToken)) != null, 'a refused delete revokes nobody');
      const none = await coreRequest.get(group.eventsPath).set('Authorization', group.token).query({ streams: [APP_ROOT], types: ['consent/member-revoke-cmc'], limit: 100 });
      assert.ok(!(none.body.events || []).some((e) => e.content?.membershipAccessId === m.membershipAccess.id), 'and writes no record');
      const gone = await coreRequest.delete(path).query({ mergeEventsWithParent: false }).set('Authorization', group.token);
      assert.strictEqual(gone.status, 200, JSON.stringify(gone.body));
      await pollTokenDead(patient, childToken, 'GA41 child');
      const sweep = await sweepRecordFor(m.membershipAccess.id, 'narrowed');
      assert.strictEqual(sweep.content.status, 'completed', JSON.stringify(sweep.content));
      assert.deepStrictEqual(sweep.content.uncovered, [m.teamStream]);
      assert.deepStrictEqual(sweep.streamIds, [APP_ROOT], 'recorded on the surviving parent');
      assert.deepStrictEqual(sweep.content.outcome, [{ childAccessId: res.body.memberAccess.accessId, result: 'deleted' }]);
    });

    it('[GA42] a member cannot delete or update the group\'s member records; the owner can', async function () {
      const m = await joinGroup('team-guard');
      await invitePatient(m.teamStream, m.membershipToken);
      const { res } = await mint(m.teamStream, m.membershipToken);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const askId = res.body.event.id;
      const del = await coreRequest.delete(group.eventsPath + '/' + askId).set('Authorization', m.membershipToken);
      assert.strictEqual(del.status, 403, JSON.stringify(del.body));
      assert.strictEqual(del.body.error?.data?.id, 'cmc-protected-event-write');
      // a well-formed content (the update replaces it): the refusal is the guard's, not the schema's
      const upd = await coreRequest.put(group.eventsPath + '/' + askId).set('Authorization', m.membershipToken)
        .send({ content: { ...res.body.event.content, expireAfter: 60 } });
      assert.strictEqual(upd.status, 403, JSON.stringify(upd.body));
      assert.strictEqual(upd.body.error?.data?.id, 'cmc-protected-event-write');
      const own = await coreRequest.delete(group.eventsPath + '/' + askId).set('Authorization', group.token);
      assert.strictEqual(own.status, 200, JSON.stringify(own.body));
    });

    it('[GA40] the child is deleted on the patient core through the grant before the erasure; the grant itself dies with the account-deletion notice', async function () {
      const m = await joinGroup('team-erase');
      const p = await invitePatient(m.teamStream, m.membershipToken);
      const { res } = await mint(m.teamStream, m.membershipToken);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const childToken = new URL(res.body.memberAccess.apiEndpoint).username;
      assert.ok((await tokenLivesOn(patient, childToken)) != null, 'premise: the child works');
      const del = await coreRequest.delete('/users/' + group.username).set('Authorization', adminKey);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      await pollTokenDead(patient, childToken, 'GA40 child');
      await pollUntil('GA40: the patient still holds the grant to the erased group', async () => {
        const { accesses } = await accessesOf(patient);
        return !accesses.some((a) => a.id === p.grant.id);
      });
      assert.strictEqual((await coreRequest.get(group.accessInfoPath).set('Authorization', m.membershipToken)).status, 404, 'the group is gone');
    });
  });
});
