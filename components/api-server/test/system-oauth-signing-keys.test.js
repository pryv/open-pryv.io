/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');

/**
 * [PSSK] the OpenID Connect signing keys of the platform as one sealed row:
 * the rotation acts through the administration API (generate, promote,
 * retire, their waits and `force`), OpenID Connect turned on without a
 * restart, the gates, a row the store holds that this core refuses, the cores
 * of an earlier release, the command line, and the leak canary on the private
 * key. [PSXO] the OAuth extension's options as an early platform secret.
 */

const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');
const crypto = require('node:crypto');
const { withMemoryConfig, withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const pc = require('business/src/platformConfig/index.ts');
const secrets = require('business/src/platformConfig/secrets.ts');
const bootCache = require('business/src/platformConfig/bootCache.ts');
const row = require('business/src/platformConfig/signingKeysRow.ts');
const { updateSealedEntry } = require('business/src/platformConfig/sealedUpdate.ts');
const signingKeys = require('oauth2/src/signingKeys.ts');

/* global initTests, initCore, coreRequest, assert */

const MIN = 60 * 1000;
const KEY = 'oauth.signingKeys';
const XO_KEY = 'oauth.extensionOptions';
const FEATURE = row.PLATFORM_SIGNING_KEYS_FEATURE;
const base = '/system/admin/oauth/signing-keys';

/**
 * The audit storage that keeps the platform trail. Asserted, never a silent
 * skip: the test configuration audits, and both engines of the gates
 * (PostgreSQL, SQLite) keep the trail.
 */
function platformTrail (config) {
  const storage = require('storages').auditStorage;
  assert.equal(config.get('audit:active'), true, 'the test configuration audits');
  assert.equal(storage?.acceptsPlatformTrail?.(), true, 'the audit storage keeps the platform trail (PostgreSQL and SQLite both do)');
  const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
  return { storage, PLATFORM_TRAIL_USER_ID };
}

describe('[PSSK] OpenID Connect signing keys of the platform through the API', function () {
  this.timeout(180000);
  let db, adminKey, coreId, config, keys;
  const roleUsers = [];
  const addedCores = [];
  const touchedCores = new Map();

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.oauthSigningKeys.get')) await require('api-server/src/methods/systemAdminOauthKeys.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    keys = { 'auth:keyRoot': adminKey };
    await reset();
  });

  async function reset () {
    for (const prefix of [pc.ROW_PREFIX, pc.HISTORY_PREFIX, pc.CORE_ROW_PREFIX, pc.CORE_HISTORY_PREFIX, pc.CORE_RESTART_REV_PREFIX]) {
      for (const { key } of await db.listPlatformKvEntries(prefix)) await db.deletePlatformKv(key);
    }
    await pc.loadScope(config, db, coreId);
    signingKeys._resetForTests();
  }

  afterEach(async () => {
    await reset();
    for (const id of roleUsers.splice(0)) await db.deletePlatformKv('admin-role/' + id);
    for (const id of addedCores.splice(0)) await db.deleteCoreInfo(id);
  });
  after(async () => {
    await reset();
    for (const [id, info] of touchedCores) await db.setCoreInfo(id, info);
  });

  async function session (role, { mfaAt = Date.now() } = {}) {
    const userId = uniqueName('pssk', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000, expiresAt: null });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }

  /** Every listed core reads the row and loaded the current revision (as a running platform of this release does). */
  async function coresCurrent () {
    const rev = await pc.currentRev(db);
    for (const info of await db.getAllCoreInfos()) {
      if (typeof info?.id !== 'string' || addedCores.includes(info.id)) continue;
      if (!Array.isArray(info.features) || !info.features.includes(FEATURE)) {
        if (!touchedCores.has(info.id)) touchedCores.set(info.id, info);
        await db.setCoreInfo(info.id, { ...info, features: [FEATURE] });
      }
      await db.setPlatformKv(pc.CORE_REV_PREFIX + info.id, JSON.stringify({ rev, at: Date.now() }));
    }
  }
  async function addCore (id, info = {}) {
    addedCores.push(id);
    await db.setCoreInfo(id, { id, ip: null, ipv6: null, cname: null, hosting: null, available: false, ...info });
  }
  const post = async (act, body = {}, auth = adminKey) => {
    await coresCurrent();
    return coreRequest.post(base + '/' + act).set('authorization', auth).send(body);
  };
  const get = () => coreRequest.get(base).set('authorization', adminKey);
  /** The stored list opened here (the test holds the key root). */
  const opened = async () => {
    const e = await pc.getEntry(db, KEY);
    if (e == null) return null;
    const o = secrets.open('platform', coreId, KEY, e.value, e.updatedAt, secrets.openingKey('platform', config));
    return o.value;
  };
  /** Moves the times of the stored keys back (as if the waits had passed), through the same sealed update. */
  const backdate = async (ms) => {
    await updateSealedEntry(db, 'platform', coreId, KEY, config, (list) => list.map((e) => {
      const out = { ...e, createdAt: e.createdAt - ms };
      if (e.signingSince != null) out.signingSince = e.signingSince - ms;
      if (e.signedUntil != null) out.signedUntil = e.signedUntil - ms;
      return out;
    }), { kind: 'cli', coreId });
    await pc.loadScope(config, db, coreId);
  };
  const jwksKids = async () => {
    const res = await coreRequest.get('/oauth2/jwks');
    return res.status === 200 ? res.body.keys.map((k) => k.kid) : res.status;
  };
  /** An id_token-like JWT signed as the signer does it now, and verified against the JWK Set this core serves. */
  const signedKid = async () => {
    const key = signingKeys.loadSigningKeys(config)[0];
    const jwt = signingKeys.signJwt(key, { iss: 'https://pssk.example.com', sub: 's' });
    const [h, p, s] = jwt.split('.');
    const kid = JSON.parse(Buffer.from(h, 'base64url').toString()).kid;
    const jwk = (await coreRequest.get('/oauth2/jwks')).body.keys.find((k) => k.kid === kid);
    assert.ok(jwk != null, 'the signing key is published');
    assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + p), { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(s, 'base64url')), 'verified with the published key');
    return kid;
  };

  it('[PSSK2] the first key generated on an empty platform turns OpenID Connect on without a restart: discovery, JWK Set, an id_token verified with it', async () => {
    await withMemoryConfig(keys, async () => {
      assert.equal((await coreRequest.get('/.well-known/openid-configuration')).status, 404, 'off: no key');
      assert.equal(await jwksKids(), 404);
      const started = Date.now();
      const res = await post('generate');
      const took = Date.now() - started;
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(took < 30000, 'generated in ' + took + ' ms');
      assert.equal(res.body.stored.length, 1);
      assert.deepEqual(Object.keys(res.body.stored[0]).sort(), ['createdAt', 'kid', 'signing', 'signingSince', 'thumbprint']);
      assert.equal(res.body.stored[0].signing, true);
      assert.equal(res.body.kid, res.body.stored[0].kid);
      assert.match(res.body.warnings?.[0] ?? '', /turns OpenID Connect on/);
      assert.deepEqual(res.body.effective, [{ kid: res.body.kid, thumbprint: res.body.thumbprint, signing: true, source: 'store' }]);
      assert.equal(res.body.applied, true);
      assert.equal(res.body.oidc, true);
      const discovery = await coreRequest.get('/.well-known/openid-configuration');
      assert.equal(discovery.status, 200, discovery.text);
      assert.match(discovery.body.jwks_uri ?? '', /\/oauth2\/jwks$/);
      assert.deepEqual(await jwksKids(), [res.body.kid]);
      assert.equal(await signedKid(), res.body.kid);
      const view = await get();
      assert.equal(view.status, 200);
      assert.deepEqual(view.body.waits, row.signingKeysWaits(config));
      assert.ok(view.body.cores.some((c) => c.coreId === coreId && c.readsRow === true), JSON.stringify(view.body.cores));
    });
  });

  it('[PSSK3] the rotation: a second key published, its promotion refused before the wait and with a core behind, then accepted (forced, or the wait over); tokens carry it; the former retired after the id_token lifetime; the JWK Set at each step', async () => {
    await withMemoryConfig(keys, async () => {
      const first = (await post('generate')).body.kid;
      const second = await post('generate');
      assert.equal(second.status, 200, JSON.stringify(second.body));
      const kid2 = second.body.kid;
      assert.deepEqual(second.body.stored.map((k) => [k.kid, k.signing]), [[first, true], [kid2, false]]);
      assert.equal(second.body.warnings, undefined);
      assert.deepEqual(await jwksKids(), [first, kid2], 'published, not signing');
      assert.equal(await signedKid(), first);
      // Too early.
      const early = await post('promote', { kid: kid2 });
      assert.equal(early.status, 409, JSON.stringify(early.body));
      assert.equal(early.body.error.id, 'oauth-signing-key-not-published');
      assert.ok(early.body.error.data.secondsLeft > 0 && early.body.error.data.secondsLeft <= row.signingKeysWaits(config).publishSeconds);
      // The wait over, but a core did not load the current revision.
      await backdate(10 * MIN);
      await addCore('pssk-behind', { release: '2.0.0-test', features: [FEATURE] });
      const behind = await post('promote', { kid: kid2 });
      assert.equal(behind.status, 409, JSON.stringify(behind.body));
      assert.equal(behind.body.error.id, 'oauth-signing-key-not-published');
      assert.deepEqual(behind.body.error.data.cores, ['pssk-behind']);
      assert.equal(behind.body.error.data.secondsLeft, 0);
      // Forced: accepted, recorded.
      const forced = await post('promote', { kid: kid2, force: true });
      assert.equal(forced.status, 200, JSON.stringify(forced.body));
      assert.deepEqual(forced.body.overridden, ['not-published']);
      assert.deepEqual(forced.body.stored.map((k) => [k.kid, k.signing]), [[kid2, true], [first, false]]);
      await db.deleteCoreInfo('pssk-behind');
      addedCores.splice(addedCores.indexOf('pssk-behind'), 1);
      assert.deepEqual(await jwksKids(), [kid2, first]);
      assert.equal(await signedKid(), kid2, 'tokens now carry the new kid');
      // The former key: retired once the id_tokens it signed expired.
      const tooSoon = await post('retire', { kid: first });
      assert.equal(tooSoon.status, 409, JSON.stringify(tooSoon.body));
      assert.equal(tooSoon.body.error.id, 'oauth-signing-key-in-use');
      assert.equal(tooSoon.body.error.data.last, false);
      assert.ok(tooSoon.body.error.data.secondsLeft > 0);
      await backdate(70 * MIN);
      const retired = await post('retire', { kid: first });
      assert.equal(retired.status, 200, JSON.stringify(retired.body));
      assert.equal(retired.body.overridden, undefined, 'not forced');
      assert.deepEqual(retired.body.stored.map((k) => k.kid), [kid2]);
      assert.deepEqual(await jwksKids(), [kid2]);
      // A third key, the wait over, every core current: promoted without force.
      const third = (await post('generate')).body.kid;
      await backdate(10 * MIN);
      const promoted = await post('promote', { kid: third });
      assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
      assert.equal(promoted.body.stored[0].kid, third);
      assert.equal(promoted.body.overridden, undefined);
    });
  });

  it('[PSSK4] owner only with a recent second factor; pinned, switched off, no key root, the lockdown refused; four keys at most; the signing key and the last key', async () => {
    await withMemoryConfig(keys, async () => {
      const operator = await session('operator');
      const refused = await post('generate', {}, operator);
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.permission, 'config:security');
      const stale = await session('owner', { mfaAt: Date.now() - 60 * MIN });
      assert.equal((await post('generate', {}, stale)).body.error?.data?.stepUp, true);
      const owner = await session('owner');
      const first = await post('generate', {}, owner);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      await withMemoryConfig({ 'platform:configStore:localOnly': [KEY] }, async () => {
        assert.equal((await post('generate')).body.error?.id, 'platform-config-pinned');
      });
      await withMemoryConfig({ 'platform:configStore:secrets': false }, async () => {
        assert.equal((await post('generate')).body.error?.id, 'platform-config-secrets-off');
      });
      await withMemoryConfig({ 'auth:keyRoot': null }, async () => {
        assert.equal((await post('generate')).body.error?.id, 'platform-config-key-root-unset');
      });
      await withInjectedConfig({ admin: { lockdown: { capabilities: { oauthClients: 'readonly' } } } }, async () => {
        assert.equal((await post('generate')).body.error?.id, 'admin-lockdown-capability');
        assert.equal((await get()).status, 200, 'reads go on');
      });
      await withInjectedConfig({ admin: { lockdown: { platformConfig: { readonly: [KEY] } } } }, async () => {
        assert.equal((await post('generate')).body.error?.id, 'admin-lockdown-key');
      });
      await withInjectedConfig({ admin: { lockdown: { capabilities: { config: 'readonly' } } } }, async () => {
        const res = await post('retire', { kid: first.body.kid });
        assert.equal(res.status, 403, JSON.stringify(res.body));
      });
      assert.equal((await opened()).length, 1, 'nothing written by a refused act');
      // Four at most.
      for (let i = 0; i < 3; i++) assert.equal((await post('generate')).status, 200);
      const full = await post('generate');
      assert.equal(full.status, 409);
      assert.equal(full.body.error.id, 'oauth-signing-keys-full');
      // The key that signs: neither promoted again nor retired while another exists.
      assert.equal((await post('promote', { kid: first.body.kid })).body.error?.id, 'invalid-operation');
      assert.equal((await post('retire', { kid: first.body.kid })).body.error?.id, 'invalid-operation');
      assert.equal((await post('retire', { kid: 'no-such-kid' })).status, 404);
      assert.equal((await post('promote', {})).status, 400, 'a kid is needed');
      assert.equal((await post('promote', { kid: first.body.kid, other: 1 })).status, 400, 'unknown parameter');
      // A stale revision.
      const rev = (await get()).body.rev;
      assert.equal((await post('generate', { ifRev: rev - 1 })).body.error?.id, 'platform-config-rev-moved');
      // Down to the last key, then only forced.
      const list = await opened();
      for (const e of list.slice(1)) assert.equal((await post('retire', { kid: e.kid })).status, 200, 'never signed: retired at once');
      const last = await post('retire', { kid: first.body.kid });
      assert.equal(last.status, 409, JSON.stringify(last.body));
      assert.equal(last.body.error.id, 'oauth-signing-key-in-use');
      assert.equal(last.body.error.data.last, true);
      const gone = await post('retire', { kid: first.body.kid, force: true });
      assert.equal(gone.status, 200, JSON.stringify(gone.body));
      assert.deepEqual(gone.body.overridden, ['last-key']);
      assert.match(gone.body.warnings?.[0] ?? '', /no stored signing key left/);
      assert.equal(await pc.getEntry(db, KEY), null);
      assert.equal(await jwksKids(), 404, 'off again');
    });
  });

  it('[PSSK8] a row put straight into the store with a bad PEM or naming a file is not applied: this core keeps its files\' keys; a valid row sealed under another key root is not opened, served, signed with nor changed', async () => {
    await withMemoryConfig(keys, async () => {
      const material = secrets.openingKey('platform', config);
      for (const value of [[{ kid: 'k', privateKeyPem: 'garbage', createdAt: 1 }], [{ kid: 'k', privateKeyFile: '/etc/passwd', createdAt: 1 }]]) {
        const at = Date.now();
        await db.setPlatformKv(pc.ROW_PREFIX + KEY, pc.serialize({ key: KEY, value: secrets.seal('platform', coreId, KEY, value, at, material), updatedAt: at, updatedBy: { kind: 'cli', coreId } }));
        await pc.loadScope(config, db, coreId);
        const why = (await pc.notAppliedRows(config, db)).get(KEY);
        assert.equal(why?.reason, 'secret-damaged', JSON.stringify(why));
        assert.deepEqual(config.get('oauth:signingKeys'), [], 'the files\' value stays');
        assert.equal(await jwksKids(), 404);
        const view = await get();
        assert.equal(view.body.applied, false);
        assert.equal(view.body.notAppliedReason, 'secret-damaged');
      }
    });
    // A valid list, sealed under another key root (another platform's, or this one's before a change of root).
    let otherMaterial;
    await withMemoryConfig({ 'auth:keyRoot': 'pssk8-another-root-' + 'r'.repeat(32) }, async () => { otherMaterial = secrets.openingKey('platform', config); });
    const pem = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    await withMemoryConfig(keys, async () => {
      const at = Date.now();
      const value = [{ kid: 'pssk8-other', privateKeyPem: pem, createdAt: at - 60 * MIN, signingSince: at - 60 * MIN }];
      await db.setPlatformKv(pc.ROW_PREFIX + KEY, pc.serialize({ key: KEY, value: secrets.seal('platform', coreId, KEY, value, at, otherMaterial), updatedAt: at, updatedBy: { kind: 'cli', coreId } }));
      await pc.loadScope(config, db, coreId);
      const raw = await db.getPlatformKv(pc.ROW_PREFIX + KEY);
      const rev = await pc.currentRev(db);
      const view = await get();
      assert.equal(view.status, 200, JSON.stringify(view.body));
      assert.equal(view.body.stored, null, 'the row does not open here');
      assert.equal(view.body.storedNotOpened?.reason, 'secret-key', JSON.stringify(view.body.storedNotOpened));
      assert.equal(view.body.applied, false);
      assert.deepEqual(view.body.effective, [], 'this core uses its files\' keys (none in the test configuration)');
      assert.deepEqual(config.get('oauth:signingKeys'), [], 'the files\' value stays');
      assert.equal(await jwksKids(), 404, 'the stored key is not published');
      for (const [act, body] of [['generate', {}], ['generate', { force: true }], ['retire', { kid: 'pssk8-other', force: true }], ['promote', { kid: 'pssk8-other', force: true }]]) {
        const res = await post(act, body);
        assert.equal(res.status, 409, act + ': ' + JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'platform-config-secret-unreadable');
        assert.equal(res.body.error.data.reason, 'secret-key');
      }
      assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + KEY), raw, 'the row is never changed');
      // `post` records each core's revision (not a platform-config write): the revision stays.
      assert.equal(await pc.currentRev(db), rev, 'nothing written');
      assert.ok(!JSON.stringify(view.body).includes(pem.split('\n')[1]));
    });
  });

  it('[PSSK9] a core of an earlier release (it does not read the row) refuses generate and promote, unless forced', async () => {
    await withMemoryConfig(keys, async () => {
      const first = (await post('generate')).body.kid;
      await addCore('pssk-old', { release: '2.0.0-rc.110' });
      const gen = await post('generate');
      assert.equal(gen.status, 409, JSON.stringify(gen.body));
      assert.equal(gen.body.error.id, 'oauth-signing-keys-cores-behind');
      assert.deepEqual(gen.body.error.data.cores, ['pssk-old']);
      const forced = await post('generate', { force: true });
      assert.equal(forced.status, 200);
      assert.deepEqual(forced.body.overridden, ['cores-behind']);
      await backdate(10 * MIN);
      assert.equal((await post('promote', { kid: forced.body.kid })).body.error?.id, 'oauth-signing-keys-cores-behind');
      const view = await get();
      const old = view.body.cores.find((c) => c.coreId === 'pssk-old');
      assert.deepEqual({ release: old.release, readsRow: old.readsRow }, { release: '2.0.0-rc.110', readsRow: false });
      assert.ok(first != null);
    });
  });

  it('[PSKR1] while a change of the key root is declared: every act refused (409, API and command line) unless forced, the forced act warned and recorded', async () => {
    const { KEY_ROOT_CHECK_ROW } = require('business/src/keys/keyRootGuard.ts');
    const { keyRootCheck, forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = nodePath.resolve(require.resolve('api-server/package.json'), '../../../');
    const audit = require('audit').default;
    const valid = audit.validApiCall;
    const records = [];
    audit.validApiCall = async function (context, result) { records.push(JSON.stringify(context.auditIntegrityPayload ?? null)); return await valid.call(this, context, result); };
    const cli = (args) => {
      const res = spawnSync('node', [nodePath.join(root, 'bin/platform-config.js'), ...args], {
        cwd: root, env: { ...process.env, ...childStorageEngineEnv(), auth__keyRoot: adminKey, core__id: coreId }, encoding: 'utf8', timeout: 90000
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };
    const before = await db.getPlatformKv(KEY_ROOT_CHECK_ROW);
    try {
      await withMemoryConfig(keys, async () => {
        const first = (await post('generate')).body.kid;
        assert.equal((await get()).body.keyRootChangeDeclared, false);
        const c1 = keyRootCheck(adminKey);
        const c2 = keyRootCheck('pskr1-a-new-key-root-' + 'n'.repeat(24));
        await db.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1, c2], writtenAt: Date.now(), coreId, change: { from: c1, to: c2, startedAt: Date.now(), by: coreId } }));
        assert.equal((await get()).body.keyRootChangeDeclared, true, 'the view says so (the portal names it in its force dialog)');
        const raw = await db.getPlatformKv(pc.ROW_PREFIX + KEY);
        for (const [act, body] of [['generate', {}], ['promote', { kid: first }], ['retire', { kid: first }]]) {
          const res = await post(act, body);
          assert.equal(res.status, 409, act + ': ' + JSON.stringify(res.body));
          assert.equal(res.body.error.id, 'platform-config-key-root-change-declared');
          assert.match(res.body.error.message, /A change of the key root is declared: the OpenID Connect signing keys would be sealed .* repeat with `force: true`/);
          assert.deepEqual(res.body.error.data, { key: KEY });
        }
        await coresCurrent();
        const refused = cli(['signing-keys', 'generate']);
        assert.equal(refused.status, 1, refused.stdout);
        assert.match(refused.stderr, /refused \(platform-config-key-root-change-declared\): A change of the key root is declared: the OpenID Connect signing keys .* repeat with --force/);
        assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + KEY), raw, 'nothing written');
        const forced = await post('generate', { force: true });
        assert.equal(forced.status, 200, JSON.stringify(forced.body));
        assert.deepEqual(forced.body.overridden, ['key-root-change']);
        assert.ok(forced.body.warnings?.some((w) => /written during a declared change of the key root \(forced\)/.test(w)), JSON.stringify(forced.body));
        assert.ok(records.some((r) => r.includes('"keyRootChangeDeclared":true') && r.includes('"force":true')), 'the forced act is recorded as such');
        await coresCurrent();
        const cliForced = cli(['signing-keys', 'retire', forced.body.kid, '--force']);
        assert.equal(cliForced.status, 0, cliForced.stderr);
        assert.match(cliForced.stdout, /forced past: key-root-change/);
        assert.match(cliForced.stderr, /written during a declared change of the key root \(forced\)/);
        assert.deepEqual((await opened()).map((e) => e.kid), [first]);
      });
    } finally {
      audit.validApiCall = valid;
      if (before == null) await db.deletePlatformKv(KEY_ROOT_CHECK_ROW);
      else await db.setPlatformKv(KEY_ROOT_CHECK_ROW, before);
      forgetRecordedKeyRootsForTests();
    }
  });

  it('[PSSK7] the command line: status, generate, promote refused then forced, adopt of this core\'s file keys (inline and from a file, a known one skipped), each act in the trail; no key printed', async () => {
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = nodePath.resolve(require.resolve('api-server/package.json'), '../../../');
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'pssk7-'));
    const pemOf = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const inline = pemOf();
    const inFile = pemOf();
    const keyFile = nodePath.join(dir, 'key.pem');
    fs.writeFileSync(keyFile, inFile, { mode: 0o600 });
    // This core's files' keys, as the environment gives them (`--config` would replace the test configuration file).
    const fileKeys = { oauth__signingKeys: JSON.stringify([{ kid: 'file-inline', privateKeyPem: inline }, { kid: 'file-path', privateKeyFile: keyFile }]) };
    const outputs = [];
    const run = (args, extraEnv = {}) => {
      const res = spawnSync('node', [nodePath.join(root, 'bin/platform-config.js'), ...args], {
        cwd: root, env: { ...process.env, ...childStorageEngineEnv(), auth__keyRoot: adminKey, core__id: coreId, ...extraEnv }, encoding: 'utf8', timeout: 90000
      });
      const out = { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
      outputs.push(out.stdout + '\n' + out.stderr);
      return out;
    };
    const since = Date.now() / 1000 - 1;
    try {
      await coresCurrent();
      const none = run(['signing-keys', 'status']);
      assert.equal(none.status, 0, none.stderr);
      assert.match(none.stdout, /oauth\.signingKeys: no row/);
      // The first generate while this core's files hold keys: adopt them first.
      const refused = run(['signing-keys', 'generate'], fileKeys);
      assert.equal(refused.status, 1, refused.stdout);
      assert.match(refused.stderr, /adopt them first/);
      const adopted = run(['signing-keys', 'adopt'], fileKeys);
      assert.equal(adopted.status, 0, adopted.stderr);
      assert.match(adopted.stdout, /file-inline: adopted/);
      assert.match(adopted.stdout, /file-path: adopted/);
      assert.match(adopted.stdout, /within \d+ s \(oauth\.idTokenTTL\)/);
      const stored = await opened();
      assert.ok(stored != null, 'stored: ' + adopted.stdout + adopted.stderr + ' rows: ' + JSON.stringify((await db.listPlatformKvEntries(pc.ROW_PREFIX)).map((r) => r.key)));
      assert.deepEqual(stored.map((e) => e.kid), ['file-inline', 'file-path']);
      const again = run(['signing-keys', 'adopt'], fileKeys);
      assert.equal(again.status, 0, again.stderr);
      assert.match(again.stdout, /file-inline: skipped/);
      assert.match(again.stdout, /nothing to adopt/);
      await coresCurrent();
      const gen = run(['signing-keys', 'generate']);
      assert.equal(gen.status, 0, gen.stderr);
      const kid = (await opened())[2].kid;
      await coresCurrent();
      const early = run(['signing-keys', 'promote', kid]);
      assert.equal(early.status, 1);
      assert.match(early.stderr, /not yet published everywhere/);
      assert.match(early.stderr, /--force does it anyway/);
      await coresCurrent();
      const forced = run(['signing-keys', 'promote', kid, '--force']);
      assert.equal(forced.status, 0, forced.stderr);
      assert.match(forced.stdout, /forced past: not-published/);
      assert.equal((await opened())[0].kid, kid);
      const status = run(['signing-keys', 'status']);
      assert.match(status.stdout, new RegExp(kid + ' {2}thumbprint [A-Za-z0-9_-]{43} {2}signs'));
      assert.match(status.stdout, /file-inline {2}thumbprint [A-Za-z0-9_-]{43} {2}published, signed until/);
      // The generic reads of the tool, with the files' keys in the environment too.
      for (const args of [['get', KEY], ['list'], ['secrets', 'status'], ['history'], ['files-report']]) {
        const res = run(args, fileKeys);
        assert.equal(res.status, 0, args.join(' ') + ': ' + res.stderr);
      }
      const exported = run(['export'], fileKeys);
      assert.equal(exported.status, 0, exported.stderr);
      assert.equal(pc.isSealed(JSON.parse(exported.stdout).entries[KEY]), true, 'the export holds the sealed object');
      const { storage, PLATFORM_TRAIL_USER_ID } = platformTrail(config);
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      const acts = ['adopt', 'generate', 'promote'].map((a) => 'action-admin.cli.oauthSigningKeys.' + a);
      const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: acts }]] }] }))
        .filter((e) => e.time >= since).map((e) => e.content);
      assert.ok(records.length >= 3, JSON.stringify(records));
      outputs.push(JSON.stringify(records));
      assert.ok(records.some((r) => JSON.stringify(r).includes('"force":true')), 'the forced act says so');
      const all = await opened();
      assert.deepEqual(pemLeaks(outputs, all.map((e) => e.privateKeyPem)), [], 'no key printed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[PSSK6] the canary: no private key is found in an answer of the acts, a GET of /system/admin, the history, the audit, a log, the boot cache, the raw rows', async () => {
    const { seen, restore } = captureLogs();
    const cacheFile = nodePath.join(os.tmpdir(), uniqueName('pssk6-cache', 30) + '.json');
    const since = Date.now() / 1000 - 1;
    const answers = [];
    const record = (res) => { answers.push(res.status + ' ' + JSON.stringify(res.body)); return res; };
    try {
      await withMemoryConfig({ ...keys, 'platform:configStore:cacheFile': cacheFile }, async () => {
        const owner = await session('owner');
        record(await post('generate', {}, owner));
        record(await post('generate', {}, owner));
        const list = await opened();
        record(await post('promote', { kid: list[1].kid }, owner));
        record(await post('promote', { kid: list[1].kid, force: true }, owner));
        record(await post('retire', { kid: list[0].kid }, owner));
        record(await post('generate', { force: 'yes' }, owner));
        // The generic routes of the key: a write refused whatever the value (invalid, or a whole valid list), the dry run, the reads.
        const keyPath = '/system/admin/platform-config/' + KEY;
        const rawBefore = await db.getPlatformKv(pc.ROW_PREFIX + KEY);
        const revBefore = await pc.currentRev(db);
        for (const value of [[{ kid: 'x', privateKeyPem: list[0].privateKeyPem, createdAt: 1, extra: 1 }], [{ kid: 'pssk6-upload', privateKeyPem: list[0].privateKeyPem, createdAt: 1 }]]) {
          const put = record(await coreRequest.put(keyPath).set('authorization', owner).send({ value }));
          assert.equal(put.status, 409, JSON.stringify(put.body));
          assert.equal(put.body.error.id, 'oauth-signing-keys-use-acts');
          assert.deepEqual(put.body.error.data, { key: KEY, acts: ['generate', 'promote', 'retire'].map((a) => base + '/' + a) });
        }
        // Refused for the admin key too (it holds every permission).
        const byAdminKey = record(await coreRequest.put(keyPath).set('authorization', adminKey).send({ value: list.slice(0, 1) }));
        assert.equal(byAdminKey.body.error?.id, 'oauth-signing-keys-use-acts');
        assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + KEY), rawBefore, 'nothing written by a refused PUT');
        assert.equal(await pc.currentRev(db), revBefore, 'no revision');
        const dry = record(await coreRequest.put(keyPath).set('authorization', owner).send({ value: list.slice(0, 1), validateOnly: true }));
        assert.equal(dry.status, 200, JSON.stringify(dry.body));
        assert.equal(dry.body.valid, true);
        assert.ok(dry.body.warnings?.some((w) => /oauth-signing-keys-use-acts/.test(w)), JSON.stringify(dry.body.warnings));
        assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + KEY), rawBefore, 'nothing written by the dry run');
        for (const p of [base, '/system/admin/platform-config', keyPath, '/system/admin/platform-config/history', '/system/admin/config/effective',
          '/oauth2/jwks', '/.well-known/openid-configuration']) {
          record(await coreRequest.get(p).set('authorization', adminKey));
        }
        await pc.loadScope(config, db, coreId);
        assert.equal(bootCache.writeBootCache(config), 'written');
        const cached = fs.readFileSync(cacheFile, 'utf8');
        assert.ok(pc.isSealed(JSON.parse(cached).platform[KEY]), 'the boot cache holds the sealed object');
        answers.push('cache ' + cached);
        for (const c of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') {
          for (const { key, value } of await db.listPlatformKvEntries(c)) answers.push('row ' + key + '=' + value);
        }
        // The generic removal of the row stays: accepted, its record names the keys it took away.
        const stored = await opened();
        const removed = record(await coreRequest.delete(keyPath).set('authorization', owner));
        assert.equal(removed.status, 200, JSON.stringify(removed.body));
        assert.equal(removed.body.deleted, true);
        assert.equal(await pc.getEntry(db, KEY), null);
        record(await coreRequest.get('/system/admin/platform-config/history').set('authorization', adminKey));
        const { storage, PLATFORM_TRAIL_USER_ID } = platformTrail(config);
        const deadline = Date.now() + 5000;
        let events = [];
        const removals = () => events.map((e) => e.content?.record).filter((r) => r?.key === KEY && r?.action == null && r?.after === null && r?.before != null);
        while (Date.now() < deadline) {
          const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
          events = (await trail.getEvents({ query: [] })).filter((e) => e.time >= since);
          if (events.filter((e) => e.content?.record?.action != null && e.content?.record?.key === KEY).length >= 3 && removals().length >= 1) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const acts = events.map((e) => e.content?.record).filter((r) => r?.key === KEY && r?.action != null);
        assert.ok(acts.length >= 3, 'the acts are recorded: ' + acts.length);
        assert.ok(acts.every((r) => typeof r.thumbprint === 'string' && Array.isArray(r.after?.kids ?? [])), JSON.stringify(acts));
        assert.ok(acts.some((r) => r.force === true && r.overridden?.includes('not-published')), 'the forced act says what it lifted');
        assert.equal(removals().length, 1, 'the removal is recorded: ' + JSON.stringify(removals()));
        assert.deepEqual(removals()[0].keys, { before: row.keysRecord(stored), after: null });
        assert.ok(removals()[0].keys.before.length === 2 && removals()[0].keys.before.every((k) => /^[A-Za-z0-9_-]{43}$/.test(k.thumbprint)), JSON.stringify(removals()[0].keys));
        // A refused PUT leaves no record named like a write.
        assert.equal(events.filter((e) => JSON.stringify(e.content).includes('pssk6-upload')).length, 0);
        answers.push('trail ' + JSON.stringify(events));
        const all = [...list, ...stored];
        assert.deepEqual(pemLeaks([...answers, ...seen], all.map((e) => e.privateKeyPem)), [], 'a private key leaked');
        assert.ok(answers.length > 15);
      });
    } finally {
      restore();
      try { fs.unlinkSync(cacheFile); } catch { /* not written */ }
    }
  });
});

describe('[PSXO] the OAuth extension\'s options in the platform store', function () {
  this.timeout(120000);
  let db, adminKey, coreId, config;
  const CANARY = 'PSXO-canary-4Lp8-' + 'x'.repeat(16);

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
  });
  async function reset () {
    for (const prefix of [pc.ROW_PREFIX, pc.HISTORY_PREFIX, pc.CORE_RESTART_REV_PREFIX]) {
      for (const { key } of await db.listPlatformKvEntries(prefix)) await db.deletePlatformKv(key);
    }
    await pc.loadScope(config, db, coreId);
  }
  afterEach(reset);
  const put = (value, extra = {}) => coreRequest.put('/system/admin/platform-config/' + XO_KEY).set('authorization', adminKey).send({ value, ...extra });

  it('[PSXO2] a row written and applied at the next start of the workers through the boot cache (what the extension is mounted with); a pinned core keeps its own', async () => {
    const cacheFile = nodePath.join(os.tmpdir(), uniqueName('psxo-cache', 30) + '.json');
    try {
      await withMemoryConfig({ 'auth:keyRoot': adminKey, 'platform:configStore:cacheFile': cacheFile }, async () => {
        // A member name holding the configuration's path separator (`:`) is refused (the merge of the scopes
        // would split it); one holding a dot comes through as it is.
        const colon = await put({ 'a:b': 1 });
        assert.equal(colon.status, 400, JSON.stringify(colon.body));
        assert.equal(await pc.getEntry(db, XO_KEY), null);
        const options = { vendor: { region: 'eu', limits: [1, 2] }, flag: true, 'c.d': { e: true } };
        const res = await put(options);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual({ secret: res.body.secret, set: res.body.set, appliesAt: res.body.appliesAt }, { secret: true, set: true, appliesAt: 'restart' });
        assert.equal(res.body.entry.early, true);
        const pending = await coreRequest.get('/system/admin/platform-config').set('authorization', adminKey);
        assert.ok(pending.body.restartPending.includes(coreId), 'a restart of the workers applies it');
        await pc.loadScope(config, db, coreId);
        assert.equal(bootCache.writeBootCache(config), 'written');
        const judged = bootCache.judgeCache(config, JSON.parse(fs.readFileSync(cacheFile, 'utf8')));
        assert.deepEqual(judged.entries.find((e) => e.family === 'platform' && e.key === XO_KEY)?.value, options, JSON.stringify(judged.refused));
        // What `loadOAuthExtension` hands the extension at its mount: the row replaces the files' options whole.
        assert.deepEqual(config.get('oauth:extensionOptions'), options);
        // A core whose extension needs other options pins the key: its own stay.
        await withMemoryConfig({ 'platform:configStore:localOnly': [XO_KEY] }, async () => {
          assert.equal((await pc.notAppliedRows(config, db)).get(XO_KEY)?.reason, 'pinned');
          const pinnedJudged = bootCache.judgeCache(config, JSON.parse(fs.readFileSync(cacheFile, 'utf8')));
          assert.equal(pinnedJudged.entries.find((e) => e.key === XO_KEY), undefined, 'not taken from the cache on a pinned core');
        });
        // Without a boot cache: not applicable here.
        await withMemoryConfig({ 'platform:configStore:cacheFile': false }, async () => {
          assert.equal((await pc.notAppliedRows(config, db)).get(XO_KEY)?.reason, 'not-applicable');
        });
      });
    } finally {
      try { fs.unlinkSync(cacheFile); } catch { /* not written */ }
    }
  });

  it('[PSXO3] the canary as a member name and as a value: never in an answer, a refusal, the history, the audit or a log', async () => {
    const { seen, restore } = captureLogs();
    const since = Date.now() / 1000 - 1;
    const answers = [];
    const record = (res) => { answers.push(res.status + ' ' + JSON.stringify(res.body)); return res; };
    try {
      await withMemoryConfig({ 'auth:keyRoot': adminKey }, async () => {
        assert.equal(record(await put({ vendor: CANARY, [CANARY]: { nested: CANARY } })).status, 200);
        let deep = { leaf: CANARY };
        for (let i = 0; i < 9; i++) deep = { ['l' + i + CANARY]: deep };
        for (const value of [deep, { [CANARY]: 'v'.repeat(17000) }, { [CANARY]: { prototype: CANARY } }, [CANARY], CANARY]) {
          const res = record(await put(value));
          assert.equal(res.status, 400, JSON.stringify(res.body).replaceAll(CANARY, '<canary>'));
        }
        record(await put({ [CANARY]: 1 }, { validateOnly: true }));
        for (const p of ['/system/admin/platform-config', '/system/admin/platform-config/' + XO_KEY, '/system/admin/platform-config/history', '/system/admin/config/effective']) {
          record(await coreRequest.get(p).set('authorization', adminKey));
        }
        record(await coreRequest.delete('/system/admin/platform-config/' + XO_KEY).set('authorization', adminKey));
        const { storage, PLATFORM_TRAIL_USER_ID } = platformTrail(config);
        const deadline = Date.now() + 5000;
        let events = [];
        while (Date.now() < deadline) {
          const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
          events = (await trail.getEvents({ query: [] })).filter((e) => e.time >= since);
          if (events.filter((e) => e.content?.record?.key === XO_KEY).length >= 2) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.ok(events.filter((e) => e.content?.record?.key === XO_KEY).length >= 2, 'the write and the removal are recorded');
        answers.push('trail ' + JSON.stringify(events));
      });
      assert.deepEqual(leaks([...answers, ...seen], CANARY), [], 'the canary leaked');
    } finally {
      restore();
    }
  });
});

/** The forms a canary may take in a text: itself, URL-encoded, base64 and base64url at the three alignments. */
function needles (canary) {
  const out = new Set([canary, encodeURIComponent(canary)]);
  for (let shift = 0; shift < 3; shift++) {
    const b64 = Buffer.concat([Buffer.alloc(shift, 0x20), Buffer.from(canary, 'utf8')]).toString('base64');
    const part = b64.slice(shift === 0 ? 0 : 4, -4);
    out.add(part);
    out.add(part.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return [...out];
}

function leaks (texts, canary) {
  const forms = needles(canary);
  return texts.filter((t) => forms.some((n) => t.includes(n))).map((t) => t.slice(0, 300));
}

/**
 * The leaks of private keys: three slices of each PEM's body, one whole line
 * of it from the middle (a PEM leaked with its line breaks or `\n` escapes),
 * and of its private exponent as a JWK (`d`), in each of the forms of
 * `needles`; 24 bytes of `d` in hex (both cases); and any PEM private key
 * header.
 */
function pemLeaks (texts, pems) {
  const canaries = [];
  for (const p of pems) {
    const lines = p.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
    const body = lines.join('');
    canaries.push(body.slice(0, 48), body.slice(Math.floor(body.length / 2), Math.floor(body.length / 2) + 48), body.slice(-60, -12));
    canaries.push(lines[Math.floor(lines.length / 2)]);
    const d = crypto.createPrivateKey(p).export({ format: 'jwk' }).d;
    canaries.push(d.slice(0, 48), d.slice(-48));
    const dHex = Buffer.from(d, 'base64url').subarray(8, 32).toString('hex');
    canaries.push(dHex, dHex.toUpperCase());
  }
  const found = texts.filter((t) => t.includes('PRIVATE KEY')).map((t) => 'header: ' + t.slice(0, 200));
  for (const c of canaries) found.push(...leaks(texts, c));
  return found;
}

function captureLogs () {
  const seen = [];
  const { getLogger } = require('@pryv/boiler');
  const proto = Object.getPrototypeOf(getLogger('pssk-capture'));
  const originals = {};
  for (const level of ['debug', 'info', 'warn', 'error']) {
    originals[level] = proto[level];
    proto[level] = function (...args) {
      try { seen.push('log ' + level + ' ' + args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); } catch { seen.push('log (unprintable)'); }
      return originals[level].apply(this, args);
    };
  }
  return { seen, restore: () => { for (const level of Object.keys(originals)) proto[level] = originals[level]; } };
}
