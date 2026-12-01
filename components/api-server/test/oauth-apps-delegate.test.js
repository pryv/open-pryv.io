/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ODLG] A delegate publishes for a group account, end to end, as a portal
 * does it: the delegate obtains its token on the group account
 * (`delegations.getToken`), checks it with `access-info`, accepts the
 * developer terms, creates an application, its stream and a draft, submits
 * it, manages the team; every act is recorded in the delegate's name. An app
 * token the delegate grants is refused the developer API. Once the group
 * account detaches the delegate, its token is refused and no new one is
 * issued. Pins the answer shapes a client relies on.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const oauth2 = require('oauth2');
const storage = require('oauth2/src/storage.ts');
const { readPublisher } = require('oauth2/src/clientValidation.ts');
const { buildFetchShim } = require('./cmc-fetch-shim.cjs');

const APP = 'pryv-platform-portal';
const APP_ROOT = ':_cmc:apps:' + APP;
const AUD = 'https://resource.test/delegate';
const REG = { name: 'Group app', redirectUris: ['https://app.group.test/cb'], scope: ['read/a'], allowedAudiences: [AUD] };
const TERMS = { url: 'https://terms.developer.test/d1', version: 'd1' };

const toyExtension = {
  apiVersion: 1,
  name: 'toy-delegate',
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
/** The answer without its `meta` envelope. */
function withoutMeta (body) {
  const { meta: _meta, ...rest } = body ?? {};
  return rest;
}

describe('[ODLG] developer API: a delegate acting for a group account', function () {
  this.timeout(90000);
  let group, member, dlg, fixtures, originalFetch, restoreConfig, platformDB, groupUserId;
  const created = [];

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    await require('api-server/src/methods/oauthApps.ts').default(global.app.api);
    originalFetch = globalThis.fetch;
    globalThis.fetch = buildFetchShim(originalFetch, global.coreServer);
    oauth2.extension.setExtension(toyExtension);
    restoreConfig = require('test-helpers').injectTestConfigSnapshot({
      oauth: { clientRegistration: { mode: 'delegated', whoMayRegister: 'anyAccount', audiences: [AUD] }, developerTerms: TERMS },
    });
    platformDB = require('storages').platformDB;
    fixtures = getNewFixture();
    group = await makeActor('grp-' + cuid().slice(-8));
    member = await makeActor('mem-' + cuid().slice(-8));
    dlg = await makeActor('dlg-' + cuid().slice(-8));
    groupUserId = await (await require('business/src/users/index.ts').getUsersRepository()).getUserIdForUsername(group.username);
    assert.ok(typeof groupUserId === 'string' && groupUserId.length > 0);
  });

  after(async function () {
    if (originalFetch != null) globalThis.fetch = originalFetch;
    oauth2.extension._resetForTests();
    if (restoreConfig != null) restoreConfig();
    for (const id of created) { try { await storage.deleteClient(platformDB, id); } catch (_e) { /* best-effort */ } }
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username, token, fixture: u, base: '/' + username };
  }

  // Each step runs once, in whichever test needs it first, so every test
  // also passes when selected on its own.
  function once (fn) {
    let p = null;
    return () => { if (p == null) p = fn(); return p; };
  }

  /** The group account makes `dlg` its delegate; the delegate obtains its token on the group account. */
  const handshake = once(async () => {
    const reqRes = await coreRequest.post(group.base + '/delegations/attach-request').set('Authorization', group.token).send({ delegateUsername: dlg.username });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const accRes = await coreRequest.post(dlg.base + '/delegations/controlled/' + group.username + '/accept').set('Authorization', dlg.token).send({});
    assert.strictEqual(accRes.status, 200, JSON.stringify(accRes.body));
    const list = await coreRequest.get(dlg.base + '/delegations/controlled').set('Authorization', dlg.token);
    assert.strictEqual(list.status, 200, JSON.stringify(list.body));
    const row = list.body.controlled.find((c) => c.controlled?.username === group.username);
    assert.ok(row != null && row.status === 'active', JSON.stringify(list.body));
    const tokRes = await coreRequest.post(dlg.base + '/delegations/controlled/' + group.username + '/token').set('Authorization', dlg.token).send({});
    assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));
    return { row, relId: row.relId, tokRes, pat: tokRes.body.token };
  });

  /** The delegate accepts the developer terms for the group account. */
  const published = once(async () => {
    const { pat } = await handshake();
    // The developer space stream, created with the delegate's token (as a portal does).
    const space = await coreRequest.post(group.base + '/streams').set('Authorization', pat).send({ id: APP_ROOT, parentId: ':_cmc:apps', name: 'Developer space' });
    assert.strictEqual(space.status, 201, JSON.stringify(space.body));
    const res = await coreRequest.post(group.base + '/oauth-publisher/request').set('Authorization', pat).send({ displayName: 'Group Co', termsVersion: TERMS.version });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res;
  });

  /** The delegate creates an application, its stream, a draft, and submits the draft. */
  const submitted = once(async () => {
    const { pat } = await handshake();
    await published();
    const res = await coreRequest.post(group.base + '/oauth-apps').set('Authorization', pat).send(REG);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const cid = res.body.app.clientId;
    created.push(cid);
    const appStream = res.body.app.appStreamId;
    const stream = await coreRequest.post(group.base + '/streams').set('Authorization', pat).send({ id: appStream, parentId: APP_ROOT, name: 'Group app' });
    assert.strictEqual(stream.status, 201, JSON.stringify(stream.body));
    const draft = await coreRequest.post(group.base + '/events').set('Authorization', pat)
      .send({ streamIds: [appStream], type: 'oauth-app/draft', content: { ...REG, name: 'Group app, renamed' } });
    assert.strictEqual(draft.status, 201, JSON.stringify(draft.body));
    const sub = await coreRequest.post(group.base + '/oauth-apps/' + cid + '/submit').set('Authorization', pat)
      .send({ draftEventId: draft.body.event.id, draftModified: draft.body.event.modified });
    assert.strictEqual(sub.status, 200, JSON.stringify(sub.body));
    return { create: res, cid, appStream, draft: draft.body.event, sub };
  });

  /** The audit record of `action` on the group account, once written (null when the suite runs without audit). */
  async function trailRecord (action, match = () => true) {
    const auditStorage = require('storages').auditStorage;
    if (auditStorage == null) return null;
    const userDb = await auditStorage.forUser(groupUserId);
    return await pollUntil('trail record ' + action, async () => {
      const events = await userDb.getEvents({ query: [] });
      return events.find((e) => e.content?.action === action && match(e)) ?? null;
    });
  }

  it('[ODLG1] getToken answers { token, apiEndpoint }: the endpoint is the group account\'s, carrying the same token as its user-info part', async () => {
    const { tokRes, pat, row } = await handshake();
    assert.deepStrictEqual(Object.keys(withoutMeta(tokRes.body)).sort(), ['apiEndpoint', 'token']);
    assert.strictEqual(typeof pat, 'string');
    const url = new URL(tokRes.body.apiEndpoint);
    assert.strictEqual(decodeURIComponent(url.username), pat, 'the endpoint embeds the token');
    assert.strictEqual(url.password, '');
    assert.ok(tokRes.body.apiEndpoint.endsWith('/'), tokRes.body.apiEndpoint);
    assert.ok(tokRes.body.apiEndpoint.includes(group.username), tokRes.body.apiEndpoint);
    // The list row carries no credential.
    assert.strictEqual(JSON.stringify(row).includes(pat), false);
    assert.deepStrictEqual([row.controlled.username, typeof row.controlled.hostSlug, typeof row.relId], [group.username, 'string', 'string']);
    // A second call answers the same token while its session lives.
    const again = await coreRequest.post(dlg.base + '/delegations/controlled/' + group.username + '/token').set('Authorization', dlg.token).send({});
    assert.deepStrictEqual([again.status, again.body.token], [200, pat]);
    // No relationship with that account: 404.
    const none = await coreRequest.post(dlg.base + '/delegations/controlled/' + member.username + '/token').set('Authorization', dlg.token).send({});
    assert.deepStrictEqual([none.status, none.body.error?.id], [404, 'delegation-not-found'], JSON.stringify(none.body));
  });

  it('[ODLG2] access-info with the delegate token: a personal access of the group account naming the delegate and the relationship', async () => {
    const { pat, relId } = await handshake();
    const info = await coreRequest.get(group.base + '/access-info').set('Authorization', pat);
    assert.strictEqual(info.status, 200, JSON.stringify(info.body));
    assert.strictEqual(info.body.type, 'personal');
    assert.strictEqual(info.body.user.username, group.username, 'the token acts as the group account');
    assert.strictEqual(info.body.delegation.isDelegatedAccess, true);
    assert.strictEqual(info.body.delegation.controlledUsername, group.username);
    assert.strictEqual(info.body.delegation.delegate.username, dlg.username);
    assert.strictEqual(typeof info.body.delegation.delegate.hostSlug, 'string');
    assert.deepStrictEqual(Object.keys(info.body.delegation).sort(), ['controlledUsername', 'delegate', 'isDelegatedAccess']);
    // The relationship id, as the rows record the delegate's acts (`delegate:<relId>`).
    assert.strictEqual(info.body.clientData.delegation.kind, 'delegate-pat');
    assert.strictEqual(info.body.clientData.delegation.relId, relId);
    // The group account's delegates, read with the delegate token: the same relationship id, named.
    const dels = await coreRequest.get(group.base + '/delegations/delegates').set('Authorization', pat);
    assert.strictEqual(dels.status, 200, JSON.stringify(dels.body));
    const mine = dels.body.delegates.find((d) => d.relId === relId);
    assert.ok(mine != null && mine.delegate.username === dlg.username && mine.status === 'active', JSON.stringify(dels.body));
    assert.strictEqual(JSON.stringify(dels.body).includes(pat), false);
  });

  it('[ODLG3] the delegate accepts the developer terms: the agreement event says `delegate:<username>`, the publisher row `delegate:<relId>`, the trail names the delegate', async () => {
    const { pat, relId } = await handshake();
    const res = await published();
    assert.deepStrictEqual([res.body.publisher.status, res.body.publisher.displayName, res.body.publisher.agreement.version], ['pending', 'Group Co', TERMS.version]);
    const info = await coreRequest.get(group.base + '/access-info').set('Authorization', pat);
    const events = await coreRequest.get(group.base + '/events').set('Authorization', group.token).query({ streams: [APP_ROOT], types: ['oauth-publisher/agreement'] });
    assert.strictEqual(events.status, 200, JSON.stringify(events.body));
    assert.deepStrictEqual(events.body.events.map((e) => [e.content.version, e.content.by, e.createdBy]), [[TERMS.version, 'delegate:' + dlg.username, info.body.id]]);
    const row = await readPublisher(platformDB, groupUserId);
    assert.deepStrictEqual([row.status, row.statusLog.at(-1).by, row.statusLog.at(-1).reason], ['pending', 'delegate:' + relId, 'request']);
    const get = await coreRequest.get(group.base + '/oauth-publisher').set('Authorization', pat);
    assert.deepStrictEqual([get.status, get.body.publisher.agreement.version], [200, TERMS.version]);
    const record = await trailRecord('oauthPublisher.request');
    if (record != null) assert.strictEqual(record.content.delegation.delegateUsername, dlg.username);
  });

  it('[ODLG4] the delegate creates and submits: the group account owns the application, the rows say `delegate:<relId>`, the trail names the delegate', async function () {
    const { relId } = await handshake();
    const { create, cid, sub } = await submitted();
    assert.strictEqual(typeof create.body.app.clientId, 'string');
    const row = await storage.getClient(platformDB, cid);
    assert.deepStrictEqual([row.origin, row.owner.userId, row.registeredBy], ['developer', groupUserId, 'delegate:' + relId]);
    assert.strictEqual(sub.body.applied, true);
    assert.strictEqual(row.name, 'Group app, renamed');
    assert.strictEqual(row.pending.by, 'delegate:' + relId);
    assert.strictEqual(row.statusLog.at(-1).by, 'delegate:' + relId);
    // The owner sees it among its applications.
    const list = await coreRequest.get(group.base + '/oauth-apps').set('Authorization', group.token);
    assert.ok(list.body.apps.some((a) => a.clientId === cid), JSON.stringify(list.body));
    const auditStorage = require('storages').auditStorage;
    if (auditStorage == null) { this.skip(); return; }
    const createRecord = await trailRecord('oauthApps.create', (e) => e.content?.query?.clientId === cid);
    assert.deepStrictEqual([createRecord.content.delegation.delegateUsername, typeof createRecord.content.delegation.delegateHostSlug],
      [dlg.username, 'string'], JSON.stringify(createRecord.content));
    const submitRecord = await trailRecord('oauthApps.submit', (e) => e.content?.query?.clientId === cid);
    assert.strictEqual(submitRecord.content.delegation.delegateUsername, dlg.username);
    // Never a registration nor a secret in the record.
    assert.strictEqual(JSON.stringify(createRecord).includes('redirectUris'), false);
  });

  it('[ODLG5] an app token the delegate grants on the group account is refused the developer API (403)', async () => {
    const { pat } = await handshake();
    const grant = await coreRequest.post(group.base + '/accesses').set('Authorization', pat)
      .send({ type: 'app', name: 'odlg5-' + cuid().slice(-6), permissions: [{ streamId: '*', level: 'manage' }] });
    assert.strictEqual(grant.status, 201, JSON.stringify(grant.body));
    const appToken = grant.body.access.token;
    const info = await coreRequest.get(group.base + '/access-info').set('Authorization', appToken);
    assert.deepStrictEqual([info.body.type, info.body.delegation?.isDelegatedAccess, info.body.delegation?.grantedVia], ['app', true, 'app']);
    for (const [verb, path, body] of [['get', '/oauth-apps', {}], ['get', '/oauth-publisher', {}], ['post', '/oauth-apps', REG]]) {
      const r = await coreRequest[verb](group.base + path).set('Authorization', appToken).send(body);
      assert.deepStrictEqual([r.status, r.body.error?.id], [403, 'forbidden'], verb + ' ' + path + ' ' + JSON.stringify(r.body));
    }
  });

  it('[ODLG6] the delegate accepts a member to the app\'s team, the member is refused the developer API, the delegate ends the membership with `consent/revoke-cmc`', async () => {
    const { pat } = await handshake();
    const { appStream } = await submitted();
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
    // Accepted with the delegate token.
    const acc = await coreRequest.post(group.base + '/events').set('Authorization', pat).send({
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
    assert.strictEqual(membership.clientData.cmc.membership.approvedBy.delegate.username, dlg.username);
    // The delegate lists the team as a portal does: the membership is there, its token is not shown to a delegate.
    const seen = await coreRequest.get(group.base + '/accesses').set('Authorization', pat);
    const listed = (seen.body.accesses || []).find((a) => a.id === membership.id);
    assert.ok(listed != null && listed.clientData?.cmc?.role === 'member', JSON.stringify(seen.body));
    assert.strictEqual(listed.clientData.cmc.scopeStreamId, membership.clientData.cmc.scopeStreamId);
    assert.strictEqual(JSON.stringify(seen.body).includes(membershipToken), false);
    const refused = await coreRequest.get(group.base + '/oauth-apps').set('Authorization', membershipToken);
    assert.deepStrictEqual([refused.status, refused.body.error?.id], [403, 'forbidden'], JSON.stringify(refused.body));
    // Ended by the delegate, as a portal does it.
    const rev = await coreRequest.post(group.base + '/events').set('Authorization', pat).send({
      streamIds: [membership.clientData.cmc.scopeStreamId], type: 'consent/revoke-cmc', content: { accessId: membership.id },
    });
    assert.strictEqual(rev.status, 201, JSON.stringify(rev.body));
    await pollUntil('membership access deleted', async () => {
      const r = await coreRequest.get(group.base + '/accesses').set('Authorization', group.token);
      return !(r.body?.accesses || []).some((a) => a.id === membership.id);
    });
    const read = await coreRequest.get(group.base + '/events').set('Authorization', membershipToken).query({ streams: [appStream] });
    assert.ok(read.status === 401 || read.status === 403, read.status + ' ' + JSON.stringify(read.body));
  });

  it('[ODLG7] the group account detaches the delegate: its token is refused, no new one is issued, the applications stay the group account\'s', async () => {
    const { pat } = await handshake();
    const { cid } = await submitted();
    const det = await coreRequest.delete(group.base + '/delegations/delegates/' + dlg.username).set('Authorization', group.token);
    assert.strictEqual(det.status, 200, JSON.stringify(det.body));
    const dead = await coreRequest.get(group.base + '/oauth-apps').set('Authorization', pat);
    assert.ok([401, 403].includes(dead.status), dead.status + ' ' + JSON.stringify(dead.body));
    assert.strictEqual(dead.body.error.id, 'invalid-access-token');
    // Same core: the delegate's mirror is dropped by the detach, so the
    // relationship is unknown (404). When the mirror outlived the detach
    // (another core not told), the answer is 410 `delegation-not-active`.
    const tok = await coreRequest.post(dlg.base + '/delegations/controlled/' + group.username + '/token').set('Authorization', dlg.token).send({});
    assert.deepStrictEqual([tok.status, tok.body.error?.id], [404, 'delegation-not-found'], JSON.stringify(tok.body));
    const list = await coreRequest.get(group.base + '/oauth-apps').set('Authorization', group.token);
    assert.ok(list.body.apps.some((a) => a.clientId === cid), JSON.stringify(list.body));
  });
});
