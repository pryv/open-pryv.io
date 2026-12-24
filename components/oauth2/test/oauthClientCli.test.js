/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [OCLI] Operator CLI (`bin/oauth-client.js`), registry commands: the subject
 * type is an explicit choice at registration, changing it needs --yes, `list`
 * shows kind, status and subject type, legacy rows without one keep working.
 * The command functions run against an in-memory platform store.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const cli = require('../../../bin/oauth-client.js');
const extension = require('../src/extension.ts');
const scopeGrammar = require('../src/scopeGrammar.ts');
const offerRoute = require('../src/routes/offer.ts');
const { getClient, persistClient } = require('../src/clientRegistry.ts');
const { setClient } = require('../src/storage.ts');
const { verifySecret } = require('../src/clientSecret.ts');
const { checkRegistryClients } = require('../src/registryBootCheck.ts');
const { handleAuthorize } = require('../src/routes/authorize.ts');

const CONSENT_URL = 'https://consent.example.com/authorize';
const REDIRECT = 'https://app.example.com/redirect';
const AUD = 'https://resource.example.com/base';

function fakePlatform () {
  const kv = new Map();
  const state = new Map();
  return {
    async setPlatformKv (k, v) { kv.set(k, v); },
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvKeys (p) { return [...kv.keys()].filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return [...kv.entries()].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
    async setPlatformKvIfAbsent (k, v) { if (kv.has(k)) return false; kv.set(k, v); return true; },
    async replacePlatformKvIfValue (k, expected, next) {
      if (kv.get(k) !== expected) return false;
      if (next == null) kv.delete(k); else kv.set(k, next);
      return true;
    },
    async setAccessState (k, v, exp) { state.set(k, { value: v, expiresAt: exp }); },
    async getAccessState (k) { return state.get(k) ?? null; },
    async deleteAccessState (k) { state.delete(k); },
  };
}

function fakeConfig () {
  const m = { 'service:api': 'https://core.example.com', 'auth:adminAccessKey': 'admin-key', 'oauth:consentUrl': CONSENT_URL, 'oauth:stateKey': 'cli-test-state-key-0123456789abcdef', 'core:id': 'core-a' };
  return { get: (k) => m[k] };
}

const toy = {
  apiVersion: 1,
  name: 'toy-cli',
  scopeGrammar: {
    parse (s) {
      const tokens = s.split(/\s+/).filter((t) => t !== '');
      return { ok: true, tokens, offer: { permissions: tokens.map((t) => ({ streamId: t.replace('read/', ''), level: 'read' })) } };
    },
    echo: ({ requestedTokens }) => requestedTokens,
  },
};

/** Run a command function; returns { out, error } (the CLI exits 1 on error). */
async function run (fn, platform, argv) {
  const args = cli.parseArgs(argv);
  const lines = [];
  const log = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  let error = null;
  try {
    if (fn === cli.runCreateRegistry || fn === cli.runCreate) await fn(platform, args, persistClient, getClient);
    else await fn(platform, args, getClient, persistClient);
  } catch (err) {
    error = err;
  } finally {
    console.log = log;
  }
  return { out: lines.join('\n'), error };
}

function createArgs (id, extra = []) {
  return ['create-registry', id, '--redirect-uri', REDIRECT, '--scope', 'read/a', '--audience', AUD, ...extra];
}

async function authorizeAs (platform, clientId) {
  return new URL((await authorizeRes(platform, clientId)).headers.location);
}

/** The raw /authorize answer (status, headers, body). */
async function authorizeRes (platform, clientId) {
  const res = { statusCode: 200, headers: {}, body: '', setHeader (k, v) { this.headers[k.toLowerCase()] = v; }, end (b) { this.body = b ?? ''; } };
  await handleAuthorize({ config: fakeConfig(), platform })({
    method: 'GET',
    query: {
      client_id: clientId,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256',
      state: 's',
      scope: 'read/a',
      aud: AUD,
    },
  }, res);
  return res;
}

describe('[OCLI] operator CLI: registry clients', () => {
  let savedEnv;
  before(() => {
    savedEnv = { ...cli.cliEnv };
    cli.cliEnv.localUserId = async () => null;
    cli.cliEnv.hostingCoreOf = async () => null;
  });
  after(() => { Object.assign(cli.cliEnv, savedEnv); });
  beforeEach(() => {
    extension.setExtension(toy);
    scopeGrammar._resetForTests();
    offerRoute._resetForTests();
  });
  afterEach(() => extension._resetForTests());

  it('[OCLI1] create-registry without --subject-type: refused, both values named, no row', async () => {
    const platform = fakePlatform();
    const r = await run(cli.runCreateRegistry, platform, createArgs('Cli.one'));
    assert.match(r.error?.message ?? '', /--subject-type public\|pairwise is required \(no default\)/);
    assert.match(r.error.message, /public: the subject is the user's stable id/);
    assert.match(r.error.message, /pairwise: always an alias/);
    assert.equal(await getClient(platform, 'Cli.one'), null);
  });

  it('[OCLI2] an invalid value: the same message with the value quoted, no row', async () => {
    const platform = fakePlatform();
    const r = await run(cli.runCreateRegistry, platform, createArgs('Cli.two', ['--subject-type', 'per-user']));
    assert.match(r.error?.message ?? '', /is required \(no default\), got "per-user"/);
    assert.equal(await getClient(platform, 'Cli.two'), null);
  });

  it('[OCLI3] public: stored and echoed', async () => {
    const platform = fakePlatform();
    const r = await run(cli.runCreateRegistry, platform, createArgs('Cli.three', ['--subject-type', 'public']));
    assert.equal(r.error, null, r.error?.message);
    assert.equal((await getClient(platform, 'Cli.three')).subjectType, 'public');
    assert.match(r.out, /subject type: {2}public \(stable user id\)/);
    assert.doesNotMatch(r.out, /WARN/);
    assert.match(r.out, /features forbidden on its grants: webhooks, secretSharing, accessCreation/);
  });

  it('[OCLI4] pairwise: stored with no warning; /authorize serves it', async () => {
    const platform = fakePlatform();
    const r = await run(cli.runCreateRegistry, platform, createArgs('Cli.four', ['--subject-type', 'pairwise', '--allow-feature', 'webhooks']));
    assert.equal(r.error, null, r.error?.message);
    const row = await getClient(platform, 'Cli.four');
    assert.equal(row.subjectType, 'pairwise');
    assert.deepEqual(row.allowFeatures, ['webhooks']);
    assert.match(r.out, /subject type: {2}pairwise \(always an alias\)/);
    assert.doesNotMatch(r.out, /WARN/);
    assert.match(r.out, /features forbidden on its grants: secretSharing, accessCreation \(allowed: webhooks\)/);
    const loc = await authorizeAs(platform, 'Cli.four');
    assert.equal(loc.origin + loc.pathname, CONSENT_URL, loc.href);
    // An unknown feature is refused at registration.
    const bad = await run(cli.runCreateRegistry, platform, createArgs('Cli.four2', ['--subject-type', 'public', '--allow-feature', 'selfAudit']));
    assert.match(bad.error?.message ?? '', /allowFeatures may only list webhooks, secretSharing, accessCreation/);
  });

  it('[OCLI5] update --subject-type: same value a no-op, a change needs --yes, app-account refused', async () => {
    const platform = fakePlatform();
    await run(cli.runCreateRegistry, platform, createArgs('Cli.five', ['--subject-type', 'public']));
    const before = await getClient(platform, 'Cli.five');
    const same = await run(cli.runUpdate, platform, ['update', 'Cli.five', '--subject-type', 'public']);
    assert.equal(same.error, null, same.error?.message);
    assert.equal((await getClient(platform, 'Cli.five')).subjectType, 'public');
    assert.doesNotMatch(same.out, /NOTE/);
    // Nothing changed: no write, the row's version (and the consents in flight) kept.
    assert.equal((await getClient(platform, 'Cli.five')).updatedAt, before.updatedAt);
    assert.match(same.out, /client unchanged/);
    const refused = await run(cli.runUpdate, platform, ['update', 'Cli.five', '--subject-type', 'pairwise']);
    assert.equal(refused.error?.message, 'update: changing the subject type of "Cli.five" from public to pairwise affects every future consent; re-run with --yes');
    assert.equal((await getClient(platform, 'Cli.five')).subjectType, 'public');
    const applied = await run(cli.runUpdate, platform, ['update', 'Cli.five', '--subject-type', 'pairwise', '--yes']);
    assert.equal(applied.error, null, applied.error?.message);
    assert.equal((await getClient(platform, 'Cli.five')).subjectType, 'pairwise');
    assert.match(applied.out, /NOTE: existing grants keep their current subject/);
    assert.match(applied.out, /acknowledge it, at their next consent \(public to pairwise\)/);
    assert.ok((await getClient(platform, 'Cli.five')).updatedAt >= before.updatedAt);
    // App-account rows have no subject type.
    await persistClient(platform, { clientId: 'appacct', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: [] });
    const app = await run(cli.runUpdate, platform, ['update', 'appacct', '--subject-type', 'public']);
    assert.equal(app.error?.message, 'update: --subject-type applies to registry clients only');
  });

  it('[OCLI6] a legacy row without subject type: show trailer, boot WARN, read as public, update refused without the flag, suspend works', async () => {
    const platform = fakePlatform();
    await setClient(platform, {
      clientId: 'Cli.legacy',
      kind: 'registry',
      redirectUris: [REDIRECT],
      grantTypes: ['authorization_code'],
      tokenEndpointAuthMethod: 'none',
      scope: ['read/a'],
      allowedAudiences: [AUD],
      updatedAt: 1,
    });
    const shown = await run((p, a) => cli.runShow(p, a, getClient, () => ''), platform, ['show', 'Cli.legacy']);
    assert.match(shown.out, /subjectType: unset, reads as public \(set it with update --subject-type\)/);
    assert.equal(await checkRegistryClients(platform), 1);
    const loc = await authorizeAs(platform, 'Cli.legacy');
    assert.equal(loc.origin + loc.pathname, CONSENT_URL, loc.href);
    const upd = await run(cli.runUpdate, platform, ['update', 'Cli.legacy', '--name', 'Legacy']);
    assert.equal(upd.error?.message, 'update: this client has no subject type; pass --subject-type public|pairwise');
    const sus = await run(cli.runSetStatus, platform, ['suspend', 'Cli.legacy']);
    assert.equal(sus.error, null, sus.error?.message);
    assert.equal((await getClient(platform, 'Cli.legacy')).status, 'suspended');
    // Repaired on first touch: public is no change of mode, no --yes needed.
    await run(cli.runSetStatus, platform, ['resume', 'Cli.legacy']);
    const repaired = await run(cli.runUpdate, platform, ['update', 'Cli.legacy', '--subject-type', 'public']);
    assert.equal(repaired.error, null, repaired.error?.message);
    assert.equal((await getClient(platform, 'Cli.legacy')).subjectType, 'public');
  });

  it('[OCLI7] list: kind, status, subject type ("-" where none), origin and validation level per client', async () => {
    const platform = fakePlatform();
    await run(cli.runCreateRegistry, platform, createArgs('Cli.pub', ['--subject-type', 'public']));
    await run(cli.runCreateRegistry, platform, createArgs('Cli.pw', ['--subject-type', 'pairwise']));
    await persistClient(platform, { clientId: 'appacct', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: [] });
    await run(cli.runSetStatus, platform, ['suspend', 'Cli.pw']);
    const r = await run((p) => cli.runList(p, getClient), platform, ['list']);
    const lines = r.out.split('\n').sort();
    assert.deepEqual(lines, [
      'Cli.pub  registry  active  public  operator  appValidated',
      'Cli.pw  registry  suspended  pairwise  operator  appValidated',
      'appacct  app-account  active  -  operator  appValidated',
    ]);
  });

  it('[OCLI8] update applies the descriptive registry flags as create-registry parses them; "none" clears them', async () => {
    const platform = fakePlatform();
    await run(cli.runCreateRegistry, platform, createArgs('Cli.eight', ['--subject-type', 'public', '--contact', 'a@example.com', '--extra', 'k=1']));
    const r = await run(cli.runUpdate, platform, ['update', 'Cli.eight',
      '--policy-uri', 'https://app.example.com/policy', '--tos-uri', 'https://app.example.com/tos',
      '--contact', 'b@example.com', '--contact', 'c@example.com',
      '--extra', 'flag=true', '--extra', 'n=42', '--extra', 's=text',
      '--launch-type', 'standalone']);
    assert.equal(r.error, null, r.error?.message);
    assert.match(r.out, /client updated/);
    let row = await getClient(platform, 'Cli.eight');
    assert.equal(row.policyUri, 'https://app.example.com/policy');
    assert.equal(row.tosUri, 'https://app.example.com/tos');
    assert.deepEqual(row.contacts, ['b@example.com', 'c@example.com']);
    assert.deepEqual(row.tokenResponseExtras, { flag: true, n: 42, s: 'text' });
    assert.deepEqual(row.launchTypes, ['standalone']);
    // The same values again: nothing written.
    const again = await run(cli.runUpdate, platform, ['update', 'Cli.eight', '--tos-uri', 'https://app.example.com/tos', '--launch-type', 'standalone']);
    assert.match(again.out, /client unchanged/);
    // A malformed --extra is refused with the create-registry message, row kept.
    const bad = await run(cli.runUpdate, platform, ['update', 'Cli.eight', '--extra', 'novalue']);
    assert.equal(bad.error?.message, 'update: --extra expects key=value, got "novalue"');
    assert.deepEqual((await getClient(platform, 'Cli.eight')).tokenResponseExtras, { flag: true, n: 42, s: 'text' });
    const cleared = await run(cli.runUpdate, platform, ['update', 'Cli.eight',
      '--policy-uri', 'none', '--tos-uri', 'none', '--contact', 'none', '--extra', 'none', '--launch-type', 'none']);
    assert.equal(cleared.error, null, cleared.error?.message);
    row = await getClient(platform, 'Cli.eight');
    assert.equal(row.policyUri, undefined);
    assert.equal(row.tosUri, undefined);
    assert.deepEqual(row.contacts, []);
    assert.deepEqual(row.tokenResponseExtras, {});
    assert.deepEqual(row.launchTypes, []);
  });

  it('[OCLI9] --scope splits space-separated tokens on update, as on create-registry', async () => {
    const platform = fakePlatform();
    await run(cli.runCreateRegistry, platform, createArgs('Cli.nine', ['--subject-type', 'public', '--scope', 'read/b  read/c']));
    assert.deepEqual((await getClient(platform, 'Cli.nine')).scope, ['read/a', 'read/b', 'read/c']);
    const r = await run(cli.runUpdate, platform, ['update', 'Cli.nine', '--scope', 'read/x read/y', '--scope', 'read/z']);
    assert.equal(r.error, null, r.error?.message);
    assert.deepEqual((await getClient(platform, 'Cli.nine')).scope, ['read/x', 'read/y', 'read/z']);
    await persistClient(platform, { clientId: 'appacct', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: [] });
    await run(cli.runUpdate, platform, ['update', 'appacct', '--scope', 'openid offline_access']);
    assert.deepEqual((await getClient(platform, 'appacct')).scope, ['openid', 'offline_access']);
  });

  it('[OCLI10] an unknown flag, a value flag given bare, or a registry flag on an app-account client: refused, nothing written', async () => {
    const platform = fakePlatform();
    await run(cli.runCreateRegistry, platform, createArgs('Cli.ten', ['--subject-type', 'public']));
    const before = await getClient(platform, 'Cli.ten');
    const typo = await run(cli.runUpdate, platform, ['update', 'Cli.ten', '--polcy-uri', 'https://app.example.com/p']);
    assert.equal(typo.error?.message, 'update: unknown flag --polcy-uri');
    const bare = await run(cli.runUpdate, platform, ['update', 'Cli.ten', '--policy-uri']);
    assert.equal(bare.error?.message, 'update: --policy-uri requires a value');
    const bareName = await run(cli.runUpdate, platform, ['update', 'Cli.ten', '--name']);
    assert.equal(bareName.error?.message, 'update: --name requires a value');
    assert.deepEqual(await getClient(platform, 'Cli.ten'), before);
    const created = await run(cli.runCreateRegistry, platform, createArgs('Cli.ten2', ['--subject-type', 'public', '--launch', 'x']));
    assert.equal(created.error?.message, 'create-registry: unknown flag --launch');
    assert.equal(await getClient(platform, 'Cli.ten2'), null);
    await persistClient(platform, { clientId: 'appacct', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: [] });
    for (const flag of ['--policy-uri', '--tos-uri', '--contact', '--extra', '--launch-type', '--auth-method']) {
      const r = await run(cli.runUpdate, platform, ['update', 'appacct', flag, 'k=v']);
      assert.equal(r.error?.message, 'update: ' + flag + ' applies to registry clients only');
    }
  });

  it('[OCLI11] update --auth-method: the credentials follow the method, a new secret is shown once, none needs --yes', async () => {
    const { generateKeyPairSync } = require('node:crypto');
    const { kty, crv, x, y } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
    const jwks = JSON.stringify({ keys: [{ kty, crv, x, y }] });
    const platform = fakePlatform();
    // create-registry: a key set goes with private_key_jwt only, nothing written otherwise.
    for (const method of ['none', 'client_secret_basic']) {
      const c = await run(cli.runCreateRegistry, platform, createArgs('Cli.auth.k', ['--subject-type', 'public', '--auth-method', method, '--jwks-json', jwks]));
      assert.equal(c.error?.message, 'create-registry: --jwks-file / --jwks-json / --jwks-uri go with --auth-method private_key_jwt (this client uses ' + method + ')');
      assert.doesNotMatch(c.out, /client_secret:/);
      assert.equal(await getClient(platform, 'Cli.auth.k'), null);
    }
    await run(cli.runCreateRegistry, platform, createArgs('Cli.auth', ['--subject-type', 'public']));
    // A key set goes with private_key_jwt only.
    const stray = await run(cli.runUpdate, platform, ['update', 'Cli.auth', '--jwks-json', jwks]);
    assert.equal(stray.error?.message, 'update: --jwks-file / --jwks-json / --jwks-uri go with --auth-method private_key_jwt (this client uses none)');
    const noKeys = await run(cli.runUpdate, platform, ['update', 'Cli.auth', '--auth-method', 'private_key_jwt']);
    assert.equal(noKeys.error?.message, 'update: --auth-method private_key_jwt needs --jwks-file, --jwks-json or --jwks-uri');
    const badMethod = await run(cli.runUpdate, platform, ['update', 'Cli.auth', '--auth-method', 'client_secret_post']);
    assert.equal(badMethod.error?.message, 'update: --auth-method must be none, client_secret_basic or private_key_jwt');
    // none -> client_secret_basic: a secret minted, printed once, its hash stored.
    const toSecret = await run(cli.runUpdate, platform, ['update', 'Cli.auth', '--auth-method', 'client_secret_basic']);
    assert.equal(toSecret.error, null, toSecret.error?.message);
    assert.match(toSecret.out, /auth method: {3}client_secret_basic \(was none\)/);
    assert.match(toSecret.out, /client_secret: \S+\n {5}\(shown once: store it now\)/);
    let row = await getClient(platform, 'Cli.auth');
    assert.equal(row.tokenEndpointAuthMethod, 'client_secret_basic');
    // The secret printed is the one stored.
    const printed = toSecret.out.match(/client_secret: (\S+)/)[1];
    assert.equal(await verifySecret(printed, row.clientSecretHash), true);
    // The same method again rotates nothing.
    const same = await run(cli.runUpdate, platform, ['update', 'Cli.auth', '--auth-method', 'client_secret_basic']);
    assert.match(same.out, /client unchanged/);
    assert.equal((await getClient(platform, 'Cli.auth')).clientSecretHash, row.clientSecretHash);
    // -> private_key_jwt: the secret is dropped.
    const toJwt = await run(cli.runUpdate, platform, ['update', 'Cli.auth', '--auth-method', 'private_key_jwt', '--jwks-json', jwks]);
    assert.equal(toJwt.error, null, toJwt.error?.message);
    row = await getClient(platform, 'Cli.auth');
    assert.equal(row.tokenEndpointAuthMethod, 'private_key_jwt');
    assert.equal(row.clientSecretHash, undefined);
    assert.equal(row.jwks.keys.length, 1);
    // -> none: refused without --yes (row unchanged), applied with it, every credential dropped.
    const refused = await run(cli.runUpdate, platform, ['update', 'Cli.auth', '--auth-method', 'none']);
    assert.equal(refused.error?.message, 'update: changing the client authentication of "Cli.auth" from private_key_jwt to none ' +
      'makes it a public client (its refresh tokens are then redeemed without client authentication); re-run with --yes');
    assert.equal((await getClient(platform, 'Cli.auth')).tokenEndpointAuthMethod, 'private_key_jwt');
    const toNone = await run(cli.runUpdate, platform, ['update', 'Cli.auth', '--auth-method', 'none', '--yes']);
    assert.equal(toNone.error, null, toNone.error?.message);
    row = await getClient(platform, 'Cli.auth');
    assert.equal(row.tokenEndpointAuthMethod, 'none');
    assert.equal(row.clientSecretHash, undefined);
    assert.equal(row.jwks, undefined);
  });

  it('[OCLI12] rotate-secret: refused on a client whose auth method uses no secret, nothing written; works on a secret client', async () => {
    const { generateKeyPairSync } = require('node:crypto');
    const { kty, crv, x, y } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
    const platform = fakePlatform();
    await run(cli.runCreateRegistry, platform, createArgs('Cli.rs.none', ['--subject-type', 'public']));
    await run(cli.runCreateRegistry, platform, createArgs('Cli.rs.jwt', ['--subject-type', 'public', '--auth-method', 'private_key_jwt',
      '--jwks-json', JSON.stringify({ keys: [{ kty, crv, x, y }] })]));
    for (const [id, method] of [['Cli.rs.none', 'none'], ['Cli.rs.jwt', 'private_key_jwt']]) {
      const before = await getClient(platform, id);
      const r = await run(cli.runRotateSecret, platform, ['rotate-secret', id]);
      assert.equal(r.error?.message, 'rotate-secret: client "' + id + '" authenticates with ' + method + ', which uses no secret; ' +
        'to switch it to a secret, run update ' + id + ' --auth-method client_secret_basic');
      assert.doesNotMatch(r.out, /client_secret:/);
      assert.deepEqual(await getClient(platform, id), before);
    }
    await run(cli.runCreateRegistry, platform, createArgs('Cli.rs.sec', ['--subject-type', 'public', '--auth-method', 'client_secret_basic']));
    const first = (await getClient(platform, 'Cli.rs.sec')).clientSecretHash;
    const ok = await run(cli.runRotateSecret, platform, ['rotate-secret', 'Cli.rs.sec']);
    assert.equal(ok.error, null, ok.error?.message);
    const rotated = (await getClient(platform, 'Cli.rs.sec')).clientSecretHash;
    assert.notEqual(rotated, first);
    // The secret printed is the one stored.
    assert.equal(await verifySecret(ok.out.match(/client_secret: (\S+)/)[1], rotated), true);
    // An app-account row (no auth method stored) works as before.
    await persistClient(platform, { clientId: 'appacct', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: [] });
    const app = await run(cli.runRotateSecret, platform, ['rotate-secret', 'appacct']);
    assert.equal(app.error, null, app.error?.message);
    assert.equal(typeof (await getClient(platform, 'appacct')).clientSecretHash, 'string');
  });

  it('[OCLI13] update echoes the audience, insecure-redirect and feature flags it applies', async () => {
    const platform = fakePlatform();
    await run(cli.runCreateRegistry, platform, createArgs('Cli.echo', ['--subject-type', 'public']));
    const any = await run(cli.runUpdate, platform, ['update', 'Cli.echo', '--any-audience']);
    assert.equal(any.error, null, any.error?.message);
    assert.match(any.out, /audiences: {5}\(any audience\)/);
    const insecure = await run(cli.runUpdate, platform, ['update', 'Cli.echo', '--allow-insecure-redirect']);
    assert.match(insecure.out, /WARN plain-http redirect URIs allowed on non-loopback hosts/);
    const withdrawn = await run(cli.runUpdate, platform, ['update', 'Cli.echo', '--allow-insecure-redirect', 'false']);
    assert.match(withdrawn.out, /plain-http redirect URIs refused on non-loopback hosts/);
    const feature = await run(cli.runUpdate, platform, ['update', 'Cli.echo', '--allow-feature', 'webhooks']);
    assert.match(feature.out, /features forbidden on its grants: secretSharing, accessCreation \(allowed: webhooks\)/);
    const back = await run(cli.runUpdate, platform, ['update', 'Cli.echo', '--audience', AUD]);
    assert.match(back.out, new RegExp('audiences: {5}' + AUD.replace(/[.]/g, '\\.')));
    // Flags not given are not echoed.
    const name = await run(cli.runUpdate, platform, ['update', 'Cli.echo', '--name', 'Echo']);
    assert.doesNotMatch(name.out, /audiences:|plain-http|features forbidden/);
  });

  it('[OCLI14] show never prints the secret hash, only that a secret is set', async () => {
    const platform = fakePlatform();
    await run(cli.runCreateRegistry, platform, createArgs('Cli.show', ['--subject-type', 'public', '--auth-method', 'client_secret_basic']));
    const hash = (await getClient(platform, 'Cli.show')).clientSecretHash;
    const shown = await run((p, a) => cli.runShow(p, a, getClient, () => ''), platform, ['show', 'Cli.show']);
    assert.match(shown.out, /"clientSecretHash": "\(set\)"/);
    assert.doesNotMatch(shown.out, /\$2[aby]\$/);
    assert.equal(shown.out.includes(hash.slice(7, 20)), false);
    // A client without a secret shows no such field.
    await run(cli.runCreateRegistry, platform, createArgs('Cli.show2', ['--subject-type', 'public']));
    const plain = await run((p, a) => cli.runShow(p, a, getClient, () => ''), platform, ['show', 'Cli.show2']);
    assert.doesNotMatch(plain.out, /clientSecretHash/);
  });

  it('[OCLI15] create (app-account) refuses an unknown flag and a value flag given bare, before any lookup', async () => {
    const platform = fakePlatform();
    const typo = await run(cli.runCreate, platform, ['create', 'someone', '--redirect-uri', REDIRECT, '--scopes', 'x']);
    assert.equal(typo.error?.message, 'create: unknown flag --scopes');
    const registryOnly = await run(cli.runCreate, platform, ['create', 'someone', '--redirect-uri', REDIRECT, '--auth-method', 'client_secret_basic']);
    assert.equal(registryOnly.error?.message, 'create: unknown flag --auth-method');
    const bare = await run(cli.runCreate, platform, ['create', 'someone', '--redirect-uri']);
    assert.equal(bare.error?.message, 'create: --redirect-uri requires a value');
    assert.deepEqual(await platform.listPlatformKvKeys(''), []);
  });

  it('[OCLI16] --can-introspect: confidential clients only, on create-registry and update; "false" withdraws it', async () => {
    const platform = fakePlatform();
    const pub = await run(cli.runCreateRegistry, platform, createArgs('Cli.rs.pub', ['--subject-type', 'public', '--can-introspect']));
    assert.match(pub.error?.message ?? '', /--can-introspect needs a confidential client/);
    assert.equal(await getClient(platform, 'Cli.rs.pub'), null);
    const rs = await run(cli.runCreateRegistry, platform, createArgs('Cli.rs', ['--subject-type', 'public', '--auth-method', 'client_secret_basic', '--can-introspect']));
    assert.equal(rs.error, null, rs.error?.message);
    assert.match(rs.out, /introspection: allowed/);
    assert.equal((await getClient(platform, 'Cli.rs')).canIntrospect, true);
    const off = await run(cli.runUpdate, platform, ['update', 'Cli.rs', '--can-introspect', 'false']);
    assert.equal(off.error, null, off.error?.message);
    assert.equal((await getClient(platform, 'Cli.rs')).canIntrospect, undefined);
    const on = await run(cli.runUpdate, platform, ['update', 'Cli.rs', '--can-introspect']);
    assert.equal(on.error, null, on.error?.message);
    assert.equal((await getClient(platform, 'Cli.rs')).canIntrospect, true);
    await run(cli.runCreateRegistry, platform, createArgs('Cli.rs.none', ['--subject-type', 'public']));
    const refused = await run(cli.runUpdate, platform, ['update', 'Cli.rs.none', '--can-introspect']);
    assert.match(refused.error?.message ?? '', /--can-introspect needs a confidential client/);
    assert.equal((await getClient(platform, 'Cli.rs.none')).canIntrospect, undefined);
    const bad = await run(cli.runUpdate, platform, ['update', 'Cli.rs', '--can-introspect', 'maybe']);
    assert.match(bad.error?.message ?? '', /--can-introspect takes no value, or true \/ false/);
    // Made public with the role still set: kept (refused at run time), and said so.
    const toNone = await run(cli.runUpdate, platform, ['update', 'Cli.rs', '--auth-method', 'none', '--yes']);
    assert.equal(toNone.error, null, toNone.error?.message);
    assert.match(toNone.out, /WARN introspection role kept on a public client/);
    const silent = await run(cli.runUpdate, platform, ['update', 'Cli.rs', '--can-introspect', 'false']);
    assert.doesNotMatch(silent.out, /WARN introspection/);
  });

  it('[OCLI17] private_key_jwt: a two-key file (RS384 + ES384) with both algorithms pinned, lifetimes, offline access; show and update', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { generateKeyPairSync } = require('node:crypto');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey.export({ format: 'jwk' });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ocli17-')), 'jwks.json');
    fs.writeFileSync(file, JSON.stringify({ keys: [{ ...rsa, kid: 'rsa-1', alg: 'RS384', use: 'sig' }, { ...ec, kid: 'ec-1', alg: 'ES384' }] }));
    const platform = fakePlatform();
    const c = await run(cli.runCreateRegistry, platform, createArgs('Cli.pkj', [
      '--subject-type', 'public', '--auth-method', 'private_key_jwt', '--jwks-file', file,
      '--signing-alg', 'RS384', '--signing-alg', 'ES384', '--access-token-ttl', '300', '--refresh-token-ttl', '3600', '--offline-access', 'true',
    ]));
    assert.equal(c.error, null, c.error?.message);
    assert.match(c.out, /keys: {10}inline, 2 key\(s\); algorithms: RS384, ES384/);
    assert.match(c.out, /lifetimes: {5}access token ttl 300 s, refresh token ttl 3600 s/);
    let row = await getClient(platform, 'Cli.pkj');
    assert.deepEqual(row.tokenEndpointAuthSigningAlgs, ['RS384', 'ES384']);
    assert.deepEqual(row.jwks.keys.map((k) => [k.kid, k.kty, k.alg]), [['rsa-1', 'RSA', 'RS384'], ['ec-1', 'EC', 'ES384']]);
    assert.equal(row.accessTokenTTL, 300);
    assert.equal(row.offlineAccessAllowed, undefined, 'true is the default: not stored');
    const shown = await run((p, a) => cli.runShow(p, a, getClient, () => 'TP'), platform, ['show', 'Cli.pkj']);
    assert.match(shown.out, /"kid": "rsa-1",\n\s+"kty": "RSA",\n\s+"alg": "RS384",\n\s+"thumbprint": "TP"/);
    assert.match(shown.out, /"tokenEndpointAuthSigningAlgs"/);
    assert.match(shown.out, /assertion algorithms: RS384, ES384 \(pinned\)/);
    assert.doesNotMatch(shown.out, new RegExp(rsa.n.slice(0, 40)));
    // Refused: a pinned alg with no key, an unknown alg, a key set by reference over plain http, two key sources.
    const noKey = await run(cli.runUpdate, platform, ['update', 'Cli.pkj', '--signing-alg', 'ES256']);
    assert.match(noKey.error?.message ?? '', /no key of the jwks fits ES256/);
    const unknown = await run(cli.runUpdate, platform, ['update', 'Cli.pkj', '--signing-alg', 'PS256']);
    assert.match(unknown.error?.message ?? '', /--signing-alg must be one of ES256, ES384, RS256, RS384/);
    const http = await run(cli.runUpdate, platform, ['update', 'Cli.pkj', '--jwks-uri', 'http://keys.example.com/jwks']);
    assert.match(http.error?.message ?? '', /https/);
    const both = await run(cli.runUpdate, platform, ['update', 'Cli.pkj', '--jwks-uri', 'https://keys.example.com/jwks', '--jwks-file', file]);
    assert.match(both.error?.message ?? '', /--jwks-uri excludes/);
    // By reference: the inline set goes; then the pin, a lifetime, and offline access change.
    const byRef = await run(cli.runUpdate, platform, ['update', 'Cli.pkj', '--jwks-uri', 'https://keys.example.com/jwks', '--signing-alg', 'none',
      '--access-token-ttl', 'none', '--offline-access', 'false']);
    assert.equal(byRef.error, null, byRef.error?.message);
    assert.match(byRef.out, /offline access: withheld/);
    row = await getClient(platform, 'Cli.pkj');
    assert.equal(row.jwksUri, 'https://keys.example.com/jwks');
    assert.equal(row.jwks, undefined);
    assert.equal(row.tokenEndpointAuthSigningAlgs, undefined);
    assert.equal(row.accessTokenTTL, undefined);
    assert.equal(row.refreshTokenTTL, 3600);
    assert.equal(row.offlineAccessAllowed, false);
    // Moving to a secret drops the key reference.
    const toSecret = await run(cli.runUpdate, platform, ['update', 'Cli.pkj', '--auth-method', 'client_secret_basic']);
    assert.equal(toSecret.error, null, toSecret.error?.message);
    row = await getClient(platform, 'Cli.pkj');
    assert.equal(row.jwksUri, undefined);
    // Lifetimes: refused unless positive integers.
    const bad = await run(cli.runUpdate, platform, ['update', 'Cli.pkj', '--access-token-ttl', '-5']);
    assert.match(bad.error?.message ?? '', /--access-token-ttl takes a positive number of seconds/);
    // A key set given to a non-private_key_jwt registration is refused.
    const stray = await run(cli.runCreateRegistry, platform, createArgs('Cli.pkj2', ['--subject-type', 'public', '--signing-alg', 'ES384']));
    assert.match(stray.error?.message ?? '', /--signing-alg goes with --auth-method private_key_jwt/);
  });

  it('[OCLI18] rotate-secret --previous-valid-for: the replaced secret stays valid for the window, at most 30 days; without it, refused at once', async () => {
    const platform = fakePlatform();
    await run(cli.runCreateRegistry, platform, createArgs('Cli.rot', ['--subject-type', 'public', '--auth-method', 'client_secret_basic']));
    const first = (await getClient(platform, 'Cli.rot')).clientSecretHash;
    const tooLong = await run(cli.runRotateSecret, platform, ['rotate-secret', 'Cli.rot', '--previous-valid-for', String(31 * 24 * 3600)]);
    assert.match(tooLong.error?.message ?? '', /30 days/);
    const bad = await run(cli.runRotateSecret, platform, ['rotate-secret', 'Cli.rot', '--previous-valid-for', '1h']);
    assert.match(bad.error?.message ?? '', /number of seconds/);
    const typo = await run(cli.runRotateSecret, platform, ['rotate-secret', 'Cli.rot', '--grace', '60']);
    assert.match(typo.error?.message ?? '', /unknown flag --grace/);
    assert.equal((await getClient(platform, 'Cli.rot')).clientSecretHash, first, 'nothing written');
    const before = Date.now();
    const kept = await run(cli.runRotateSecret, platform, ['rotate-secret', 'Cli.rot', '--previous-valid-for', '86400']);
    assert.equal(kept.error, null, kept.error?.message);
    assert.match(kept.out, /previous secret is still accepted until/);
    let row = await getClient(platform, 'Cli.rot');
    assert.equal(row.previousSecretHash, first);
    assert.ok(row.previousSecretExpiresAt >= before + 86400 * 1000 && row.previousSecretExpiresAt <= Date.now() + 86400 * 1000);
    const shown = await run((p, a) => cli.runShow(p, a, getClient, () => ''), platform, ['show', 'Cli.rot']);
    assert.match(shown.out, /"previousSecretHash": "\(set\)"/);
    assert.match(shown.out, /previous secret: accepted until/);
    assert.doesNotMatch(shown.out, /\$2[aby]\$/);
    // Without the flag: no window, the replaced secret (and the older one) refused at once.
    const now = await run(cli.runRotateSecret, platform, ['rotate-secret', 'Cli.rot']);
    assert.equal(now.error, null, now.error?.message);
    assert.match(now.out, /previous secret is refused from now on/);
    row = await getClient(platform, 'Cli.rot');
    assert.equal(row.previousSecretHash, undefined);
    assert.equal(row.previousSecretExpiresAt, undefined);
  });

  it('[OCLI25] update --cmc-offer: several offers print the one-scope-stream-per-offer reminder; one offer does not', async () => {
    const platform = fakePlatform();
    await persistClient(platform, { clientId: 'appoffers', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: [] });
    const url = (t) => 'https://' + t + '@core.example.com/';
    const one = await run(cli.runUpdate, platform, ['update', 'appoffers', '--scope', 'cmc:a', '--cmc-offer', 'a=' + url('tok1')]);
    assert.equal(one.error, null, String(one.error));
    assert.doesNotMatch(one.out, /own scope stream/);
    const two = await run(cli.runUpdate, platform, ['update', 'appoffers', '--scope', 'cmc:a cmc:b',
      '--cmc-offer', 'a=' + url('tok1'), '--cmc-offer', 'b=' + url('tok2')]);
    assert.equal(two.error, null, String(two.error));
    assert.match(two.out, /publish each cmc offer on its own scope stream/);
    assert.match(two.out, /end each other's consent and sessions/);
    assert.deepEqual(Object.keys((await getClient(platform, 'appoffers')).cmcOffers).sort(), ['a', 'b']);
  });

  describe('[OCLIV] vetting status, registry profile, purge', () => {
    let saved;
    before(() => {
      saved = { ...cli.cliEnv };
      cli.cliEnv.logoHosts = async () => ['logos.example.com'];
      cli.cliEnv.platformRegions = async () => ['eu', 'us'];
    });
    after(() => { Object.assign(cli.cliEnv, saved); });

    const statusOf = async (platform, id) => (await getClient(platform, id)).status;

    it('[OCLI19] a change of redirect URIs, keys or scope moves an active registry client to review; --approve approves; the trail records each step', async () => {
      const platform = fakePlatform();
      await run(cli.runCreateRegistry, platform, createArgs('Cli.vet', ['--subject-type', 'public']));
      // A change the client was not vetted on: no review.
      let r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--name', 'Renamed']);
      assert.equal(r.error, null, r.error?.message);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'active');
      assert.equal((await getClient(platform, 'Cli.vet')).statusLog, undefined);
      // A new redirect URI: review, refused at /authorize.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--redirect-uri', REDIRECT, '--redirect-uri', REDIRECT + '2']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /status: {8}review \(redirectUris changed\)/);
      assert.match(r.out, /update Cli\.vet --approve/);
      let row = await getClient(platform, 'Cli.vet');
      assert.equal(row.status, 'review');
      assert.deepEqual(row.statusLog.map((e) => [e.from, e.to, e.reason, e.fields]), [['active', 'review', 'review', ['redirectUris']]]);
      assert.equal(typeof row.statusLog[0].by, 'string');
      // Never redirected: the registered redirect URIs are the unvetted change.
      const refused = await authorizeRes(platform, 'Cli.vet');
      assert.equal(refused.statusCode, 400);
      assert.equal(refused.headers.location, undefined);
      assert.match(refused.body, /this client is under review/);
      const shown = await run((p, a) => cli.runShow(p, a, getClient, () => ''), platform, ['show', 'Cli.vet']);
      assert.match(shown.out, /status: review since .* \(redirectUris changed\): refused at \/authorize/);
      // resume does not approve.
      r = await run(cli.runSetStatus, platform, ['resume', 'Cli.vet']);
      assert.match(r.error?.message ?? '', /under review .* update Cli\.vet --approve/);
      // A further change while under review is recorded, the status stays.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--scope', 'read/a read/b']);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'review');
      // Approved.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--approve']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /status: {8}active \(approved; no change\)/);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'active');
      const ok = await authorizeAs(platform, 'Cli.vet');
      assert.equal(ok.origin + ok.pathname, CONSENT_URL, ok.href);
      // A change approved in the same command: stays active, recorded.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--scope', 'read/a', '--approve']);
      assert.equal(r.error, null, r.error?.message);
      row = await getClient(platform, 'Cli.vet');
      assert.equal(row.status, 'active');
      assert.deepEqual(row.statusLog.map((e) => [e.from, e.to, e.reason, e.fields ?? null]), [
        ['active', 'review', 'review', ['redirectUris']],
        ['review', 'review', 'review', ['scope']],
        ['review', 'active', 'approve', null],
        ['active', 'active', 'approve', ['scope']],
      ]);
      // --approve with nothing to approve: no write.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--approve']);
      assert.match(r.out, /client unchanged/);
      // A key set change (auth method switch) counts too.
      const jwk = JSON.stringify({ keys: [crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' })] });
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--auth-method', 'private_key_jwt', '--jwks-json', jwk]);
      assert.equal(r.error, null, r.error?.message);
      assert.deepEqual((await getClient(platform, 'Cli.vet')).statusLog.at(-1).fields, ['jwks', 'tokenEndpointAuthMethod']);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'review');
      // Other vetted fields: lifetimes, features, introspection, audiences.
      for (const flags of [['--access-token-ttl', '600'], ['--allow-feature', 'webhooks'], ['--audience', AUD + '/2'], ['--offline-access', 'false']]) {
        r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', ...flags, '--approve']);
        assert.equal(r.error, null, flags.join(' ') + ': ' + r.error?.message);
        assert.equal((await getClient(platform, 'Cli.vet')).statusLog.at(-1).reason, 'approve', flags.join(' '));
      }
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--access-token-ttl', '300']);
      assert.deepEqual((await getClient(platform, 'Cli.vet')).statusLog.at(-1).fields, ['accessTokenTTL']);
      // Not vetted: the entry ceiling and the display texts.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--approve']);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'active');
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--max-entries', '5', '--description', 'x']);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'active');
      // Suspended: a change is recorded, the status kept; resume refuses it
      // until approved; the approval keeps the client suspended.
      r = await run(cli.runSetStatus, platform, ['suspend', 'Cli.vet']);
      assert.match(r.out, /purge-grants Cli\.vet --yes/);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--redirect-uri', REDIRECT]);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /approve it with update Cli\.vet --approve before resume/);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'suspended');
      r = await run(cli.runSetStatus, platform, ['resume', 'Cli.vet']);
      assert.match(r.error?.message ?? '', /changes to redirectUris of "Cli\.vet" were not approved/);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'suspended');
      r = await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--approve']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /status: {8}suspended \(approved; no change\): resume it/);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'suspended');
      r = await run(cli.runSetStatus, platform, ['resume', 'Cli.vet']);
      assert.equal(r.error, null, r.error?.message);
      assert.equal(await statusOf(platform, 'Cli.vet'), 'active');
      assert.deepEqual((await getClient(platform, 'Cli.vet')).statusLog.slice(-4).map((e) => [e.from, e.to, e.reason]), [
        ['active', 'suspended', 'suspend'], ['suspended', 'suspended', 'review'],
        ['suspended', 'suspended', 'approve'], ['suspended', 'active', 'resume'],
      ]);
      // A client suspended while under review stays unapproved after resume is asked.
      await run(cli.runUpdate, platform, ['update', 'Cli.vet', '--scope', 'read/b']);
      await run(cli.runSetStatus, platform, ['suspend', 'Cli.vet']);
      r = await run(cli.runSetStatus, platform, ['resume', 'Cli.vet']);
      assert.match(r.error?.message ?? '', /changes to scope .* were not approved/);
      // App-account clients have no vetting status: --approve is refused.
      await persistClient(platform, { clientId: 'appacct', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: [] });
      r = await run(cli.runUpdate, platform, ['update', 'appacct', '--approve']);
      assert.equal(r.error?.message, 'update: --approve applies to registry clients only');
      r = await run(cli.runUpdate, platform, ['update', 'appacct', '--redirect-uri', REDIRECT + '3']);
      assert.equal(await statusOf(platform, 'appacct'), undefined);
    });

    it('[OCLI23] a change of launch types moves an active registry client to review; a narrowing prints that live grants keep what they hold, with purge-grants', async () => {
      const platform = fakePlatform();
      await run(cli.runCreateRegistry, platform, createArgs('Cli.lt', ['--subject-type', 'public', '--scope', 'read/a read/b']));
      let r = await run(cli.runUpdate, platform, ['update', 'Cli.lt', '--launch-type', 'mcp']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /status: {8}review \(launchTypes changed\)/);
      assert.doesNotMatch(r.out, /live grants/);
      let row = await getClient(platform, 'Cli.lt');
      assert.equal(row.status, 'review');
      assert.deepEqual(row.statusLog.at(-1).fields, ['launchTypes']);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.lt', '--approve']);
      assert.equal(await statusOf(platform, 'Cli.lt'), 'active');
      // Removing it: review again, and live grants are not cut.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.lt', '--launch-type', 'none', '--scope', 'read/a']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /status: {8}review \(scope, launchTypes changed\)/);
      assert.match(r.out, /live grants: {3}keep what they were given \(scope, launchTypes narrowed\)/);
      assert.match(r.out, /purge-grants Cli\.lt --yes/);
      row = await getClient(platform, 'Cli.lt');
      assert.deepEqual(row.launchTypes, []);
      // A widening alone prints no purge hint, --any-audience (which clears
      // the audience list) included.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.lt', '--scope', 'read/a read/c', '--approve']);
      assert.doesNotMatch(r.out, /live grants/);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.lt', '--any-audience', '--approve']);
      assert.equal(r.error, null, r.error?.message);
      assert.doesNotMatch(r.out, /live grants/);
      // A row written before the field (no launchTypes at all): "none" is no change.
      const legacy = await getClient(platform, 'Cli.lt');
      delete legacy.launchTypes;
      await persistClient(platform, legacy);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.lt', '--launch-type', 'none']);
      assert.equal(r.error, null, r.error?.message);
      assert.equal(await statusOf(platform, 'Cli.lt'), 'active');
    });

    it('[OCLI24] --can-exchange: confidential clients with an audience list only; a vetted change (review unless --approve); show; "false" withdraws it with the purge hint', async () => {
      const platform = fakePlatform();
      let r = await run(cli.runCreateRegistry, platform, createArgs('Cli.x.pub', ['--subject-type', 'public', '--can-exchange']));
      assert.match(r.error?.message ?? '', /--can-exchange needs a confidential client/);
      assert.equal(await getClient(platform, 'Cli.x.pub'), null);
      r = await run(cli.runCreateRegistry, platform, ['create-registry', 'Cli.x.any', '--redirect-uri', REDIRECT, '--scope', 'read/a', '--any-audience',
        '--subject-type', 'public', '--auth-method', 'client_secret_basic', '--can-exchange']);
      assert.match(r.error?.message ?? '', /--can-exchange needs --audience/);
      assert.equal(await getClient(platform, 'Cli.x.any'), null);
      r = await run(cli.runCreateRegistry, platform, createArgs('Cli.x', ['--subject-type', 'public', '--auth-method', 'client_secret_basic', '--can-exchange']));
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /token exchange: allowed for the tokens issued for https:\/\/resource\.example\.com\/base/);
      assert.equal((await getClient(platform, 'Cli.x')).canExchange, true);
      const shown = await run((p, a) => cli.runShow(p, a, getClient, () => ''), platform, ['show', 'Cli.x']);
      assert.match(shown.out, /can exchange: {3}yes \(audiences: https:\/\/resource\.example\.com\/base\)/);
      // Withdrawn: a vetted change, and the derived sessions issued live on.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.x', '--can-exchange', 'false']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /token exchange: withdrawn/);
      assert.match(r.out, /status: {8}review \(canExchange changed\)/);
      assert.match(r.out, /live grants: {3}keep what they were given \(canExchange narrowed\)/);
      assert.match(r.out, /purge-grants Cli\.x --yes/);
      assert.equal((await getClient(platform, 'Cli.x')).canExchange, undefined);
      // Given back with --approve: active, the trail names the field.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.x', '--can-exchange', '--approve']);
      assert.equal(r.error, null, r.error?.message);
      assert.equal(await statusOf(platform, 'Cli.x'), 'active');
      assert.deepEqual((await getClient(platform, 'Cli.x')).statusLog.at(-1).fields, ['canExchange']);
      // The rules hold on update: --any-audience and a public method are refused while the role is on.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.x', '--any-audience']);
      assert.match(r.error?.message ?? '', /--can-exchange needs --audience/);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.x', '--auth-method', 'none', '--yes']);
      assert.match(r.error?.message ?? '', /--can-exchange needs a confidential client/);
      assert.equal((await getClient(platform, 'Cli.x')).tokenEndpointAuthMethod, 'client_secret_basic');
      r = await run(cli.runUpdate, platform, ['update', 'Cli.x', '--can-exchange', 'maybe']);
      assert.match(r.error?.message ?? '', /--can-exchange takes no value, or true \/ false/);
      // Registry clients only.
      await setClient(platform, { clientId: 'Cli.app', redirectUris: [REDIRECT], scope: ['pryv:read'], grantTypes: ['authorization_code'], updatedAt: 0 });
      r = await run(cli.runUpdate, platform, ['update', 'Cli.app', '--can-exchange']);
      assert.match(r.error?.message ?? '', /--can-exchange applies to registry clients only/);
    });

    it('[OAXC1] --can-exchange-access and --access-exchange-ttl: on create-registry and update, confidential clients with an audience list only, the lifetime within 90 days and with the role; show; "false" withdraws both', async () => {
      const platform = fakePlatform();
      const confidential = ['--subject-type', 'public', '--auth-method', 'client_secret_basic'];
      let r = await run(cli.runCreateRegistry, platform, createArgs('Cli.ax.pub', ['--subject-type', 'public', '--can-exchange-access']));
      assert.match(r.error?.message ?? '', /--can-exchange-access needs a confidential client/);
      r = await run(cli.runCreateRegistry, platform, ['create-registry', 'Cli.ax.any', '--redirect-uri', REDIRECT, '--scope', 'read/a', '--any-audience',
        ...confidential, '--can-exchange-access']);
      assert.match(r.error?.message ?? '', /--can-exchange-access needs --audience/);
      r = await run(cli.runCreateRegistry, platform, createArgs('Cli.ax.ttl', [...confidential, '--access-exchange-ttl', '3600']));
      assert.match(r.error?.message ?? '', /--access-exchange-ttl goes with --can-exchange-access/);
      r = await run(cli.runCreateRegistry, platform, createArgs('Cli.ax.long', [...confidential, '--can-exchange-access', '--access-exchange-ttl', '7776001']));
      assert.match(r.error?.message ?? '', /--access-exchange-ttl takes a positive number of seconds, at most 7776000/);
      for (const id of ['Cli.ax.pub', 'Cli.ax.any', 'Cli.ax.ttl', 'Cli.ax.long']) assert.equal(await getClient(platform, id), null);
      r = await run(cli.runCreateRegistry, platform, createArgs('Cli.ax', [...confidential, '--can-exchange-access', '--access-exchange-ttl', '2592000']));
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /access exchange: allowed, read-only sessions issued for https:\/\/resource\.example\.com\/base, lifetime 2592000 s at most/);
      let row = await getClient(platform, 'Cli.ax');
      assert.deepEqual([row.canExchangeAccess, row.accessExchangeTTL], [true, 2592000]);
      const shown = await run((p, a) => cli.runShow(p, a, getClient, () => ''), platform, ['show', 'Cli.ax']);
      assert.match(shown.out, /can exchange access: yes \(sessions issued for https:\/\/resource\.example\.com\/base; lifetime 2592000 s\)/);
      // Update: the lifetime (a vetted change), then none, then the role withdrawn.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.ax', '--access-exchange-ttl', '86400', '--approve']);
      assert.equal(r.error, null, r.error?.message);
      assert.equal((await getClient(platform, 'Cli.ax')).accessExchangeTTL, 86400);
      assert.deepEqual((await getClient(platform, 'Cli.ax')).statusLog.at(-1).fields, ['accessExchangeTTL']);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.ax', '--access-exchange-ttl', 'none', '--approve']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /lifetime its access-token lifetime at most/);
      assert.equal((await getClient(platform, 'Cli.ax')).accessExchangeTTL, undefined);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.ax', '--access-exchange-ttl', '600']);
      assert.equal(r.error, null, r.error?.message);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.ax', '--any-audience']);
      assert.match(r.error?.message ?? '', /--can-exchange-access needs --audience.*withdraw the role with --can-exchange-access false/);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.ax', '--can-exchange-access', 'false']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /access exchange: withdrawn/);
      assert.match(r.out, /live grants: {3}keep what they were given \(canExchangeAccess narrowed\)/);
      row = await getClient(platform, 'Cli.ax');
      assert.deepEqual([row.canExchangeAccess, row.accessExchangeTTL], [undefined, undefined]);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.ax', '--access-exchange-ttl', '600']);
      assert.match(r.error?.message ?? '', /--access-exchange-ttl goes with --can-exchange-access/);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.ax', '--access-exchange-ttl', 'soon']);
      assert.match(r.error?.message ?? '', /--access-exchange-ttl takes a positive number of seconds/);
      // Registry clients only.
      await setClient(platform, { clientId: 'Cli.ax.app', redirectUris: [REDIRECT], scope: ['pryv:read'], grantTypes: ['authorization_code'], updatedAt: 0 });
      r = await run(cli.runUpdate, platform, ['update', 'Cli.ax.app', '--can-exchange-access']);
      assert.match(r.error?.message ?? '', /--can-exchange-access applies to registry clients only/);
    });

    it('[OCLI20] the registry profile: localized name, description, software id, entry ceiling, regions, logo on an allowed host; show; none clears', async () => {
      const platform = fakePlatform();
      let r = await run(cli.runCreateRegistry, platform, createArgs('Cli.prof', [
        '--subject-type', 'public', '--localized-name', 'en=Health app', '--localized-name', 'fr=App santé',
        '--description', 'Reads your measurements.', '--software-id', 'health-app', '--max-entries', '50',
        '--region', 'eu', '--logo-uri', 'https://logos.example.com/app.png',
      ]));
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /max entries: {3}50 per authorization/);
      assert.match(r.out, /regions: {7}eu/);
      let row = await getClient(platform, 'Cli.prof');
      assert.deepEqual(row.name, { en: 'Health app', fr: 'App santé' });
      assert.equal(row.description, 'Reads your measurements.');
      assert.equal(row.softwareId, 'health-app');
      assert.equal(row.maxEntries, 50);
      assert.deepEqual(row.regions, ['eu']);
      assert.equal(row.logoUri, 'https://logos.example.com/app.png');
      assert.equal(row.status, 'active');
      const shown = await run((p, a) => cli.runShow(p, a, getClient, () => ''), platform, ['show', 'Cli.prof']);
      assert.match(shown.out, /regions: eu \(refused on the cores of any other region\)/);
      assert.match(shown.out, /max entries: {3}50 per authorization/);
      assert.doesNotMatch(shown.out, /logoUri: not served/);
      // Update: a localized description replaces the text; none clears.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.prof', '--localized-description', 'en=Reads.', '--localized-description', 'de=Liest.',
        '--max-entries', 'none', '--region', 'none', '--software-id', 'none', '--logo-uri', 'none', '--localized-name', 'none']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /max entries: {3}1000 per authorization \(platform bound\)/);
      row = await getClient(platform, 'Cli.prof');
      assert.deepEqual(row.description, { en: 'Reads.', de: 'Liest.' });
      for (const k of ['maxEntries', 'regions', 'softwareId', 'logoUri', 'name']) assert.equal(row[k], undefined, k);
      // None of these is vetted: still active.
      assert.equal(row.status, 'active');
      // A logo the allow-list no longer names: show says it is not served.
      await setClient(platform, { ...row, logoUri: 'https://old.example.com/a.png' });
      assert.match((await run((p, a) => cli.runShow(p, a, getClient, () => ''), platform, ['show', 'Cli.prof'])).out, /logoUri: not served/);
      // Refusals, nothing written.
      const refused = [
        [['--logo-uri', 'https://evil.example.com/a.png'], /--logo-uri: host "evil.example.com" is not in oauth.logoHosts \(logos.example.com\)/],
        [['--logo-uri', 'http://logos.example.com/a.png'], /--logo-uri: .* must be an https URL/],
        [['--region', 'mars'], /--region mars: not a region of this platform \(eu, us\)/],
        [['--description', 'x', '--localized-description', 'en=x'], /exclude each other/],
        [['--max-entries', '0'], /--max-entries takes a positive number/],
        [['--max-entries', '5000'], /maxEntries must be an integer from 1 to 1000/],
        [['--localized-name', 'en=a', '--localized-name', 'en=b'], /gives "en" twice/],
        [['--localized-name', 'english'], /expects <language>=<text>/],
        [['--localized-name', 'english=x'], /"english" is not a language code/],
        [['--region'], /--region requires a value/],
      ];
      const before = JSON.stringify(await getClient(platform, 'Cli.prof'));
      for (const [flags, re] of refused) {
        r = await run(cli.runUpdate, platform, ['update', 'Cli.prof', ...flags]);
        assert.match(r.error?.message ?? '(no error)', re, flags.join(' '));
      }
      assert.equal(JSON.stringify(await getClient(platform, 'Cli.prof')), before, 'nothing written');
      // App-account clients: regions and an allowed logo, no registry profile.
      await persistClient(platform, { clientId: 'appacct2', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: [] });
      r = await run(cli.runUpdate, platform, ['update', 'appacct2', '--region', 'us', '--logo-uri', 'https://logos.example.com/b.png']);
      assert.equal(r.error, null, r.error?.message);
      assert.deepEqual((await getClient(platform, 'appacct2')).regions, ['us']);
      r = await run(cli.runUpdate, platform, ['update', 'appacct2', '--software-id', 'x']);
      assert.equal(r.error?.message, 'update: --software-id applies to registry clients only');
    });

    it('[OCLI22] a registry row stored with an http logo stays writable: update and rotate-secret drop the logo and say so', async () => {
      const platform = fakePlatform();
      await run(cli.runCreateRegistry, platform, createArgs('Cli.oldlogo', ['--subject-type', 'public', '--auth-method', 'client_secret_basic']));
      const row = await getClient(platform, 'Cli.oldlogo');
      await setClient(platform, { ...row, logoUri: 'http://logos.example.com/old.png' });
      let r = await run(cli.runUpdate, platform, ['update', 'Cli.oldlogo', '--name', 'Renamed']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /logoUri cleared: http:\/\/logos\.example\.com\/old\.png \(not https: never served\)/);
      assert.equal((await getClient(platform, 'Cli.oldlogo')).logoUri, undefined);
      await setClient(platform, { ...(await getClient(platform, 'Cli.oldlogo')), logoUri: 'http://logos.example.com/old.png' });
      r = await run(cli.runRotateSecret, platform, ['rotate-secret', 'Cli.oldlogo']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /logoUri cleared/);
      assert.equal((await getClient(platform, 'Cli.oldlogo')).logoUri, undefined);
    });

    it('[OCLI21] purge-grants needs --yes, runs this core\'s purge and prints the counts; revoke points to it', async () => {
      const platform = fakePlatform();
      const asked = [];
      const purge = async (id) => { asked.push(id); return { accounts: 2, grants: 2, sessions: 3, accesses: 6, refreshTokens: 1 }; };
      const exec = async (argv) => {
        const args = cli.parseArgs(argv);
        const lines = [];
        const log = console.log;
        console.log = (...a) => { lines.push(a.join(' ')); };
        try { await cli.runPurgeGrants(platform, args, purge); return { out: lines.join('\n'), error: null }; } catch (error) { return { out: lines.join('\n'), error }; } finally { console.log = log; }
      };
      let r = await exec(['purge-grants', 'Cli.gone']);
      assert.match(r.error?.message ?? '', /refuses to run without --yes/);
      r = await exec(['purge-grants', 'Cli.gone', '--yes', '--all']);
      assert.match(r.error?.message ?? '', /unknown flag --all/);
      r = await exec(['purge-grants', '--yes']);
      assert.match(r.error?.message ?? '', /<clientId> required/);
      assert.deepEqual(asked, []);
      r = await exec(['purge-grants', 'Cli.gone', '--yes']);
      assert.equal(r.error, null, r.error?.message);
      assert.deepEqual(asked, ['Cli.gone']);
      assert.match(r.out, /grants deleted: {8}2/);
      assert.match(r.out, /sessions deleted: {6}3/);
      assert.match(r.out, /refresh tokens ended: {2}1/);
      assert.match(r.out, /run it on every core/);
      await run(cli.runCreateRegistry, platform, createArgs('Cli.rev', ['--subject-type', 'public']));
      const lines = [];
      const log = console.log;
      console.log = (...a) => { lines.push(a.join(' ')); };
      try { await cli.runRevoke(platform, cli.parseArgs(['revoke', 'Cli.rev', '--yes']), async () => {}); } finally { console.log = log; }
      assert.match(lines.join('\n'), /purge-grants Cli\.rev --yes/);
    });

    it('[BQOC1] revoke, revoke-key and unrevoke-key refuse "--yes false"; revoke of an unknown client is refused; the help lists --launch-type as vetted', async () => {
      const platform = fakePlatform();
      await run(cli.runCreateRegistry, platform, createArgs('Cli.bq', ['--subject-type', 'public']));
      const removed = [];
      const exec = async (fn, argv, op) => {
        const lines = [];
        const log = console.log;
        console.log = (...a) => { lines.push(a.join(' ')); };
        try { await fn(platform, cli.parseArgs(argv), op); return { out: lines.join('\n'), error: null }; } catch (error) { return { out: lines.join('\n'), error }; } finally { console.log = log; }
      };
      const remove = async (p, id) => { removed.push(id); };
      const jkt = 'A'.repeat(43);
      for (const no of [[], ['--yes', 'false'], ['--yes', 'no']]) {
        let r = await exec(cli.runRevoke, ['revoke', 'Cli.bq', ...no], remove);
        assert.match(r.error?.message ?? '', /refuses to run without --yes \(operator-revoke is a footgun\)$/, no.join(' '));
        r = await exec(cli.runRevokeKey, ['revoke-key', jkt, ...no], remove);
        assert.match(r.error?.message ?? '', /refuses to run without --yes/, no.join(' '));
        r = await exec(cli.runUnrevokeKey, ['unrevoke-key', jkt, ...no], remove);
        assert.match(r.error?.message ?? '', /refuses to run without --yes/, no.join(' '));
      }
      assert.deepEqual(removed, [], 'nothing revoked');
      assert.notEqual(await getClient(platform, 'Cli.bq'), null);
      // A mistyped id: refused, nothing written.
      let r = await exec(cli.runRevoke, ['revoke', 'Cli.bqq', '--yes'], remove);
      assert.match(r.error?.message ?? '', /revoke: no client "Cli\.bqq"/);
      assert.doesNotMatch(r.out, /OK/);
      assert.deepEqual(removed, []);
      r = await exec(cli.runRevoke, ['revoke', 'Cli.bq', '--yes', 'true'], remove);
      assert.equal(r.error, null, r.error?.message);
      assert.deepEqual(removed, ['Cli.bq']);
      r = await exec(cli.runRevokeKey, ['revoke-key', jkt, '--yes'], remove);
      assert.equal(r.error, null, r.error?.message);
      assert.deepEqual(removed, ['Cli.bq', jkt]);
      let help = '';
      cli.printUsage({ write: (s) => { help += s; } });
      assert.match(help.replace(/\n/g, ' '), /vetted fields \(--redirect-uri[^)]*--launch-type/);
    });

    it('[OPUC2] --audience takes a per-user entry on create-registry and update; other placements are refused with the accepted form; template-from prints it and says it is valid on every core', async () => {
      const platform = fakePlatform();
      const perUser = 'https://{username}.example.com/adapter/calendar/api';
      for (const bad of ['https://example.com/{username}/api', 'https://x.{username}.example.com/api']) {
        const r = await run(cli.runCreateRegistry, platform, ['create-registry', 'Cli.pu.bad', '--redirect-uri', REDIRECT, '--scope', 'read/a', '--audience', bad, '--subject-type', 'public']);
        assert.match(r.error?.message ?? '', /the accepted form is https:\/\/\{username\}\.<host>/, bad);
        assert.equal(await getClient(platform, 'Cli.pu.bad'), null);
      }
      let r = await run(cli.runCreateRegistry, platform, ['create-registry', 'Cli.pu', '--redirect-uri', REDIRECT, '--scope', 'read/a', '--audience', AUD, '--subject-type', 'public']);
      assert.equal(r.error, null, r.error?.message);
      // Adding a per-user entry: a change of what the client may reach (vetted), no narrowing.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.pu', '--audience', AUD, '--audience', perUser]);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /status: {8}review \(allowedAudiences changed\)/);
      assert.doesNotMatch(r.out, /live grants/);
      assert.deepEqual((await getClient(platform, 'Cli.pu')).allowedAudiences, [AUD, perUser]);
      await run(cli.runUpdate, platform, ['update', 'Cli.pu', '--approve']);
      // Removing it: a narrowing, with the purge hint.
      r = await run(cli.runUpdate, platform, ['update', 'Cli.pu', '--audience', AUD, '--approve']);
      assert.equal(r.error, null, r.error?.message);
      assert.match(r.out, /allowedAudiences narrowed/);
      assert.match(r.out, /purge-grants Cli\.pu --yes/);
      r = await run(cli.runUpdate, platform, ['update', 'Cli.pu', '--audience', 'https://{username}.example.com/{username}']);
      assert.match(r.error?.message ?? '', /not a valid per-user audience/);
      // template-from: the entry as stored, and the note.
      await run(cli.runUpdate, platform, ['update', 'Cli.pu', '--audience', perUser, '--approve']);
      const out = [];
      const err = [];
      const [log, error] = [console.log, console.error];
      console.log = (...a) => { out.push(a.join(' ')); };
      console.error = (...a) => { err.push(a.join(' ')); };
      try { await cli.runTemplateFrom(platform, cli.parseArgs(['template-from', 'Cli.pu']), getClient); } finally { console.log = log; console.error = error; }
      assert.match(out.join('\n'), /allowedAudiences: \["https:\/\/\{username\}\.example\.com\/adapter\/calendar\/api"\]/);
      assert.match(err.join('\n'), /a per-user entry \(\{username\} as the first host label\) is valid on every core/);
    });
  });

  describe('account binding', () => {
    const { generateKeyPairSync } = require('node:crypto');
    const { bindClientIfAbsent, getClientBinding } = require('../src/storage.ts');
    const jwk = () => {
      const { kty, crv, x, y } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
      return JSON.stringify({ keys: [{ kty, crv, x, y }] });
    };
    const boundArgs = (id, extra = []) => createArgs(id, ['--subject-type', 'public', '--auth-method', 'private_key_jwt', '--jwks-json', jwk(),
      '--grant-type', 'authorization_code', '--grant-type', 'client_credentials', '--account-binding', ...extra]);

    async function capture (fn) {
      const out = [];
      const log = console.log;
      console.log = (...a) => { out.push(a.join(' ')); };
      let error = null;
      try { await fn(); } catch (err) { error = err; } finally { console.log = log; }
      return { out: out.join('\n'), error };
    }

    it('[CCB8] [ABND6] --account-binding on create-registry and update, show, unbind (refused with a live grant or on another core, --force); every text says the operator binds, none the first consent', async () => {
      const platform = fakePlatform();
      const created = await run(cli.runCreateRegistry, platform, boundArgs('Cli.bound'));
      assert.equal(created.error, null, created.error?.message);
      assert.equal((await getClient(platform, 'Cli.bound')).accountBinding, true);
      assert.match(created.out, /account binding: serves the account named with bind \(client_credentials on its grant\); no account can consent before/);
      assert.match(created.out, /NEXT STEP: name the account, on its home core:\n {11}node bin\/oauth-client.js bind Cli.bound --username <name>/);
      const texts = [created.out];
      // The registry rules apply: a secret client cannot be bound.
      const secretOne = await run(cli.runCreateRegistry, platform, createArgs('Cli.bound2', ['--subject-type', 'public', '--auth-method', 'client_secret_basic',
        '--grant-type', 'authorization_code', '--account-binding']));
      assert.match(secretOne.error?.message ?? '', /an account binding needs private_key_jwt/);
      assert.equal(await getClient(platform, 'Cli.bound2'), null);

      // show: not bound yet, then the bound account (user id and core, no username).
      const show = () => capture(() => cli.runShow(platform, cli.parseArgs(['show', 'Cli.bound']), getClient, () => 'tp'));
      const unbound = (await show()).out;
      texts.push(unbound);
      assert.match(unbound, /account binding: yes; not bound yet: no account can consent until bind names one/);
      await bindClientIfAbsent(platform, 'Cli.bound', { userId: 'u-bound', coreId: 'core-a', boundAt: Date.parse('2026-01-02T03:04:05Z') });
      assert.match((await show()).out, /account binding: yes; bound to user id u-bound \(core core-a, since 2026-01-02T03:04:05.000Z\)/);

      // unbind: refused while the account holds a live grant, or when this core cannot tell.
      const saved = { ...cli.cliEnv };
      const audited = [];
      cli.cliEnv.auditUnbound = async (clientId, userId) => { audited.push([clientId, userId]); };
      try {
        cli.cliEnv.liveRegistryGrant = async () => true;
        let r = await capture(() => cli.runUnbind(platform, cli.parseArgs(['unbind', 'Cli.bound'])));
        assert.match(r.error?.message ?? '', /still holds a live grant of "Cli.bound"/);
        assert.match(r.error?.message ?? '', /its refresh\ntokens are refused from then on/);
        texts.push(r.error?.message ?? '');
        cli.cliEnv.liveRegistryGrant = async () => null;
        r = await capture(() => cli.runUnbind(platform, cli.parseArgs(['unbind', 'Cli.bound'])));
        assert.match(r.error?.message ?? '', /not hosted on\nthis core/);
        assert.notEqual(await getClientBinding(platform, 'Cli.bound'), null);
        assert.deepEqual(audited, []);
        r = await capture(() => cli.runUnbind(platform, cli.parseArgs(['unbind', 'Cli.bound', '--force'])));
        assert.equal(r.error, null, r.error?.message);
        assert.match(r.out, /binding released: Cli.bound \(was user id u-bound, core core-a\)/);
        texts.push(r.out);
        assert.match(r.out, /no account can consent to this client until bind names one/);
        assert.match(r.out, /--force: what still lives for the former account, and for how long:/);
        assert.match(r.out, /refresh tokens and unexchanged codes: refused from now on \(invalid_grant\), on every core/);
        assert.match(r.out, /sessions already issued by a consent or a refresh: they end within the client's access-token/);
        assert.match(r.out, /NEXT STEP: remove its grant and sessions on the former account's home core \(core core-a\):\n {5}node bin\/oauth-client.js purge-grants Cli.bound --yes/);
        assert.equal(await getClientBinding(platform, 'Cli.bound'), null);
        assert.deepEqual(audited, [['Cli.bound', 'u-bound']]);
        // Nothing bound: said, nothing done.
        r = await capture(() => cli.runUnbind(platform, cli.parseArgs(['unbind', 'Cli.bound'])));
        assert.match(r.error?.message ?? '', /no account is bound to client "Cli.bound"/);
        // No live grant on the account's home core: released without --force.
        await bindClientIfAbsent(platform, 'Cli.bound', { userId: 'u-two', coreId: 'core-a', boundAt: 1 });
        cli.cliEnv.liveRegistryGrant = async () => false;
        r = await capture(() => cli.runUnbind(platform, cli.parseArgs(['unbind', 'Cli.bound'])));
        assert.equal(r.error, null, r.error?.message);
        assert.equal(await getClientBinding(platform, 'Cli.bound'), null);
      } finally {
        Object.assign(cli.cliEnv, saved);
      }

      // update: withdrawing the flag is a vetted change (review unless --approve); setting it again too.
      const off = await run(cli.runUpdate, platform, ['update', 'Cli.bound', '--account-binding', 'false', '--grant-type', 'authorization_code']);
      assert.equal(off.error, null, off.error?.message);
      let row = await getClient(platform, 'Cli.bound');
      assert.equal(row.accountBinding, undefined);
      assert.equal(row.status, 'review');
      assert.match(off.out, /account binding: withdrawn/);
      assert.match(off.out, /accountBinding narrowed/);
      const on = await run(cli.runUpdate, platform, ['update', 'Cli.bound', '--account-binding', '--grant-type', 'authorization_code',
        '--grant-type', 'client_credentials', '--approve']);
      assert.equal(on.error, null, on.error?.message);
      row = await getClient(platform, 'Cli.bound');
      assert.equal(row.accountBinding, true);
      assert.equal(row.status, 'active');
      texts.push(on.out);
      for (const t of texts) assert.doesNotMatch(t, /first (account|consent)|next account consenting/, t);
    });

    it('[ABND8] update --account-binding: the bind step is printed while no account is bound, never once one is', async () => {
      const platform = fakePlatform();
      assert.equal((await run(cli.runCreateRegistry, platform, boundArgs('Cli.upd'))).error, null);
      // The flag withdrawn then set again: the second update prints the binding lines.
      const update = async () => {
        const off = await run(cli.runUpdate, platform, ['update', 'Cli.upd', '--account-binding', 'false', '--grant-type', 'authorization_code']);
        assert.equal(off.error, null, off.error?.message);
        return await run(cli.runUpdate, platform, ['update', 'Cli.upd', '--account-binding', '--grant-type', 'authorization_code',
          '--grant-type', 'client_credentials', '--approve']);
      };
      const before = await update();
      assert.equal(before.error, null, before.error?.message);
      assert.match(before.out, /NEXT STEP: name the account, on its home core:\n {11}node bin\/oauth-client.js bind Cli.upd --username <name>/);
      await bindClientIfAbsent(platform, 'Cli.upd', { userId: 'u-upd', coreId: 'core-a', boundAt: 1 });
      const after = await update();
      assert.equal(after.error, null, after.error?.message);
      assert.match(after.out, /bound to user id u-upd \(core core-a\): no bind needed/);
      assert.doesNotMatch(after.out, /NEXT STEP: name the account/);
    });

    it('[CCB13] bind names the account before any consent: first writer wins, idempotent for the same account, refused for another or an unbound row', async () => {
      const platform = fakePlatform();
      assert.equal((await run(cli.runCreateRegistry, platform, boundArgs('Cli.pre'))).error, null);
      assert.match((await run(cli.runCreateRegistry, platform, boundArgs('Cli.pre2'))).out, /NEXT STEP: name the account, on its home core/);
      await run(cli.runCreateRegistry, platform, createArgs('Cli.free', ['--subject-type', 'public']));
      const saved = { ...cli.cliEnv };
      const audited = [];
      cli.cliEnv.localUserId = async (u) => ({ alice: 'u-alice', bob: 'u-bob' })[u] ?? null;
      cli.cliEnv.hostingCoreOf = async (u) => (u === 'remote' ? 'core-b' : null);
      cli.cliEnv.config = async () => ({ get: (k) => (k === 'core:id' ? 'core-a' : undefined) });
      cli.cliEnv.auditBound = async (clientId, userId) => { audited.push([clientId, userId]); };
      const bind = (argv) => capture(() => cli.runBind(platform, cli.parseArgs(argv), getClient));
      try {
        assert.match((await bind(['bind', 'Cli.pre'])).error?.message ?? '', /--username <name> required/);
        assert.match((await bind(['bind', 'Cli.free', '--username', 'alice'])).error?.message ?? '', /not registered with --account-binding/);
        assert.match((await bind(['bind', 'Cli.none', '--username', 'alice'])).error?.message ?? '', /no client "Cli.none"/);
        assert.match((await bind(['bind', 'Cli.pre', '--username', 'remote'])).error?.message ?? '', /hosted on core "core-b": run bind on that core/);
        assert.match((await bind(['bind', 'Cli.pre', '--username', 'ghost'])).error?.message ?? '', /not found on this core/);
        assert.equal(await getClientBinding(platform, 'Cli.pre'), null);
        let r = await bind(['bind', 'Cli.pre', '--username', 'alice']);
        assert.equal(r.error, null, r.error?.message);
        assert.match(r.out, /client bound: Cli.pre serves alice \(user id u-alice, core core-a\)/);
        assert.equal((await getClientBinding(platform, 'Cli.pre')).userId, 'u-alice');
        assert.deepEqual(audited, [['Cli.pre', 'u-alice']]);
        r = await bind(['bind', 'Cli.pre', '--username', 'alice']);
        assert.equal(r.error, null, r.error?.message);
        assert.match(r.out, /already bound to alice/);
        assert.equal(audited.length, 1);
        r = await bind(['bind', 'Cli.pre', '--username', 'bob']);
        assert.match(r.error?.message ?? '', /bound to another account \(user id u-alice, core core-a\); release it with unbind first/);
        assert.equal((await getClientBinding(platform, 'Cli.pre')).userId, 'u-alice');
      } finally {
        Object.assign(cli.cliEnv, saved);
      }
    });

    it('[OCCF1] every command that checks its flags takes --config <file> or --config=<file> (the core\'s configuration): bind, unbind, update and the others run with it; bare, it is refused', async () => {
      const platform = fakePlatform();
      const cfg = ['--config', '/etc/pryv/core.yml'];
      assert.equal((await run(cli.runCreateRegistry, platform, boundArgs('Cli.cfg', cfg))).error, null);
      const saved = { ...cli.cliEnv };
      cli.cliEnv.localUserId = async (u) => (u === 'alice' ? 'u-alice' : null);
      cli.cliEnv.config = async () => ({ get: (k) => (k === 'core:id' ? 'core-a' : undefined) });
      cli.cliEnv.auditBound = async () => {};
      cli.cliEnv.auditUnbound = async () => {};
      cli.cliEnv.liveRegistryGrant = async () => false;
      cli.cliEnv.purgeClientGrants = async () => ({ grants: 0, sessions: 0, accesses: 0, accounts: 0, refreshTokens: 0 });
      try {
        let r = await capture(() => cli.runBind(platform, cli.parseArgs(['bind', 'Cli.cfg', '--username', 'alice', ...cfg]), getClient));
        assert.equal(r.error, null, r.error?.message);
        assert.match(r.out, /client bound: Cli.cfg serves alice/);
        r = await capture(() => cli.runUnbind(platform, cli.parseArgs(['unbind', 'Cli.cfg', ...cfg])));
        assert.equal(r.error, null, r.error?.message);
        assert.match(r.out, /binding released: Cli.cfg/);
        r = await run(cli.runUpdate, platform, ['update', 'Cli.cfg', '--name', 'Configured', ...cfg]);
        assert.equal(r.error, null, r.error?.message);
        assert.equal((await getClient(platform, 'Cli.cfg')).clientName, 'Configured');
        r = await capture(() => cli.runPurgeGrants(platform, cli.parseArgs(['purge-grants', 'Cli.cfg', '--yes', ...cfg]), cli.cliEnv.purgeClientGrants));
        assert.equal(r.error, null, r.error?.message);
        // The others refuse for their own reasons, never the flag.
        for (const [fn, argv] of [
          [cli.runCreate, ['create', 'nobody', '--redirect-uri', REDIRECT, ...cfg]],
          [cli.runRotateSecret, ['rotate-secret', 'Cli.cfg', ...cfg]],
          [cli.runRejectSubmission, ['reject-submission', 'Cli.cfg', '--digest', 'd', '--reason', 'r', ...cfg]],
        ]) {
          const res = fn === cli.runRejectSubmission ? await capture(() => fn(platform, cli.parseArgs(argv))) : await run(fn, platform, argv);
          assert.doesNotMatch(res.error?.message ?? '', /--config/, argv[0]);
        }
        // `--config=<file>`, the form boiler also reads, is the same flag.
        assert.equal(cli.parseArgs(['update', 'Cli.cfg', '--config=/etc/pryv/core.yml']).flagsScalar.config, '/etc/pryv/core.yml');
        r = await run(cli.runUpdate, platform, ['update', 'Cli.cfg', '--name', 'Configured again', '--config=/etc/pryv/core.yml']);
        assert.equal(r.error, null, r.error?.message);
        assert.equal((await getClient(platform, 'Cli.cfg')).clientName, 'Configured again');
        r = await capture(() => cli.runUnbind(platform, cli.parseArgs(['unbind', 'Cli.cfg', '--config'])));
        assert.match(r.error?.message ?? '', /unbind: --config requires a value/);
      } finally {
        Object.assign(cli.cliEnv, saved);
      }
    });
  });
});
