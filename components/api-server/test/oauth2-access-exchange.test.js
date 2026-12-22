/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [OAXE] token exchange of a shared access end to end: a registry client
 * registered with `canExchangeAccess` presents the token of a shared access
 * it holds, the name the access is used at, one of its audiences and a scope,
 * and gets a read-only session of the account issued for that resource,
 * bound to the access: it follows the access's deletion, expiry and owner
 * updates, and a resource server exchanges it as any session issued for it.
 */

/* global initTests, initCore, coreRequest, getNewFixture, cuid */

import assert from 'node:assert/strict';
import * as oauth2 from 'oauth2';
import * as storage from 'oauth2/src/storage.ts';
import { mintSecret } from 'oauth2/src/clientSecret.ts';
import { ApiEndpoint } from 'utils';
import * as storages from 'storages';
import { injectTestConfigSnapshot, withInjectedConfig } from 'test-helpers';
import auditModule from 'audit';
import { purgeClientGrants } from '../src/methods/helpers/oauthGrantPurge.ts';
import { reconcileSessionsOfGrant, effectiveSessionPermissions } from '../src/methods/helpers/oauthSessionReconcile.ts';
import { getStorageLayer } from 'storage';

const REDIRECT_URI = 'https://app.access-exchange.test/redirect';
const CONSENT_URL = 'https://auth.test/oauth2-authorize';
const STATE_KEY = 'test-oauth-state-key-' + 'f6G7h8I9j0'.repeat(2);
const RS_AUD = 'https://rs.access-exchange.test/rs';
const PER_USER_AUD = 'https://{username}.access-exchange.test/api';
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const ACCESS_TYPE = 'urn:pryv:params:oauth:token-type:access';
const OAUTH = { consentUrl: CONSENT_URL, stateKey: STATE_KEY };
const FORBIDDEN = ['webhooks', 'secretSharing', 'accessCreation'];

// Toy grammar: `read/<s>` gives one stream read, `write-only/<s>` create-only.
const LEVELS = { read: 'read', 'write-only': 'create-only' };
// Run (and awaited) by the tokenResponse hook when set: between the
// exchange's read of the access and the session's insert.
let beforeMint = null;
const toyExtension = {
  apiVersion: 1,
  name: 'toy-access-exchange',
  scopeGrammar: {
    parse (scopeString) {
      const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
      const permissions = [];
      for (const t of tokens) {
        const slash = t.indexOf('/');
        const level = LEVELS[t.slice(0, slash)];
        if (slash <= 0 || level == null) return { ok: false, description: 'unknown token ' + t };
        permissions.push({ streamId: t.slice(slash + 1), level });
      }
      return { ok: true, tokens, offer: { permissions } };
    },
    echo ({ permissions, requestedTokens }) {
      return requestedTokens.filter((t) => permissions.some((p) => 'read/' + p.streamId === t && p.level === 'read'));
    },
  },
  async tokenResponse (ctx) {
    if (beforeMint != null) await beforeMint();
    return { hook_grant_type: ctx.grantType, hook_audience: ctx.audience ?? null, hook_aliased: ctx.aliased === true };
  },
};

const STREAMS = ['a', 'b', 'c', 'd'];
const CHILDREN = { a1: 'a', a2: 'a' };
// The read tokens (their sets fill an access's sessions in [OAXE14]), and a
// write-only one (on its own stream: one entry per stream in the registered scope).
const READ_SCOPE = ['read/a', 'read/b', 'read/c', 'read/a1', 'read/a2'];
const SCOPE = [...READ_SCOPE, 'write-only/d'];

describe('[OAXE] OAuth token exchange of a shared access, end to end', function () {
  this.timeout(120000);

  let fixtures, restoreConfig, platformDB, secret, axId, pairId, perUserId, longId, rsId, rsUserId, introId;
  const clientIds = [];

  async function register (prefix, extra) {
    const clientId = prefix + '.' + cuid().slice(-10);
    await oauth2.persistClient(platformDB, rowOf(clientId, extra));
    clientIds.push(clientId);
    return clientId;
  }

  function rowOf (clientId, extra) {
    return {
      clientId,
      kind: 'registry',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code'],
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: secret.hash,
      allowedAudiences: [RS_AUD],
      subjectType: 'public',
      scope: SCOPE,
      ...extra,
    };
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    restoreConfig = injectTestConfigSnapshot({ oauth: OAUTH });
    oauth2.extension.setExtension(toyExtension);
    platformDB = storages.platformDB;
    secret = await mintSecret();
    axId = await register('Ax', { canExchangeAccess: true });
    pairId = await register('AxPair', { canExchangeAccess: true, subjectType: 'pairwise' });
    perUserId = await register('AxUser', { canExchangeAccess: true, allowedAudiences: [PER_USER_AUD] });
    longId = await register('AxLong', { canExchangeAccess: true, accessExchangeTTL: 30 * 24 * 3600 });
    rsId = await register('Rs', { canExchange: true });
    rsUserId = await register('RsUser', { canExchange: true, allowedAudiences: [PER_USER_AUD] });
    introId = await register('Intro', { canIntrospect: true });
  });

  after(async function () {
    oauth2.extension._resetForTests();
    if (restoreConfig != null) restoreConfig();
    for (const id of clientIds) {
      try { await storage.deleteClient(platformDB, id); } catch (_) { /* best-effort */ }
    }
    if (fixtures != null) await fixtures.clean();
  });

  async function newUser () {
    const username = cuid();
    const token = cuid();
    const fu = await fixtures.user(username);
    await fu.access({ token, type: 'personal' });
    await fu.session(token);
    for (const id of STREAMS) {
      const s = await coreRequest.post('/' + username + '/streams').set('Authorization', token).send({ id, name: id });
      assert.equal(s.status, 201, JSON.stringify(s.body));
    }
    for (const [id, parentId] of Object.entries(CHILDREN)) {
      const s = await coreRequest.post('/' + username + '/streams').set('Authorization', token).send({ id, name: id, parentId });
      assert.equal(s.status, 201, JSON.stringify(s.body));
    }
    return { username, token, userId: fu.attrs.id, fu };
  }

  /** A shared access the owner creates (its row as created, token included). */
  async function share (who, permissions, extra = {}) {
    const res = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', who.token)
      .send({ type: 'shared', name: 'share-' + cuid(), permissions, ...extra });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.access;
  }

  function exchange (token, account, { scope = 'read/a read/b', resource = RS_AUD, client = axId } = {}) {
    return coreRequest.post('/oauth2/token').type('form')
      .set('Authorization', 'Basic ' + Buffer.from(client + ':' + secret.plaintext).toString('base64'))
      .send({ grant_type: TOKEN_EXCHANGE, subject_token: token, subject_token_type: ACCESS_TYPE, subject_account: account, resource, scope });
  }

  async function exchanged (token, account, opts) {
    const res = await exchange(token, account, opts);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  /** Today's exchange: a resource server exchanges a session issued for it. */
  function rsExchange (subjectToken, client = rsId) {
    return coreRequest.post('/oauth2/token').type('form')
      .set('Authorization', 'Basic ' + Buffer.from(client + ':' + secret.plaintext).toString('base64'))
      .send({ grant_type: TOKEN_EXCHANGE, subject_token: subjectToken, subject_token_type: ACCESS_TOKEN_TYPE });
  }

  function introspect (token) {
    return coreRequest.post('/oauth2/introspect').type('form')
      .set('Authorization', 'Basic ' + Buffer.from(introId + ':' + secret.plaintext).toString('base64'))
      .send({ token });
  }

  async function accesses (who, query = {}) {
    const res = await coreRequest.get('/' + who.username + '/accesses').query(query).set('Authorization', who.token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.accesses;
  }

  async function rowByToken (who, token, query = {}) {
    return (await accesses(who, query)).find((a) => a.token === token) ?? null;
  }

  function readStream (who, token, streamId, name = who.username) {
    return coreRequest.get('/' + name + '/events').query({ streams: JSON.stringify([streamId]) }).set('Authorization', token);
  }

  function streamsOf (row) {
    return row.permissions.filter((p) => typeof p.streamId === 'string').map((p) => p.streamId + ':' + p.level).sort();
  }

  async function auditRows (body) {
    const original = auditModule.eventForUser;
    const rows = [];
    auditModule.eventForUser = async function (userId, row, event) {
      if (String(event).startsWith('oauth.')) rows.push({ event, record: row.content.record });
      return await original.apply(this, arguments);
    };
    try {
      await body();
    } finally {
      auditModule.eventForUser = original;
    }
    return rows;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  it('[OAXE1] a shared access exchanged: 200, the scope echo, the hook extra, api_base, no refresh token nor id_token; the session is read-only, bound to the access, issued for the resource', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'contribute' }]);
    const x = await exchanged(s.token, who.username);
    assert.equal(x.issued_token_type, ACCESS_TOKEN_TYPE);
    assert.equal(x.token_type, 'Bearer');
    assert.deepEqual(x.scope.split(' ').sort(), ['read/a', 'read/b']);
    assert.ok(Number.isInteger(x.expires_in) && x.expires_in > 0 && x.expires_in <= 3600, String(x.expires_in));
    assert.equal(x.api_base, ApiEndpoint.build(who.username, undefined));
    assert.ok(!x.api_base.includes(x.access_token) && !x.api_base.includes(s.token));
    assert.equal(x.hook_grant_type, 'access-exchange');
    assert.equal(x.hook_audience, RS_AUD);
    assert.equal(x.refresh_token, undefined);
    assert.equal(x.id_token, undefined);
    assert.equal(x.apiEndpoint, undefined);
    const row = await rowByToken(who, x.access_token);
    assert.equal(row.type, 'app');
    assert.equal(row.name, 'oauth:' + axId);
    assert.equal(row.clientData.oauth.accessExchange, true);
    assert.equal(row.clientData.oauth.dataGrantId, s.id.split(':')[0]);
    assert.equal(row.clientData.oauth.audience, RS_AUD);
    assert.deepEqual(streamsOf(row), ['a:read', 'b:read']);
    for (const f of FORBIDDEN) assert.ok(row.permissions.some((p) => p.feature === f && p.setting === 'forbidden'), f);
    assert.ok(row.permissions.some((p) => p.feature === 'selfRevoke' && p.setting === 'allowed'));
    // The access is left as it was.
    assert.deepEqual(streamsOf(await rowByToken(who, s.token)), ['a:read', 'b:contribute']);
  });

  it('[OAXE2] the resource server introspects the session (active, aud, sub) and exchanges it with today\'s exchange; the derived session reads', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    const info = await introspect(x.access_token);
    assert.equal(info.status, 200, JSON.stringify(info.body));
    assert.equal(info.body.active, true);
    assert.equal(info.body.aud, RS_AUD);
    assert.equal(info.body.sub, who.userId);
    assert.equal(info.body.client_id, axId);
    assert.equal(info.body.scope, 'read/a');
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal((await readStream(who, d.body.access_token, 'a')).status, 200);
    assert.equal((await readStream(who, d.body.access_token, 'b')).status, 403);
  });

  it('[OAXE3] a scope wider than the access is narrowed to it; a disjoint one is invalid_scope', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a read/b' });
    assert.equal(x.scope, 'read/a');
    assert.deepEqual(streamsOf(await rowByToken(who, x.access_token)), ['a:read']);
    const disjoint = await exchange(s.token, who.username, { scope: 'read/b read/c' });
    assert.deepEqual([disjoint.status, disjoint.body.error], [400, 'invalid_scope']);
  });

  it('[OAXE4] contribute on the access mints read; create-only mints nothing', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'contribute' }, { streamId: 'b', level: 'manage' }]);
    const x = await exchanged(s.token, who.username);
    assert.deepEqual(streamsOf(await rowByToken(who, x.access_token)), ['a:read', 'b:read']);
    const c = await share(who, [{ streamId: 'a', level: 'create-only' }]);
    const refused = await exchange(c.token, who.username, { scope: 'read/a' });
    assert.deepEqual([refused.status, refused.body.error], [400, 'invalid_scope']);
    // Nor through a parent the access holds: the create-only child stays out of reach.
    const mixed = await share(who, [{ streamId: 'a', level: 'read' }, { streamId: 'a1', level: 'create-only' }]);
    const m = await exchanged(mixed.token, who.username, { scope: 'read/a1 read/a' });
    assert.equal(m.scope, 'read/a');
    const row = await rowByToken(who, m.access_token);
    assert.ok(!row.permissions.some((p) => p.streamId === 'a1' && p.level !== 'none'), JSON.stringify(row.permissions));
  });

  it('[OAXE5] a requested child under a held parent is kept; a mask of the access below it is kept', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }, { streamId: 'a2', level: 'none' }]);
    const child = await exchanged(s.token, who.username, { scope: 'read/a1' });
    assert.equal(child.scope, 'read/a1');
    assert.deepEqual(streamsOf(await rowByToken(who, child.access_token)), ['a1:read']);
    const parent = await exchanged(s.token, who.username, { scope: 'read/a' });
    assert.deepEqual(streamsOf(await rowByToken(who, parent.access_token)), ['a2:none', 'a:read']);
  });

  it('[OAXE6] an access holding every stream: the requested streams only, at read', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: '*', level: 'contribute' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a read/c' });
    assert.deepEqual(x.scope.split(' ').sort(), ['read/a', 'read/c']);
    assert.deepEqual(streamsOf(await rowByToken(who, x.access_token)), ['a:read', 'c:read']);
  });

  it('[OAXE7] refused subjects: personal, app, created by an OAuth session, carrying a plugin marker, expired, deleted', async () => {
    const who = await newUser();
    const read = [{ streamId: 'a', level: 'read' }];
    const notExchangeable = { error: 'invalid_grant', error_description: 'this access cannot be exchanged' };
    const inactive = { error: 'invalid_grant', error_description: 'subject token is not active' };
    const app = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', who.token)
      .send({ type: 'app', name: 'an-app', permissions: read });
    assert.equal(app.status, 201, JSON.stringify(app.body));
    const cases = [[who.token, notExchangeable], [app.body.access.token, notExchangeable]];
    for (const clientData of [{ oauth: { dataGrantId: 'grant-x' } }, { cmc: { role: 'member' } }, { delegation: { kind: 'delegate' } }, { managedStorage: { id: 'x' } },
      { dpop: { jkt: 'jkt-x' } }]) {
      const token = cuid();
      await who.fu.access({ token, type: 'shared', name: 'marked-' + cuid(), permissions: read, clientData });
      cases.push([token, notExchangeable]);
    }
    const expiredToken = cuid();
    await who.fu.access({ token: expiredToken, type: 'shared', name: 'expired-' + cuid(), permissions: read, expires: Date.now() / 1000 - 60 });
    cases.push([expiredToken, inactive]);
    const deleted = await share(who, read);
    const del = await coreRequest.delete('/' + who.username + '/accesses/' + deleted.id).set('Authorization', who.token);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    cases.push([deleted.token, inactive]);
    for (const [token, answer] of cases) {
      const res = await exchange(token, who.username, { scope: 'read/a' });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.deepEqual(res.body, answer);
    }
    assert.equal((await accesses(who)).filter((a) => a.name === 'oauth:' + axId).length, 0);
  });

  it('[OAXE8] a wrong subject_account (another account, the username for an aliased access): the same answer as an unknown token', async () => {
    const who = await newUser();
    const other = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const aliased = await share(who, [{ streamId: 'a', level: 'read' }], { randomAlias: true });
    const inactive = { error: 'invalid_grant', error_description: 'subject token is not active' };
    for (const [token, account] of [[s.token, other.username], [aliased.token, who.username], [s.token, aliased.alias], ['unknown-' + cuid(), who.username], [s.token, 'nobody' + cuid()]]) {
      const res = await exchange(token, account, { scope: 'read/a' });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.deepEqual(res.body, inactive);
    }
  });

  it('[OAXE9] an aliased access: sub and api_base are the alias; a pairwise caller needs an aliased access', async () => {
    const who = await newUser();
    const aliased = await share(who, [{ streamId: 'a', level: 'read' }], { randomAlias: true });
    assert.match(aliased.alias, /^r-/);
    const x = await exchanged(aliased.token, aliased.alias, { scope: 'read/a' });
    assert.equal(x.api_base, ApiEndpoint.build(aliased.alias, undefined));
    assert.equal(x.hook_aliased, true);
    const info = await introspect(x.access_token);
    assert.equal(info.body.sub, aliased.alias);
    assert.ok(!JSON.stringify(info.body).includes(who.username), 'no answer names the username');
    assert.equal((await rowByToken(who, x.access_token)).alias, aliased.alias);
    // The resource server's derived session is used at the alias.
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal((await readStream(who, d.body.access_token, 'a', aliased.alias)).status, 200);
    // Pairwise: a plain access is refused, an aliased one is exchanged.
    const plain = await share(who, [{ streamId: 'a', level: 'read' }]);
    const refused = await exchange(plain.token, who.username, { scope: 'read/a', client: pairId });
    assert.deepEqual(refused.body, { error: 'invalid_grant', error_description: 'this access cannot be exchanged' });
    assert.equal((await exchange(aliased.token, aliased.alias, { scope: 'read/a', client: pairId })).status, 200);
  });

  it('[OAXE10] a per-user resource naming another account is refused; naming the account is accepted', async () => {
    const who = await newUser();
    const other = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const at = (name) => 'https://' + name + '.access-exchange.test/api';
    const refused = await exchange(s.token, who.username, { scope: 'read/a', client: perUserId, resource: at(other.username) });
    assert.deepEqual(refused.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
    const x = await exchanged(s.token, who.username, { scope: 'read/a', client: perUserId, resource: at(who.username) });
    assert.equal((await introspect(x.access_token)).body.aud, at(who.username));
  });

  it('[OAXE11] deleting the access: the session and its derived session introspect inactive at once', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const del = await coreRequest.delete('/' + who.username + '/accesses/' + s.id).set('Authorization', who.token);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.deepEqual((await introspect(x.access_token)).body, { active: false });
    assert.deepEqual((await introspect(d.body.access_token)).body, { active: false });
    assert.equal((await readStream(who, d.body.access_token, 'a')).status, 403);
    assert.equal(await rowByToken(who, x.access_token), null);
    // The managing app deleted: its shared access goes, and the sessions with it.
    const appToken = cuid();
    await who.fu.access({ token: appToken, type: 'app', name: 'manager-' + cuid(), permissions: [{ streamId: '*', level: 'manage' }] });
    const managed = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', appToken)
      .send({ type: 'shared', name: 'managed-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }] });
    assert.equal(managed.status, 201, JSON.stringify(managed.body));
    const y = await exchanged(managed.body.access.token, who.username, { scope: 'read/a' });
    const appRow = await rowByToken(who, appToken);
    const delApp = await coreRequest.delete('/' + who.username + '/accesses/' + appRow.id).set('Authorization', who.token);
    assert.equal(delApp.status, 200, JSON.stringify(delApp.body));
    assert.deepEqual((await introspect(y.access_token)).body, { active: false });
    assert.equal(await rowByToken(who, y.access_token), null);
  });

  it('[OAXE12] the access expired: the session and its derived session are inactive, the exchange is refused', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }], { expireAfter: 4 });
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    assert.ok(x.expires_in <= 4, String(x.expires_in));
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    await sleep(4500);
    assert.deepEqual((await introspect(x.access_token)).body, { active: false });
    assert.deepEqual((await introspect(d.body.access_token)).body, { active: false });
    const refused = await exchange(s.token, who.username, { scope: 'read/a' });
    assert.deepEqual(refused.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
  });

  it('[OAXE13] lifetime: the lower of the access\'s expiry and the caller\'s; above the platform access-token cap when the row says so; under the minimum refused', async () => {
    const who = await newUser();
    const open = await share(who, [{ streamId: 'a', level: 'read' }]);
    // Without accessExchangeTTL: the caller's access-token lifetime (the platform's cap).
    const byDefault = await exchanged(open.token, who.username, { scope: 'read/a' });
    assert.ok(byDefault.expires_in <= 3600, String(byDefault.expires_in));
    const long = await exchanged(open.token, who.username, { scope: 'read/a', client: longId });
    assert.ok(long.expires_in > 29 * 24 * 3600 && long.expires_in <= 30 * 24 * 3600, String(long.expires_in));
    assert.ok(long.expires_in > byDefault.expires_in);
    const capped = await share(who, [{ streamId: 'a', level: 'read' }], { expireAfter: 7200 });
    const c = await exchanged(capped.token, who.username, { scope: 'read/a', client: longId });
    assert.ok(c.expires_in <= 7200 && c.expires_in > 7100, String(c.expires_in));
    const ending = await share(who, [{ streamId: 'a', level: 'read' }], { expireAfter: 1 });
    const refused = await exchange(ending.token, who.username, { scope: 'read/a' });
    assert.deepEqual(refused.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
  });

  it('[OAXE14] the same scope again: the same token, audited as reused; another scope: another session; the seventeenth: refused', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }, { streamId: 'c', level: 'read' }]);
    let first, again;
    const rows = await auditRows(async () => {
      first = await exchanged(s.token, who.username, { scope: 'read/a read/b' });
      again = await exchanged(s.token, who.username, { scope: 'read/b read/a' });
    });
    assert.equal(again.access_token, first.access_token);
    assert.deepEqual(rows.filter((r) => r.event === 'oauth.token.access_exchanged').map((r) => r.record.reused), [false, true]);
    // Every other non-empty set of the five tokens is another session.
    const sets = [];
    for (let mask = 1; mask < (1 << READ_SCOPE.length); mask++) sets.push(READ_SCOPE.filter((_, i) => (mask & (1 << i)) !== 0));
    const others = sets.filter((set) => set.join(' ') !== 'read/a read/b');
    const tokens = new Set([first.access_token]);
    for (const set of others.slice(0, 15)) tokens.add((await exchanged(s.token, who.username, { scope: set.join(' ') })).access_token);
    assert.equal(tokens.size, 16);
    const seventeenth = await exchange(s.token, who.username, { scope: others[15].join(' ') });
    assert.deepEqual(seventeenth.body, { error: 'invalid_request', error_description: 'too many sessions for this access' });
    // A repeat of a live one still answers.
    assert.equal((await exchanged(s.token, who.username, { scope: 'read/a read/b' })).access_token, first.access_token);
  });

  it('[OAXE15] two concurrent first exchanges: one session', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const [r1, r2] = await Promise.all([exchange(s.token, who.username, { scope: 'read/a' }), exchange(s.token, who.username, { scope: 'read/a' })]);
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r1.body.access_token, r2.body.access_token);
    assert.equal((await accesses(who)).filter((a) => a.name === 'oauth:' + axId).length, 1);
  });

  it('[OAXE16] the caller revoked then registered again: the earlier session is not answered again and is inactive at introspection', async () => {
    const epochId = await register('AxEpoch', { canExchangeAccess: true });
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a', client: epochId });
    // A revoke of the caller's id (its row registered again keeps the tombstone).
    await platformDB.setPlatformKv('oauth-client-revoked/' + epochId, JSON.stringify({ revokedAt: Date.now() }));
    // The next exchange follows within the epoch's clock margin: tested without it.
    storage._setRevokeClockMarginForTests(0);
    try {
      await withInjectedConfig({ oauth: { ...OAUTH, clientRevokeCheckSeconds: 1 } }, async () => {
        const y = await exchanged(s.token, who.username, { scope: 'read/a', client: epochId });
        assert.notEqual(y.access_token, x.access_token);
        assert.deepEqual((await introspect(x.access_token)).body, { active: false });
        assert.equal((await introspect(y.access_token)).body.active, true);
        assert.equal((await accesses(who, { includeExpired: true })).filter((a) => a.name === 'oauth:' + epochId).length, 1);
      });
    } finally {
      storage._setRevokeClockMarginForTests(null);
    }
  });

  it('[OAXE17] the owner narrows the access, or shortens its expiry: the session is deleted; a new exchange follows the access', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }]);
    const x = await exchanged(s.token, who.username);
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const narrowed = await coreRequest.put('/' + who.username + '/accesses/' + s.id).set('Authorization', who.token)
      .send({ permissions: [{ streamId: 'a', level: 'read' }] });
    assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
    assert.equal(await rowByToken(who, x.access_token, { includeExpired: true }), null);
    assert.deepEqual((await introspect(x.access_token)).body, { active: false });
    assert.deepEqual((await introspect(d.body.access_token)).body, { active: false });
    const y = await exchanged(s.token, who.username);
    assert.equal(y.scope, 'read/a');
    // An expiry-only update ends it too.
    const shortened = await coreRequest.put('/' + who.username + '/accesses/' + narrowed.body.access.id).set('Authorization', who.token)
      .send({ expireAfter: 3600 });
    assert.equal(shortened.status, 200, JSON.stringify(shortened.body));
    assert.deepEqual((await introspect(y.access_token)).body, { active: false });
    const z = await exchanged(s.token, who.username);
    assert.ok(z.expires_in <= 3600, String(z.expires_in));
    // Another change (its name) leaves it alone.
    const renamed = await coreRequest.put('/' + who.username + '/accesses/' + shortened.body.access.id).set('Authorization', who.token)
      .send({ name: 'renamed-' + cuid() });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal((await introspect(z.access_token)).body.active, true);
  });

  it('[OAXE18] the minted token is refused at the data API while audience-bound sessions are on', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    const refused = await readStream(who, x.access_token, 'a');
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.id, 'invalid-access-token');
  });

  it('[OAXE19] the session cannot create an access, a webhook or a shared secret, nor write', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'manage' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    await withInjectedConfig({ oauth: { ...OAUTH, audienceBoundSessions: false } }, async () => {
      assert.equal((await readStream(who, x.access_token, 'a')).status, 200);
      const access = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', x.access_token)
        .send({ type: 'shared', name: 'child-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }] });
      assert.equal(access.status, 403, JSON.stringify(access.body));
      const webhook = await coreRequest.post('/' + who.username + '/webhooks').set('Authorization', x.access_token)
        .send({ url: 'https://hooks.access-exchange.test/notify' });
      assert.equal(webhook.status, 403, JSON.stringify(webhook.body));
      const write = await coreRequest.post('/' + who.username + '/events').set('Authorization', x.access_token)
        .send({ streamIds: ['a'], type: 'note/txt', content: 'no' });
      assert.equal(write.status, 403, JSON.stringify(write.body));
    });
    const row = await rowByToken(who, x.access_token);
    for (const f of FORBIDDEN) assert.ok(row.permissions.some((p) => p.feature === f && p.setting === 'forbidden'), f);
  });

  it('[OAXE20] a suspended account: invalid_grant', async () => {
    const { createAutoDeletionState } = await import('business/src/autoDeletion/state.ts');
    const cache = (await import('cache')).default;
    const state = createAutoDeletionState(storages.userAccountStorage);
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const now = Math.floor(Date.now() / 1000);
    await withInjectedConfig({ account: { autoDeletion: { suspension: { graceDays: 30 } } } }, async () => {
      await state.saveBookkeeping(who.userId, null, {
        appliedPolicy: { source: 'user', mode: 'inactivity', inactivityDays: 100 },
        policyAppliedAt: now - 200 * 86400,
        lastActivity: { personal: null, app: null, delegate: null, max: null, by: null },
        deadline: now,
        deleteAt: now,
        reminders: { deadlineDay: null, sent: [] },
        suspended: { at: now, eraseAt: now + 30 * 86400, notifiedAt: now }
      });
      cache.unsetUserData(who.userId);
      try {
        const refused = await exchange(s.token, who.username, { scope: 'read/a' });
        assert.deepEqual(refused.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
      } finally {
        await state.saveBookkeeping(who.userId, await state.getBookkeeping(who.userId), null);
        cache.unsetUserData(who.userId);
      }
    });
    assert.equal((await exchange(s.token, who.username, { scope: 'read/a' })).status, 200);
  });

  it('[OAXE21] audit rows are written, with no token and no account name in them; a purge of the caller ends its sessions and leaves the access', async () => {
    const purgeId = await register('AxPurge', { canExchangeAccess: true });
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    let x;
    const rows = await auditRows(async () => {
      x = await exchanged(s.token, who.username, { scope: 'read/a', client: purgeId });
      await exchange(s.token, who.username, { scope: 'read/c', client: purgeId });
    });
    const granted = rows.filter((r) => r.event === 'oauth.token.access_exchanged');
    assert.equal(granted.length, 1);
    assert.equal(granted[0].record.clientId, purgeId);
    assert.equal(granted[0].record.userId, who.userId);
    assert.equal(granted[0].record.subjectAccessId, s.id.split(':')[0]);
    assert.equal(granted[0].record.audience, RS_AUD);
    assert.equal(granted[0].record.reused, false);
    // The test fixtures give an account its username as internal id: the
    // account name is looked for outside `userId`, which the row carries by design.
    const text = JSON.stringify(rows.map((r) => ({ ...r, record: { ...r.record, userId: undefined } })));
    for (const [what, value] of [['subject token', s.token], ['session token', x.access_token], ['account name', who.username]]) {
      assert.ok(!text.includes(value), 'no ' + what + ' in the audit rows: ' + text);
    }
    // The operator purge: the session goes, the shared access stays.
    await purgeClientGrants(purgeId);
    assert.equal(await rowByToken(who, x.access_token, { includeExpired: true }), null);
    assert.notEqual(await rowByToken(who, s.token), null);
  });

  it('[OAXE22] a per-user resource for an aliased access names its alias only, for both alias shapes; the resource server exchanges the session; the audit row holds the template, not the name', async () => {
    const who = await newUser();
    const at = (name) => 'https://' + name + '.access-exchange.test/api';
    const read = [{ streamId: 'a', level: 'read' }];
    const minted = await share(who, read, { randomAlias: true });
    const address = await coreRequest.post('/' + who.username + '/account/address-aliases').set('Authorization', who.token).send({});
    assert.equal(address.status, 201, JSON.stringify(address.body));
    const addressAlias = address.body.addressAlias.alias;
    const adoptedToken = cuid();
    await who.fu.access({ token: adoptedToken, type: 'shared', name: 'adopted-' + cuid(), permissions: read, alias: addressAlias });
    for (const [token, alias] of [[minted.token, minted.alias], [adoptedToken, addressAlias]]) {
      // The username as label: the same answer as a label of another account.
      const refused = await exchange(token, alias, { scope: 'read/a', client: perUserId, resource: at(who.username) });
      assert.deepEqual(refused.body, { error: 'invalid_grant', error_description: 'subject token is not active' }, alias);
      let x;
      const rows = await auditRows(async () => { x = await exchanged(token, alias, { scope: 'read/a', client: perUserId, resource: at(alias) }); });
      assert.equal(x.api_base, ApiEndpoint.build(alias, undefined));
      assert.equal((await introspect(x.access_token)).body.aud, at(alias));
      const record = rows.find((r) => r.event === 'oauth.token.access_exchanged').record;
      assert.equal(record.audience, PER_USER_AUD);
      assert.ok(!JSON.stringify(record).includes(alias), 'no account name in the audit row');
      const d = await rsExchange(x.access_token, rsUserId);
      assert.equal(d.status, 200, alias + ': ' + JSON.stringify(d.body));
      assert.equal((await readStream(who, d.body.access_token, 'a', alias)).status, 200);
    }
  });

  it('[OAXE23] the access changed between the exchange\'s read and the insert: invalid_grant, no session left; the next exchange follows the access', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }]);
    beforeMint = async () => {
      beforeMint = null;
      const narrowed = await coreRequest.put('/' + who.username + '/accesses/' + s.id).set('Authorization', who.token)
        .send({ permissions: [{ streamId: 'a', level: 'read' }] });
      assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
    };
    try {
      const raced = await exchange(s.token, who.username);
      assert.deepEqual(raced.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
    } finally {
      beforeMint = null;
    }
    assert.equal((await accesses(who, { includeExpired: true })).filter((a) => a.name === 'oauth:' + axId).length, 0);
    const y = await exchanged(s.token, who.username);
    assert.equal(y.scope, 'read/a');
    assert.deepEqual(streamsOf(await rowByToken(who, y.access_token)), ['a:read']);
  });

  it('[OAXE24] the caller\'s role withdrawn: its sessions introspect inactive and are refused as a subject of the exchange; given back, they work again', async () => {
    const roleId = await register('AxRole', { canExchangeAccess: true });
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a', client: roleId });
    const row = await storage.getClient(platformDB, roleId);
    await storage.setClient(platformDB, { ...row, canExchangeAccess: undefined, updatedAt: Date.now() });
    try {
      assert.deepEqual((await introspect(x.access_token)).body, { active: false });
      const refused = await rsExchange(x.access_token);
      assert.deepEqual(refused.body, { error: 'invalid_grant', error_description: 'the subject token\'s client is not available' });
      const noRole = await exchange(s.token, who.username, { scope: 'read/a', client: roleId });
      assert.equal(noRole.body.error, 'unauthorized_client');
    } finally {
      await storage.setClient(platformDB, { ...row, updatedAt: Date.now() });
    }
    assert.equal((await introspect(x.access_token)).body.active, true);
    assert.equal((await rsExchange(x.access_token)).status, 200);
  });

  it('[OAXE25] a write-only scope token mints no reach on its stream', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }, { streamId: 'd', level: 'contribute' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a write-only/d' });
    assert.equal(x.scope, 'read/a');
    const row = await rowByToken(who, x.access_token);
    assert.ok(!row.permissions.some((p) => p.streamId === 'd' && p.level !== 'none'), JSON.stringify(row.permissions));
    const only = await exchange(s.token, who.username, { scope: 'write-only/d' });
    assert.deepEqual([only.status, only.body.error], [400, 'invalid_scope']);
  });

  it('[OAXE26] the access\'s reach moved (a stream moved, no update of the access): the session ends; the same scope again answers a session cut on the tree as it now stands', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }, { streamId: 'a2', level: 'none' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    assert.deepEqual(streamsOf(await rowByToken(who, x.access_token)), ['a2:none', 'a:read']);
    const moved = await coreRequest.put('/' + who.username + '/streams/a2').set('Authorization', who.token).send({ parentId: 'b' });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(await rowByToken(who, x.access_token), null, 'the session ended with the move');
    const again = await exchanged(s.token, who.username, { scope: 'read/a' });
    assert.notEqual(again.access_token, x.access_token);
    const row = await rowByToken(who, again.access_token);
    assert.deepEqual(streamsOf(row), ['a:read']);
    const chain = row.clientData.oauth.chain.filter((p) => typeof p.streamId === 'string').map((p) => p.streamId + ':' + p.level).sort();
    assert.deepEqual(chain, ['a:read']);
  });

  const move = (who, streamId, parentId) => coreRequest.put('/' + who.username + '/streams/' + streamId).set('Authorization', who.token).send({ parentId });

  it('[AXM1] a session cut on a stream below the access\'s own: the owner moves that stream out of the access, the session is refused at once and a new exchange for it answers invalid_scope', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a1' });
    // The session is audience-bound: the data API is read through the resource server's token.
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal((await readStream(who, d.body.access_token, 'a1')).status, 200);
    const moved = await move(who, 'a1', 'b');
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual((await introspect(x.access_token)).body, { active: false });
    assert.notEqual((await readStream(who, d.body.access_token, 'a1')).status, 200, 'the moved stream is no longer read');
    const again = await exchange(s.token, who.username, { scope: 'read/a1' });
    assert.equal(again.status, 400, JSON.stringify(again.body));
    assert.equal(again.body.error, 'invalid_scope');
  });

  it('[AXM2] a move of any other stream of the account ends the session too; the next exchange answers a session with the same reach', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    const moved = await move(who, 'c', 'd');
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual((await introspect(x.access_token)).body, { active: false });
    const again = await exchanged(s.token, who.username, { scope: 'read/a' });
    assert.notEqual(again.access_token, x.access_token);
    assert.equal((await introspect(again.access_token)).body.active, true);
    const d = await rsExchange(again.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal((await readStream(who, d.body.access_token, 'a')).status, 200);
  });

  it('[AXM3] a rename, a clientData update, and an update repeating the current parentId end nothing', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    for (const update of [{ name: 'renamed-' + cuid().slice(-6) }, { clientData: { note: 'x' } }, { parentId: 'a' }]) {
      const res = await coreRequest.put('/' + who.username + '/streams/' + ('parentId' in update ? 'a1' : 'b')).set('Authorization', who.token).send(update);
      assert.equal(res.status, 200, JSON.stringify(update) + ' ' + JSON.stringify(res.body));
      assert.equal((await introspect(x.access_token)).body.active, true, JSON.stringify(update));
    }
    const again = await exchanged(s.token, who.username, { scope: 'read/a' });
    assert.equal(again.access_token, x.access_token, 'the same session');
  });

  it('[AXM4] a resource server\'s copy of the session ends with it on a move', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal((await readStream(who, d.body.access_token, 'a')).status, 200);
    assert.equal((await move(who, 'a2', 'b')).status, 200);
    assert.deepEqual((await introspect(d.body.access_token)).body, { active: false });
    assert.notEqual((await readStream(who, d.body.access_token, 'a')).status, 200);
    assert.equal(await rowByToken(who, d.body.access_token), null);
  });

  it('[AXM5] the move succeeds when a session cannot be deleted; that session is left as it was, the others end', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a' });
    const row = await rowByToken(who, x.access_token);
    const other = await exchanged((await share(who, [{ streamId: 'b', level: 'read' }])).token, who.username, { scope: 'read/b' });
    const accessStorage = (await getStorageLayer()).accesses;
    const findOne = accessStorage.findOne;
    accessStorage.findOne = function (user, query, ...rest) {
      if (query?.id === row.id) return rest[rest.length - 1](new Error('injected read failure'));
      return findOne.call(this, user, query, ...rest);
    };
    try {
      const moved = await move(who, 'a2', 'b');
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
    } finally {
      accessStorage.findOne = findOne;
    }
    assert.ok(await rowByToken(who, x.access_token) != null, 'the session not deleted is still there');
    assert.equal(await rowByToken(who, other.access_token), null, 'the other session ended');
  });

  it('[AXM6] a stream moved while an exchange is between its meet and its insert (the move ends the sessions before this one exists): the new session cut on the earlier tree is deleted, invalid_grant; a move that leaves the cut as it is keeps the session', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    beforeMint = async () => {
      beforeMint = null;
      assert.equal((await move(who, 'a1', 'b')).status, 200);
    };
    try {
      const raced = await exchange(s.token, who.username, { scope: 'read/a1' });
      assert.deepEqual(raced.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
    } finally {
      beforeMint = null;
    }
    assert.equal((await accesses(who, { includeExpired: true })).filter((a) => a.name === 'oauth:' + axId).length, 0, 'no session left');
    const again = await exchange(s.token, who.username, { scope: 'read/a1' });
    assert.equal(again.body.error, 'invalid_scope', JSON.stringify(again.body));
    // A move elsewhere in the account: the cut computed before it holds.
    beforeMint = async () => {
      beforeMint = null;
      assert.equal((await move(who, 'c', 'd')).status, 200);
    };
    let kept;
    try {
      kept = await exchanged(s.token, who.username, { scope: 'read/a' });
    } finally {
      beforeMint = null;
    }
    assert.equal((await introspect(kept.access_token)).body.active, true);
  });

  it('[AXM7] a stream named by a session deleted for good, then created again with the same id under another parent (a move by another name): the session and its copy end at the deletion and never read it; trashing alone ends nothing', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }]);
    const x = await exchanged(s.token, who.username, { scope: 'read/a1' });
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const del = () => coreRequest.delete('/' + who.username + '/streams/a1').query({ mergeEventsWithParent: false }).set('Authorization', who.token);
    const trashed = await del();
    assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
    assert.equal((await introspect(x.access_token)).body.active, true, 'trashed only: the session lives');
    const deleted = await del();
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.deepEqual((await introspect(x.access_token)).body, { active: false });
    assert.deepEqual((await introspect(d.body.access_token)).body, { active: false });
    // The id is free again: created under another parent, with data in it.
    const created = await coreRequest.post('/' + who.username + '/streams').set('Authorization', who.token).send({ id: 'a1', name: 'a1-again', parentId: 'b' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const ev = await coreRequest.post('/' + who.username + '/events').set('Authorization', who.token).send({ streamIds: ['a1'], type: 'note/txt', content: 'outside the access' });
    assert.equal(ev.status, 201, JSON.stringify(ev.body));
    const read = await readStream(who, d.body.access_token, 'a1');
    assert.notEqual(read.status, 200, 'read ' + read.status + ' ' + JSON.stringify(read.body).slice(0, 200));
    const again = await exchange(s.token, who.username, { scope: 'read/a1' });
    assert.equal(again.body.error, 'invalid_scope', JSON.stringify(again.body));
  });

  it('[OAXE27] the managing app: its expiry caps the session, its expiry past refuses, its narrowing deletes the sessions of the shared access it manages', async () => {
    const who = await newUser();
    const read = [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }];
    const now = Date.now() / 1000;
    const appId = cuid();
    await who.fu.access({ id: appId, token: cuid(), type: 'app', name: 'manager-' + cuid(), permissions: [{ streamId: '*', level: 'manage' }], expires: now + 7200 });
    const childToken = cuid();
    await who.fu.access({ token: childToken, type: 'shared', name: 'managed-' + cuid(), permissions: read, createdBy: appId });
    const capped = await exchanged(childToken, who.username, { scope: 'read/a', client: longId });
    assert.ok(capped.expires_in <= 7200 && capped.expires_in > 7000, String(capped.expires_in));
    const pastId = cuid();
    await who.fu.access({ id: pastId, token: cuid(), type: 'app', name: 'past-' + cuid(), permissions: [{ streamId: '*', level: 'manage' }], expires: now - 60 });
    const orphanToken = cuid();
    await who.fu.access({ token: orphanToken, type: 'shared', name: 'orphan-' + cuid(), permissions: read, createdBy: pastId });
    const refused = await exchange(orphanToken, who.username, { scope: 'read/a' });
    assert.deepEqual(refused.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
    // The owner narrows the managing app: the shared access is narrowed with it, its sessions end.
    const appToken = cuid();
    await who.fu.access({ token: appToken, type: 'app', name: 'narrowed-' + cuid(), permissions: [{ streamId: '*', level: 'manage' }] });
    const managed = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', appToken)
      .send({ type: 'shared', name: 'managed-' + cuid(), permissions: read });
    assert.equal(managed.status, 201, JSON.stringify(managed.body));
    const x = await exchanged(managed.body.access.token, who.username);
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const appRow = await rowByToken(who, appToken);
    const narrowed = await coreRequest.put('/' + who.username + '/accesses/' + appRow.id).set('Authorization', who.token)
      .send({ permissions: [{ streamId: 'a', level: 'manage' }] });
    assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
    assert.deepEqual(streamsOf(await rowByToken(who, managed.body.access.token)), ['a:read']);
    assert.equal(await rowByToken(who, x.access_token, { includeExpired: true }), null);
    assert.deepEqual((await introspect(x.access_token)).body, { active: false });
    assert.deepEqual((await introspect(d.body.access_token)).body, { active: false });
  });

  it('[OAXE28] subject_account: a former username is accepted for a plain access; an address alias is refused for a plain and an aliased access', async () => {
    const who = await newUser();
    const read = [{ streamId: 'a', level: 'read' }];
    const plain = await share(who, read);
    const aliased = await share(who, read, { randomAlias: true });
    const address = await coreRequest.post('/' + who.username + '/account/address-aliases').set('Authorization', who.token).send({});
    assert.equal(address.status, 201, JSON.stringify(address.body));
    const inactive = { error: 'invalid_grant', error_description: 'subject token is not active' };
    for (const token of [plain.token, aliased.token]) {
      assert.deepEqual((await exchange(token, address.body.addressAlias.alias, { scope: 'read/a' })).body, inactive);
    }
    const former = who.username;
    const renamed = await coreRequest.post('/' + former + '/account/change-username').set('Authorization', who.token).send({ newUsername: cuid() });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal((await exchange(plain.token, former, { scope: 'read/a' })).status, 200);
    assert.deepEqual((await exchange(aliased.token, former, { scope: 'read/a' })).body, inactive);
  });

  it('[OAXE29] concurrent first exchanges of other scopes at the bound: never more than 16 sessions, the bound still served after', async () => {
    const who = await newUser();
    const s = await share(who, [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }, { streamId: 'c', level: 'read' }]);
    const sets = [];
    for (let mask = 1; mask < (1 << READ_SCOPE.length); mask++) sets.push(READ_SCOPE.filter((_, i) => (mask & (1 << i)) !== 0).join(' '));
    for (const scope of sets.slice(0, 15)) await exchanged(s.token, who.username, { scope });
    const results = await Promise.all(sets.slice(15, 19).map((scope) => exchange(s.token, who.username, { scope })));
    for (const r of results) {
      assert.ok(r.status === 200 || r.body.error_description === 'too many sessions for this access', JSON.stringify(r.body));
    }
    // One slot was free: at most one wins (all may refuse themselves when
    // they counted after each other's insert).
    const won = results.filter((r) => r.status === 200).length;
    assert.ok(won <= 1, 'won: ' + won);
    const sessions = async () => (await accesses(who)).filter((a) => a.name === 'oauth:' + axId).length;
    assert.equal(await sessions(), 15 + won);
    // Sequentially, the free slot (if any) is served and the next refused.
    const next = await exchange(s.token, who.username, { scope: sets[19] });
    if (won === 0) assert.equal(next.status, 200, JSON.stringify(next.body));
    else assert.deepEqual(next.body, { error: 'invalid_request', error_description: 'too many sessions for this access' });
    assert.equal(await sessions(), 16);
  });

  it('[CCU25] accesses.childClip enforce: a shared access holding more than its managing app mints a session limited to the app', async () => {
    const who = await newUser();
    const post = async (streamId) => {
      const res = await coreRequest.post('/' + who.username + '/events').set('Authorization', who.token).send({ streamIds: [streamId], type: 'note/txt', content: streamId });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body.event.id;
    };
    const inA = await post('a');
    const inA2 = await post('a2');
    const appId = cuid();
    await who.fu.access({ id: appId, token: cuid(), type: 'app', name: 'manager-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }, { streamId: 'a2', level: 'none' }] });
    // Created before carve-outs were carried, and holding b its app no longer holds.
    const childToken = cuid();
    await who.fu.access({ token: childToken, type: 'shared', name: 'legacy-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }], createdBy: appId, modifiedBy: appId });
    const off = await exchanged(childToken, who.username, { scope: 'read/a read/b' });
    assert.deepEqual(streamsOf(await rowByToken(who, off.access_token)), ['a:read', 'b:read'], 'off: the stored permissions');
    await withInjectedConfig({ accesses: { childClip: 'enforce' } }, async () => {
      // The same scope: the session minted with the setting off is re-cut.
      const x = await exchanged(childToken, who.username, { scope: 'read/a read/b' });
      assert.equal(x.access_token, off.access_token, 'the same session, re-cut');
      // b: a mask (the app holds nothing there).
      assert.deepEqual(streamsOf(await rowByToken(who, x.access_token)), ['a2:none', 'a:read', 'b:none']);
      const wider = await exchanged(childToken, who.username, { scope: 'read/a read/b read/c' });
      // c: not held.
      assert.deepEqual(streamsOf(await rowByToken(who, wider.access_token)), ['a2:none', 'a:read', 'b:none']);
      // The resource server's own token for it reads.
      const d = await rsExchange(x.access_token);
      assert.equal(d.status, 200, JSON.stringify(d.body));
      const token = d.body.access_token;
      const read = await readStream(who, token, 'a');
      assert.equal(read.status, 200, JSON.stringify(read.body));
      const ids = read.body.events.map((e) => e.id);
      assert.ok(ids.includes(inA), 'reads a');
      assert.ok(!ids.includes(inA2), 'not the managing app\'s carve-out');
      const one = await coreRequest.get('/' + who.username + '/events/' + inA2).set('Authorization', token);
      assert.equal(one.status, 403, JSON.stringify(one.body));
      const onB = await readStream(who, token, 'b');
      assert.equal(onB.status, 403, JSON.stringify(onB.body));
    });
  });

  it('[CCU34] accesses.childClip enforce: a shared access created through an OAuth session is exchanged within its grant (its expiry; an expired session row does not refuse it)', async () => {
    const who = await newUser();
    const now = Math.floor(Date.now() / 1000);
    const grantId = cuid();
    await who.fu.access({ id: grantId, token: cuid(), type: 'app', name: 'grant-' + cuid(), createdBy: 'system', modifiedBy: 'system', expires: now + 2 * 24 * 3600, permissions: [{ streamId: 'a', level: 'read' }] });
    const oauth = { dataGrantId: grantId };
    // (A shared access stamped with its grant is not exchangeable: the server-owned `oauth` marker.)
    // Session retired and deleted (a deletion record), no expiry of its own: the grant's expiry bounds the session.
    const goneSessionId = cuid();
    await who.fu.access({ id: goneSessionId, token: cuid(), type: 'app', name: 'session-' + cuid(), createdBy: 'system', modifiedBy: 'system', clientData: { oauth }, permissions: [{ streamId: 'a', level: 'read' }] });
    const ofGoneToken = cuid();
    await who.fu.access({ token: ofGoneToken, type: 'shared', name: 'of-gone-' + cuid(), createdBy: goneSessionId, modifiedBy: goneSessionId, permissions: [{ streamId: 'a', level: 'read' }] });
    await new Promise((resolve, reject) => storages.storageLayer.accesses.delete({ id: who.userId, username: who.username }, { id: goneSessionId }, (err) => (err ? reject(err) : resolve())));
    // Session row still there but expired (retired), the child not stamped.
    const sessionId = cuid();
    await who.fu.access({ id: sessionId, token: cuid(), type: 'app', name: 'session-' + cuid(), createdBy: 'system', modifiedBy: 'system', expires: now - 10, clientData: { oauth }, permissions: [{ streamId: 'a', level: 'read' }] });
    const ofSessionToken = cuid();
    await who.fu.access({ token: ofSessionToken, type: 'shared', name: 'of-session-' + cuid(), createdBy: sessionId, modifiedBy: sessionId, permissions: [{ streamId: 'a', level: 'read' }] });
    const inactive = { error: 'invalid_grant', error_description: 'subject token is not active' };
    assert.deepEqual((await exchange(ofSessionToken, who.username, { scope: 'read/a', client: longId })).body, inactive, 'off: refused as before');
    await withInjectedConfig({ accesses: { childClip: 'enforce' } }, async () => {
      const x = await exchanged(ofGoneToken, who.username, { scope: 'read/a', client: longId });
      assert.ok(x.expires_in <= 2 * 24 * 3600 + 5, 'not past the grant: ' + x.expires_in);
      const row = await rowByToken(who, x.access_token);
      assert.ok(row.expires <= now + 2 * 24 * 3600, 'stored: ' + row.expires);
      const y = await exchanged(ofSessionToken, who.username, { scope: 'read/a', client: longId });
      assert.ok(y.expires_in <= 2 * 24 * 3600 + 5, 'the grant decides: ' + y.expires_in);
    });
  });

  it('[CCU25B] accesses.childClip enforce: the forced streams of the managing app reach the exchanged session and the resource server\'s token', async () => {
    const who = await newUser();
    const post = async (streamIds) => {
      const res = await coreRequest.post('/' + who.username + '/events').set('Authorization', who.token).send({ streamIds, type: 'note/txt', content: streamIds.join(' ') });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body.event.id;
    };
    const inA = await post(['a']);
    const inAC = await post(['a', 'c']);
    const appId = cuid();
    await who.fu.access({ id: appId, token: cuid(), type: 'app', name: 'manager-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }] });
    // Created before forced streams were handed down.
    const childToken = cuid();
    await who.fu.access({ token: childToken, type: 'shared', name: 'legacy-' + cuid(), permissions: [{ streamId: '*', level: 'read' }], createdBy: appId, modifiedBy: appId });
    await withInjectedConfig({ accesses: { childClip: 'enforce' } }, async () => {
      const direct = await readStream(who, childToken, 'a');
      assert.equal(direct.status, 200, JSON.stringify(direct.body));
      assert.deepEqual(direct.body.events.map((e) => e.id), [inAC], 'control: used directly, it reads inside c only');
      const x = await exchanged(childToken, who.username, { scope: 'read/a read/c' });
      const row = await rowByToken(who, x.access_token);
      const forced = row.permissions.filter((p) => p.feature === 'forcedStreams');
      assert.deepEqual(forced.map((p) => p.streams), [['c']], 'the stored session holds the forced streams: ' + JSON.stringify(row.permissions));
      const d = await rsExchange(x.access_token);
      assert.equal(d.status, 200, JSON.stringify(d.body));
      const token = d.body.access_token;
      const copy = await rowByToken(who, token);
      assert.deepEqual(copy.permissions.filter((p) => p.feature === 'forcedStreams').map((p) => p.streams), [['c']], 'the resource server\'s copy too');
      const read = await readStream(who, token, 'a');
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual(read.body.events.map((e) => e.id), [inAC], 'nothing outside c');
      const one = await coreRequest.get('/' + who.username + '/events/' + inA).set('Authorization', token);
      assert.equal(one.status, 403, JSON.stringify(one.body));
    });
  });

  /** Events posted by the owner, by the streams they sit in (`'a,c'` for an event in a and c). */
  async function postEvents (who, ...streamSets) {
    const ids = {};
    for (const streamIds of streamSets) {
      const res = await coreRequest.post('/' + who.username + '/events').set('Authorization', who.token).send({ streamIds, type: 'note/txt', content: streamIds.join(' ') });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      ids[streamIds.join(',')] = res.body.event.id;
    }
    return ids;
  }

  const forcedOf = (row) => row.permissions.filter((p) => p.feature === 'forcedStreams').map((p) => p.streams);

  it('[OAXE30] a shared access with its own forced streams: the exchanged session and the resource server\'s token keep them', async () => {
    const who = await newUser();
    const ev = await postEvents(who, ['a'], ['a', 'c']);
    // A v1-migrated access (forced streams are not writable through the API).
    const subjectToken = cuid();
    await who.fu.access({ token: subjectToken, type: 'shared', name: 'v1-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }] });
    const direct = await readStream(who, subjectToken, 'a');
    assert.equal(direct.status, 200, JSON.stringify(direct.body));
    assert.deepEqual(direct.body.events.map((e) => e.id), [ev['a,c']], 'control: used directly, it reads inside c only');
    const x = await exchanged(subjectToken, who.username, { scope: 'read/a read/c' });
    // The forced streams entry (no setting) passes the grammar's echo: the
    // answer names what the session reads, each read inside c.
    assert.equal(x.scope, 'read/a read/c');
    const row = await rowByToken(who, x.access_token);
    assert.deepEqual(forcedOf(row), [['c']], 'the stored session holds the forced streams: ' + JSON.stringify(row.permissions));
    const d = await rsExchange(x.access_token);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const token = d.body.access_token;
    assert.deepEqual(forcedOf(await rowByToken(who, token)), [['c']], 'the resource server\'s copy too');
    // (The exchanged token itself is bound to the resource server: only its copy reads.)
    const read = await readStream(who, token, 'a');
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.events.map((e) => e.id), [ev['a,c']], 'nothing outside c');
    const one = await coreRequest.get('/' + who.username + '/events/' + ev.a).set('Authorization', token);
    assert.equal(one.status, 403, JSON.stringify(one.body));
    // A scope that does not name the forced stream: the session is held to it all the same.
    const onlyA = await exchanged(subjectToken, who.username, { scope: 'read/a' });
    assert.equal(onlyA.scope, 'read/a');
    assert.deepEqual(forcedOf(await rowByToken(who, onlyA.access_token)), [['c']]);
    const copyA = await rsExchange(onlyA.access_token);
    assert.equal(copyA.status, 200, JSON.stringify(copyA.body));
    const readA = await readStream(who, copyA.body.access_token, 'a');
    assert.equal(readA.status, 200, JSON.stringify(readA.body));
    assert.deepEqual(readA.body.events.map((e) => e.id), [ev['a,c']], 'scope read/a: nothing outside c');
  });

  it('[CCU25C] accesses.childClip enforce: the shared access\'s own forced streams and its managing app\'s both reach the exchanged session', async () => {
    const who = await newUser();
    const ev = await postEvents(who, ['a'], ['a', 'c'], ['a', 'd'], ['a', 'c', 'd']);
    const appId = cuid();
    await who.fu.access({ id: appId, token: cuid(), type: 'app', name: 'manager-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['d'] }] });
    const childToken = cuid();
    await who.fu.access({ token: childToken, type: 'shared', name: 'v1-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }], createdBy: appId, modifiedBy: appId });
    await withInjectedConfig({ accesses: { childClip: 'enforce' } }, async () => {
      const direct = await readStream(who, childToken, 'a');
      assert.equal(direct.status, 200, JSON.stringify(direct.body));
      assert.deepEqual(direct.body.events.map((e) => e.id), [ev['a,c,d']], 'control: used directly, it reads inside c and d only');
      const x = await exchanged(childToken, who.username, { scope: 'read/a read/c' });
      const row = await rowByToken(who, x.access_token);
      assert.deepEqual(forcedOf(row), [['c'], ['d']], 'the stored session holds both: ' + JSON.stringify(row.permissions));
      const d = await rsExchange(x.access_token);
      assert.equal(d.status, 200, JSON.stringify(d.body));
      const token = d.body.access_token;
      assert.deepEqual(forcedOf(await rowByToken(who, token)), [['c'], ['d']], 'the resource server\'s copy too');
      const read = await readStream(who, token, 'a');
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual(read.body.events.map((e) => e.id), [ev['a,c,d']], 'nothing outside c and d');
      for (const outside of [ev.a, ev['a,c'], ev['a,d']]) {
        const one = await coreRequest.get('/' + who.username + '/events/' + outside).set('Authorization', token);
        assert.equal(one.status, 403, JSON.stringify(one.body));
      }
    });
  });

  it('[CCU25D] accesses.childClip enforce: a chain of managing accesses (legacy rows): the forced streams of each one up the chain reach the exchanged session', async () => {
    const who = await newUser();
    const ev = await postEvents(who, ['a', 'b', 'c'], ['a', 'c', 'd'], ['a', 'b', 'c', 'd']);
    // app (forced d) -> shared (forced c) -> shared (forced b): never written by the API, rows from earlier releases.
    const appId = cuid();
    await who.fu.access({ id: appId, token: cuid(), type: 'app', name: 'top-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['d'] }] });
    const middleId = cuid();
    await who.fu.access({ id: middleId, token: cuid(), type: 'shared', name: 'middle-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }], createdBy: appId, modifiedBy: appId });
    const childToken = cuid();
    await who.fu.access({ token: childToken, type: 'shared', name: 'child-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['b'] }], createdBy: middleId, modifiedBy: middleId });
    await withInjectedConfig({ accesses: { childClip: 'enforce' } }, async () => {
      const direct = await readStream(who, childToken, 'a');
      assert.equal(direct.status, 200, JSON.stringify(direct.body));
      assert.deepEqual(direct.body.events.map((e) => e.id), [ev['a,b,c,d']], 'control: used directly, it reads inside b, c and d only');
      const x = await exchanged(childToken, who.username, { scope: 'read/a' });
      const row = await rowByToken(who, x.access_token);
      assert.deepEqual(forcedOf(row), [['b'], ['c'], ['d']], 'the stored session holds all three: ' + JSON.stringify(row.permissions));
      const d = await rsExchange(x.access_token);
      assert.equal(d.status, 200, JSON.stringify(d.body));
      const read = await readStream(who, d.body.access_token, 'a');
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual(read.body.events.map((e) => e.id), [ev['a,b,c,d']], 'nothing outside b, c and d');
    });
  });

  it('[CCU25E] a resource server\'s copy of a session exchanged from a shared access ends with it: never re-cut as a session of the shared access', async () => {
    const who = await newUser();
    const user = { id: who.userId, username: who.username };
    const appId = cuid();
    await who.fu.access({ id: appId, token: cuid(), type: 'app', name: 'manager-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['d'] }] });
    const childId = cuid();
    const childToken = cuid();
    // Its own entry on a (not `*`): a re-cut of a copy against it alone would
    // keep a and c and drop the managing app's d (a rewrite, not a deletion).
    await who.fu.access({ id: childId, token: childToken, type: 'shared', name: 'v1-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }], createdBy: appId, modifiedBy: appId });
    let copyToken;
    await withInjectedConfig({ accesses: { childClip: 'enforce' } }, async () => {
      const x = await exchanged(childToken, who.username, { scope: 'read/a' });
      const d = await rsExchange(x.access_token);
      assert.equal(d.status, 200, JSON.stringify(d.body));
      copyToken = d.body.access_token;
      assert.deepEqual(forcedOf(await rowByToken(who, copyToken)), [['c'], ['d']], 'fixture: the copy holds both');
    });
    // A re-cut of the shared access's sessions (as a CMC scope update runs
    // it): the exchanged session and its copy end, nothing is rewritten.
    const outcome = await reconcileSessionsOfGrant(user, childId);
    assert.equal(outcome.updated, 0, JSON.stringify(outcome));
    assert.equal(await rowByToken(who, copyToken), null, 'the copy is deleted');
    // A copy whose subject is already gone (left behind): deleted, not re-cut
    // to the shared access alone (which would drop the managing app's d).
    const orphanToken = cuid();
    await who.fu.access({
      token: orphanToken,
      type: 'app',
      name: 'oauth:' + rsId,
      createdBy: 'system',
      modifiedBy: 'system',
      permissions: [{ streamId: 'a', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }, { feature: 'forcedStreams', streams: ['d'] }],
      clientData: { oauth: { dataGrantId: childId, chain: [{ streamId: 'a', level: 'read' }], exchange: { subjectAccessId: cuid(), subjectClientId: axId } } },
    });
    const again = await reconcileSessionsOfGrant(user, childId);
    assert.deepEqual({ updated: again.updated, deleted: again.deleted }, { updated: 0, deleted: 1 }, JSON.stringify(again));
    assert.equal(await rowByToken(who, orphanToken), null, 'the orphan copy is deleted');
  });

  it('[OAXE33] a session minted or refreshed under a grant holding forced streams (effectiveSessionPermissions): the grant\'s forced streams come with it', async () => {
    const who = await newUser();
    const grant = { id: cuid(), type: 'app', permissions: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }, { feature: 'forcedStreams', streams: ['d', 'c'] }] };
    const chain = [{ streamId: 'a', level: 'read' }, { feature: 'forcedStreams', streams: ['x'] }];
    const eff = await effectiveSessionPermissions(who.userId, grant, chain);
    assert.equal(eff.hasReach, true);
    assert.deepEqual(eff.permissions.filter((p) => typeof p.streamId === 'string').map((p) => p.streamId + ':' + p.level), ['a:read']);
    // The grant's, each stream once; a chain holds none (a stray one is not kept).
    assert.deepEqual(forcedOf(eff), [['c'], ['d']]);
    const none = await effectiveSessionPermissions(who.userId, grant, [{ streamId: 'z', level: 'read' }]);
    assert.equal(none.hasReach, false, 'no stream in common: no reach, forced streams alone are none');
  });

  it('[OAXE34] the forced streams of the access changed between the exchange\'s read and the insert: invalid_grant, no session left', async () => {
    const who = await newUser();
    const user = { id: who.userId, username: who.username };
    const subjectId = cuid();
    const subjectToken = cuid();
    await who.fu.access({ id: subjectId, token: subjectToken, type: 'shared', name: 'v1-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }] });
    const storageLayer = await getStorageLayer();
    beforeMint = async () => {
      beforeMint = null;
      // Written by the server only (never through the API): the streams of the entry alone change.
      await new Promise((resolve, reject) => storageLayer.accesses.updateOne(user, { id: subjectId },
        { permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['d'] }], modified: Date.now() / 1000 }, (err) => err ? reject(err) : resolve()));
    };
    try {
      const raced = await exchange(subjectToken, who.username, { scope: 'read/a' });
      assert.deepEqual(raced.body, { error: 'invalid_grant', error_description: 'subject token is not active' });
    } finally {
      beforeMint = null;
    }
    assert.equal((await accesses(who, { includeExpired: true })).filter((a) => a.name === 'oauth:' + axId).length, 0);
  });

  it('[OAXE32] an app access updated by the owner: a shared access it manages keeps its own forced streams and gets the app\'s (whatever accesses.childClip says)', async () => {
    const who = await newUser();
    const ev = await postEvents(who, ['a', 'c'], ['a', 'c', 'd']);
    const appId = cuid();
    await who.fu.access({ id: appId, token: cuid(), type: 'app', name: 'manager-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['d'] }] });
    const childToken = cuid();
    await who.fu.access({ token: childToken, type: 'shared', name: 'v1-' + cuid(), permissions: [{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }], createdBy: appId, modifiedBy: appId });
    const before = await readStream(who, childToken, 'a');
    assert.deepEqual(before.body.events.map((e) => e.id).sort(), [ev['a,c'], ev['a,c,d']].sort(), 'fixture: key off, inside c only');
    const upd = await coreRequest.put('/' + who.username + '/accesses/' + appId).set('Authorization', who.token)
      .send({ permissions: [{ streamId: '*', level: 'read' }] });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    const child = await rowByToken(who, childToken);
    assert.deepEqual(forcedOf(child), [['c'], ['d']], JSON.stringify(child.permissions));
    const after = await readStream(who, childToken, 'a');
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.deepEqual(after.body.events.map((e) => e.id), [ev['a,c,d']], 'inside c and d');
  });

  it('[OAXE31] a grant re-cut: its session gets the grant\'s forced streams, an access the session created keeps its own and gets the grant\'s', async () => {
    const who = await newUser();
    const user = { id: who.userId, username: who.username };
    const ev = await postEvents(who, ['a'], ['a', 'c'], ['a', 'd'], ['a', 'c', 'd']);
    const grantId = cuid();
    const sessionId = cuid();
    const childToken = cuid();
    const sessionToken = cuid();
    await who.fu.access({ id: grantId, token: cuid(), type: 'app', name: 'grant-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }], clientData: { oauth: { grantOf: 'x' } } });
    await who.fu.access({ id: sessionId, token: sessionToken, type: 'app', name: 'oauth:x', permissions: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }], clientData: { oauth: { dataGrantId: grantId, chain: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }] } } });
    // Its own forced streams as a v1-migrated row holds them.
    await who.fu.access({ token: childToken, type: 'shared', name: 'child-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }, { streamId: 'b', level: 'read' }, { feature: 'forcedStreams', streams: ['d'] }], createdBy: sessionId, clientData: { oauth: { dataGrantId: grantId } } });
    const storageLayer = await getStorageLayer();
    // The grant narrowed (b dropped) and given forced streams, storage-direct.
    await new Promise((resolve, reject) => storageLayer.accesses.updateOne(user, { id: grantId },
      { permissions: [{ streamId: 'a', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }], modified: Date.now() / 1000 }, (err) => err ? reject(err) : resolve()));
    const outcome = await reconcileSessionsOfGrant(user, grantId);
    assert.deepEqual(outcome, { updated: 2, deleted: 0, failed: [] });
    const session = await rowByToken(who, sessionToken);
    assert.deepEqual(forcedOf(session), [['c']], JSON.stringify(session.permissions));
    const child = await rowByToken(who, childToken);
    assert.deepEqual(forcedOf(child), [['d'], ['c']], JSON.stringify(child.permissions));
    assert.deepEqual(child.permissions.filter((p) => typeof p.streamId === 'string').map((p) => p.streamId + ':' + p.level), ['a:read']);
    const read = await readStream(who, childToken, 'a');
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.events.map((e) => e.id), [ev['a,c,d']], 'nothing outside c and d');
    const sessionRead = await readStream(who, sessionToken, 'a');
    assert.equal(sessionRead.status, 200, JSON.stringify(sessionRead.body));
    assert.deepEqual(sessionRead.body.events.map((e) => e.id).sort(), [ev['a,c'], ev['a,c,d']].sort(), 'the session: inside c');
    assert.deepEqual(await reconcileSessionsOfGrant(user, grantId), { updated: 0, deleted: 0, failed: [] }, 'nothing left to change');
    // One more forced stream on the grant: a change of the forced streams alone is a change.
    await new Promise((resolve, reject) => storageLayer.accesses.updateOne(user, { id: grantId },
      { permissions: [{ streamId: 'a', level: 'read' }, { feature: 'forcedStreams', streams: ['c', 'b'] }], modified: Date.now() / 1000 }, (err) => err ? reject(err) : resolve()));
    assert.deepEqual(await reconcileSessionsOfGrant(user, grantId), { updated: 2, deleted: 0, failed: [] });
    assert.deepEqual(forcedOf(await rowByToken(who, sessionToken)), [['c', 'b']]);
    assert.deepEqual(forcedOf(await rowByToken(who, childToken)), [['d'], ['c'], ['b']]);
    const none = await readStream(who, childToken, 'a');
    assert.equal(none.status, 200, JSON.stringify(none.body));
    assert.deepEqual(none.body.events, [], 'no event sits in b, c and d');
  });
});
