/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [OAPT] A group account publishes an app: its delegate's token (personal,
 * with the delegation marker) acts as the owner; a team member (a
 * membership, `contribute` on the app's stream) writes a draft with the
 * events API but gets 403 on every developer API method; the delegate
 * submits the member's draft; once the membership ends the member no longer
 * reads the stream.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const oauth2 = require('oauth2');
const storage = require('oauth2/src/storage.ts');
const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const APP = 'pryv-platform-portal';
const APP_ROOT = ':_cmc:apps:' + APP;
const AUD = 'https://resource.test/teams';
const REG = { name: 'Team app', redirectUris: ['https://app.teams.test/cb'], scope: ['read/a'], allowedAudiences: [AUD] };

const toyExtension = {
  apiVersion: 1,
  name: 'toy-teams',
  scopeGrammar: {
    parse (s) {
      const tokens = [...new Set(s.split(/\s+/).filter((t) => t !== ''))];
      for (const t of tokens) if (!/^read\/[a-z]+$/.test(t)) return { ok: false, description: 'unknown token ' + t };
      return { ok: true, tokens, offer: { permissions: tokens.map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
    },
    echo: ({ requestedTokens }) => requestedTokens,
  },
};

function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function pollUntil (label, fn, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v != null && v !== false) return v;
    await sleep(100);
  }
  throw new Error('poll timeout: ' + label);
}
async function ensureStream (path, token, params) {
  const res = await coreRequest.post(path).set('Authorization', token).send(params);
  if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
    throw new Error('ensureStream(' + params.id + ') failed: ' + res.status + ' ' + JSON.stringify(res.body));
  }
}

describe('[OAPT] developer API with a group account and its team', function () {
  this.timeout(90000);
  let group, member, admin, fixtures, originalFetch, restoreConfig;
  const created = [];

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    await require('api-server/src/methods/oauthApps.ts').default(global.app.api);
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    oauth2.extension.setExtension(toyExtension);
    restoreConfig = require('test-helpers').injectTestConfigSnapshot({ oauth: { clientRegistration: { mode: 'delegated', whoMayRegister: 'anyAccount', audiences: [AUD] } } });
    fixtures = getNewFixture();
    group = await makeActor('grp-' + cuid().slice(-8));
    member = await makeActor('mem-' + cuid().slice(-8));
    admin = await makeActor('adm-' + cuid().slice(-8));
  });

  after(async function () {
    if (originalFetch != null) globalThis.fetch = originalFetch;
    oauth2.extension._resetForTests();
    if (restoreConfig != null) restoreConfig();
    const platformDB = require('storages').platformDB;
    for (const id of created) { try { await storage.deleteClient(platformDB, id); } catch (_e) { /* best-effort */ } }
    if (group != null) { try { await platformDB.deletePlatformKv('dev-publisher/' + group.fixture.attrs.id); } catch (_e) { /* best-effort */ } }
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username, token, fixture: u, base: '/' + username };
  }

  // The delegate's token, obtained once (the delegation is attached once).
  let delegatePat = null;
  async function delegateToken () {
    delegatePat ??= await attachDelegate();
    return delegatePat;
  }

  async function attachDelegate () {
    const reqRes = await coreRequest.post(group.base + '/delegations/attach-request').set('Authorization', group.token).send({ delegateUsername: admin.username });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const accRes = await coreRequest.post(admin.base + '/delegations/controlled/' + group.username + '/accept').set('Authorization', admin.token).send({});
    assert.strictEqual(accRes.status, 200, JSON.stringify(accRes.body));
    const tokRes = await coreRequest.post(admin.base + '/delegations/controlled/' + group.username + '/token').set('Authorization', admin.token).send({});
    assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));
    return tokRes.body.token;
  }

  async function join (appStream) {
    await ensureStream(member.base + '/streams', member.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    await ensureStream(member.base + '/streams', member.token, { id: appStream, parentId: APP_ROOT, name: appStream.split(':').pop() });
    const mReq = await coreRequest.post(member.base + '/events').set('Authorization', member.token).send({
      streamIds: [appStream],
      type: 'consent/request-cmc',
      content: {
        to: null,
        capabilityRequested: true,
        request: { title: { en: 'Join the team' }, description: { en: 'd' }, consent: { en: 'c' }, membership: true, permissions: [{ streamId: appStream, level: 'contribute' }], features: { chat: false } },
        requesterMeta: { username: member.username, appId: APP },
      },
    });
    assert.strictEqual(mReq.status, 201, JSON.stringify(mReq.body));
    const acc = await coreRequest.post(group.base + '/events').set('Authorization', group.token).send({
      streamIds: [APP_ROOT], type: 'consent/accept-cmc', content: { capabilityUrl: mReq.body.event.content.capabilityUrl, accessName: 'team-' + Date.now() },
    });
    assert.strictEqual(acc.status, 201, JSON.stringify(acc.body));
    const mirror = await pollUntil('membership in the member inbox', async () => {
      const r = await coreRequest.get(member.base + '/events').set('Authorization', member.token).query({ streams: [':_cmc:inbox'], types: ['consent/accept-cmc'], limit: 100 });
      return (r.body?.events || []).find((e) => e.content?.inviteEventId === mReq.body.event.id && typeof e.content?.grantedAccess?.apiEndpoint === 'string' && e.content.grantedAccess.apiEndpoint.includes('@'));
    });
    const membershipToken = new URL(mirror.content.grantedAccess.apiEndpoint).username;
    const membership = await pollUntil('membership access', async () => {
      const r = await coreRequest.get(group.base + '/accesses').set('Authorization', group.token);
      return (r.body?.accesses || []).find((a) => a.token === membershipToken && a.clientData?.cmc?.role === 'member');
    });
    return { membershipToken, membership };
  }

  it('[OAPT1] the delegate creates and submits; a member drafts with the events API and is refused the developer API; the membership ended, the member reads nothing', async () => {
    const pat = await delegateToken();
    // The delegate reads the audiences it may list.
    const pubGet = await coreRequest.get(group.base + '/oauth-publisher').set('Authorization', pat);
    assert.deepStrictEqual([pubGet.status, pubGet.body.audiences], [200, [AUD]], JSON.stringify(pubGet.body));
    const res = await coreRequest.post(group.base + '/oauth-apps').set('Authorization', pat).send(REG);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const cid = res.body.app.clientId;
    created.push(cid);
    const platformDB = require('storages').platformDB;
    assert.match((await storage.getClient(platformDB, cid)).registeredBy, /^delegate:/);
    const appStream = res.body.app.appStreamId;
    assert.strictEqual(appStream, APP_ROOT + ':' + cid);
    await ensureStream(group.base + '/streams', group.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    await ensureStream(group.base + '/streams', group.token, { id: appStream, parentId: APP_ROOT, name: 'app' });

    const { membershipToken, membership } = await join(appStream);
    const draft = await coreRequest.post(group.base + '/events').set('Authorization', membershipToken)
      .send({ streamIds: [appStream], type: 'oauth-app/draft', content: { ...REG, name: 'Renamed by the team' } });
    assert.strictEqual(draft.status, 201, JSON.stringify(draft.body));
    const proposal = await coreRequest.post(group.base + '/events').set('Authorization', membershipToken)
      .send({ streamIds: [appStream], type: 'oauth-app/tester-proposal', content: { testers: [member.username] } });
    assert.strictEqual(proposal.status, 201, JSON.stringify(proposal.body));
    // The draft alone changes nothing.
    assert.strictEqual((await storage.getClient(platformDB, cid)).name, 'Team app');
    // Every method of the developer API (the audit list), with the member's token: 403.
    const ROUTES = {
      'oauthApps.list': ['get', '/oauth-apps', {}],
      'oauthApps.get': ['get', '/oauth-apps/' + cid, {}],
      'oauthApps.create': ['post', '/oauth-apps', REG],
      'oauthApps.submit': ['post', '/oauth-apps/' + cid + '/submit', { draftEventId: draft.body.event.id, draftModified: draft.body.event.modified }],
      'oauthApps.withdraw': ['post', '/oauth-apps/' + cid + '/withdraw', {}],
      'oauthApps.delete': ['delete', '/oauth-apps/' + cid, {}],
      'oauthApps.rotateSecret': ['post', '/oauth-apps/' + cid + '/rotate-secret', {}],
      'oauthApps.setTesters': ['put', '/oauth-apps/' + cid + '/testers', { testers: [] }],
      'oauthPublisher.get': ['get', '/oauth-publisher', {}],
      'oauthPublisher.request': ['post', '/oauth-publisher/request', {}],
    };
    assert.deepStrictEqual(Object.keys(ROUTES).sort(), [...require('audit/src/apiMethods/oauthApps.ts').all].sort());
    for (const [verb, path, body] of Object.values(ROUTES)) {
      const r = await coreRequest[verb](group.base + path).set('Authorization', membershipToken).send(body);
      assert.strictEqual(r.status, 403, verb + ' ' + path + ' ' + JSON.stringify(r.body));
    }
    // The delegate read the draft; the member changes it before the submit: refused, nothing applied.
    const seen = draft.body.event;
    const changed = await coreRequest.put(group.base + '/events/' + seen.id).set('Authorization', membershipToken)
      .send({ content: { ...REG, name: 'Renamed by the team', redirectUris: ['https://app.teams.test/cb', 'https://member.teams.test/cb'] } });
    assert.strictEqual(changed.status, 200, JSON.stringify(changed.body));
    const stale = await coreRequest.post(group.base + '/oauth-apps/' + cid + '/submit').set('Authorization', pat).send({ draftEventId: seen.id, draftModified: seen.modified });
    assert.deepStrictEqual([stale.status, stale.body.error?.id], [409, 'draft-changed'], JSON.stringify(stale.body));
    assert.deepStrictEqual((await storage.getClient(platformDB, cid)).redirectUris, ['https://app.teams.test/cb'], 'the member\'s change not applied');
    // Read again (as the portal does) and submitted: what was read is applied.
    const reread = await coreRequest.get(group.base + '/events/' + seen.id).set('Authorization', pat);
    assert.strictEqual(reread.status, 200, JSON.stringify(reread.body));
    const sub = await coreRequest.post(group.base + '/oauth-apps/' + cid + '/submit').set('Authorization', pat)
      .send({ draftEventId: seen.id, draftModified: reread.body.event.modified });
    assert.strictEqual(sub.status, 200, JSON.stringify(sub.body));
    assert.strictEqual(sub.body.applied, true);
    const row = await storage.getClient(platformDB, cid);
    assert.strictEqual(row.name, 'Renamed by the team');
    assert.deepStrictEqual(row.redirectUris, reread.body.event.content.redirectUris);
    assert.match(row.statusLog.at(-1).by, /^delegate:/);
    assert.match(row.pending.by, /^delegate:/);
    // A tester proposal is never acted on by the server: the owner sets the list.
    assert.strictEqual(row.testers, undefined);

    const del = await coreRequest.delete(group.base + '/accesses/' + membership.id).set('Authorization', group.token);
    assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    const read = await coreRequest.get(group.base + '/events').set('Authorization', membershipToken).query({ streams: [appStream] });
    assert.ok(read.status === 401 || read.status === 403, read.status + ' ' + JSON.stringify(read.body));
  });

  it('[OAPT2] a member changes the draft after the owner submitted it: its approval is refused; the member reads the decision notices; a notice a member writes or edits is told apart (createdBy / modifiedBy not system)', async () => {
    if (!global.app.systemAPI.has('system.oauthClients.getSubmission')) await require('api-server/src/methods/systemAdminOauth.ts').default(global.app.systemAPI);
    const adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
    const adm = (verb, p, body) => coreRequest[verb]('/system/admin/oauth' + p).set('Authorization', adminKey).send(body ?? {});
    const platformDB = require('storages').platformDB;
    const res = await coreRequest.post(group.base + '/oauth-apps').set('Authorization', group.token).send(REG);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const cid = res.body.app.clientId;
    created.push(cid);
    const appStream = res.body.app.appStreamId;
    await ensureStream(group.base + '/streams', group.token, { id: APP_ROOT, parentId: ':_cmc:apps', name: APP });
    await ensureStream(group.base + '/streams', group.token, { id: appStream, parentId: APP_ROOT, name: 'app-2' });
    // App Validated: a later draft waits for a reviewer.
    const shown = await adm('get', '/clients/' + cid);
    const validated = await adm('post', '/clients/' + cid + '/approve', { digest: shown.body.digest });
    assert.strictEqual(validated.status, 200, JSON.stringify(validated.body));

    const { membershipToken } = await join(appStream);
    const draft = await coreRequest.post(group.base + '/events').set('Authorization', membershipToken)
      .send({ streamIds: [appStream], type: 'oauth-app/draft', content: { ...REG, redirectUris: ['https://app.teams.test/cb', 'https://two.teams.test/cb'] } });
    assert.strictEqual(draft.status, 201, JSON.stringify(draft.body));
    const sub = await coreRequest.post(group.base + '/oauth-apps/' + cid + '/submit').set('Authorization', group.token)
      .send({ draftEventId: draft.body.event.id, draftModified: draft.body.event.modified });
    assert.deepStrictEqual([sub.status, sub.body.applied, sub.body.pending], [200, false, true], JSON.stringify(sub.body));
    const pending = (await storage.getClient(platformDB, cid)).pending;
    // The member changes the draft after the submit: what was submitted is no longer what the event holds.
    const changed = await coreRequest.put(group.base + '/events/' + draft.body.event.id).set('Authorization', membershipToken)
      .send({ content: { ...REG, redirectUris: ['https://app.teams.test/cb', 'https://evil.teams.test/cb'] } });
    assert.strictEqual(changed.status, 200, JSON.stringify(changed.body));
    const s = (await adm('get', '/clients/' + cid + '/submission')).body.submission;
    assert.deepStrictEqual([s.matches, s.changedSinceSubmit], [false, true]);
    const refused = await adm('post', '/clients/' + cid + '/submission/approve', { digest: pending.digest });
    assert.deepStrictEqual([refused.status, refused.body.error?.id], [409, 'submission-changed'], JSON.stringify(refused.body));
    assert.deepStrictEqual((await storage.getClient(platformDB, cid)).redirectUris, ['https://app.teams.test/cb'], 'nothing applied');

    // The member reads the notice of the approval (the team reads the decisions).
    const list = async () => {
      const r = await coreRequest.get(group.base + '/events').set('Authorization', membershipToken).query({ streams: [appStream], types: ['oauth-app/decision'] });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      return r.body.events;
    };
    const [genuine] = await list();
    assert.deepStrictEqual([genuine.content.act, genuine.createdBy, genuine.modifiedBy], ['approve', 'system', 'system']);
    // A member may write an event of that type, or edit the server's: neither reads as written by the system.
    const forged = await coreRequest.post(group.base + '/events').set('Authorization', membershipToken)
      .send({ streamIds: [appStream], type: 'oauth-app/decision', content: { act: 'approveSubmission', status: 'active', level: 'appValidated', reason: 'x', at: Date.now() } });
    assert.strictEqual(forged.status, 201, JSON.stringify(forged.body));
    assert.notStrictEqual(forged.body.event.createdBy, 'system');
    const edited = await coreRequest.put(group.base + '/events/' + genuine.id).set('Authorization', membershipToken).send({ content: { ...genuine.content, reason: 'edited' } });
    assert.strictEqual(edited.status, 200, JSON.stringify(edited.body));
    assert.deepStrictEqual(edited.body.event.createdBy, 'system');
    assert.notStrictEqual(edited.body.event.modifiedBy, 'system');
    // Genuine notices: both fields `system`. The record stays the client row (and the account's trail).
    assert.deepStrictEqual((await list()).filter((e) => e.createdBy === 'system' && e.modifiedBy === 'system'), []);
    assert.strictEqual((await coreRequest.get(group.base + '/oauth-apps/' + cid).set('Authorization', group.token)).body.app.pending?.digest, pending.digest);
  });

  it('[OAPT3] the delegate accepts the developer terms: the agreement event names it as the publisher row does (delegate and relationship id), never by username', async () => {
    const pat = await delegateToken();
    const terms = { url: 'https://terms.teams.test/v7', version: 'v7-' + cuid().slice(-6) };
    await require('test-helpers').withInjectedConfig({ oauth: { developerTerms: terms } }, async () => {
      const res = await coreRequest.post(group.base + '/oauth-publisher/request').set('Authorization', pat).send({ termsVersion: terms.version });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const events = await coreRequest.get(group.base + '/events').set('Authorization', group.token).query({ streams: [APP_ROOT], types: ['oauth-publisher/agreement'], limit: 100 });
      assert.strictEqual(events.status, 200, JSON.stringify(events.body));
      const agreement = events.body.events.find((e) => e.content.version === terms.version);
      assert.ok(agreement != null, JSON.stringify(events.body.events));
      const row = await require('oauth2/src/clientValidation.ts').readPublisher(require('storages').platformDB, group.fixture.attrs.id);
      const request = row.statusLog.filter((e) => e.reason === 'request').at(-1);
      assert.match(request.by, /^delegate:./);
      assert.strictEqual(agreement.content.by, request.by);
      assert.ok(!JSON.stringify(agreement.content).includes(admin.username), 'no username in the record');
      // The account still maps the relationship id to its delegate once the delegation is detached.
      const relId = agreement.content.by.slice('delegate:'.length);
      const detach = await coreRequest.delete(group.base + '/delegations/delegates/' + admin.username).set('Authorization', group.token);
      assert.strictEqual(detach.status, 200, JSON.stringify(detach.body));
      delegatePat = null;
      const after = await coreRequest.get(group.base + '/accesses').set('Authorization', group.token).query({ includeDeletions: true });
      assert.strictEqual(after.status, 200, JSON.stringify(after.body));
      const live = (after.body.accesses ?? []).filter((a) => a.clientData?.delegation?.relId === relId);
      assert.deepStrictEqual(live, [], 'no live access of the relationship');
      const deleted = (after.body.accessDeletions ?? []).filter((a) => a.clientData?.delegation?.relId === relId);
      // The deleted control access and delegate token keep their marker: relationship id and delegate (the invite capability names none).
      const named = deleted.filter((a) => ['control', 'delegate-pat'].includes(a.clientData.delegation.kind));
      assert.deepStrictEqual(named.map((a) => a.clientData.delegation.kind).sort(), ['control', 'delegate-pat'], JSON.stringify(after.body.accessDeletions));
      assert.ok(named.every((a) => a.clientData.delegation.delegate?.username === admin.username), JSON.stringify(named));
    });
  });
});
