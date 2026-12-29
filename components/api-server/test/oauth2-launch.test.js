/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [OLNC] OAuth launch context end to end: a registry client's authorization
 * carries `launch`, the installed extension verifies it (`verifyLaunch`), the
 * verified context travels sealed in the signed state, is used for one
 * consent, may be bound to one account, and follows the session's authority
 * (code exchange, refresh, token exchange, introspection, accesses the
 * session creates). Without the hook nothing changes.
 */

/* global initTests, initCore, coreRequest, getNewFixture, cuid */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as oauth2 from 'oauth2';
import * as storage from 'oauth2/src/storage.ts';
import { subjectDigest } from 'oauth2/src/launchState.ts';
import { mintSecret } from 'oauth2/src/clientSecret.ts';
import * as storages from 'storages';
import { injectTestConfigSnapshot } from 'test-helpers';
import { getConfigUnsafe } from '@pryv/boiler';
import auditModule from 'audit';

const REDIRECT_URI = 'https://app.launch.test/redirect';
const CONSENT_URL = 'https://auth.test/oauth2-authorize';
const STATE_KEY = 'test-oauth-state-key-' + 'a1B2c3D4e5'.repeat(2);
const RS_AUD = 'https://rs.launch.test/rs';
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const OAUTH = { consentUrl: CONSENT_URL, stateKey: STATE_KEY };

// What the extension saw, by hook.
const seen = { verify: [], parse: [], echo: [], tokenResponse: [], introspectionClaims: [] };
// The launches the toy extension knows: value -> answer (or a function answering it).
const launches = new Map();

// Toy grammar: `read/<s>`, `write/<s>` give one stream a level.
const LEVEL_OF = { read: 'read', write: 'contribute' };
const grammar = {
  parse (scopeString, ctx) {
    seen.parse.push({ purpose: ctx.purpose, launch: ctx.launch });
    const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
    const permissions = [];
    for (const t of tokens) {
      const slash = t.indexOf('/');
      const level = LEVEL_OF[t.slice(0, slash)];
      if (slash <= 0 || level == null) return { ok: false, description: 'unknown token ' + t };
      permissions.push({ streamId: t.slice(slash + 1), level });
    }
    return { ok: true, tokens, offer: { permissions, allowUserChoice: true } };
  },
  echo ({ permissions, requestedTokens, launch }) {
    seen.echo.push(launch);
    const has = (s, levels) => permissions.some((p) => p.streamId === s && levels.includes(p.level));
    return requestedTokens.filter((t) => {
      const [kind, s] = t.split('/');
      return kind === 'read' ? has(s, ['read', 'contribute']) : has(s, ['contribute']);
    });
  },
};
const plainExtension = {
  apiVersion: 1,
  name: 'toy-launch',
  scopeGrammar: grammar,
  tokenResponse (ctx) {
    seen.tokenResponse.push({ grantType: ctx.grantType, launch: ctx.launch, frozen: ctx.launch == null || Object.isFrozen(ctx.launch.context) });
    return { patient_hint: ctx.launch?.context?.patient ?? null };
  },
  introspectionClaims (ctx) {
    seen.introspectionClaims.push({ actor: ctx.actor?.clientId ?? null, launch: ctx.launch });
    return {};
  },
};
const launchExtension = {
  ...plainExtension,
  verifyLaunch ({ launch, client }) {
    seen.verify.push({ launch, clientId: client.clientId });
    const a = launches.get(launch);
    if (a == null) return { ok: false, description: 'unknown launch' };
    return typeof a === 'function' ? a() : a;
  },
};

const SCOPE = ['read/a', 'read/b', 'write/a'];

function pkce () {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

function nowSeconds () {
  return Math.floor(Date.now() / 1000);
}

/** A fresh launch the toy extension knows; `extra` merged into its answer. */
function newLaunch (extra = {}) {
  const value = 'launch-' + cuid();
  const burnId = 'burn-' + cuid();
  const context = { patient: 'ctx-' + cuid(), encounter: 'e-1' };
  const answer = { ok: true, context, burnId, exp: nowSeconds() + 600, reach: { id: 'reach_1' }, display: { en: 'For patient P', fr: 'Pour le patient P' }, ...extra };
  launches.set(value, answer);
  return { value, burnId, context, answer, stored: { context, ...(answer.reach != null ? { reach: answer.reach } : {}) } };
}

/** The decoded payload of a signed state (its first part). */
function statePayload (state) {
  return JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString('utf8'));
}

describe('[OLNC] OAuth launch context end to end', function () {
  this.timeout(90000);

  let fixtures, restoreConfig, platformDB, connId, freeId, rsId, rsSecret;
  const clientIds = [];

  async function register (prefix, extra) {
    const clientId = prefix + '.' + cuid().slice(-10);
    await oauth2.persistClient(platformDB, {
      clientId,
      kind: 'registry',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
      tokenEndpointAuthMethod: 'none',
      allowedAudiences: [RS_AUD],
      subjectType: 'public',
      scope: SCOPE,
      ...extra,
    });
    clientIds.push(clientId);
    return clientId;
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    restoreConfig = injectTestConfigSnapshot({ oauth: OAUTH });
    oauth2.extension.setExtension(launchExtension);
    platformDB = storages.platformDB;
    rsSecret = await mintSecret();
    connId = await register('Lnc');
    // No audience: its sessions are used at the data API directly; may create accesses.
    freeId = await register('LncFree', { allowedAudiences: [], anyAudience: true, allowFeatures: ['accessCreation'] });
    rsId = await register('LncRs', { tokenEndpointAuthMethod: 'client_secret_basic', clientSecretHash: rsSecret.hash, canExchange: true, canIntrospect: true });
  });

  after(async function () {
    oauth2.extension._resetForTests();
    if (restoreConfig != null) restoreConfig();
    for (const id of clientIds) {
      try { await storage.deleteClient(platformDB, id); } catch (_) { /* best-effort */ }
    }
    if (fixtures != null) await fixtures.clean();
  });

  beforeEach(() => {
    for (const k of Object.keys(seen)) seen[k].length = 0;
  });

  async function newUser () {
    const username = cuid();
    const token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    for (const id of ['a', 'b']) {
      const s = await coreRequest.post('/' + username + '/streams').set('Authorization', token).send({ id, name: id });
      assert.equal(s.status, 201, JSON.stringify(s.body));
    }
    return { username, token, userId: user.attrs.id };
  }

  function authorize ({ cid = connId, scope = 'offline_access write/a read/b', aud = RS_AUD, launch, challenge = pkce().challenge } = {}) {
    return coreRequest.get('/oauth2/authorize').query({
      client_id: cid,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      state: 'csrf-' + cuid(),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope,
      ...(aud != null ? { aud } : {}),
      ...(launch !== undefined ? { launch } : {}),
    });
  }

  /** The consent state of an /authorize answer (asserting it went to the consent UI). */
  function consentState (res) {
    assert.equal(res.status, 302, res.text);
    assert.ok(res.headers.location.startsWith(CONSENT_URL), res.headers.location);
    return new URL(res.headers.location).searchParams.get('state');
  }

  /** The error an /authorize answer redirected back to the app with. */
  function redirectedError (res) {
    assert.equal(res.status, 302, res.text);
    assert.ok(res.headers.location.startsWith(REDIRECT_URI), res.headers.location);
    const u = new URL(res.headers.location);
    return { error: u.searchParams.get('error'), description: u.searchParams.get('error_description') };
  }

  function offer (state, who) {
    return coreRequest.post('/oauth2/authorize/offer').send({ state, ...(who != null ? { username: who.username, userToken: who.token } : {}) });
  }

  async function accept (state, who) {
    const o = await offer(state, who);
    if (o.status !== 200) return o;
    const granted = o.body.offer.permissions.map(({ currentlyGranted: _c, currentLevel: _l, ...p }) => p);
    return await coreRequest.post('/oauth2/authorize/accept')
      .send({ state, username: who.username, userToken: who.token, grantedPermissions: granted, shownDigest: o.body.shownDigest });
  }

  /** Authorize (with `launch` when given), consent, exchange the code. */
  async function connectorToken (who, { launch, cid = connId, aud = RS_AUD, scope } = {}) {
    const { verifier, challenge } = pkce();
    const state = consentState(await authorize({ cid, aud, launch, challenge, ...(scope != null ? { scope } : {}) }));
    const a = await accept(state, who);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const code = new URL(a.body.redirectTo).searchParams.get('code');
    const t = await coreRequest.post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code', code, code_verifier: verifier, client_id: cid, redirect_uri: REDIRECT_URI, ...(aud != null ? { resource: aud } : {}),
    });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    return t.body;
  }

  async function accesses (who, query = {}) {
    const res = await coreRequest.get('/' + who.username + '/accesses').query(query).set('Authorization', who.token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.accesses;
  }

  async function rowOf (who, token) {
    return (await accesses(who)).find((a) => a.token === token) ?? null;
  }

  function refresh (refreshToken, cid = connId) {
    return coreRequest.post('/oauth2/token').type('form').send({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: cid });
  }

  function basic () {
    return 'Basic ' + Buffer.from(rsId + ':' + rsSecret.plaintext).toString('base64');
  }

  function exchange (subjectToken) {
    return coreRequest.post('/oauth2/token').type('form').set('Authorization', basic())
      .send({ grant_type: TOKEN_EXCHANGE, subject_token: subjectToken, subject_token_type: ACCESS_TOKEN_TYPE });
  }

  function introspect (token) {
    return coreRequest.post('/oauth2/introspect').type('form').set('Authorization', basic()).send({ token });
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

  function coreId () {
    return String(getConfigUnsafe(true).get('core:id') ?? 'single');
  }

  it('[OLNC1] no verifyLaunch hook: `launch` is ignored (no size check), the state and the session carry nothing', async () => {
    oauth2.extension.setExtension(plainExtension);
    try {
      const who = await newUser();
      const l = newLaunch();
      const state = consentState(await authorize({ launch: l.value }));
      assert.equal(statePayload(state).launch, undefined);
      consentState(await authorize({ launch: 'x'.repeat(5000) }));
      consentState(await authorize({ launch: '' }));
      const t = await connectorToken(who, { launch: l.value });
      assert.equal((await rowOf(who, t.access_token)).clientData.oauth.launch, undefined);
      assert.ok(seen.parse.every((p) => p.launch === undefined));
      assert.ok(seen.tokenResponse.every((h) => h.launch === undefined));
      assert.equal(t.patient_hint, null);
    } finally {
      oauth2.extension.setExtension(launchExtension);
    }
    assert.equal(seen.verify.length, 0);
  });

  it('[OLNC2] the hook installed, no `launch`: nothing changes, the hook is not called', async () => {
    const who = await newUser();
    const state = consentState(await authorize());
    assert.equal(statePayload(state).launch, undefined);
    const t = await connectorToken(who);
    assert.equal((await rowOf(who, t.access_token)).clientData.oauth.launch, undefined);
    assert.equal(seen.verify.length, 0);
    assert.ok(seen.parse.every((p) => p.launch === undefined));
  });

  it('[OLNC3] `launch` empty or over 2048 bytes: invalid_request, the hook not called', async () => {
    for (const value of ['', 'x'.repeat(2049), 'é'.repeat(1025)]) {
      const e = redirectedError(await authorize({ launch: value }));
      assert.equal(e.error, 'invalid_request', value.slice(0, 10));
      assert.match(e.description, /launch must be 1 to 2048 bytes/);
    }
    assert.equal(seen.verify.length, 0);
    // At the bound: verified (and refused as unknown here).
    assert.equal(redirectedError(await authorize({ launch: 'x'.repeat(2048) })).description, 'unknown launch');
  });

  it('[OLNC4] the hook refuses: back to the app with invalid_request and its description (cut to 200), no consent, audited', async () => {
    let e;
    const rows = await auditRows(async () => { e = redirectedError(await authorize({ launch: 'nobody-knows-me' })); });
    assert.deepEqual(e, { error: 'invalid_request', description: 'unknown launch' });
    const refused = rows.filter((r) => r.event === 'oauth.consent.refused');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].record.reason, 'launch-refused');
    assert.equal(rows.filter((r) => r.event === 'oauth.consent.shown').length, 0);
    launches.set('long-refusal', { ok: false, description: 'x'.repeat(500) });
    assert.equal(redirectedError(await authorize({ launch: 'long-refusal' })).description.length, 200);
    // A hook answer out of contract, or a throwing hook: server_error.
    launches.set('bad-answer', { ok: true, context: 1, burnId: 'b', exp: nowSeconds() - 1 });
    assert.equal(redirectedError(await authorize({ launch: 'bad-answer' })).error, 'server_error');
    launches.set('throws', () => { throw new Error('boom'); });
    assert.equal(redirectedError(await authorize({ launch: 'throws' })).error, 'server_error');
    assert.equal(seen.verify.at(-1).clientId, connId);
  });

  it('[OLNC5] the signed state does not show the launch: it carries `launch.enc` only', async () => {
    const l = newLaunch({ subjectBinding: { salt: 's'.repeat(16), digest: subjectDigest('s'.repeat(16), 'someone') } });
    const state = consentState(await authorize({ launch: l.value }));
    const payload = statePayload(state);
    assert.deepEqual(Object.keys(payload.launch), ['enc']);
    const decoded = Buffer.from(state.split('.')[0], 'base64url').toString('utf8');
    for (const secret of [l.context.patient, l.burnId, 'For patient P', l.answer.subjectBinding.digest, 'reach_1']) {
      assert.ok(!decoded.includes(secret) && !state.includes(secret), secret);
    }
    // The grammar's request parse got the context; the maximum set's did not.
    assert.deepEqual(seen.parse.find((p) => p.purpose === 'request').launch, l.stored);
    assert.ok(seen.parse.filter((p) => p.purpose === 'max').every((p) => p.launch === undefined));
  });

  it('[OLNC6] /offer signed out answers nothing of the launch; signed in and bound, its display texts', async () => {
    const who = await newUser();
    const l = newLaunch({ subjectBinding: { salt: 'salt-' + cuid(), digest: '' } });
    l.answer.subjectBinding.digest = subjectDigest(l.answer.subjectBinding.salt, who.userId);
    const state = consentState(await authorize({ launch: l.value }));
    const out = await offer(state);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.launch, undefined);
    assert.ok(!JSON.stringify(out.body).includes(l.context.patient));
    const notSigned = await offer(state, { username: who.username, userToken: 'not-a-token' });
    assert.equal(notSigned.body.authenticated, false);
    assert.equal(notSigned.body.launch, undefined);
    const signed = await offer(state, who);
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    assert.equal(signed.body.authenticated, true);
    assert.deepEqual(signed.body.launch, { display: { en: 'For patient P', fr: 'Pour le patient P' } });
    // Without display texts: an empty launch member.
    const bare = newLaunch({ display: undefined });
    const s2 = consentState(await authorize({ launch: bare.value }));
    assert.deepEqual((await offer(s2, who)).body.launch, {});
  });

  it('[OLNC7] an account the launch is not bound to: 403 at /offer and /accept, nothing written, the launch not burnt', async () => {
    const owner = await newUser();
    const other = await newUser();
    const salt = 'salt-' + cuid();
    const l = newLaunch({ subjectBinding: { salt, digest: subjectDigest(salt, owner.userId) } });
    const state = consentState(await authorize({ launch: l.value }));
    let o, a;
    const rows = await auditRows(async () => {
      o = await offer(state, other);
      a = await coreRequest.post('/oauth2/authorize/accept')
        .send({ state, username: other.username, userToken: other.token, grantedPermissions: [{ streamId: 'a', level: 'contribute' }] });
    });
    for (const r of [o, a]) {
      assert.equal(r.status, 403, JSON.stringify(r.body));
      assert.deepEqual([r.body.error, r.body.reason], ['access_denied', 'launch-wrong-account']);
    }
    const refusedRows = rows.filter((r) => r.event === 'oauth.consent.refused' && r.record.reason === 'launch-wrong-account');
    assert.equal(refusedRows.length, 2);
    assert.deepEqual(refusedRows.map((r) => r.record.attemptedBy), [other.userId, other.userId], 'the attempting account is named');
    assert.ok(!(await accesses(other)).some((x) => x.name === 'oauth-grant:' + connId || x.name === 'oauth:' + connId));
    assert.equal(await storage.isLaunchUsed(platformDB, l.burnId), false);
    // The bound account consents with the same state.
    const ok = await accept(state, owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  it('[OLNC8] the consent: the session carries the launch; a second consent with the same launch is refused (launch-used), so is a new authorization with it', async () => {
    const who = await newUser();
    const l = newLaunch();
    const state = consentState(await authorize({ launch: l.value }));
    const first = await accept(state, who);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const sessions = (await accesses(who)).filter((x) => x.name === 'oauth:' + connId);
    assert.equal(sessions.length, 1);
    assert.deepEqual(sessions[0].clientData.oauth.launch, l.stored);
    assert.equal(await storage.isLaunchUsed(platformDB, l.burnId), true);
    const again = await accept(state, who);
    assert.equal(again.status, 400, JSON.stringify(again.body));
    assert.deepEqual([again.body.error, again.body.reason], ['invalid_request', 'launch-used']);
    assert.equal((await accesses(who)).filter((x) => x.name === 'oauth:' + connId).length, 1);
    const e = redirectedError(await authorize({ launch: l.value }));
    assert.deepEqual(e, { error: 'invalid_request', description: 'launch already used' });
  });

  it('[OLNC9] two concurrent consents with one launch: one session', async () => {
    const who = await newUser();
    const l = newLaunch();
    const state = consentState(await authorize({ launch: l.value }));
    const [a, b] = await Promise.all([accept(state, who), accept(state, who)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 400], JSON.stringify([a.body, b.body]));
    // The loser is refused either at the launch burn (`launch-used`) or, when
    // the winner's grant was written before the loser composed its screen
    // again, at the shown-digest check (`consent-out-of-date`): both write nothing.
    const loser = [a, b].find((r) => r.status === 400);
    assert.equal(loser.body.error, 'invalid_request', JSON.stringify(loser.body));
    assert.ok(['launch-used', 'consent-out-of-date'].includes(loser.body.reason), JSON.stringify(loser.body));
    assert.equal(await storage.isLaunchUsed(platformDB, l.burnId), true);
    assert.equal((await accesses(who)).filter((x) => x.name === 'oauth:' + connId).length, 1);
  });

  it('[OLNC10] a launch expired between /authorize and /accept: launch-expired, nothing written', async () => {
    const who = await newUser();
    const l = newLaunch({ exp: nowSeconds() + 2 });
    const state = consentState(await authorize({ launch: l.value }));
    await new Promise((resolve) => setTimeout(resolve, (l.answer.exp - Date.now() / 1000) * 1000 + 100));
    const a = await accept(state, who);
    assert.equal(a.status, 400, JSON.stringify(a.body));
    assert.deepEqual([a.body.error, a.body.reason], ['invalid_request', 'launch-expired']);
    assert.ok(!(await accesses(who)).some((x) => x.name === 'oauth-grant:' + connId));
  });

  it('[OLNC26] /offer signed in with a launch past its expiry: launch-expired, as /accept answers it', async () => {
    const who = await newUser();
    const l = newLaunch({ exp: nowSeconds() + 2 });
    const state = consentState(await authorize({ launch: l.value }));
    await new Promise((resolve) => setTimeout(resolve, (l.answer.exp - Date.now() / 1000) * 1000 + 100));
    const o = await offer(state, who);
    assert.equal(o.status, 400, JSON.stringify(o.body));
    assert.deepEqual([o.body.error, o.body.reason], ['invalid_request', 'launch-expired']);
    assert.equal(o.body.launch, undefined, 'no launch texts');
  });

  it('[OLNC27] a used launch stays used for a day at least, whatever exp the hook answered: a verification after that exp, with a later one, is still launch-used', async () => {
    const who = await newUser();
    const l = newLaunch({ exp: nowSeconds() + 2 });
    const first = await accept(consentState(await authorize({ launch: l.value })), who);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    await new Promise((resolve) => setTimeout(resolve, (l.answer.exp - Date.now() / 1000) * 1000 + 100));
    // The hook now answers the same launch with a later exp (relative to the verification).
    launches.set(l.value, { ...l.answer, exp: nowSeconds() + 600 });
    const e = redirectedError(await authorize({ launch: l.value }));
    assert.deepEqual(e, { error: 'invalid_request', description: 'launch already used' });
    assert.equal(await storage.isLaunchUsed(platformDB, l.burnId), true);
  });

  it('[OLNC11] the code exchange: the hooks and the echo get the launch (frozen); the answer has no core launch member', async () => {
    const who = await newUser();
    const l = newLaunch();
    const t = await connectorToken(who, { launch: l.value });
    assert.equal(t.launch, undefined);
    assert.equal(t.patient_hint, l.context.patient, 'what the hook chose to say');
    const hook = seen.tokenResponse.find((h) => h.grantType === 'authorization_code');
    assert.deepEqual(hook.launch, l.stored);
    assert.equal(hook.frozen, true);
    assert.ok(seen.echo.some((x) => x != null && x.context.patient === l.context.patient));
  });

  it('[OLNC12] refresh: the new session and the new refresh row carry the launch, also once the previous session is gone', async () => {
    const who = await newUser();
    const l = newLaunch();
    const t = await connectorToken(who, { launch: l.value });
    assert.deepEqual((await storage.getRefresh(platformDB, coreId(), t.refresh_token)).launch, l.stored);
    // The session the chain backs removed from storage directly (the chain is kept).
    const session = await rowOf(who, t.access_token);
    await new Promise((resolve, reject) => storages.storageLayer.accesses.delete({ id: who.userId, username: who.username }, { id: session.id },
      (err) => (err != null ? reject(err) : resolve())));
    (await import('cache')).default.unsetUserData(who.userId);
    const r = await refresh(t.refresh_token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual((await rowOf(who, r.body.access_token)).clientData.oauth.launch, l.stored);
    assert.deepEqual((await storage.getRefresh(platformDB, coreId(), r.body.refresh_token)).launch, l.stored);
    assert.deepEqual(seen.tokenResponse.find((h) => h.grantType === 'refresh_token').launch, l.stored);
    const r2 = await refresh(r.body.refresh_token);
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.deepEqual((await rowOf(who, r2.body.access_token)).clientData.oauth.launch, l.stored);
  });

  it('[OLNC13] token exchange: the derived session carries the launch; the hook context too', async () => {
    const who = await newUser();
    const l = newLaunch();
    const t = await connectorToken(who, { launch: l.value });
    const x = await exchange(t.access_token);
    assert.equal(x.status, 200, JSON.stringify(x.body));
    assert.equal(x.body.launch, undefined);
    assert.deepEqual((await rowOf(who, x.body.access_token)).clientData.oauth.launch, l.stored);
    assert.deepEqual(seen.tokenResponse.find((h) => h.grantType === 'token-exchange').launch, l.stored);
  });

  it('[OLNC14] introspection: the hook context has the launch, for the session and the derived one; the answer has no launch member', async () => {
    const who = await newUser();
    const l = newLaunch();
    const t = await connectorToken(who, { launch: l.value });
    const x = (await exchange(t.access_token)).body;
    const s = await introspect(t.access_token);
    const d = await introspect(x.access_token);
    for (const r of [s, d]) {
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.active, true);
      assert.equal(r.body.launch, undefined);
    }
    assert.deepEqual(seen.introspectionClaims.map((c) => [c.actor, c.launch]), [[null, l.stored], [rsId, l.stored]]);
    // A session without a launch: no launch member in the hook context.
    const plain = await connectorToken(who);
    seen.introspectionClaims.length = 0;
    await introspect(plain.access_token);
    assert.equal(seen.introspectionClaims[0].launch, undefined);
  });

  it('[OLNC15] the owner cannot add, change or remove clientData.oauth.launch (update), nor set it (create); another key keeps it', async () => {
    const who = await newUser();
    const l = newLaunch();
    const t = await connectorToken(who, { launch: l.value, cid: freeId, aud: null, scope: 'offline_access read/a' });
    const session = await rowOf(who, t.access_token);
    const { launch: _l, ...oauthWithout } = session.clientData.oauth;
    const put = (clientData) => coreRequest.put('/' + who.username + '/accesses/' + encodeURIComponent(session.id))
      .set('Authorization', who.token).send({ clientData });
    for (const clientData of [
      { oauth: { ...session.clientData.oauth, launch: { context: 'forged' } } },
      { oauth: oauthWithout },
      { oauth: null },
      null,
    ]) {
      const r = await put(clientData);
      assert.equal(r.status, 403, JSON.stringify([clientData, r.body]));
    }
    const kept = await put({ note: 'mine' });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.deepEqual((await rowOf(who, t.access_token)).clientData.oauth.launch, l.stored);
    // A session without a launch cannot be given one either.
    const plain = await connectorToken(who, { cid: freeId, aud: null, scope: 'offline_access read/a' });
    const plainRow = await rowOf(who, plain.access_token);
    const add = await coreRequest.put('/' + who.username + '/accesses/' + encodeURIComponent(plainRow.id)).set('Authorization', who.token)
      .send({ clientData: { oauth: { ...plainRow.clientData.oauth, launch: { context: 'forged' } } } });
    assert.equal(add.status, 403, JSON.stringify(add.body));
    const created = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', who.token)
      .send({ name: 'forged-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }], clientData: { oauth: { launch: { context: 'forged' } } } });
    assert.equal(created.status, 403, JSON.stringify(created.body));
  });

  it('[OLNC16] an access the session creates inherits its launch; on the wire only the personal access reads it', async () => {
    const who = await newUser();
    const l = newLaunch();
    const t = await connectorToken(who, { launch: l.value, cid: freeId, aud: null, scope: 'offline_access read/a' });
    const created = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', t.access_token)
      .send({ name: 'child-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const child = (await accesses(who)).find((x) => x.id === created.body.access.id);
    assert.deepEqual(child.clientData.oauth.launch, l.stored);
    assert.equal(child.clientData.oauth.dataGrantId, (await rowOf(who, t.access_token)).clientData.oauth.dataGrantId);
    // On the wire, the launch is shown to the personal access only: the
    // session's create answer, its list, and the child's own holder read the
    // access without it (the other oauth members kept).
    assert.equal(created.body.access.clientData?.oauth?.launch, undefined, 'create answer');
    assert.ok(created.body.access.clientData?.oauth?.dataGrantId != null, 'create answer keeps the grant link');
    const listed = await coreRequest.get('/' + who.username + '/accesses').set('Authorization', t.access_token);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const listedChild = listed.body.accesses.find((x) => x.id === created.body.access.id);
    assert.ok(listedChild != null && listedChild.clientData?.oauth?.launch === undefined, 'the session\'s list');
    const one = await coreRequest.get('/' + who.username + '/accesses/' + created.body.access.id).set('Authorization', t.access_token);
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.access.clientData?.oauth?.launch, undefined, 'the session\'s get');
    for (const token of [created.body.access.token, t.access_token]) {
      const info = await coreRequest.get('/' + who.username + '/access-info').set('Authorization', token);
      assert.equal(info.status, 200, JSON.stringify(info.body));
      assert.equal(info.body.clientData?.oauth?.launch, undefined, 'access-info');
      assert.ok(info.body.clientData?.oauth?.dataGrantId != null, 'access-info keeps the grant link');
    }
    // The personal access sees it on the child and on the session.
    assert.deepEqual((await accesses(who)).find((x) => x.id === created.body.access.id).clientData.oauth.launch, l.stored);
    // Created by a session without a launch: none.
    const plain = await connectorToken(who, { cid: freeId, aud: null, scope: 'offline_access read/a' });
    const c2 = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', plain.access_token)
      .send({ name: 'child-' + cuid(), permissions: [{ streamId: 'a', level: 'read' }] });
    assert.equal(c2.status, 201, JSON.stringify(c2.body));
    assert.equal(c2.body.access.clientData?.oauth?.launch, undefined);
  });

  it('[OLNC17] a re-authorization without launch: the new session has none, the earlier chain keeps its own', async () => {
    const who = await newUser();
    const l = newLaunch();
    const first = await connectorToken(who, { launch: l.value });
    const second = await connectorToken(who);
    assert.equal((await rowOf(who, second.access_token)).clientData.oauth.launch, undefined);
    assert.equal((await storage.getRefresh(platformDB, coreId(), second.refresh_token)).launch, undefined);
    const r = await refresh(first.refresh_token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual((await rowOf(who, r.body.access_token)).clientData.oauth.launch, l.stored);
    const r2 = await refresh(second.refresh_token);
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal((await rowOf(who, r2.body.access_token)).clientData.oauth.launch, undefined);
  });

  it('[OLNC18] audit rows carry the launch id, never the context nor the burn id', async () => {
    const who = await newUser();
    const l = newLaunch();
    const rows = await auditRows(async () => { await connectorToken(who, { launch: l.value }); });
    const launchId = crypto.createHash('sha256').update(l.burnId).digest('hex').slice(0, 16);
    const shown = rows.find((r) => r.event === 'oauth.consent.shown');
    const granted = rows.find((r) => r.event === 'oauth.consent.granted');
    assert.deepEqual([shown.record.launch, shown.record.launchId], [true, launchId]);
    assert.deepEqual([granted.record.launch, granted.record.launchId, granted.record.launchReach], [true, launchId, true]);
    const all = JSON.stringify(rows);
    for (const secret of [l.burnId, l.context.patient, l.value, 'For patient P']) assert.ok(!all.includes(secret), secret);
    // The refusals too.
    const rows2 = await auditRows(async () => { redirectedError(await authorize({ launch: l.value })); });
    const used = rows2.find((r) => r.event === 'oauth.consent.refused');
    assert.deepEqual([used.record.reason, used.record.launchId], ['launch-used', launchId]);
    assert.ok(!JSON.stringify(rows2).includes(l.burnId));
  });

  it('[OLNC19] an app-account client\'s `launch` is ignored, the hook installed', async () => {
    const appId = 'LncApp.' + cuid().slice(-10);
    await storage.setClient(platformDB, {
      clientId: appId,
      redirectUris: [REDIRECT_URI],
      scope: ['cmc:none'],
      grantTypes: ['authorization_code'],
      accountUserId: 'no-such-account',
      updatedAt: Date.now(),
    });
    clientIds.push(appId);
    const l = newLaunch();
    const e = redirectedError(await authorize({ cid: appId, scope: 'cmc:none', aud: null, launch: l.value }));
    assert.equal(e.error, 'invalid_scope', JSON.stringify(e));
    assert.equal(seen.verify.length, 0);
  });

  // --- Binding by account name (`subjectBinding: { account }`) ---

  const WRONG_ACCOUNT = { error: 'access_denied', error_description: 'this authorization was started for another account', reason: 'launch-wrong-account' };

  /** A launch bound by account name. */
  function namedLaunch (name) {
    return newLaunch({ subjectBinding: { account: name } });
  }

  async function aliasedAccess (who) {
    const res = await coreRequest.post('/' + who.username + '/accesses').set('Authorization', who.token)
      .send({ name: 'shared-' + cuid(), type: 'shared', randomAlias: true, permissions: [{ streamId: 'a', level: 'read' }] });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.access;
  }

  async function addressAlias (who) {
    const res = await coreRequest.post('/' + who.username + '/account/address-aliases').set('Authorization', who.token).send({});
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.addressAlias.alias;
  }

  /** `who` consents with a launch bound to `name`: /offer answers its texts, /accept passes, the launch is burnt. */
  async function passesAt (name, who) {
    const l = namedLaunch(name);
    const state = consentState(await authorize({ launch: l.value }));
    const o = await offer(state, who);
    assert.equal(o.status, 200, JSON.stringify(o.body));
    assert.deepEqual(o.body.launch, { display: l.answer.display });
    const a = await accept(state, who);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(await storage.isLaunchUsed(platformDB, l.burnId), true);
  }

  /** `who` is refused at /offer and /accept as for a digest mismatch; the launch is not burnt. */
  async function refusedAt (state, l, who) {
    const o = await offer(state, who);
    const a = await coreRequest.post('/oauth2/authorize/accept')
      .send({ state, username: who.username, userToken: who.token, grantedPermissions: [{ streamId: 'a', level: 'contribute' }] });
    for (const r of [o, a]) {
      assert.equal(r.status, 403, JSON.stringify(r.body));
      assert.deepEqual(r.body, WRONG_ACCOUNT);
    }
    assert.equal(await storage.isLaunchUsed(platformDB, l.burnId), false);
  }

  it('[OLNC20] binding by name: the current username, in any letter case, passes at /offer and /accept', async () => {
    const who = await newUser();
    await passesAt(who.username, who);
    await passesAt(who.username.toUpperCase(), who);
  });

  it('[OLNC21] binding by name: an access\'s alias and an address alias of the account pass', async () => {
    const who = await newUser();
    await passesAt((await aliasedAccess(who)).alias, who);
    await passesAt(await addressAlias(who), who);
  });

  it('[OLNC22] binding by name: a former username passes after a rename made between /authorize and /accept', async () => {
    const who = await newUser();
    const l = namedLaunch(who.username);
    const state = consentState(await authorize({ launch: l.value }));
    const newName = cuid();
    const renamed = await coreRequest.post('/' + who.username + '/account/change-username').set('Authorization', who.token).send({ newUsername: newName });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    const after = { ...who, username: newName };
    const o = await offer(state, after);
    assert.equal(o.status, 200, JSON.stringify(o.body));
    const a = await accept(state, after);
    assert.equal(a.status, 200, JSON.stringify(a.body));
  });

  it('[OLNC23] binding by name: an unknown name, another account\'s username or alias get the digest mismatch\'s 403; nothing written, the launch not burnt', async () => {
    const owner = await newUser();
    const other = await newUser();
    const othersAlias = (await aliasedAccess(other)).alias;
    const rows = await auditRows(async () => {
      for (const name of ['nobody-' + cuid(), other.username, othersAlias]) {
        const l = namedLaunch(name);
        await refusedAt(consentState(await authorize({ launch: l.value })), l, owner);
      }
    });
    assert.equal(rows.filter((r) => r.event === 'oauth.consent.refused' && r.record.reason === 'launch-wrong-account').length, 6);
    assert.ok(!(await accesses(owner)).some((x) => x.name === 'oauth-grant:' + connId || x.name === 'oauth:' + connId));
    // The same answer as a digest naming another account.
    const salt = 'salt-' + cuid();
    const d = newLaunch({ subjectBinding: { salt, digest: subjectDigest(salt, other.userId) } });
    await refusedAt(consentState(await authorize({ launch: d.value })), d, owner);
  });

  it('[OLNC24] binding by name: the name is in no state in clear, no session row, no refresh row, no audit row, no token answer', async () => {
    const who = await newUser();
    const name = await addressAlias(who);
    const l = namedLaunch(name.toUpperCase());
    const { verifier, challenge } = pkce();
    let state, t;
    const rows = await auditRows(async () => {
      state = consentState(await authorize({ launch: l.value, challenge }));
      const a = await accept(state, who);
      assert.equal(a.status, 200, JSON.stringify(a.body));
      const code = new URL(a.body.redirectTo).searchParams.get('code');
      const res = await coreRequest.post('/oauth2/token').type('form').send({
        grant_type: 'authorization_code', code, code_verifier: verifier, client_id: connId, redirect_uri: REDIRECT_URI, resource: RS_AUD,
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      t = res.body;
    });
    const decoded = Buffer.from(state.split('.')[0], 'base64url').toString('utf8');
    const session = await rowOf(who, t.access_token);
    const refreshRow = await storage.getRefresh(platformDB, coreId(), t.refresh_token);
    assert.deepEqual(session.clientData.oauth.launch, l.stored);
    for (const [where, text] of [['state', state + decoded], ['session', JSON.stringify(session)], ['refresh row', JSON.stringify(refreshRow)],
      ['audit', JSON.stringify(rows)], ['token answer', JSON.stringify(t)]]) {
      assert.ok(!text.toLowerCase().includes(name), where);
    }
  });

  it('[OLNC25] binding by name: an alias released between /authorize and /accept is refused', async () => {
    const who = await newUser();
    const access = await aliasedAccess(who);
    const l = namedLaunch(access.alias);
    const state = consentState(await authorize({ launch: l.value }));
    // Bound while the alias is held (the name is resolved, so cached, once).
    assert.equal((await offer(state, who)).status, 200);
    const del = await coreRequest.delete('/' + who.username + '/accesses/' + access.id).set('Authorization', who.token);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    await refusedAt(state, l, who);
  });
});
