/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ADRV] The submissions of developers' applications reviewed over HTTP: the
 * queue and the submission read with its diff on the owner's home core, the
 * approval bound to the digest submitted and to the draft as submitted, the
 * rejection, the region rule and the gate on every route, another core
 * answering 421 for what needs the owner's account, the notices left in the
 * developer's account (no reviewer named), the records in the trails (no
 * username in clear); and the review leftovers: a row a newer rule refuses, a
 * legacy row's username, a client of any kind under review, an unreadable
 * publisher row.
 */

/* global initTests, initCore, coreRequest, getNewFixture, cuid */

const assert = require('node:assert/strict');
const path = require('node:path');
const { withInjectedConfig, injectTestConfigSnapshot } = require('test-helpers');
const oauth2 = require('oauth2');
const setup = require('business/src/admin/setupState.ts');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { KEYS } = require('business/src/admin/store.ts');
const storage = require('oauth2/src/storage.ts');
const cv = require('oauth2/src/clientValidation.ts');
const { persistDeveloperClient, persistClient } = require('oauth2/src/clientRegistry.ts');
const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
const notice = require('api-server/src/methods/helpers/oauthReviewNotice.ts');
const timestamp = require('unix-timestamp');

const MIN = 60 * 1000;
const CONSENT_URL = 'https://auth.test/oauth2-authorize';
const STATE_KEY = 'test-oauth-state-key-' + 'r7T6y5U4i3'.repeat(2);
const REDIRECT = 'https://app.adrv.test/cb';
const AUD = 'https://resource.adrv.test/x';
const APP_ROOT = ':_cmc:apps:pryv-platform-portal';
const REG = { name: 'Adrv app', redirectUris: [REDIRECT], scope: ['read/a'], allowedAudiences: [AUD], subjectType: 'public' };
const HOSTINGS = {
  regions: {
    eu: { zones: { 'eu-z': { hostings: { 'h-eu': {} } } } },
    us: { zones: { 'us-z': { hostings: { 'h-us': {} } } } }
  }
};

const toyExtension = {
  apiVersion: 1,
  name: 'toy-adrv',
  scopeGrammar: {
    parse (scopeString) {
      const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
      for (const t of tokens) if (!/^read\/[a-z]+$/.test(t)) return { ok: false, description: 'unknown token ' + t };
      return { ok: true, tokens, offer: { permissions: tokens.map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
    },
    echo: ({ requestedTokens }) => requestedTokens,
  },
};

describe('[ADRV] developer submissions reviewed over HTTP', function () {
  this.timeout(120000);

  let fixtures, db, adminKey, coreId, audit, auditStorage, restoreConfig;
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
    await require('api-server/src/methods/oauthApps.ts').default(app.api);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.oauthClients.getSubmission')) await require('api-server/src/methods/systemAdminOauth.ts').default(app.systemAPI);
    const config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    audit = config.get('audit:active') === true ? require('audit').default : null;
    auditStorage = require('storages').auditStorage;
    fixtures = getNewFixture();
    oauth2.extension.setExtension(toyExtension);
    restoreConfig = injectTestConfigSnapshot({
      oauth: { consentUrl: CONSENT_URL, stateKey: STATE_KEY, audienceBoundSessions: false, clientRegistration: { mode: 'delegated', whoMayRegister: 'anyAccount', audiences: [AUD] } },
    });
    await resetAdmin();
  });

  afterEach(resetAdmin);

  after(async function () {
    oauth2.extension._resetForTests();
    if (restoreConfig != null) restoreConfig();
    await db.deletePlatformKv(KEYS.setupState);
    for (const { key } of await db.listPlatformKvEntries(KEYS.rolePrefix)) await db.deletePlatformKv(key);
    for (const id of created) {
      try { await cv.releaseLevelGrants(db, id); } catch (_) { /* best-effort */ }
      try { await storage.deleteClient(db, id); } catch (_) { /* best-effort */ }
    }
    for (const u of publishers) await db.deletePlatformKv('dev-publisher/' + u);
    if (fixtures != null) await fixtures.clean();
  });

  async function newUser (prefix = 'adrv') {
    const username = (prefix + cuid().slice(-10)).toLowerCase();
    const token = cuid();
    const user = await fixtures.user(username, { email: username + '@adrv.test' });
    await user.access({ token, type: 'personal' });
    await user.session(token);
    return { username, token, user, userId: user.attrs.id, base: '/' + username };
  }

  async function sessionOf (userId, grants) {
    const now = Date.now();
    for (const [role, scope] of grants) await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now });
    return (await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt: now, now: now + 1, ttlMs: 60 * MIN })).token;
  }

  const asSession = (token) => ({ authorization: 'AdminSession ' + token });
  const asKey = () => ({ authorization: adminKey });
  const adm = (verb, p, auth, body) => {
    const r = coreRequest[verb]('/system/admin/oauth' + p).set(auth);
    return body == null ? r : r.send(body);
  };
  const inHostings = (fn) => withInjectedConfig({ hostings: HOSTINGS }, fn);

  async function createApp (who, body = REG) {
    const res = await coreRequest.post(who.base + '/oauth-apps').set('Authorization', who.token).send(body);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    created.push(res.body.app.clientId);
    return res.body.app.clientId;
  }

  async function ensureAppStream (who, clientId) {
    for (const [id, parentId] of [[APP_ROOT, ':_cmc:apps'], [APP_ROOT + ':' + clientId, APP_ROOT]]) {
      const s = await coreRequest.post(who.base + '/streams').set('Authorization', who.token).send({ id, parentId, name: id.split(':').pop() });
      assert.ok(s.status === 201 || s.body?.error?.id === 'item-already-exists', JSON.stringify(s.body));
    }
  }

  async function writeDraft (who, clientId, content) {
    const res = await coreRequest.post(who.base + '/events').set('Authorization', who.token)
      .send({ streamIds: [APP_ROOT + ':' + clientId], type: 'oauth-app/draft', content });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  async function submit (who, clientId, event, extra = {}) {
    const res = await coreRequest.post(who.base + '/oauth-apps/' + clientId + '/submit').set('Authorization', who.token)
      .send({ draftEventId: event.id, draftModified: event.modified, ...extra });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  async function decisions (who, streamId, type) {
    const r = await coreRequest.get(who.base + '/events').set('Authorization', who.token).query({ streams: [streamId], types: [type] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.events;
  }

  /** Records of `action` in a trail since `since` (seconds). */
  async function trail (userId, action, since, atLeast = 1) {
    const deadline = Date.now() + 5000;
    for (;;) {
      const store = await auditStorage.forUser(userId);
      const rows = (await store.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + action] }]] }] }))
        .filter((e) => e.time >= since);
      if (rows.length >= atLeast || Date.now() > deadline) return rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  it('[ADRV1] home core: a validated app\'s submission waits in the queue, is read with its diff, approved with the digest submitted only while the draft is as submitted; the developer is told, the reviewer never named', async () => {
    const who = await newUser();
    const clientId = await createApp(who);
    // App Validated first: a later draft waits for a reviewer.
    const shown = await adm('get', '/clients/' + clientId, asKey());
    const validated = await adm('post', '/clients/' + clientId + '/approve', asKey(), { digest: shown.body.digest });
    assert.equal(validated.status, 200, JSON.stringify(validated.body));
    assert.deepEqual([validated.body.validation.level, validated.body.notified], ['appValidated', { event: true, mail: false }]);
    await ensureAppStream(who, clientId);
    const draft = await writeDraft(who, clientId, { ...REG, redirectUris: [REDIRECT, REDIRECT + '2'] });
    const sub = await submit(who, clientId, draft);
    assert.deepEqual([sub.applied, sub.pending], [false, true]);
    const pending = (await storage.getClient(db, clientId)).pending;

    // The queue and the list say a submission waits (never its content).
    const listed = (await adm('get', '/clients?pending=true', asKey())).body.clients.find((c) => c.clientId === clientId);
    assert.deepEqual([listed.pending, listed.inQueue, listed.validation.level], [{ digest: pending.digest, submittedAt: pending.submittedAt, by: who.userId }, true, 'appValidated']);
    assert.ok(!(await adm('get', '/clients?pending=false', asKey())).body.clients.some((c) => c.clientId === clientId));
    assert.equal((await adm('get', '/clients?pending=maybe', asKey())).status, 400);

    // The submission, read on the owner's home core: its diff against the live row.
    const read = await adm('get', '/clients/' + clientId + '/submission', asKey());
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const s = read.body.submission;
    assert.deepEqual([s.digest, s.matches, s.applied, s.changedSinceSubmit, s.fields], [pending.digest, true, false, false, ['redirectUris']]);
    assert.deepEqual(s.diff.redirectUris, { from: [REDIRECT], to: [REDIRECT, REDIRECT + '2'] });
    assert.deepEqual(s.pending, pending);
    assert.equal(read.body.client.redirectUris.length, 1, 'the live row');

    await inHostings(async () => {
      // A viewer reads the submission; the gate keeps it from acting.
      const viewer = await newUser('view');
      const viewerToken = await sessionOf(viewer.userId, [['viewer', 'platform']]);
      assert.equal((await adm('get', '/clients/' + clientId + '/submission', asSession(viewerToken))).status, 200);
      assert.equal((await adm('post', '/clients/' + clientId + '/submission/approve', asSession(viewerToken), { digest: s.digest })).status, 404);
      // A regional reviewer does not reach a client listing no region.
      const eu = await newUser('reu');
      const euToken = await sessionOf(eu.userId, [['app-reviewer', 'region:eu']]);
      assert.equal((await adm('get', '/clients/' + clientId + '/submission', asSession(euToken))).status, 404);
      assert.equal((await adm('post', '/clients/' + clientId + '/submission/approve', asSession(euToken), { digest: s.digest })).status, 404);
      assert.equal((await adm('post', '/clients/' + clientId + '/submission/reject', asSession(euToken), { digest: s.digest, reason: 'x' })).status, 404);

      const rev = await newUser('rev');
      const revToken = await sessionOf(rev.userId, [['app-reviewer', 'platform']]);
      const stale = await adm('post', '/clients/' + clientId + '/submission/approve', asSession(revToken), { digest: 'x'.repeat(43) });
      assert.equal(stale.status, 409, JSON.stringify(stale.body));
      assert.equal((await adm('post', '/clients/' + clientId + '/submission/approve', asSession(revToken), {})).status, 400, 'digest required');
      assert.equal((await adm('post', '/clients/' + clientId + '/submission/approve', asSession(revToken), { digest: s.digest, grade: 'A' })).status, 400, 'unknown parameter');

      // The team changes the draft after the submit: the approval of what was submitted is refused, nothing written.
      const changed = await coreRequest.put(who.base + '/events/' + draft.id).set('Authorization', who.token)
        .send({ content: { ...REG, redirectUris: [REDIRECT, 'https://member.adrv.test/cb'] } });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      const refused = await adm('post', '/clients/' + clientId + '/submission/approve', asSession(revToken), { digest: s.digest });
      assert.deepEqual([refused.status, refused.body.error?.id], [409, 'submission-changed'], JSON.stringify(refused.body));
      const untouched = await storage.getClient(db, clientId);
      assert.deepEqual([untouched.redirectUris, untouched.pending], [[REDIRECT], pending]);
      const again = await adm('get', '/clients/' + clientId + '/submission', asKey());
      assert.deepEqual([again.body.submission.matches, again.body.submission.changedSinceSubmit], [false, true]);

      // Submitted again, approved: the row takes the content, App Validated on it, pending cleared.
      await submit(who, clientId, changed.body.event);
      const second = (await adm('get', '/clients/' + clientId + '/submission', asSession(revToken))).body.submission;
      const since = timestamp.now();
      const ok = await adm('post', '/clients/' + clientId + '/submission/approve', asSession(revToken), { digest: second.digest, reason: 'member redirect checked' });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.deepEqual([ok.body.validation.level, ok.body.reviewStands, ok.body.client.pending, ok.body.changed, ok.body.notified],
        ['appValidated', true, undefined, true, { event: true, mail: false }]);
      assert.deepEqual(ok.body.client.redirectUris, [REDIRECT, 'https://member.adrv.test/cb']);
      assert.deepEqual(ok.body.client.statusLog.at(-1).fields, ['redirectUris']);
      assert.equal((await adm('get', '/clients/' + clientId + '/submission', asKey())).status, 404, 'nothing waits any more');

      // The notice on the app's stream: the act and the reason, never the reviewer.
      const notes = await decisions(who, APP_ROOT + ':' + clientId, 'oauth-app/decision');
      assert.deepEqual(notes.map((e) => e.content.act).sort(), ['approve', 'approveSubmission']);
      const note = notes.find((e) => e.content.act === 'approveSubmission');
      assert.deepEqual([note.content.clientId, note.content.level, note.content.reason, note.content.status], [clientId, 'appValidated', 'member redirect checked', 'active']);
      assert.ok(!JSON.stringify(notes).includes(rev.userId) && !JSON.stringify(notes).includes(rev.username), 'no reviewer in the account');
      if (audit != null) {
        const rec = (await trail(PLATFORM_TRAIL_USER_ID, 'system.oauthClients.approveSubmission', since)).find((e) => e.content.record.diff != null);
        assert.ok(rec != null, 'in the platform trail');
        assert.deepEqual(rec.content.record.target, { clientId });
        assert.deepEqual([rec.content.record.diff.fields, rec.content.record.diff.digest, rec.content.record.diff.submission.eventId, rec.content.record.diff.notified.event],
          [['redirectUris'], second.digest, draft.id, true]);
        // Accounts by id only (the test fixtures give accounts their username as id: no text check on the values).
        const text = JSON.stringify(rec.content);
        assert.ok(!/"username"|"delegate"/.test(text), 'no username field in the platform trail: ' + text);
        assert.equal(rec.content.record.diff.submission.submittedBy, who.userId);
        const [own] = await trail(who.userId, 'oauth.client.reviewed', since);
        assert.deepEqual([own.content.record.act, own.content.record.by, own.content.record.fields], ['approveSubmission', 'platform-administrator', ['redirectUris']]);
        assert.ok(!JSON.stringify(own.content).includes(rev.userId));
      }
    });
  });

  it('[ADRV2] an app without a standing review: the submission is live already; a regional reviewer of its region reads it and rejects it (reason and digest required), the content stays, the developer is told', async () => {
    const who = await newUser();
    publishers.push(who.userId);
    await inHostings(async () => {
      // The publisher assigned to eu: its apps carry its regions.
      const assigned = await adm('put', '/publishers/' + who.userId, asKey(), { status: 'pending', regions: ['eu'], reason: 'assigned to eu' });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
      const clientId = await createApp(who);
      assert.deepEqual((await storage.getClient(db, clientId)).regions, ['eu']);
      await ensureAppStream(who, clientId);
      const draft = await writeDraft(who, clientId, { ...REG, name: 'Adrv renamed' });
      const sub = await submit(who, clientId, draft);
      assert.deepEqual([sub.applied, sub.pending], [true, true]);

      const us = await newUser('rus');
      const usToken = await sessionOf(us.userId, [['app-reviewer', 'region:us']]);
      assert.equal((await adm('get', '/clients/' + clientId + '/submission', asSession(usToken))).status, 404);
      const eu = await newUser('reu');
      const euToken = await sessionOf(eu.userId, [['app-reviewer', 'region:eu']]);
      const read = await adm('get', '/clients/' + clientId + '/submission', asSession(euToken));
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual([read.body.submission.applied, read.body.submission.fields, read.body.submission.matches], [true, [], true]);
      const digest = read.body.submission.digest;
      assert.equal((await adm('post', '/clients/' + clientId + '/submission/reject', asSession(euToken), { digest })).status, 400, 'reason required');
      assert.equal((await adm('post', '/clients/' + clientId + '/submission/reject', asSession(euToken), { reason: 'x' })).status, 400, 'digest required');
      assert.equal((await adm('post', '/clients/' + clientId + '/submission/reject', asSession(euToken), { digest: 'y'.repeat(43), reason: 'x' })).status, 409, 'stale');
      const r = await adm('post', '/clients/' + clientId + '/submission/reject', asSession(euToken), { digest, reason: 'logo missing' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual([r.body.client.pending, r.body.client.name, r.body.client.statusLog.at(-1).reason, r.body.client.statusLog.at(-1).note, r.body.notified.event],
        [undefined, 'Adrv renamed', 'reject', 'logo missing', true]);
      // The content was live already: the answer and the notice say it stays.
      assert.equal(r.body.applied, true);
      // Decided meanwhile: answered as a conflict, like a stale digest.
      const after = await adm('post', '/clients/' + clientId + '/submission/approve', asSession(euToken), { digest });
      assert.deepEqual([after.status, after.body.error?.id], [409, 'no-submission'], JSON.stringify(after.body));
      const notes = await decisions(who, APP_ROOT + ':' + clientId, 'oauth-app/decision');
      assert.deepEqual(notes.map((e) => [e.content.act, e.content.reason, e.content.applied]), [['rejectSubmission', 'logo missing', true]]);
    });
  });

  it('[ADRV3] a core that does not hold the owner\'s account: the submission read and its approval answer 421, nothing written; a rejection is valid there, and leaves no notice', async () => {
    const ghost = 'Adrv-ghost-' + cuid().slice(-8);
    const clientId = 'Adrv.away.' + cuid().slice(-8);
    created.push(clientId);
    await persistDeveloperClient(db, ghost, { clientId, kind: 'registry', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], tokenEndpointAuthMethod: 'none', allowedAudiences: [AUD], subjectType: 'public', scope: ['read/a'], name: 'Away app' });
    const row = await storage.getClient(db, clientId);
    const pending = { digest: cv.validationDigest(row), submittedAt: Date.now(), by: ghost, eventId: 'ev-' + cuid() };
    await storage.setClient(db, { ...row, pending });
    const read = await adm('get', '/clients/' + clientId + '/submission', asKey());
    assert.deepEqual([read.status, read.body.error?.id], [421, 'not-home-core'], JSON.stringify(read.body));
    const approve = await adm('post', '/clients/' + clientId + '/submission/approve', asKey(), { digest: pending.digest });
    assert.deepEqual([approve.status, approve.body.error?.id], [421, 'not-home-core'], JSON.stringify(approve.body));
    assert.deepEqual((await storage.getClient(db, clientId)).pending, pending, 'nothing written');
    const reject = await adm('post', '/clients/' + clientId + '/submission/reject', asKey(), { digest: pending.digest, reason: 'decided on another core' });
    assert.equal(reject.status, 200, JSON.stringify(reject.body));
    assert.deepEqual([reject.body.client.pending, reject.body.notified], [undefined, { event: false, mail: false }]);
    // Not a developer's client: no submission.
    const opId = 'Adrv.op.' + cuid().slice(-8);
    created.push(opId);
    await persistClient(db, { clientId: opId, kind: 'registry', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], tokenEndpointAuthMethod: 'none', allowedAudiences: [AUD], subjectType: 'public', scope: ['read/a'] });
    assert.equal((await adm('get', '/clients/' + opId + '/submission', asKey())).status, 404);
    assert.equal((await adm('post', '/clients/' + opId + '/submission/reject', asKey(), { digest: pending.digest, reason: 'x' })).status, 400);
  });

  it('[ADRV4] review leftovers: a row a newer rule refuses answers 400 (not 500), a legacy row shows no username, a client of any kind left under review is approved back, an unreadable publisher row is replaced only on purpose; a publisher decision is told to the account', async () => {
    // A developer row written before the no-fragment rule.
    const old = 'Adrv.old.' + cuid().slice(-8);
    created.push(old);
    await storage.setClient(db, { clientId: old, kind: 'registry', origin: 'developer', owner: { userId: 'Adrv-o-' + cuid().slice(-6) }, redirectUris: [REDIRECT + '#frag'], grantTypes: ['authorization_code'], tokenEndpointAuthMethod: 'none', allowedAudiences: [AUD], subjectType: 'public', scope: ['read/a'], updatedAt: 1 });
    const oldRow = await storage.getClient(db, old);
    const refused = await adm('post', '/clients/' + old + '/approve', asKey(), { digest: cv.validationDigest(oldRow) });
    assert.deepEqual([refused.status, refused.body.error?.id], [400, 'invalid-operation'], JSON.stringify(refused.body));
    assert.deepEqual(await storage.getClient(db, old), oldRow, 'nothing written');

    // A legacy operator row naming its account by username, left under review.
    const legacy = 'Adrv.legacy.' + cuid().slice(-8);
    created.push(legacy);
    const legacyName = 'adrvlegacy' + cuid().slice(-6).toLowerCase();
    await storage.setClient(db, { clientId: legacy, kind: 'app-account', accountUsername: legacyName, redirectUris: [REDIRECT], grantTypes: ['authorization_code'], tokenEndpointAuthMethod: 'none', status: 'review', updatedAt: 1 });
    const got = await adm('get', '/clients/' + legacy, asKey());
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.ok(!JSON.stringify(got.body).includes(legacyName), 'no username in the answer');
    assert.ok(!JSON.stringify((await adm('get', '/clients', asKey())).body).includes(legacyName), 'nor in the list');
    assert.equal((await adm('post', '/clients/' + legacy + '/resume', asKey())).status, 400, 'under review: approve first');
    const back = await adm('post', '/clients/' + legacy + '/approve', asKey(), { digest: got.body.digest });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.client.status, 'active');
    assert.ok(!JSON.stringify(back.body).includes(legacyName));

    // An unreadable publisher row: said so to a platform reader, replaced only on purpose.
    const who = await newUser();
    publishers.push(who.userId);
    await db.setPlatformKv('dev-publisher/' + who.userId, '{"status":');
    await inHostings(async () => {
      const eu = await newUser('reu');
      const euToken = await sessionOf(eu.userId, [['app-reviewer', 'region:eu']]);
      assert.equal((await adm('get', '/publishers/' + who.userId, asSession(euToken))).status, 404);
      assert.equal((await adm('put', '/publishers/' + who.userId, asSession(euToken), { status: 'validated', displayName: 'X', regions: ['eu'], reason: 'x', replaceUnreadable: true })).status, 404);
    });
    assert.deepEqual((await adm('get', '/publishers/' + who.userId, asKey())).body.publisher, { userId: who.userId, unreadable: true });
    const unseen = await adm('put', '/publishers/' + who.userId, asKey(), { status: 'validated', displayName: 'Adrv Co', reason: 'KYC' });
    assert.deepEqual([unseen.status, unseen.body.error?.data?.unreadable], [400, true], JSON.stringify(unseen.body));
    assert.equal((await adm('put', '/publishers/' + who.userId, asKey(), { status: 'validated', reason: 'KYC', replaceUnreadable: 'yes' })).status, 400);
    // Listed to a platform reader, no content.
    assert.deepEqual((await adm('get', '/publishers', asKey())).body.publishers.filter((p) => p.userId === who.userId), [{ userId: who.userId, unreadable: true }]);
    assert.ok(!(await adm('get', '/publishers?status=validated', asKey())).body.publishers.some((p) => p.userId === who.userId));
    const replaced = await adm('put', '/publishers/' + who.userId, asKey(), { status: 'validated', displayName: 'Adrv Co', reason: 'KYC', replaceUnreadable: true });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    // The account never entered the developer space itself (no terms, no request, no client): nothing written in it.
    assert.deepEqual([replaced.body.publisher.statusLog.at(-1).from, replaced.body.notified], ['unreadable', { event: false, mail: false }]);
    assert.deepEqual(await decisions(who, ':_cmc:apps', 'oauth-publisher/decision'), []);
    const reset = await adm('put', '/publishers/' + who.userId, asKey(), { status: 'none', reason: 'start over' });
    assert.deepEqual([reset.status, reset.body.notified], [200, { event: false, mail: false }], JSON.stringify(reset.body));
    // It asks for a publisher validation itself: from then on, a decision is told to it.
    const asked = await coreRequest.post(who.base + '/oauth-publisher/request').set('Authorization', who.token).send({ displayName: 'Adrv Co' });
    assert.deepEqual([asked.status, asked.body.publisher?.status], [200, 'pending'], JSON.stringify(asked.body));
    const decided = await adm('put', '/publishers/' + who.userId, asKey(), { status: 'validated', displayName: 'Adrv Co', reason: 'KYC' });
    assert.deepEqual([decided.status, decided.body.notified.event], [200, true], JSON.stringify(decided.body));
    const notes = await decisions(who, APP_ROOT, 'oauth-publisher/decision');
    assert.deepEqual(notes.map((e) => [e.content.act, e.content.status, e.content.reason]), [['decide', 'validated', 'KYC']]);
    // Same status again: no notice.
    const same = await adm('put', '/publishers/' + who.userId, asKey(), { status: 'validated', reason: 'renamed', displayName: 'Adrv Company' });
    assert.deepEqual([same.status, same.body.notified], [200, { event: false, mail: false }]);
  });

  it('[ADRV5] the decision mail: sent once mail is set and its switch on, to the account\'s address, with the decision and the reason, never the reviewer; the template renders', async () => {
    const who = await newUser();
    const sent = [];
    const send = (settings, template, recipient, substitutions, lang, cb) => { sent.push({ template, recipient, substitutions, lang }); cb(); };
    const values = {
      'services:email': { method: 'in-process', smtp: { host: 'smtp.adrv.test' }, defaultLang: 'en' },
      'services:email:method': 'in-process',
      'services:email:smtp:host': 'smtp.adrv.test',
      'service:name': 'Adrv Platform'
    };
    const config = (extra = {}) => ({ get: (k) => (k in extra ? extra[k] : values[k]) });
    const n = { subject: 'app', act: 'rejectSubmission', clientId: 'dev-x', appName: 'Adrv app', status: 'active', level: 'nonValidated', reason: 'logo missing' };
    assert.equal(await notice.mailNotice(config(), { id: who.userId, username: who.username }, n, { send }), true);
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].template, sent[0].recipient.email], ['oauth-review-decision', who.username + '@adrv.test']);
    assert.equal(sent[0].lang, (await (await require('business/src/users/index.ts').getUsersRepository()).getUserByUsername(who.username)).language || 'en', 'the account\'s language');
    const sub = sent[0].substitutions;
    assert.deepEqual([sub.USERNAME, sub.APP_NAME, sub.CLIENT_ID, sub.ACT, sub.REASON, sub.PUBLISHER, sub.DECISION, sub.SERVICE_NAME],
      [who.username, 'Adrv app', 'dev-x', 'rejectSubmission', 'logo missing', '', 'your submission is rejected', 'Adrv Platform']);
    // Off: its switch, or no mail set up.
    assert.equal(await notice.mailNotice(config({ 'services:email': { ...values['services:email'], sendOauthReviewDecision: false } }), { id: who.userId, username: who.username }, n, { send }), false);
    assert.equal(await notice.mailNotice(config({ 'services:email:smtp:host': '' }), { id: who.userId, username: who.username }, n, { send }), false);
    assert.equal(sent.length, 1);
    // The bundled template compiles and says the decision and the reason.
    const pug = require('pug');
    const dir = path.resolve(import.meta.dirname, '../../mail/templates/oauth-review-decision/en');
    const html = pug.renderFile(path.join(dir, 'html.pug'), sub);
    assert.match(html, /logo missing/);
    assert.match(html, /your submission is rejected/);
    assert.match(pug.renderFile(path.join(dir, 'subject.pug'), sub), /Adrv app/);
    assert.match(pug.renderFile(path.join(dir, 'subject.pug'), { ...sub, PUBLISHER: 'true' }), /publisher account/);
    assert.doesNotMatch(pug.renderFile(path.join(dir, 'html.pug'), { ...sub, REASON: '<b>x</b>' }), /<b>x<\/b>/, 'the reason is escaped');
  });

  it('[ADRV10] the decision mail is not sent to an address another account holds now', async () => {
    const who = await newUser();
    const { platform } = require('platform');
    const email = who.username + '@adrv.test';
    const sent = [];
    const send = (settings, template, recipient, substitutions, lang, cb) => { sent.push(recipient); cb(); };
    const values = {
      'services:email': { method: 'in-process', smtp: { host: 'smtp.adrv.test' }, defaultLang: 'en' },
      'services:email:method': 'in-process',
      'services:email:smtp:host': 'smtp.adrv.test'
    };
    const config = { get: (k) => values[k] };
    const n = { subject: 'app', act: 'rejectSubmission', clientId: 'dev-x', appName: 'Adrv app', status: 'active', level: 'nonValidated', reason: 'logo missing' };
    // The address changed hands (e.g. the account was restored from an older backup).
    await platform.deleteUserUniqueField('email', email);
    await platform.setUserUniqueField('adrvholder' + who.username.slice(0, 8), 'email', email);
    try {
      assert.equal(await notice.mailNotice(config, { id: who.userId, username: who.username }, n, { send }), false);
      assert.deepEqual(sent, [], 'no mail to the address another account holds');
    } finally {
      await platform.deleteUserUniqueField('email', email);
      await platform.setUserUniqueField(who.username, 'email', email);
    }
  });

  it('[ADRV7] a submission read is recorded in the platform trail (client and draft event, no content); withdrawn or replaced after the read, its approval answers 409; an audience the platform stopped offering is reported at the read and refuses the approval', async () => {
    const who = await newUser();
    const clientId = await createApp(who);
    const shown = await adm('get', '/clients/' + clientId, asKey());
    assert.equal((await adm('post', '/clients/' + clientId + '/approve', asKey(), { digest: shown.body.digest })).status, 200);
    await ensureAppStream(who, clientId);
    const first = await writeDraft(who, clientId, { ...REG, redirectUris: [REDIRECT, REDIRECT + 'a'] });
    await submit(who, clientId, first);

    // The read: recorded with what it was on, never the draft's content.
    const since = timestamp.now();
    const read = await adm('get', '/clients/' + clientId + '/submission', asKey());
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.submission.audiencesOutsideBound, []);
    if (audit != null) {
      const rec = (await trail(PLATFORM_TRAIL_USER_ID, 'system.oauthClients.getSubmission', since))
        .find((e) => e.content.record?.target?.clientId === clientId);
      assert.ok(rec != null, 'the read is in the platform trail');
      assert.deepEqual(rec.content.record.target, { clientId, draftEventId: first.id });
      assert.ok(!JSON.stringify(rec.content).includes(REDIRECT + 'a'), 'no draft content in the record');
      // Nothing in the developer's own trail for a read.
      assert.deepEqual((await trail(who.userId, 'system.oauthClients.getSubmission', since, 0)), []);
    }

    // Withdrawn after the reviewer read it: 409, as a stale digest.
    const withdrawn = await coreRequest.post(who.base + '/oauth-apps/' + clientId + '/withdraw').set('Authorization', who.token).send({});
    assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body));
    for (const act of ['approve', 'reject']) {
      const r = await adm('post', '/clients/' + clientId + '/submission/' + act, asKey(), { digest: read.body.submission.digest, reason: 'x' });
      assert.deepEqual([r.status, r.body.error?.id], [409, 'no-submission'], act + ' ' + JSON.stringify(r.body));
    }
    // Submitted again with other content after the read: the digest read is stale.
    await submit(who, clientId, first);
    const reread = await adm('get', '/clients/' + clientId + '/submission', asKey());
    const second = await writeDraft(who, clientId, { ...REG, redirectUris: [REDIRECT, REDIRECT + 'b'] });
    await submit(who, clientId, second);
    const stale = await adm('post', '/clients/' + clientId + '/submission/approve', asKey(), { digest: reread.body.submission.digest });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.notEqual(stale.body.error?.id, 'no-submission');
    const pending = (await storage.getClient(db, clientId)).pending;
    assert.deepEqual([pending.eventId, pending.eventModified], [second.id, second.modified], 'the event version submitted is on the row');

    // The operator stops offering the audience: the read reports it, the approval is refused, nothing written.
    const narrowed = { oauth: { consentUrl: CONSENT_URL, stateKey: STATE_KEY, audienceBoundSessions: false, clientRegistration: { mode: 'delegated', whoMayRegister: 'anyAccount', audiences: ['https://other.adrv.test/y'] } } };
    await withInjectedConfig(narrowed, async () => {
      const s = (await adm('get', '/clients/' + clientId + '/submission', asKey())).body.submission;
      assert.deepEqual([s.matches, s.audiencesOutsideBound], [true, [AUD]]);
      const refused = await adm('post', '/clients/' + clientId + '/submission/approve', asKey(), { digest: s.digest });
      assert.deepEqual([refused.status, refused.body.error?.id, refused.body.error?.data?.audiences], [400, 'invalid-submission', [AUD]], JSON.stringify(refused.body));
    });
    assert.deepEqual((await storage.getClient(db, clientId)).pending, pending, 'nothing written');
    const ok = await adm('post', '/clients/' + clientId + '/submission/approve', asKey(), { digest: pending.digest });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.applied, undefined, 'only a rejection says whether the content was live');
  });

  it('[ADRV8] the notice: its mail is waited for a few seconds at most (the decision answered, the send goes on); an account without :_cmc:apps gets no stream (no orphan), for a decision or an acceptance of the developer terms', async () => {
    const who = await newUser();
    const values = {
      'services:email': { method: 'in-process', smtp: { host: 'smtp.adrv.test' }, defaultLang: 'en' },
      'services:email:method': 'in-process',
      'services:email:smtp:host': 'smtp.adrv.test',
      'service:name': 'Adrv Platform'
    };
    const config = { get: (k) => values[k] };
    let late = null;
    // A mail relay that hangs: answered once the wait is over.
    const send = (settings, template, recipient, subs, lang, cb) => { late = cb; };
    const t0 = Date.now();
    const out = await notice.noticeDecision(config, who.userId, { subject: 'publisher', act: 'decide', status: 'validated', reason: 'ok' }, { send, mailWaitMs: 200 });
    assert.deepEqual(out, { event: true, mail: false });
    assert.ok(Date.now() - t0 < 5000, 'not held by the mail');
    assert.ok(late != null, 'the send was started');
    late(); // the relay answers at last: nothing more to do

    // An account without its :_cmc:apps stream.
    const bare = await newUser('bare');
    const mall = await require('mall').getMall();
    await mall.streams.delete(bare.userId, ':_cmc:apps');
    assert.equal(await mall.streams.getOneWithNoChildren(bare.userId, ':_cmc:apps'), null);
    const none = await notice.noticeDecision(config, bare.userId, { subject: 'app', act: 'suspend', clientId: 'dev-bare', status: 'suspended', reason: 'x' }, { send: (s, t, r, sub, l, cb) => cb() });
    assert.equal(none.event, false);
    assert.equal(await mall.streams.getOneWithNoChildren(bare.userId, notice.DEVELOPER_SPACE_STREAM_ID), null, 'no stream without its parent');
    assert.equal(await mall.streams.getOneWithNoChildren(bare.userId, notice.DEVELOPER_SPACE_STREAM_ID + ':dev-bare'), null);
    await withInjectedConfig({ oauth: { developerTerms: { url: 'https://terms.adrv.test/v1', version: '1' } } }, async () => {
      const asked = await coreRequest.post(bare.base + '/oauth-publisher/request').set('Authorization', bare.token).send({ termsVersion: '1' });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      assert.equal(asked.body.publisher?.agreement?.version, '1', 'the acceptance is on the publisher row');
    });
    publishers.push(bare.userId);
    assert.equal(await mall.streams.getOneWithNoChildren(bare.userId, notice.DEVELOPER_SPACE_STREAM_ID), null, 'no stream for the agreement either');
    assert.equal(await notice.ensureDeveloperStream(who.userId, notice.DEVELOPER_SPACE_STREAM_ID, ':_cmc:apps', 'Developer space', 'system'), true, 'there already');
    // A sibling holding the name is not taken for the stream asked for.
    await mall.streams.create(who.userId, { id: 'adrvsib' + cuid().slice(-6), name: 'dev-sib', parentId: notice.DEVELOPER_SPACE_STREAM_ID });
    await assert.rejects(notice.ensureDeveloperStream(who.userId, notice.DEVELOPER_SPACE_STREAM_ID + ':dev-sib', notice.DEVELOPER_SPACE_STREAM_ID, 'dev-sib', 'system'),
      (e) => e.id === 'item-already-exists');
  });

  it('[ADRV9] an account whose id is not its username: the platform trail names it by id only; its own trail and its notices say platform-administrator, never the reviewer', async () => {
    const username = 'adrvreg' + cuid().slice(-8).toLowerCase();
    const reg = await coreRequest.post('/users').send({
      appId: 'adrv-app',
      username,
      password: 'adrv-passw0rd',
      email: username + '@adrv.test',
      insurancenumber: String(Math.floor(Math.random() * 90000) + 10000),
      language: 'en'
    });
    assert.ok(reg.status === 201 || reg.status === 200, JSON.stringify(reg.body));
    const userId = await (await require('storage').getUsersLocalIndex()).getUserId(username);
    assert.ok(typeof userId === 'string' && userId !== username, 'an id other than the username');
    const who = { username, userId, token: new URL(reg.body.apiEndpoint).username, base: '/' + username };
    const clientId = await createApp(who);
    await ensureAppStream(who, clientId);
    const reviewerId = 'adrvrv' + cuid().slice(-10);
    await inHostings(async () => {
      const revToken = await sessionOf(reviewerId, [['app-reviewer', 'platform']]);
      const since = timestamp.now();
      const d1 = await writeDraft(who, clientId, { ...REG, name: 'Adrv reg one' });
      await submit(who, clientId, d1);
      const s1 = (await adm('get', '/clients/' + clientId + '/submission', asSession(revToken))).body.submission;
      const ok = await adm('post', '/clients/' + clientId + '/submission/approve', asSession(revToken), { digest: s1.digest, reason: 'fine' });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      const d2 = await writeDraft(who, clientId, { ...REG, name: 'Adrv reg two' });
      await submit(who, clientId, d2);
      const s2 = (await adm('get', '/clients/' + clientId + '/submission', asSession(revToken))).body.submission;
      const no = await adm('post', '/clients/' + clientId + '/submission/reject', asSession(revToken), { digest: s2.digest, reason: 'name taken' });
      assert.equal(no.status, 200, JSON.stringify(no.body));
      const notes = await decisions(who, APP_ROOT + ':' + clientId, 'oauth-app/decision');
      assert.deepEqual(notes.map((e) => e.content.act).sort(), ['approveSubmission', 'rejectSubmission']);
      for (const e of notes) assert.deepEqual([e.createdBy, e.modifiedBy], ['system', 'system'], 'a genuine notice');
      assert.ok(!JSON.stringify(notes).includes(reviewerId), 'no reviewer in the notices');
      if (audit != null) {
        const own = await trail(userId, 'oauth.client.reviewed', since, 2);
        assert.deepEqual(own.map((e) => [e.content.record.act, e.content.record.by]).sort(),
          [['approveSubmission', 'platform-administrator'], ['rejectSubmission', 'platform-administrator']]);
        assert.ok(!JSON.stringify(own).includes(reviewerId), 'no reviewer in the account\'s trail');
        for (const action of ['system.oauthClients.approveSubmission', 'system.oauthClients.rejectSubmission', 'system.oauthClients.getSubmission']) {
          const recs = (await trail(PLATFORM_TRAIL_USER_ID, action, since)).filter((e) => e.content.record?.target?.clientId === clientId);
          assert.ok(recs.length > 0, action);
          const text = JSON.stringify(recs);
          assert.ok(!text.includes(username), action + ': no username of the account in the platform trail: ' + text);
        }
        const [approved] = (await trail(PLATFORM_TRAIL_USER_ID, 'system.oauthClients.approveSubmission', since)).filter((e) => e.content.record?.target?.clientId === clientId);
        assert.equal(approved.content.record.diff.submission.submittedBy, userId, 'by its id');
      }
    });
  });

  it('[ADRV6] the decision mail in each language words every act and publisher status itself (no internal id in the text); an applied rejection says the content stays live; the bundled templates pass the template rules', () => {
    const pug = require('pug');
    const fs = require('node:fs');
    const { pugSourceProblems } = require('mail/src/templateValidator.ts');
    const ACTS = ['approve', 'approveSubmission', 'rejectSubmission', 'unvalidate', 'suspend', 'resume'];
    const STATUSES = ['validated', 'suspended', 'pending', 'none'];
    const base = { USERNAME: 'adrvdev', SERVICE_NAME: 'Adrv', APP_NAME: 'Tom & Co', CLIENT_ID: 'dev-x', LEVEL: 'appValidated', DECISION: 'english words', REASON: 'r', APPLIED: '' };
    const subs = (n) => ({ ...base, PUBLISHER: n.subject === 'publisher' ? 'true' : '', ACT: n.act, STATUS: n.status, ...notice.decisionFlags(n) });
    for (const lang of ['en', 'fr']) {
      const dir = path.resolve(import.meta.dirname, '../../mail/templates/oauth-review-decision', lang);
      for (const part of ['html', 'subject']) assert.deepEqual(pugSourceProblems(fs.readFileSync(path.join(dir, part + '.pug'), 'utf8')), [], lang + ' ' + part);
      const render = (n) => pug.renderFile(path.join(dir, 'html.pug'), subs(n));
      const texts = new Set();
      for (const act of ACTS) {
        const html = render({ subject: 'app', act, status: 'active' });
        for (const id of ACTS) assert.ok(!new RegExp('\\b' + id + '\\b').test(html), lang + ' ' + act + ': no act id in the text: ' + html);
        assert.ok(!html.includes('english words'), lang + ' ' + act + ': worded by the template');
        texts.add(html);
      }
      assert.equal(texts.size, ACTS.length, lang + ': one wording per act');
      const statusTexts = new Set();
      for (const status of STATUSES) {
        const html = render({ subject: 'publisher', act: 'decide', status });
        assert.ok(!new RegExp('\\(' + status + '\\)|: ' + status + '\\b').test(html) && !html.includes('english words'), lang + ' ' + status + ': ' + html);
        statusTexts.add(html);
      }
      assert.equal(statusTexts.size, STATUSES.length, lang + ': one wording per status');
      const applied = pug.renderFile(path.join(dir, 'html.pug'), { ...subs({ subject: 'app', act: 'rejectSubmission', status: 'active' }), APPLIED: 'true' });
      assert.ok(applied.length > render({ subject: 'app', act: 'rejectSubmission', status: 'active' }).length, lang + ': the applied rejection adds its sentence');
      assert.match(render({ subject: 'app', act: 'approve', status: 'active' }), /Tom &amp; Co/, lang + ': the body escapes the name');
    }
  });
});
