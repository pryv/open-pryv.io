/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ASEP] separation of duties in the OAuth review over HTTP: an administrator
 * whose account owns the application or is the publisher, or is an active
 * delegate of that account, is refused the review acts and the publisher
 * decisions (403 `review-conflict-of-interest`, nothing written, recorded in
 * the platform trail); `suspend` stays open to it, `resume` does not; a
 * detached former delegate, an unrelated reviewer and the admin key act as
 * before. A core that cannot tell (neither account on it) sends the act to
 * the owner's home core (421).
 */

const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const setup = require('business/src/admin/setupState.ts');
const { KEYS } = require('business/src/admin/store.ts');
const storage = require('oauth2/src/storage.ts');
const cv = require('oauth2/src/clientValidation.ts');
const { persistDeveloperClient } = require('oauth2/src/clientRegistry.ts');
const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
const timestamp = require('unix-timestamp');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const MIN = 60 * 1000;
const REDIRECT = 'https://app.asep.test/cb';
const AUD = 'https://resource.asep.test/x';
const CONFLICT = 'review-conflict-of-interest';

describe('[ASEP] OAuth review: separation of duties', function () {
  this.timeout(90000);

  let db, adminKey, coreId, audit, auditStorage, fixtures, delegationStore, mallOf;
  const created = [];
  const publishers = [];

  async function resetAdmin () {
    await db.deletePlatformKv(KEYS.setupState);
    for (const { key } of await db.listPlatformKvEntries(KEYS.rolePrefix)) await db.deletePlatformKv(key);
    await setup.recordLegacyReady(db, { coreId, now: Date.now() });
  }

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    await require('api-server/src/methods/delegations.ts').default(app.api);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.oauthClients.list')) await require('api-server/src/methods/systemAdminOauth.ts').default(app.systemAPI);
    const config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    audit = config.get('audit:active') === true ? require('audit').default : null;
    auditStorage = require('storages').auditStorage;
    delegationStore = require('delegation').store;
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    mallOf = buildMallForCmc;
    fixtures = getNewFixture();
    await resetAdmin();
  });

  afterEach(resetAdmin);

  after(async function () {
    await db.deletePlatformKv(KEYS.setupState);
    for (const { key } of await db.listPlatformKvEntries(KEYS.rolePrefix)) await db.deletePlatformKv(key);
    for (const id of created) {
      try { await storage.deleteClient(db, id); } catch (_e) { /* best-effort */ }
    }
    for (const u of publishers) await db.deletePlatformKv('dev-publisher/' + u);
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function newUser (prefix = 'asep') {
    const username = (prefix + cuid().slice(-10)).toLowerCase();
    const token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    return { username, token, userId: user.attrs.id, base: '/' + username };
  }

  /** A platform app-reviewer session of the account `userId` (an account of this core or not). */
  async function reviewerSession (userId) {
    const now = Date.now();
    await roles.grantRole(db, userId, { role: 'app-reviewer', scope: 'platform', grantedBy: 'test', via: 'grant', now });
    return (await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt: now, now: now + 1, ttlMs: 60 * MIN })).token;
  }

  async function attach (owner, delegate) {
    const req = await coreRequest.post(owner.base + '/delegations/attach-request').set('Authorization', owner.token).send({ delegateUsername: delegate.username });
    assert.strictEqual(req.status, 201, JSON.stringify(req.body));
    const acc = await coreRequest.post(delegate.base + '/delegations/controlled/' + owner.username + '/accept').set('Authorization', delegate.token).send({});
    assert.strictEqual(acc.status, 200, JSON.stringify(acc.body));
  }

  async function detach (owner, delegate) {
    const res = await coreRequest.delete(owner.base + '/delegations/delegates/' + delegate.username).set('Authorization', owner.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  }

  async function newClient (ownerUserId, extra = {}) {
    const clientId = 'Asep.' + cuid().slice(-10);
    created.push(clientId);
    await persistDeveloperClient(db, ownerUserId, {
      clientId,
      kind: 'registry',
      redirectUris: [REDIRECT],
      grantTypes: ['authorization_code', 'refresh_token'],
      tokenEndpointAuthMethod: 'none',
      allowedAudiences: [AUD],
      subjectType: 'public',
      scope: ['read/a'],
      name: 'Asep app'
    });
    if (Object.keys(extra).length > 0) await storage.setClient(db, { ...(await storage.getClient(db, clientId)), ...extra });
    return clientId;
  }

  /** A row waiting with a submission (the draft is not read by a refused act). */
  async function withPending (clientId, by) {
    const row = await storage.getClient(db, clientId);
    const pending = { digest: cv.validationDigest(row), submittedAt: Date.now(), by, eventId: 'ev-' + cuid() };
    await storage.setClient(db, { ...row, pending });
    return pending;
  }

  const asSession = (token) => ({ authorization: 'AdminSession ' + token });
  const asKey = () => ({ authorization: adminKey });
  const adm = (verb, p, auth, body) => {
    const r = coreRequest[verb]('/system/admin/oauth' + p).set(auth);
    return body == null ? r : r.send(body);
  };

  /** Records of `methodId` in a trail since `since` (seconds). */
  async function trail (userId, methodId, since, atLeast = 1) {
    const deadline = Date.now() + 5000;
    for (;;) {
      const store = await auditStorage.forUser(userId);
      const rows = (await store.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + methodId] }]] }] }))
        .filter((e) => e.time >= since);
      if (rows.length >= atLeast || Date.now() > deadline) return rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  function assertConflict (res, reason, label) {
    assert.deepEqual([res.status, res.body.error?.id, res.body.error?.data?.reason], [403, CONFLICT, reason], label + ': ' + JSON.stringify(res.body));
  }

  /** Every covered act refused to `token` on `clientId` (owner `ownerId`) for `reason`; nothing written. */
  async function assertCoveredRefused (token, clientId, ownerId, reason) {
    const before = await storage.getClient(db, clientId);
    const digest = cv.validationDigest(before);
    const pending = before.pending;
    const auth = asSession(token);
    assertConflict(await adm('post', '/clients/' + clientId + '/approve', auth, { digest }), reason, 'approve');
    assertConflict(await adm('post', '/clients/' + clientId + '/unvalidate', auth, { reason: 'x' }), reason, 'unvalidate');
    assertConflict(await adm('post', '/clients/' + clientId + '/resume', auth), reason, 'resume');
    assertConflict(await adm('post', '/clients/' + clientId + '/submission/approve', auth, { digest: pending.digest }), reason, 'approveSubmission');
    assertConflict(await adm('post', '/clients/' + clientId + '/submission/reject', auth, { digest: pending.digest, reason: 'x' }), reason, 'rejectSubmission');
    const pub = await adm('put', '/publishers/' + ownerId, auth, { status: 'validated', displayName: 'Asep Co', reason: 'KYC' });
    assertConflict(pub, reason, 'publisher decision');
    const res = await adm('post', '/clients/' + clientId + '/approve', auth, { digest });
    assert.deepEqual(Object.keys(res.body.error.data).sort(), ['clientId', 'reason'], 'the object and the reason, no account name');
    assert.deepEqual(Object.keys(pub.body.error.data).sort(), ['publisherUserId', 'reason']);
    assert.deepEqual(await storage.getClient(db, clientId), before, 'nothing written on the client');
    assert.equal(await cv.readPublisher(db, ownerId), null, 'nothing written on the publisher');
  }

  it('[ASEP1] the owner as reviewer: covered acts refused, suspend open, refusals in the trail', async () => {
    assert.ok(audit != null, 'this test reads the platform trail: audit must be active');
    const owner = await newUser('aown');
    publishers.push(owner.userId);
    const clientId = await newClient(owner.userId);
    await withPending(clientId, owner.userId);
    const token = await reviewerSession(owner.userId);
    const since = timestamp.now();
    await assertCoveredRefused(token, clientId, owner.userId, 'own-account');

    // Suspend (it only stops the client) stays open; lifting it is refused.
    const s = await adm('post', '/clients/' + clientId + '/suspend', asSession(token), { reason: 'my key leaked' });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.deepEqual([s.body.client.status, s.body.client.statusLog.at(-1).by], ['suspended', owner.userId]);
    assertConflict(await adm('post', '/clients/' + clientId + '/resume', asSession(token)), 'own-account', 'resume after suspend');
    assert.equal((await storage.getClient(db, clientId)).status, 'suspended');

    await assertRefusalsInTrail(since, clientId, owner.userId, owner.userId, 'own-account');
    // The owner's trail holds the suspension only: no refused act was taken.
    assert.deepEqual((await trail(owner.userId, 'oauth.client.reviewed', since)).map((e) => e.content.record.act), ['suspend']);
    // The reviewer's own trail (the same account here): the suspension only.
    assert.deepEqual((await trail(owner.userId, 'admin.act', since)).map((e) => e.content.record.methodId), ['system.oauthClients.suspend']);
  });

  /** Each covered refusal in the platform trail: who tried, on what and why (the target), the error id. */
  async function assertRefusalsInTrail (since, clientId, ownerId, reviewerId, reason) {
    for (const methodId of ['system.oauthClients.approve', 'system.oauthClients.unvalidate', 'system.oauthClients.resume',
      'system.oauthClients.approveSubmission', 'system.oauthClients.rejectSubmission']) {
      const rec = (await trail(PLATFORM_TRAIL_USER_ID, methodId, since)).find((e) => e.content.id === CONFLICT && e.content.record?.target?.clientId === clientId);
      assert.ok(rec != null, methodId + ' refusal in the platform trail');
      assert.deepEqual([rec.content.record.subject.via, rec.content.record.subject.userId], ['session', reviewerId], JSON.stringify(rec.content.record.subject));
      assert.deepEqual(rec.content.record.target, { clientId, conflict: reason });
      // The platform trail keeps no error message (it may quote input): the reason is in the target.
      assert.equal(rec.content.message, undefined);
    }
    const pub = (await trail(PLATFORM_TRAIL_USER_ID, 'system.publishers.set', since)).find((e) => e.content.id === CONFLICT && e.content.record?.subject?.userId === reviewerId);
    assert.deepEqual(pub?.content.record.target, { publisherUserId: ownerId, conflict: reason });
  }

  it('[ASEP2] an active delegate of the owner: covered acts refused, also with its own record gone', async () => {
    assert.ok(audit != null, 'this test reads the platform trail: audit must be active');
    const owner = await newUser('aown');
    publishers.push(owner.userId);
    const delegate = await newUser('adlg');
    await attach(owner, delegate);
    const clientId = await newClient(owner.userId);
    await withPending(clientId, 'delegate:rel');
    const token = await reviewerSession(delegate.userId);
    const since = timestamp.now();
    await assertCoveredRefused(token, clientId, owner.userId, 'delegate-of-owner');
    await assertRefusalsInTrail(since, clientId, owner.userId, delegate.userId, 'delegate-of-owner');
    const s = await adm('post', '/clients/' + clientId + '/suspend', asSession(token), { reason: 'abuse report' });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    // The delegate's own record of the relationship (advisory) gone or stale: the owner's record decides.
    const mall = await mallOf();
    const [mirror] = await delegationStore.listMirrorsStored(mall, delegate.userId);
    assert.ok(mirror != null, 'the delegate holds a record of the relationship');
    await delegationStore.updateMirrorContent(mall, delegate.userId, mirror, { status: 'stale' });
    assertConflict(await adm('post', '/clients/' + clientId + '/resume', asSession(token)), 'delegate-of-owner', 'stale record of the delegate');
    await delegationStore.deleteMirror(mall, delegate.userId, mirror);
    assertConflict(await adm('post', '/clients/' + clientId + '/resume', asSession(token)), 'delegate-of-owner', 'record of the delegate deleted');
    // The relationship detached: the former delegate reviews like anyone.
    await detach(owner, delegate);
    const r = await adm('post', '/clients/' + clientId + '/resume', asSession(token));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const shown = await adm('get', '/clients/' + clientId, asSession(token));
    const a = await adm('post', '/clients/' + clientId + '/approve', asSession(token), { digest: shown.body.digest, reason: 'reviewed' });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.client.validation.app.by, delegate.userId);
  });

  it('[ASEP3] an unrelated reviewer, a delegate of another account and the admin key act as before', async () => {
    const owner = await newUser('aown');
    publishers.push(owner.userId);
    const other = await newUser('aoth');
    const reviewer = await newUser('arev');
    // The reviewer acts for another account of this core: no conflict with this owner.
    await attach(other, reviewer);
    const clientId = await newClient(owner.userId);
    const pending = await withPending(clientId, owner.userId);
    const token = await reviewerSession(reviewer.userId);
    const shown = await adm('get', '/clients/' + clientId, asSession(token));
    // A submission whose draft is gone: past the separation check, refused by the act.
    const sub = await adm('post', '/clients/' + clientId + '/submission/approve', asSession(token), { digest: pending.digest });
    assert.deepEqual([sub.status, sub.body.error?.id], [409, 'submission-gone'], JSON.stringify(sub.body));
    // The admin key holds no account.
    const k = await adm('post', '/clients/' + clientId + '/submission/reject', asKey(), { digest: pending.digest, reason: 'not now' });
    assert.equal(k.status, 200, JSON.stringify(k.body));
    const a = await adm('post', '/clients/' + clientId + '/approve', asSession(token), { digest: shown.body.digest });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const u = await adm('post', '/clients/' + clientId + '/unvalidate', asSession(token), { reason: 'policy page gone' });
    assert.equal(u.status, 200, JSON.stringify(u.body));
    const p = await adm('put', '/publishers/' + owner.userId, asSession(token), { status: 'validated', displayName: 'Asep Co', reason: 'KYC' });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const kp = await adm('put', '/publishers/' + owner.userId, asKey(), { status: 'suspended', reason: 'complaints' });
    assert.equal(kp.status, 200, JSON.stringify(kp.body));
  });

  it('[ASEP4] accounts of another core: decided on the owner\'s home core only, 421 elsewhere', async () => {
    assert.ok(audit != null, 'this test reads the platform trail: audit must be active');
    const mall = await mallOf();
    const now = () => Date.now() / 1000;
    // Owner here; reviewers whose accounts are on another core.
    const owner = await newUser('aown');
    const clientId = await newClient(owner.userId);
    const remoteDelegate = 'asep-remote-' + cuid().slice(-8);
    await delegationStore.createAnchor(mall, owner.userId, {
      relId: 'rel-' + cuid(), delegate: { username: remoteDelegate, hostSlug: 'core-a', userId: remoteDelegate }, status: 'active', requestedAt: now()
    }, now);
    assertConflict(await adm('post', '/clients/' + clientId + '/unvalidate', asSession(await reviewerSession(remoteDelegate)), { reason: 'x' }), 'delegate-of-owner', 'remote delegate');
    const remoteStranger = 'asep-far-' + cuid().slice(-8);
    const ok = await adm('post', '/clients/' + clientId + '/unvalidate', asSession(await reviewerSession(remoteStranger)), { reason: 'x' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // A record naming a remote delegate by username only: a remote reviewer cannot be told apart.
    const legacyOwner = await newUser('aleg');
    const legacyClient = await newClient(legacyOwner.userId);
    await delegationStore.createAnchor(mall, legacyOwner.userId, {
      relId: 'rel-' + cuid(), delegate: { username: 'asep-gone-' + cuid().slice(-8), hostSlug: 'core-a' }, status: 'active', requestedAt: now()
    }, now);
    assertConflict(await adm('post', '/clients/' + legacyClient + '/unvalidate', asSession(await reviewerSession(remoteStranger)), { reason: 'x' }), 'delegation-unverified', 'legacy record');
    // ... while a reviewer of this core is known not to be that remote delegate.
    const localReviewer = await newUser('aloc');
    const passed = await adm('post', '/clients/' + legacyClient + '/unvalidate', asSession(await reviewerSession(localReviewer.userId)), { reason: 'x' });
    assert.equal(passed.status, 200, JSON.stringify(passed.body));

    // The owner on another core: every reviewer here gets 421, whatever its own records say
    // (none, a stale one, an active one for an account elsewhere), and one of no core too.
    const farOwner = 'asep-owner-' + cuid().slice(-8);
    publishers.push(farOwner);
    const farClient = await newClient(farOwner);
    const free = await newUser('afre');
    const stale = await newUser('astl');
    await delegationStore.createMirror(mall, stale.userId, {
      relId: 'rel-' + cuid(), controlled: { username: 'asep-elsewhere-' + cuid().slice(-8), hostSlug: 'core-a' }, status: 'stale', requestedAt: now()
    }, now);
    const bound = await newUser('abnd');
    await delegationStore.createMirror(mall, bound.userId, {
      relId: 'rel-' + cuid(), controlled: { username: 'asep-elsewhere-' + cuid().slice(-8), hostSlug: 'core-a' }, status: 'active', requestedAt: now()
    }, now);
    const since = timestamp.now();
    for (const reviewerId of [free.userId, stale.userId, bound.userId, 'asep-nowhere-' + cuid().slice(-8)]) {
      const token = await reviewerSession(reviewerId);
      for (const [verb, path, body] of [
        ['post', '/clients/' + farClient + '/approve', { digest: 'x'.repeat(43) }],
        ['post', '/clients/' + farClient + '/unvalidate', { reason: 'x' }],
        ['post', '/clients/' + farClient + '/resume', null],
        ['post', '/clients/' + farClient + '/submission/reject', { digest: 'x'.repeat(43), reason: 'x' }],
        ['put', '/publishers/' + farOwner, { status: 'validated', displayName: 'Far Co', reason: 'KYC' }]
      ]) {
        const res = await adm(verb, path, asSession(token), body);
        assert.deepEqual([res.status, res.body.error?.id, res.body.error?.data?.check], [421, 'not-home-core', 'review-conflict'], reviewerId + ' ' + path + ': ' + JSON.stringify(res.body));
      }
    }
    // The 421 is recorded as a refusal, with the reviewer and the target.
    const rec = (await trail(PLATFORM_TRAIL_USER_ID, 'system.oauthClients.unvalidate', since))
      .find((e) => e.content.id === 'not-home-core' && e.content.record?.subject?.userId === free.userId);
    assert.deepEqual(rec?.content.record.target, { clientId: farClient, conflict: 'elsewhere' });
    // Suspend is not checked: valid on any core. The admin key is not concerned.
    const freeToken = await reviewerSession(free.userId);
    assert.equal((await adm('post', '/clients/' + farClient + '/suspend', asSession(freeToken), { reason: 'stop it' })).status, 200);
    assert.equal((await adm('post', '/clients/' + farClient + '/resume', asKey())).status, 200);
  });

  it('[ASEP5] fail closed over HTTP: a failed lookup answers 503, nothing written, recorded', async () => {
    assert.ok(audit != null, 'this test reads the platform trail: audit must be active');
    const { coreLookups } = require('api-server/src/methods/helpers/reviewConflict.ts');
    const owner = await newUser('aown');
    publishers.push(owner.userId);
    const clientId = await newClient(owner.userId);
    const reviewer = await newUser('arev');
    const token = await reviewerSession(reviewer.userId);
    const before = await storage.getClient(db, clientId);
    const original = coreLookups.delegatesOf;
    coreLookups.delegatesOf = async () => { throw new Error('storage down'); };
    const since = timestamp.now();
    try {
      const res = await adm('post', '/clients/' + clientId + '/approve', asSession(token), { digest: cv.validationDigest(before) });
      assert.deepEqual([res.status, res.body.error?.id, res.body.error?.data], [503, 'review-conflict-unavailable', { clientId, check: 'review-conflict' }], JSON.stringify(res.body));
      assert.ok(!JSON.stringify(res.body).includes('storage down'), 'the cause is logged, not answered');
      const pub = await adm('put', '/publishers/' + owner.userId, asSession(token), { status: 'validated', displayName: 'Asep Co', reason: 'KYC' });
      assert.deepEqual([pub.status, pub.body.error?.id], [503, 'review-conflict-unavailable'], JSON.stringify(pub.body));
    } finally {
      coreLookups.delegatesOf = original;
    }
    assert.deepEqual(await storage.getClient(db, clientId), before, 'nothing written');
    assert.equal(await cv.readPublisher(db, owner.userId), null);
    const rec = (await trail(PLATFORM_TRAIL_USER_ID, 'system.oauthClients.approve', since)).find((e) => e.content.id === 'review-conflict-unavailable');
    assert.deepEqual(rec?.content.record.target, { clientId, conflict: 'unavailable' });
    assert.equal((await trail(reviewer.userId, 'admin.act', since, 0)).length, 0, 'no act in the reviewer\'s own trail');
  });

  it('[ASEP6] a developer\'s client naming no owner: refused to a session, not to the admin key', async () => {
    const clientId = await newClient('asep-tmp-' + cuid().slice(-8));
    const { owner: _owner, ...row } = await storage.getClient(db, clientId);
    await storage.setClient(db, row);
    assert.equal((await storage.getClient(db, clientId)).owner, undefined);
    const reviewer = await newUser('arev');
    const token = await reviewerSession(reviewer.userId);
    assertConflict(await adm('post', '/clients/' + clientId + '/unvalidate', asSession(token), { reason: 'x' }), 'delegation-unverified', 'ownerless developer row');
    assert.equal((await adm('post', '/clients/' + clientId + '/suspend', asSession(token), { reason: 'x' })).status, 200);
    assert.equal((await adm('post', '/clients/' + clientId + '/resume', asKey())).status, 200);
  });
});
