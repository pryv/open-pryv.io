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
 * [PSRW] secrets in the platform store through the administration API: the
 * write-only routes (owner, second factor, a key to seal with), the
 * destination binding of a credential, the seed, the per-core switch, and
 * the canary: a distinctive value written through every path is never found
 * in any answer, record, log, file or store row. The mail transport follows a
 * changed credential without a restart.
 */

const fs = require('node:fs');
const net = require('node:net');
const { withMemoryConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const pc = require('business/src/platformConfig/index.ts');
const bootCache = require('business/src/platformConfig/bootCache.ts');

/* global initTests, initCore, coreRequest, assert */

const MIN = 60 * 1000;
const CANARY = 'PSRW-canary-7hQ2-' + 'c'.repeat(16);
const CORE_KEY = 'psrw-core-secrets-key-' + 'k'.repeat(32);
const AUTH_KEY = 'services.email.smtp.auth';
const HOST_KEY = 'services.email.smtp.host';
const SMS_KEY = 'services.mfa.methods.sms.endpoints';
const MAIL_KEY = 'services.email.key';

describe('[PSRW] secrets in the platform store through the API', function () {
  this.timeout(120000);
  let db, adminKey, coreId, config, keys;
  const roleUsers = [];
  const corePath = (key = '') => '/system/admin/core-config/' + coreId + (key === '' ? '' : '/' + key);
  const platformPath = (key = '') => '/system/admin/platform-config' + (key === '' ? '' : '/' + key);

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.coreConfig.list')) await require('api-server/src/methods/systemCoreConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.ssoProviders.get')) await require('api-server/src/methods/systemSsoProviders.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    // The key root set to the admin key's value: every derived key is unchanged, and a secret may be sealed.
    keys = { 'auth:keyRoot': adminKey, 'core:secretsKey': CORE_KEY };
    await reset();
  });

  async function reset () {
    for (const prefix of [pc.ROW_PREFIX, pc.HISTORY_PREFIX, pc.CORE_ROW_PREFIX, pc.CORE_HISTORY_PREFIX, pc.CORE_RESTART_REV_PREFIX]) {
      for (const { key } of await db.listPlatformKvEntries(prefix)) await db.deletePlatformKv(key);
    }
    await pc.loadScope(config, db, coreId);
  }

  afterEach(async () => {
    await reset();
    for (const id of roleUsers.splice(0)) await db.deletePlatformKv('admin-role/' + id);
  });

  after(async () => {
    await reset();
    for (const s of ['core-store', 'platform-store']) config.replaceScopeConfig(s, {});
  });

  async function session (role, { scope = 'platform', mfaAt = Date.now() } = {}) {
    const userId = uniqueName('psrw', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now: Date.now() - 1000, expiresAt: null });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const putCore = (key, value, { auth = adminKey, extra = {} } = {}) =>
    coreRequest.put(corePath(key)).set('authorization', auth).send({ value, ...extra });
  const putPlatform = (key, value, { auth = adminKey, extra = {} } = {}) =>
    coreRequest.put(platformPath(key)).set('authorization', auth).send({ value, ...extra });
  const endpoints = (header) => ({ single: { url: 'https://sms.example.com/send', method: 'POST', body: '{"to":"{{ phone }}"}', headers: { authorization: header } } });

  it('[PSRW1] owner only, with a recent second factor; the answer holds a fingerprint, never the value', async () => {
    await withMemoryConfig(keys, async () => {
      const operator = await session('operator');
      const refused = await putCore(AUTH_KEY, { user: 'u', pass: CANARY }, { auth: operator });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.permission, 'coreConfig:security');
      const platformRefused = await putPlatform(SMS_KEY, endpoints('Bearer ' + CANARY), { auth: operator });
      assert.equal(platformRefused.status, 403);
      assert.equal(platformRefused.body.error.data.permission, 'config:security');
      const stale = await session('owner', { mfaAt: Date.now() - 60 * MIN });
      assert.equal((await putCore(AUTH_KEY, { user: 'u', pass: CANARY }, { auth: stale })).body.error?.data?.stepUp, true);
      const owner = await session('owner');
      const res = await putCore(AUTH_KEY, { user: 'u', pass: CANARY }, { auth: owner });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual({ secret: res.body.secret, set: res.body.set }, { secret: true, set: true });
      assert.match(res.body.fingerprint, /^[0-9a-f]{8}$/);
      assert.equal(res.body.entry.fingerprint, res.body.fingerprint);
      assert.equal(res.body.entry.opensHere, true);
      assert.ok(!JSON.stringify(res.body).includes(CANARY));
      // Applied at once (in memory only).
      assert.deepEqual(config.get('services:email:smtp:auth'), { user: 'u', pass: CANARY });
      const row = await pc.getCoreEntry(db, coreId, AUTH_KEY);
      assert.equal(pc.isSealed(row.value), true);
    });
  });

  it('[PSRW2] no key to seal with: 409 without auth.keyRoot (a platform secret), without core.secretsKey (a secret of this core)', async () => {
    await withMemoryConfig({ ...keys, 'auth:keyRoot': '' }, async () => {
      const res = await putPlatform(SMS_KEY, endpoints('Bearer x'));
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'platform-config-key-root-unset');
    });
    await withMemoryConfig({ ...keys, 'core:secretsKey': '' }, async () => {
      const res = await putCore(MAIL_KEY, 'k-' + CANARY);
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'core-secrets-key-missing');
      assert.match(res.body.error.message, /core\.secretsKey/);
    });
    assert.equal(await pc.getCoreEntry(db, coreId, MAIL_KEY), null, 'nothing written');
  });

  it('[KRWR1] while a change of the key root is declared: a platform secret write is refused (409, its validation too) unless forced, the forced write warned and recorded; a secret of this core and a plain key are not refused', async () => {
    const { KEY_ROOT_CHECK_ROW } = require('business/src/keys/keyRootGuard.ts');
    const { keyRootCheck, forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
    const audit = require('audit').default;
    const valid = audit.validApiCall;
    const records = [];
    audit.validApiCall = async function (context, result) { records.push(JSON.stringify(context.auditIntegrityPayload ?? null)); return await valid.call(this, context, result); };
    const before = await db.getPlatformKv(KEY_ROOT_CHECK_ROW);
    const c1 = keyRootCheck(adminKey);
    const c2 = keyRootCheck('krwr1-a-new-key-root-' + 'n'.repeat(24));
    await db.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1, c2], writtenAt: Date.now(), coreId, change: { from: c1, to: c2, startedAt: Date.now(), by: coreId } }));
    try {
      await withMemoryConfig(keys, async () => {
        const refused = await putPlatform(SMS_KEY, endpoints('Bearer ' + CANARY));
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.equal(refused.body.error.id, 'platform-config-key-root-change-declared');
        assert.match(refused.body.error.message, /A change of the key root is declared: the secret "services\.mfa\.methods\.sms\.endpoints" would be sealed .* repeat with `force: true`/);
        assert.deepEqual(refused.body.error.data, { key: SMS_KEY });
        const dry = await putPlatform(SMS_KEY, endpoints('Bearer x'), { extra: { validateOnly: true } });
        assert.equal(dry.body.error?.id, 'platform-config-key-root-change-declared', JSON.stringify(dry.body));
        assert.equal((await putPlatform(SMS_KEY, endpoints('Bearer x'), { extra: { force: 'yes' } })).status, 400);
        assert.equal(await pc.getEntry(db, SMS_KEY), null, 'nothing written');
        const forced = await putPlatform(SMS_KEY, endpoints('Bearer ' + CANARY), { extra: { force: true } });
        assert.equal(forced.status, 200, JSON.stringify(forced.body));
        assert.ok(forced.body.warnings?.some((w) => /written during a declared change of the key root \(forced\)/.test(w)), JSON.stringify(forced.body));
        assert.equal(pc.isSealed((await pc.getEntry(db, SMS_KEY)).value), true);
        assert.ok(records.some((r) => r.includes('"keyRootChangeDeclared":true') && r.includes('"force":true')), 'the forced write is recorded as such');
        assert.ok(records.every((r) => !r.includes(CANARY)));
        // A row of this core (sealed under core.secretsKey) and a key that is not a secret: not refused.
        assert.equal((await putCore(MAIL_KEY, 'k-' + CANARY)).status, 200);
        const plain = await putPlatform(HOST_KEY, 'smtp.krwr1.example.com');
        assert.notEqual(plain.body.error?.id, 'platform-config-key-root-change-declared', JSON.stringify(plain.body));
      });
    } finally {
      audit.validApiCall = valid;
      if (before == null) await db.deletePlatformKv(KEY_ROOT_CHECK_ROW);
      else await db.setPlatformKv(KEY_ROOT_CHECK_ROW, before);
      forgetRecordedKeyRootsForTests();
    }
  });

  it('[KROH2] the view of a secret row sealed under the previous root during a change: opens here while the row records that root, not once it no longer does', () => {
    const { secretEntryView } = require('api-server/src/methods/helpers/platformConfigShared.ts');
    const secrets = require('business/src/platformConfig/secrets.ts');
    const { keyRootCheck, noteRecordedKeyRoots, forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
    const NEW_ROOT = 'kroh2-a-new-key-root-' + 'n'.repeat(24);
    const value = endpoints('Bearer ' + CANARY);
    const sealed = secrets.seal('platform', coreId, SMS_KEY, value, 5, secrets.keyMaterial('platform', adminKey));
    const entry = { key: SMS_KEY, value: sealed, updatedAt: 5, updatedBy: { kind: 'cli', coreId } };
    const path = SMS_KEY.split('.').join(':');
    const values = { 'auth:keyRoot': NEW_ROOT, 'auth:keyRootPrevious': adminKey, 'core:id': coreId, [path]: value };
    const reader = { get: (p) => values[p], getLocal: (p) => values[p] };
    forgetRecordedKeyRootsForTests();
    try {
      noteRecordedKeyRoots([keyRootCheck(adminKey), keyRootCheck(NEW_ROOT)]);
      const during = secretEntryView(reader, 'platform', SMS_KEY, pc.keyDef(SMS_KEY), entry, null, { key: SMS_KEY, source: 'platform-store' });
      assert.equal(during.opensHere, true);
      assert.deepEqual([during.set, during.fingerprint, during.local.set], [true, sealed.fp, true]);
      // The equal value of this core's files shows the row's fingerprint (computed under the key that sealed the row), another value does not.
      assert.equal(during.local.fingerprint, sealed.fp);
      const otherValues = { ...values, [path]: endpoints('Bearer other-' + CANARY) };
      const other = secretEntryView({ get: (p) => otherValues[p], getLocal: (p) => otherValues[p] }, 'platform', SMS_KEY, pc.keyDef(SMS_KEY), entry, null, { key: SMS_KEY, source: 'platform-store' });
      assert.match(other.local.fingerprint, /^[0-9a-f]{8}$/);
      assert.notEqual(other.local.fingerprint, sealed.fp);
      noteRecordedKeyRoots([keyRootCheck(NEW_ROOT)]);
      const after = secretEntryView(reader, 'platform', SMS_KEY, pc.keyDef(SMS_KEY), entry, null, { key: SMS_KEY, source: 'platform-store' });
      assert.equal(after.opensHere, false);
      // The row's key no longer held: the files' value under the root in effect.
      assert.equal(after.local.fingerprint, pc.localSecretView('platform', reader, SMS_KEY, value).fingerprint);
      assert.notEqual(after.local.fingerprint, sealed.fp);
      assert.ok(!JSON.stringify([during, other, after]).includes(CANARY));
    } finally {
      forgetRecordedKeyRootsForTests();
    }
  });

  it('[PSDF1] a secret whose only value is the shipped default, or an empty one: the view shows no value of this core\'s files (no fingerprint, nothing to copy); a value of the files does', async () => {
    const platformKeys = ['oauth.signingKeys', 'oauth.extensionOptions', SMS_KEY];
    const coreKeys = [AUTH_KEY, 'sso.providers'];
    for (const key of [...platformKeys, ...coreKeys]) {
      assert.equal(pc.operatorLocal(config, pc.configPath(key)), undefined, key + ': only the shipped defaults define it on this core');
      assert.notEqual(config.getLocal(pc.configPath(key)), undefined, key + ': the default gives a local value');
    }
    const views = async (list) => {
      const out = {};
      for (const key of list) {
        const res = await coreRequest.get(coreKeys.includes(key) ? corePath(key) : platformPath(key)).set('authorization', adminKey);
        assert.equal(res.status, 200, key + ' ' + JSON.stringify(res.body));
        out[key] = res.body.entry;
      }
      return out;
    };
    const noFilesValue = (all) => {
      for (const [key, view] of Object.entries(all)) {
        assert.equal(view.secret, true, key);
        assert.equal(view.set, false, key);
        assert.equal(view.local, undefined, key + ': no value of the files: ' + JSON.stringify(view));
        assert.deepEqual(view.effective, { set: false, source: 'local' }, key);
      }
    };
    await withMemoryConfig(keys, async () => {
      noFilesValue(await views([...platformKeys, ...coreKeys]));
      for (const key of platformKeys) assert.ok('skip' in pc.seedCandidate(config, key), key + ': nothing to seed');
    });
    // The empty values of the defaults, repeated by this core's operator: no credential either, nothing to seed.
    await withMemoryConfig({ ...keys, 'oauth:signingKeys': [], 'oauth:extensionOptions': {} }, async () => {
      assert.deepEqual(pc.operatorLocal(config, 'oauth:signingKeys'), []);
      noFilesValue(await views(['oauth.signingKeys', 'oauth.extensionOptions']));
      assert.deepEqual(pc.seedCandidate(config, 'oauth.signingKeys'), { skip: 'no local value' });
      assert.deepEqual(pc.seedCandidate(config, 'oauth.extensionOptions'), { skip: 'no local value' });
    });
    // The smtp block repeated with its auth as shipped: an object whose every leaf is empty is no credential.
    await withMemoryConfig({ ...keys, 'services:email:smtp:auth': { user: '', pass: '' } }, async () => {
      assert.deepEqual(pc.operatorLocal(config, 'services:email:smtp:auth'), { user: '', pass: '' });
      noFilesValue(await views([AUTH_KEY]));
      assert.deepEqual(pc.seedCandidate(config, AUTH_KEY, 'core'), { skip: 'no local value' });
    });
    // A value of this core's files: shown by its fingerprint, what this core uses.
    await withMemoryConfig({ ...keys, 'oauth:extensionOptions': { psdf: 'v-' + CANARY } }, async () => {
      const view = (await views(['oauth.extensionOptions']))['oauth.extensionOptions'];
      assert.equal(view.local?.set, true, JSON.stringify(view));
      assert.match(view.local.fingerprint, /^[0-9a-f]{8}$/);
      assert.deepEqual(view.effective, { ...view.local, source: 'local' });
      assert.ok(!JSON.stringify(view).includes(CANARY));
      assert.ok('value' in pc.seedCandidate(config, 'oauth.extensionOptions'));
    });
  });

  it('[PSRW3] a destination change under a stored credential is refused, accepted with clearSecrets (the credential removed); a destination moved under the row leaves it unapplied', async () => {
    await withMemoryConfig({ ...keys, 'services:email:smtp:host': 'smtp-a.example.com' }, async () => {
      assert.equal((await putCore(AUTH_KEY, { user: 'u', pass: CANARY })).status, 200);
      const refused = await putCore(HOST_KEY, 'smtp-b.example.com');
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'platform-config-secret-bound');
      assert.deepEqual(refused.body.error.data.secrets, [AUTH_KEY]);
      // The same destination again is no change.
      assert.equal((await putCore(HOST_KEY, 'smtp-a.example.com')).status, 200);
      const cleared = await putCore(HOST_KEY, 'smtp-b.example.com', { extra: { clearSecrets: true } });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
      assert.deepEqual(cleared.body.clearedSecrets, [AUTH_KEY]);
      assert.equal(await pc.getCoreEntry(db, coreId, AUTH_KEY), null);
      // Set for smtp-b, then the host row removed: the files say smtp-a.
      assert.equal((await putCore(AUTH_KEY, { user: 'u', pass: CANARY })).status, 200);
      const delRefused = await coreRequest.delete(corePath(HOST_KEY)).set('authorization', adminKey);
      assert.equal(delRefused.body.error?.id, 'platform-config-secret-bound');
      // The files moved under the row (an edit of this core's files): removing the row would move the destination too.
      await withMemoryConfig({ 'services:email:smtp:host': 'smtp-c.example.com' }, async () => {
        const moved = await coreRequest.delete(corePath(HOST_KEY) + '?clearSecrets=false&force=false').set('authorization', adminKey);
        assert.equal(moved.status, 409, JSON.stringify(moved.body));
        assert.equal(moved.body.error.id, 'platform-config-secret-bound');
        assert.notEqual(await pc.getCoreEntry(db, coreId, HOST_KEY), null, 'nothing removed');
      });
    });
    await withMemoryConfig({ ...keys, 'services:email:smtp:host': 'smtp-a.example.com' }, async () => {
      await reset();
      assert.equal((await putCore(AUTH_KEY, { user: 'u', pass: CANARY })).status, 200);
      await withMemoryConfig({ 'services:email:smtp:host': 'smtp-c.example.com' }, async () => {
        await pc.loadScope(config, db, coreId);
        const view = (await coreRequest.get(corePath(AUTH_KEY)).set('authorization', adminKey)).body.entry;
        assert.equal(view.notAppliedReason, 'secret-destination', JSON.stringify(view));
        assert.notDeepEqual(config.get('services:email:smtp:auth'), { user: 'u', pass: CANARY }, 'the stored credential is not sent to smtp-c');
        assert.ok(!JSON.stringify(view).includes(CANARY));
      });
    });
  });

  it('[PSRWB] every destination key guards its credential: the port alone, the TLS switch, the mail service URL', async () => {
    await withMemoryConfig({ ...keys, 'services:email:smtp:host': 'smtp-a.example.com', 'services:email:smtp:port': 587, 'services:email:smtp:secure': false, 'services:email:url': 'https://mail-a.example.com/' }, async () => {
      assert.equal((await putCore(AUTH_KEY, { user: 'u', pass: CANARY })).status, 200);
      assert.equal((await putCore(MAIL_KEY, 'k-' + CANARY)).status, 200);
      for (const [key, value, secret] of [['services.email.smtp.port', 2525, AUTH_KEY], ['services.email.smtp.secure', true, AUTH_KEY], ['services.email.url', 'https://mail-b.example.com/', MAIL_KEY]]) {
        const refused = await putCore(key, value);
        assert.equal(refused.status, 409, key + ' ' + JSON.stringify(refused.body));
        assert.deepEqual(refused.body.error.data.secrets, [secret], key);
        // The same value as the files: no change of destination.
        const files = config.getLocal(key.split('.').join(':'));
        assert.equal((await putCore(key, files)).status, 200, key);
      }
      const dry = await putCore('services.email.url', 'https://mail-b.example.com/', { extra: { validateOnly: true, clearSecrets: true } });
      assert.deepEqual(dry.body.wouldClearSecrets, [MAIL_KEY]);
      const cleared = await putCore('services.email.url', 'https://mail-b.example.com/', { extra: { clearSecrets: true } });
      assert.deepEqual(cleared.body.clearedSecrets, [MAIL_KEY]);
      assert.equal(cleared.body.notClearedSecrets, undefined);
      assert.equal(await pc.getCoreEntry(db, coreId, MAIL_KEY), null);
      assert.notEqual(await pc.getCoreEntry(db, coreId, AUTH_KEY), null, 'the SMTP credential is bound elsewhere: kept');
      // The revision answered is the one after the whole operation (the cleared credential included): a next write with it is not stale.
      assert.equal(cleared.body.rev, await pc.currentRev(db));
      const next = await putCore('services.email.url', 'https://mail-b.example.com/', { extra: { ifRev: cleared.body.rev } });
      assert.equal(next.status, 200, JSON.stringify(next.body));
      assert.equal((await putCore(MAIL_KEY, 'k2-' + CANARY)).status, 200);
      const removed = await coreRequest.delete(corePath('services.email.url') + '?clearSecrets=true').set('authorization', adminKey);
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.deepEqual(removed.body.clearedSecrets, [MAIL_KEY]);
      assert.equal(removed.body.rev, await pc.currentRev(db));
      const after = await putCore('services.email.url', 'https://mail-a.example.com/', { extra: { ifRev: removed.body.rev } });
      assert.equal(after.status, 200, JSON.stringify(after.body));
    });
  });

  it('[PSRW4] the seed of the API never copies a secret out of a core\'s files', async () => {
    await withMemoryConfig({ ...keys, 'services:mfa:methods:sms:endpoints': endpoints('Bearer ' + CANARY), 'services:email:key': 'k-' + CANARY }, async () => {
      const platform = await coreRequest.post(platformPath('seed')).set('authorization', adminKey).send({ keys: [SMS_KEY] });
      assert.equal(platform.status, 200, JSON.stringify(platform.body));
      assert.deepEqual(platform.body.written, []);
      assert.equal(platform.body.skipped[0].reason, pc.SECRET_SEED_SKIP);
      const own = await coreRequest.post(corePath('seed')).set('authorization', adminKey).send({ keys: [MAIL_KEY] });
      assert.equal(own.status, 200, JSON.stringify(own.body));
      assert.deepEqual(own.body.written, []);
      assert.ok(!JSON.stringify([platform.body, own.body]).includes(CANARY));
    });
  });

  it('[PSRW5] platform.configStore.secrets: false refuses a secret written through this core; a pinned secret too', async () => {
    await withMemoryConfig({ ...keys, 'platform:configStore:secrets': false }, async () => {
      const res = await putCore(MAIL_KEY, 'k-' + CANARY);
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'platform-config-secrets-off');
      assert.equal((await coreRequest.get(platformPath()).set('authorization', adminKey)).body.configStore.secrets, false);
    });
    await withMemoryConfig({ ...keys, 'platform:configStore:localOnly': [SMS_KEY] }, async () => {
      assert.equal((await putPlatform(SMS_KEY, endpoints('Bearer x'))).body.error?.id, 'platform-config-pinned');
    });
  });

  it('[PSRW7] history, revert and removal: fingerprints only, never revertible', async () => {
    await withMemoryConfig(keys, async () => {
      assert.equal((await putPlatform(SMS_KEY, endpoints('Bearer ' + CANARY))).status, 200);
      assert.equal((await putPlatform(SMS_KEY, endpoints('Bearer other-' + CANARY))).status, 200);
      const history = (await coreRequest.get(platformPath('history')).set('authorization', adminKey)).body.entries;
      const change = history[0].changes[0];
      assert.equal(change.key, SMS_KEY);
      assert.deepEqual(Object.keys(change.after).sort(), ['fingerprint', 'set']);
      assert.equal(change.revertible, false);
      const removed = await coreRequest.delete(platformPath(SMS_KEY)).set('authorization', adminKey);
      assert.equal(removed.status, 200);
      assert.equal(removed.body.deleted, true);
      assert.ok(!JSON.stringify([history, removed.body]).includes(CANARY));
    });
  });

  it('[PSRW8] the dry run: every check, nothing written, the value never echoed; a refused value names the places only', async () => {
    await withMemoryConfig(keys, async () => {
      const ok = await putCore(AUTH_KEY, { user: 'u', pass: CANARY }, { extra: { validateOnly: true } });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.deepEqual({ valid: ok.body.valid, secret: ok.body.secret }, { valid: true, secret: true });
      assert.equal(await pc.getCoreEntry(db, coreId, AUTH_KEY), null);
      const bad = await putCore(AUTH_KEY, { user: 'u', pass: CANARY, extra: CANARY });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error.data.secret, true);
      assert.ok(Array.isArray(bad.body.error.data.paths));
      const badUrl = await putPlatform(SMS_KEY, { single: { url: 'not a url ' + CANARY } });
      assert.equal(badUrl.status, 400);
      assert.ok(!JSON.stringify([ok.body, bad.body, badUrl.body]).includes(CANARY));
    });
  });

  it('[PSRW6] the canary: a secret written through every path is never found in an answer, a record, a log, the boot cache or a store row', async () => {
    const { seen, restore } = captureLogs();
    const cacheFile = require('node:path').join(require('node:os').tmpdir(), uniqueName('psrw-cache', 30) + '.json');
    const since = Date.now() / 1000 - 1;
    try {
      await withMemoryConfig({ ...keys, 'services:email:smtp:host': 'smtp-a.example.com', 'platform:configStore:cacheFile': cacheFile }, async () => {
        const owner = await session('owner');
        const answers = [];
        const record = (res) => { answers.push(res.status + ' ' + JSON.stringify(res.body)); return res; };
        // Written through each route, valid and invalid.
        record(await putCore(AUTH_KEY, { user: 'u', pass: CANARY }, { auth: owner }));
        record(await putCore(MAIL_KEY, 'k-' + CANARY, { auth: owner }));
        record(await putPlatform(SMS_KEY, endpoints('Bearer ' + CANARY), { auth: owner }));
        record(await putCore(SMS_KEY, endpoints('Bearer core-' + CANARY), { auth: owner }));
        record(await putCore(AUTH_KEY, { user: 'u', pass: CANARY }, { auth: owner, extra: { validateOnly: true } }));
        record(await putCore(AUTH_KEY, { user: CANARY, pass: 'x'.repeat(2000) + CANARY }, { auth: owner }));
        record(await putCore(MAIL_KEY, { not: CANARY }, { auth: owner }));
        record(await putPlatform(SMS_KEY, { single: { url: 'ftp://' + CANARY } }, { auth: owner }));
        record(await putPlatform(SMS_KEY, { verify: { url: 'https://x.example.com/', success: { jsonPath: CANARY } } }, { auth: owner }));
        record(await putPlatform(SMS_KEY, endpoints(CANARY + '\n'), { auth: owner }));
        // The sign-in providers: the generic PUT and the provider route, valid and refused.
        record(await putCore('sso.providers', { okta: { issuer: 'https://okta.example.com', clientId: 'o', clientSecret: 'sso-' + CANARY } }, { auth: owner }));
        record(await coreRequest.put('/system/admin/sso/' + coreId + '/providers/google').set('authorization', owner)
          .send({ issuer: 'https://idp.example.com', clientId: 'g', clientSecret: 'ssog-' + CANARY }));
        record(await coreRequest.put('/system/admin/sso/' + coreId + '/providers/google').set('authorization', owner)
          .send({ issuer: 'https://idp.example.com', clientId: 'g', clientSecret: CANARY.repeat(100) }));
        record(await putCore('sso.providers', { okta: { issuer: 'https://okta.example.com', clientId: 'o', clientSecret: 'sso-' + CANARY, [CANARY]: 1 } }, { auth: owner }));
        // The OAuth extension's options (opaque): the canary as a value and as a member name, valid and refused.
        record(await putPlatform('oauth.extensionOptions', { vendor: 'xo-' + CANARY, [CANARY]: { n: 1 } }, { auth: owner }));
        record(await putPlatform('oauth.extensionOptions', { [CANARY]: { constructor: CANARY } }, { auth: owner }));
        // The signing keys: the generic write refused whatever the value, its dry run (an invalid key), the removal.
        const canaryPem = '-----BEGIN PRIVATE KEY-----\n' + CANARY + '\n-----END PRIVATE KEY-----\n';
        const signingPut = record(await putPlatform('oauth.signingKeys', [{ kid: 'psrw-sk', privateKeyPem: canaryPem, createdAt: 1 }], { auth: owner }));
        assert.equal(signingPut.status, 409, JSON.stringify(signingPut.body).replaceAll(CANARY, '<canary>'));
        assert.equal(signingPut.body.error.id, 'oauth-signing-keys-use-acts');
        const signingDry = record(await putPlatform('oauth.signingKeys', [{ kid: 'psrw-sk', privateKeyPem: canaryPem, createdAt: 1 }], { auth: owner, extra: { validateOnly: true } }));
        assert.equal(signingDry.status, 400, JSON.stringify(signingDry.body).replaceAll(CANARY, '<canary>'));
        assert.equal(await pc.getEntry(db, 'oauth.signingKeys'), null, 'nothing written');
        record(await coreRequest.delete(platformPath('oauth.signingKeys')).set('authorization', owner));
        assert.deepEqual(config.get('services:email:smtp:auth'), { user: 'u', pass: CANARY }, 'applied');
        // Every read of the administration routes.
        for (const p of [platformPath(), platformPath(SMS_KEY), platformPath('oauth.extensionOptions'), platformPath('oauth.signingKeys'), platformPath('history'), corePath(), corePath(AUTH_KEY), corePath(MAIL_KEY), corePath(SMS_KEY),
          corePath('sso.providers'), '/system/admin/sso/' + coreId + '/providers', corePath('history'), '/system/admin/config/effective']) {
          record(await coreRequest.get(p).set('authorization', adminKey));
        }
        record(await coreRequest.post(platformPath('seed')).set('authorization', adminKey).send({ keys: [SMS_KEY] }));
        // The boot cache written from this load.
        assert.equal(bootCache.writeBootCache(config), 'written');
        const cached = fs.readFileSync(cacheFile, 'utf8');
        assert.ok(pc.isSealed(JSON.parse(cached).core[AUTH_KEY]), 'the boot cache holds the sealed object');
        answers.push('cache ' + cached);
        // The raw store rows.
        // Every key: listed by its first character.
        const rows = [];
        for (const c of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') rows.push(...await db.listPlatformKvEntries(c));
        assert.ok(rows.some((r) => r.key === pc.ROW_PREFIX + SMS_KEY), 'every row listed');
        for (const { key, value } of rows) answers.push('row ' + key + '=' + value);
        // The platform trail.
        const storage = require('storages').auditStorage;
        if (config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
          const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
          const deadline = Date.now() + 5000;
          let events = [];
          while (Date.now() < deadline) {
            const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
            events = (await trail.getEvents({ query: [] })).filter((e) => e.time >= since);
            if (events.some((e) => e.content?.record?.key === SMS_KEY && e.content?.record?.secret === true)) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const secretRecords = events.map((e) => e.content?.record).filter((r) => r?.secret === true);
          assert.ok(secretRecords.length >= 4, 'the writes are recorded: ' + secretRecords.length);
          for (const r of secretRecords) assert.ok(r.after == null || Object.keys(r.after).every((k) => ['set', 'fingerprint'].includes(k)), JSON.stringify(r));
          answers.push('trail ' + JSON.stringify(events));
        }
        assert.deepEqual(leaks([...answers, ...seen], CANARY), [], 'the canary leaked');
        assert.ok(answers.length > 20);
      });
    } finally {
      restore();
      try { fs.unlinkSync(cacheFile); } catch { /* not written */ }
    }
  });

  it('[PSRWA] the canary in this core\'s files: no read shows it, with no row, a row applied, pinned, switched off, under another key or sealed for another destination; nor a removal\'s answer', async () => {
    const FILE_CANARY = 'PSRW-filecanary-5mK9-' + 'f'.repeat(16);
    const files = {
      ...keys,
      'services:email:smtp:host': 'smtp-a.example.com',
      'services:email:url': 'https://mail-a.example.com/',
      'services:email:smtp:auth': { user: 'file-user', pass: 'fp-' + FILE_CANARY },
      'services:email:key': 'fk-' + FILE_CANARY,
      'services:mfa:methods:sms:endpoints': endpoints('Bearer file-' + FILE_CANARY)
    };
    const { seen, restore } = captureLogs();
    const answers = [];
    const record = (label, res) => { answers.push(label + ' ' + res.status + ' ' + JSON.stringify(res.body)); return res; };
    const reads = async (label) => {
      await pc.loadScope(config, db, coreId);
      for (const p of [platformPath(), platformPath(SMS_KEY), platformPath('history'), corePath(), corePath(AUTH_KEY), corePath(MAIL_KEY), corePath(SMS_KEY),
        corePath('history'), '/system/admin/config/effective']) {
        record(label + ' GET ' + p, await coreRequest.get(p).set('authorization', adminKey));
      }
      // The dry runs answer what this core would do with a value (its files' value is the one compared).
      record(label + ' dry core', await putCore(AUTH_KEY, { user: 'u', pass: 'other' }, { extra: { validateOnly: true } }));
      record(label + ' dry platform', await putPlatform(SMS_KEY, endpoints('Bearer other'), { extra: { validateOnly: true } }));
    };
    try {
      await withMemoryConfig(files, async () => {
        await reads('no row');
        assert.equal((await putCore(AUTH_KEY, { user: 'u', pass: 'row-' + CANARY })).status, 200);
        assert.equal((await putCore(MAIL_KEY, 'row-k-' + CANARY)).status, 200);
        assert.equal((await putPlatform(SMS_KEY, endpoints('Bearer row-' + CANARY))).status, 200);
        await reads('applied');
        const appliedView = (await coreRequest.get(corePath(AUTH_KEY)).set('authorization', adminKey)).body.entry;
        // Applied (the memory layer of this test stands for the files, but is read above the store scopes: the view says it).
        assert.equal(appliedView.notAppliedReason, undefined, JSON.stringify(appliedView).replaceAll(CANARY, '<canary>'));
        assert.equal(appliedView.opensHere, true);
        await withMemoryConfig({ 'platform:configStore:localOnly': [AUTH_KEY, MAIL_KEY, SMS_KEY] }, () => reads('pinned'));
        await withMemoryConfig({ 'platform:configStore:secrets': false }, () => reads('switched off'));
        await withMemoryConfig({ 'core:secretsKey': 'psrw-another-core-key-' + 'z'.repeat(32) }, () => reads('another key'));
        await withMemoryConfig({ 'services:email:smtp:host': 'smtp-c.example.com', 'services:email:url': 'https://mail-c.example.com/' }, async () => {
          await reads('another destination');
          assert.equal((await coreRequest.get(corePath(AUTH_KEY)).set('authorization', adminKey)).body.entry.notAppliedReason, 'secret-destination');
        });
        await pc.loadScope(config, db, coreId);
        // A malformed body on a secret write (a JSON parser may quote part of the text).
        record('malformed', await coreRequest.put(corePath(AUTH_KEY)).set('authorization', adminKey).set('content-type', 'application/json').send('{"value":{"user":"u","pass":"' + CANARY));
        record('malformed token', await coreRequest.put(corePath(AUTH_KEY)).set('authorization', adminKey).set('content-type', 'application/json').send('{"value":{"pass":"' + CANARY + '"x}}'));
        record('malformed short', await coreRequest.put(corePath(MAIL_KEY)).set('authorization', adminKey).set('content-type', 'application/json').send('{"value":"' + CANARY + '"x}'));
        // The answers of the removals: a destination change clearing its credential, then each secret row.
        assert.equal((await putCore(HOST_KEY, 'smtp-a.example.com')).status, 200);
        record('clear', await putCore(HOST_KEY, 'smtp-b.example.com', { extra: { clearSecrets: true } }));
        assert.equal((await putCore(AUTH_KEY, { user: 'u', pass: 'row-' + CANARY })).status, 200);
        record('delete clear', await coreRequest.delete(corePath(HOST_KEY) + '?clearSecrets=true').set('authorization', adminKey));
        record('delete core', await coreRequest.delete(corePath(MAIL_KEY)).set('authorization', adminKey));
        record('delete platform', await coreRequest.delete(platformPath(SMS_KEY)).set('authorization', adminKey));
        await reads('removed');
      });
      assert.deepEqual(leaks(answers, FILE_CANARY), [], 'the canary of the files leaked');
      assert.deepEqual(leaks(answers, CANARY), [], 'the canary of the rows leaked');
      assert.deepEqual(leaks(seen, FILE_CANARY), [], 'the canary of the files leaked in a log');
      assert.deepEqual(leaks(seen, CANARY), [], 'the canary of the rows leaked in a log');
      assert.ok(answers.length > 60, String(answers.length));
    } finally {
      restore();
    }
  });

  it('[PSRW9] a changed SMTP credential is used by the next mail, without a restart', async () => {
    const mailing = require('api-server/src/methods/helpers/mailing.ts');
    const mail = require('mail');
    const smtp = await fakeSmtp();
    const platformDB = require('storages').platformDB;
    const originalTemplates = platformDB.getAllMailTemplates;
    platformDB.getAllMailTemplates = async () => [
      { type: 'welcome-email', lang: 'en', part: 'subject', pug: '| Welcome' },
      { type: 'welcome-email', lang: 'en', part: 'html', pug: 'p Welcome.' }
    ];
    try {
      await mail.close();
      await withMemoryConfig({ ...keys, 'services:email:method': 'in-process' }, async () => {
        assert.equal((await putCore(HOST_KEY, '127.0.0.1')).status, 200);
        assert.equal((await putCore('services.email.smtp.port', smtp.port)).status, 200);
        assert.equal((await putCore('services.email.smtp.secure', false)).status, 200);
        const send = async () => {
          const done = await mailing.withInProcessMail(config.get('services:email'), () => mail.send({ type: 'welcome-email', lang: 'en', recipient: { email: 'psrw@example.com' }, substitutions: {} }));
          assert.equal(done.sent, true);
        };
        assert.equal((await putCore(AUTH_KEY, { user: 'first', pass: 'pass-one-' + CANARY })).status, 200);
        await send();
        assert.equal(smtp.auths.at(-1), '\u0000first\u0000pass-one-' + CANARY);
        // Changed through the API: the next mail uses it, the component started again.
        assert.equal((await putCore(AUTH_KEY, { user: 'second', pass: 'pass-two-' + CANARY })).status, 200);
        await Promise.all([send(), send()]);
        assert.deepEqual(smtp.auths.slice(-2), ['\u0000second\u0000pass-two-' + CANARY, '\u0000second\u0000pass-two-' + CANARY]);
      });
    } finally {
      platformDB.getAllMailTemplates = originalTemplates;
      await mail.close();
      await smtp.close();
    }
  });

  it('[PSRWE] a changed sender address is used by the next mail, and no restart is listed for it', async () => {
    const mailing = require('api-server/src/methods/helpers/mailing.ts');
    const mail = require('mail');
    const smtp = await fakeSmtp();
    const platformDB = require('storages').platformDB;
    const originalTemplates = platformDB.getAllMailTemplates;
    platformDB.getAllMailTemplates = async () => [
      { type: 'welcome-email', lang: 'en', part: 'subject', pug: '| Welcome' },
      { type: 'welcome-email', lang: 'en', part: 'html', pug: 'p Welcome.' }
    ];
    try {
      await mail.close();
      for (const key of ['services.email.from.name', 'services.email.from.address']) {
        assert.equal(pc.keyDef(key).appliesAt, 'live', key);
        assert.equal(pc.coreKeyDef(key).appliesAt, 'live', key);
      }
      await withMemoryConfig({ ...keys, 'services:email:method': 'in-process' }, async () => {
        assert.equal((await putCore(HOST_KEY, '127.0.0.1')).status, 200);
        assert.equal((await putCore('services.email.smtp.port', smtp.port)).status, 200);
        assert.equal((await putCore('services.email.smtp.secure', false)).status, 200);
        const send = async () => {
          const done = await mailing.withInProcessMail(config.get('services:email'), () => mail.send({ type: 'welcome-email', lang: 'en', recipient: { email: 'psrw@example.com' }, substitutions: {} }));
          assert.equal(done.sent, true);
        };
        assert.equal((await putCore(AUTH_KEY, { user: 'psrwe', pass: 'psrwe-pass' })).status, 200);
        const pendingBefore = await pc.restartPending(db, [coreId]);
        assert.equal((await putPlatform('services.email.from.address', 'first-psrwe@example.com')).status, 200);
        await send();
        assert.match(smtp.froms.at(-1), /first-psrwe@example\.com/);
        assert.equal((await putCore('services.email.from.address', 'second-psrwe@example.com')).status, 200);
        await send();
        assert.match(smtp.froms.at(-1), /second-psrwe@example\.com/);
        assert.deepEqual(await pc.restartPending(db, [coreId]), pendingBefore, 'a live key: no restart listed');
        const listed = await coreRequest.get(platformPath()).set('authorization', adminKey);
        assert.ok(!listed.body.restartPending.includes(coreId) || pendingBefore.workers.includes(coreId), JSON.stringify(listed.body.restartPending));
      });
    } finally {
      platformDB.getAllMailTemplates = originalTemplates;
      await mail.close();
      await smtp.close();
    }
  });

  /** Runs `body(smtp, settings, send)` with a fake SMTP server and the welcome templates; the mail component closed before and after. */
  async function withFakeMail (body) {
    const mailing = require('api-server/src/methods/helpers/mailing.ts');
    const mail = require('mail');
    const smtp = await fakeSmtp();
    const platformDB = require('storages').platformDB;
    const originalTemplates = platformDB.getAllMailTemplates;
    platformDB.getAllMailTemplates = async () => [
      { type: 'welcome-email', lang: 'en', part: 'subject', pug: '| Welcome' },
      { type: 'welcome-email', lang: 'en', part: 'html', pug: 'p Welcome.' }
    ];
    const settings = (user) => ({ smtp: { host: '127.0.0.1', port: smtp.port, secure: false, auth: { user, pass: 'pass-' + user } }, from: 'psrw@example.com', defaultLang: 'en' });
    const send = (emailSettings) => mailing.withInProcessMail(emailSettings, () => mail.send({ type: 'welcome-email', lang: 'en', recipient: { email: 'psrw@example.com' }, substitutions: {} }));
    try {
      await mail.close();
      await body({ smtp, settings, send, mail, mailing });
    } finally {
      platformDB.getAllMailTemplates = originalTemplates;
      await mail.close();
      await smtp.close();
    }
  }

  it('[PSRWC] a removed SMTP host closes the mail component this process started: no later mail goes out with the former host or credential', async () => {
    await withFakeMail(async ({ smtp, settings, send, mail, mailing }) => {
      assert.equal((await send(settings('first'))).sent, true);
      assert.equal(smtp.auths.at(-1), '\u0000first\u0000pass-first');
      const connections = smtp.connections();
      // The host removed (its row deleted with clearSecrets, no host in the files).
      const removed = { smtp: { port: smtp.port, secure: false }, from: 'psrw@example.com', defaultLang: 'en' };
      assert.deepEqual(await send(removed), { sent: false });
      assert.equal(mail.isActive(), false, 'closed');
      assert.deepEqual(await send(removed), { sent: false });
      // The callback path of every in-process send: skipped, no failure.
      const res = await new Promise((resolve) => mailing.sendmail({ ...removed, method: 'in-process' }, 'welcome-email', { email: 'psrw@example.com' }, {}, 'en', (err, r) => resolve({ err, r })));
      assert.deepEqual(res, { err: null, r: null });
      assert.equal(smtp.connections(), connections, 'no new connection to the former host');
      // A host set again: the component starts again with it.
      assert.equal((await send(settings('second'))).sent, true);
      assert.equal(smtp.auths.at(-1), '\u0000second\u0000pass-second');
    });
  });

  it('[PSRWD] a send told the component is ready is never cut by a restart queued at the same moment', async () => {
    await withFakeMail(async ({ smtp, settings, send }) => {
      assert.equal((await send(settings('a'))).sent, true);
      // Both started in the same step: the one on the current settings first, then a change of them.
      const [one, two] = await Promise.all([send(settings('a')), send(settings('b'))]);
      assert.deepEqual([one.sent, two.sent], [true, true]);
      assert.deepEqual(smtp.auths.slice(-2), ['\u0000a\u0000pass-a', '\u0000b\u0000pass-b']);
    });
  });

  it('[PSRWF] a sender arriving while the component is being started (its state already set) is never sent on that transport: other settings, no host', async () => {
    await withFakeMail(async ({ smtp, settings, send, mail, mailing }) => {
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      let entered;
      const started = new Promise((resolve) => { entered = resolve; });
      // The real component, whose start yields once its state is set.
      mailing._internal.mailComponent = {
        isActive: () => mail.isActive(),
        get _internal () { return mail._internal; },
        close: () => mail.close(),
        init: async (opts) => { await mail.init(opts); entered(); await held; }
      };
      try {
        const first = send(settings('a'));
        await started;
        assert.equal(mail.isActive(), true, 'the state is set, the start not over');
        const other = send(settings('b'));
        const removed = send({ smtp: { port: smtp.port, secure: false }, from: 'psrw@example.com', defaultLang: 'en' });
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(smtp.auths, [], 'nothing sent while the start is held');
        release();
        const [one, two, none] = await Promise.all([first, other, removed]);
        assert.deepEqual([one.sent, two.sent, none.sent], [true, true, false]);
        assert.deepEqual(smtp.auths, ['\u0000a\u0000pass-a', '\u0000b\u0000pass-b'], 'each send on a transport started with its own settings');
      } finally {
        mailing._internal.mailComponent = null;
      }
    });
  });
});

describe('[PSDG] the destination guard, both families (a test schema: a platform secret bound to a platform key, both accepting a row of a core)', function () {
  this.timeout(120000);
  let db, adminKey, coreId, config, keys;
  const HOST = 'psdg.host';
  const SECRET = 'psdg.secret';
  const OTHER_CORE = 'psdgother';
  const corePath = (key) => '/system/admin/core-config/' + coreId + '/' + key;
  const platformPath = (key) => '/system/admin/platform-config/' + key;
  const putCore = (key, value, extra = {}) => coreRequest.put(corePath(key)).set('authorization', adminKey).send({ value, ...extra });
  const putPlatform = (key, value, extra = {}) => coreRequest.put(platformPath(key)).set('authorization', adminKey).send({ value, ...extra });
  const files = () => ({ ...keys, 'psdg:host': 'a.example.com' });

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.coreConfig.list')) await require('api-server/src/methods/systemCoreConfig.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    keys = { 'auth:keyRoot': adminKey, 'core:secretsKey': CORE_KEY };
    pc.setSchemaForTests({
      ...pc.SCHEMA,
      [HOST]: { schema: { type: 'string', minLength: 1, maxLength: 100 }, appliesAt: 'live', sensitive: false, stepUp: true, ownerOnly: true, capability: 'config', perCore: true },
      [SECRET]: {
        schema: { type: 'string', minLength: 1, maxLength: 200 },
        appliesAt: 'live',
        sensitive: true,
        stepUp: true,
        ownerOnly: true,
        capability: 'config',
        perCore: true,
        secret: { boundTo: [HOST] }
      }
    });
    await reset();
  });

  async function reset () {
    for (const prefix of [pc.ROW_PREFIX, pc.HISTORY_PREFIX, pc.CORE_ROW_PREFIX, pc.CORE_HISTORY_PREFIX, pc.CORE_RESTART_REV_PREFIX]) {
      for (const { key } of await db.listPlatformKvEntries(prefix)) await db.deletePlatformKv(key);
    }
    await pc.loadScope(config, db, coreId);
  }

  afterEach(reset);
  after(async () => {
    pc.setSchemaForTests(null);
    await reset();
  });

  it('[PSDG1] a platform write or removal of the destination under a stored platform secret is refused (409), accepted with clearSecrets', async () => {
    await withMemoryConfig(files(), async () => {
      assert.equal((await putPlatform(SECRET, 's-' + CANARY)).status, 200);
      const refused = await putPlatform(HOST, 'b.example.com');
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'platform-config-secret-bound');
      assert.deepEqual(refused.body.error.data.secrets, [SECRET]);
      // The same destination as the files: no change.
      assert.equal((await putPlatform(HOST, 'a.example.com')).status, 200);
      const dry = await putPlatform(HOST, 'b.example.com', { validateOnly: true, clearSecrets: true });
      assert.equal(dry.status, 200, JSON.stringify(dry.body));
      assert.deepEqual(dry.body.wouldClearSecrets, [SECRET]);
      assert.notEqual(await pc.getEntry(db, SECRET), null, 'a dry run removes nothing');
      const cleared = await putPlatform(HOST, 'b.example.com', { clearSecrets: true });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
      assert.deepEqual(cleared.body.clearedSecrets, [SECRET]);
      assert.equal(await pc.getEntry(db, SECRET), null);
      // Set again for b; the removal of the host row moves the destination back to the files' a.
      assert.equal((await putPlatform(SECRET, 's2-' + CANARY)).status, 200);
      const delRefused = await coreRequest.delete(platformPath(HOST)).set('authorization', adminKey);
      assert.equal(delRefused.status, 409, JSON.stringify(delRefused.body));
      assert.equal(delRefused.body.error.id, 'platform-config-secret-bound');
      const removed = await coreRequest.delete(platformPath(HOST) + '?clearSecrets=true').set('authorization', adminKey);
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.deepEqual(removed.body.clearedSecrets, [SECRET]);
      assert.equal(removed.body.rev, await pc.currentRev(db));
      assert.ok(!JSON.stringify([refused.body, dry.body, cleared.body, delRefused.body, removed.body]).includes(CANARY));
    });
  });

  it('[PSDG2] clearSecrets removes the platform row and this core\'s override row, answers the revision after both and another core\'s override row as left', async () => {
    await withMemoryConfig(files(), async () => {
      assert.equal((await putPlatform(SECRET, 'p-' + CANARY)).status, 200);
      assert.equal((await putCore(SECRET, 'c-' + CANARY)).status, 200);
      // Another core's override row: not this core's to remove.
      const otherRow = JSON.stringify({ value: 'any', updatedAt: 1, updatedBy: { kind: 'cli', coreId: OTHER_CORE } });
      await db.setPlatformKv(pc.CORE_ROW_PREFIX + OTHER_CORE + '/' + SECRET, otherRow);
      const refused = await putPlatform(HOST, 'b.example.com');
      assert.equal(refused.status, 409);
      assert.deepEqual(refused.body.error.data.leftSecrets, [{ coreId: OTHER_CORE, key: SECRET }]);
      const dry = await putPlatform(HOST, 'b.example.com', { validateOnly: true, clearSecrets: true });
      assert.deepEqual(dry.body.leftSecrets, [{ coreId: OTHER_CORE, key: SECRET }]);
      const cleared = await putPlatform(HOST, 'b.example.com', { clearSecrets: true });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
      assert.deepEqual(cleared.body.clearedSecrets, [SECRET]);
      assert.deepEqual(cleared.body.leftSecrets, [{ coreId: OTHER_CORE, key: SECRET }]);
      assert.equal(cleared.body.rev, await pc.currentRev(db), 'the revision after the whole operation');
      assert.equal(await pc.getEntry(db, SECRET), null);
      assert.equal(await pc.getCoreEntry(db, coreId, SECRET), null);
      assert.equal(await db.getPlatformKv(pc.CORE_ROW_PREFIX + OTHER_CORE + '/' + SECRET), otherRow, 'another core\'s row untouched');
      const next = await putPlatform(HOST, 'b.example.com', { ifRev: cleared.body.rev });
      assert.equal(next.status, 200, JSON.stringify(next.body));
    });
  });

  it('[PSDG3] a row of this core for the destination of a platform secret: no refusal, answered as not applied here; the secret reads secret-destination after the load', async () => {
    await withMemoryConfig(files(), async () => {
      assert.equal((await putPlatform(SECRET, 'p-' + CANARY)).status, 200);
      const dry = await putCore(HOST, 'c.example.com', { validateOnly: true });
      assert.equal(dry.status, 200, JSON.stringify(dry.body));
      assert.deepEqual(dry.body.wouldNotApplySecrets, [SECRET]);
      const written = await putCore(HOST, 'c.example.com');
      assert.equal(written.status, 200, JSON.stringify(written.body));
      assert.deepEqual(written.body.wouldNotApplySecrets, [SECRET]);
      assert.notEqual(await pc.getEntry(db, SECRET), null, 'the platform row stays');
      await pc.loadScope(config, db, coreId);
      const view = (await coreRequest.get(platformPath(SECRET)).set('authorization', adminKey)).body.entry;
      assert.equal(view.notAppliedReason, 'secret-destination', JSON.stringify(view).replaceAll(CANARY, '<canary>'));
      assert.ok(!JSON.stringify([dry.body, written.body, view]).includes(CANARY));
    });
  });

  it('[PSDG4] this core\'s own override row of a bound platform secret: the per-core guard refuses, clearSecrets removes it', async () => {
    await withMemoryConfig(files(), async () => {
      assert.equal((await putCore(SECRET, 'c-' + CANARY)).status, 200);
      const refused = await putCore(HOST, 'c.example.com');
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.deepEqual(refused.body.error.data.secrets, [SECRET]);
      const cleared = await putCore(HOST, 'c.example.com', { clearSecrets: true });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
      assert.deepEqual(cleared.body.clearedSecrets, [SECRET]);
      assert.equal(await pc.getCoreEntry(db, coreId, SECRET), null);
    });
  });

  it('[PSDG5] a removal that fails is answered as not cleared; the row stays, not applied', async () => {
    await withMemoryConfig(files(), async () => {
      assert.equal((await putPlatform(SECRET, 'p-' + CANARY)).status, 200);
      const own = Object.prototype.hasOwnProperty.call(db, 'replacePlatformKvIfValue');
      const original = db.replacePlatformKvIfValue;
      db.replacePlatformKvIfValue = async function (k, ...rest) {
        if (k === pc.ROW_PREFIX + SECRET) throw new Error('psdg5 store failure');
        return await original.call(this, k, ...rest);
      };
      let cleared;
      try {
        cleared = await putPlatform(HOST, 'b.example.com', { clearSecrets: true });
      } finally {
        if (own) db.replacePlatformKvIfValue = original; else delete db.replacePlatformKvIfValue;
      }
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
      assert.deepEqual(cleared.body.notClearedSecrets, [SECRET]);
      assert.equal(cleared.body.clearedSecrets, undefined);
      assert.notEqual(await pc.getEntry(db, SECRET), null);
      await pc.loadScope(config, db, coreId);
      assert.equal((await pc.notAppliedRows(config, db)).get(SECRET)?.reason, 'secret-destination');
    });
  });

  it('[PSDG6] this core holds its own row of the destination: a platform write that moves the platform row is still refused under the platform secret (the other cores read it); left rows answered', async () => {
    await withMemoryConfig(files(), async () => {
      assert.equal((await putPlatform(HOST, 'a.example.com')).status, 200);
      assert.equal((await putPlatform(SECRET, 'p-' + CANARY)).status, 200);
      assert.equal((await putCore(HOST, 'c.example.com')).status, 200, 'this core reads its own row from now on');
      const otherRow = JSON.stringify({ value: 'any', updatedAt: 1, updatedBy: { kind: 'cli', coreId: OTHER_CORE } });
      await db.setPlatformKv(pc.CORE_ROW_PREFIX + OTHER_CORE + '/' + SECRET, otherRow);
      // This core's destination stays (c), the platform row moves (a to b): refused.
      const refused = await putPlatform(HOST, 'b.example.com');
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'platform-config-secret-bound');
      assert.deepEqual(refused.body.error.data.secrets, [SECRET]);
      assert.deepEqual(refused.body.error.data.leftSecrets, [{ coreId: OTHER_CORE, key: SECRET }]);
      const delRefused = await coreRequest.delete(platformPath(HOST)).set('authorization', adminKey);
      assert.equal(delRefused.status, 409, JSON.stringify(delRefused.body));
      // The same value: nothing moves.
      const same = await putPlatform(HOST, 'a.example.com');
      assert.equal(same.status, 200, JSON.stringify(same.body));
      assert.deepEqual(same.body.leftSecrets, [{ coreId: OTHER_CORE, key: SECRET }], 'left rows answered in every case');
      const cleared = await putPlatform(HOST, 'b.example.com', { clearSecrets: true });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
      assert.deepEqual(cleared.body.clearedSecrets, [SECRET]);
      assert.equal(await pc.getEntry(db, SECRET), null);
      assert.equal(await db.getPlatformKv(pc.CORE_ROW_PREFIX + OTHER_CORE + '/' + SECRET), otherRow, 'another core\'s row untouched');
      assert.ok(!JSON.stringify([refused.body, delRefused.body, same.body, cleared.body]).includes(CANARY));
    });
  });
});

describe('[PSCL] secrets with bin/platform-config.js', function () {
  this.timeout(180000);
  const nodePath = require('node:path');
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const { childStorageEngineEnv } = require('test-helpers');
  const root = nodePath.resolve(require.resolve('api-server/package.json'), '../../../');
  let db, config, adminKey, coreId, env;
  const outputs = [];
  const run = (args, { input, extraEnv = {} } = {}) => {
    const res = spawnSync('node', [nodePath.join(root, 'bin/platform-config.js'), ...args], {
      cwd: root, env: { ...process.env, ...childStorageEngineEnv(), ...env, ...extraEnv }, encoding: 'utf8', timeout: 60000, input
    });
    const out = { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    outputs.push(out.stdout + '\n' + out.stderr);
    return out;
  };

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    env = { auth__keyRoot: adminKey, core__secretsKey: CORE_KEY, core__id: coreId };
    await clean();
  });
  async function clean () {
    for (const prefix of [pc.ROW_PREFIX, pc.HISTORY_PREFIX, pc.CORE_ROW_PREFIX, pc.CORE_HISTORY_PREFIX, pc.CORE_RESTART_REV_PREFIX]) {
      for (const { key } of await db.listPlatformKvEntries(prefix)) await db.deletePlatformKv(key);
    }
  }
  after(async () => {
    await clean();
    await pc.loadScope(config, db, coreId);
  });
  /** The platform-trail records of `action` (their content as JSON), or null when this engine keeps no platform trail. */
  async function trailRecords (action) {
    const storage = require('storages').auditStorage;
    if (!(config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true)) {
      console.log('    (no platform trail on this engine: the record of ' + action + ' is not asserted)');
      return null;
    }
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    return (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + action] }]] }] })).map((e) => JSON.stringify(e.content));
  }

  it('[PSDF2] get, list and seed --with-secrets: a secret whose only value is the shipped default, or an empty one, is no value of this core\'s files', async () => {
    await clean();
    const read = (extraEnv) => {
      const get = run(['get', 'oauth.signingKeys'], { extraEnv });
      assert.equal(get.status, 0, get.stderr);
      assert.equal(JSON.parse(get.stdout).local, undefined, get.stdout);
      const coreGet = run(['core', 'get', AUTH_KEY], { extraEnv });
      assert.equal(coreGet.status, 0, coreGet.stderr);
      assert.equal(JSON.parse(coreGet.stdout).local, undefined, coreGet.stdout);
      const list = run(['list'], { extraEnv });
      assert.equal(list.status, 0, list.stderr);
      for (const key of ['oauth.signingKeys', 'oauth.extensionOptions', SMS_KEY]) {
        assert.match(list.stdout, new RegExp(key.replace(/\./g, '\\.') + ' \\(secret, no row; this core\'s files: none\\)'), key);
      }
      const coreList = run(['core', 'list'], { extraEnv });
      assert.equal(coreList.status, 0, coreList.stderr);
      assert.match(coreList.stdout, /services\.email\.smtp\.auth \(secret, no row of this core\)[^\n]*; this core's files: none/);
      const seeded = run(['seed', '--with-secrets', '--keys', 'oauth.signingKeys,oauth.extensionOptions'], { extraEnv });
      assert.equal(seeded.status, 0, seeded.stderr);
      assert.ok(!/written {2}/.test(seeded.stdout), seeded.stdout);
      return seeded.stdout;
    };
    assert.match(read({}), /skipped {2}oauth\.signingKeys \(default value: nothing to take over\)/);
    // The empty values repeated in this core's environment.
    const repeated = read({ oauth__signingKeys: '[]', oauth__extensionOptions: '{}' });
    assert.match(repeated, /skipped {2}oauth\.signingKeys \(no local value\)/);
    assert.match(repeated, /skipped {2}oauth\.extensionOptions \(no local value\)/);
    assert.equal(await pc.getEntry(db, 'oauth.signingKeys'), null);
    assert.equal(await pc.getEntry(db, 'oauth.extensionOptions'), null);
  });

  it('[KRWR3] while a change of the key root is declared: set --secret of a platform secret refused unless --force (warned); a secret of this core is not refused; seed --with-secrets leaves the platform secrets out', async () => {
    const { KEY_ROOT_CHECK_ROW } = require('business/src/keys/keyRootGuard.ts');
    const { keyRootCheck, forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
    const before = await db.getPlatformKv(KEY_ROOT_CHECK_ROW);
    const c1 = keyRootCheck(adminKey);
    const c2 = keyRootCheck('krwr3-a-new-key-root-' + 'n'.repeat(24));
    await db.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1, c2], writtenAt: Date.now(), coreId, change: { from: c1, to: c2, startedAt: Date.now(), by: coreId } }));
    const value = JSON.stringify({ single: { url: 'https://sms.example.com/send', method: 'POST', headers: { authorization: 'Bearer ' + CANARY } } });
    try {
      const refused = run(['set', '--secret', SMS_KEY], { input: value + '\n' });
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, /refused \(platform-config-key-root-change-declared\): A change of the key root is declared: the secret services\.mfa\.methods\.sms\.endpoints would be sealed .* repeat with --force/);
      assert.equal(await pc.getEntry(db, SMS_KEY), null, 'nothing written');
      const forced = run(['set', '--secret', SMS_KEY, '--force'], { input: value + '\n' });
      assert.equal(forced.status, 0, forced.stdout + forced.stderr);
      assert.match(forced.stderr, /written during a declared change of the key root \(forced\)/);
      assert.equal(pc.isSealed((await pc.getEntry(db, SMS_KEY)).value), true);
      const records = await trailRecords('admin.cli.platformConfig.set');
      if (records != null) {
        assert.ok(records.some((r) => r.includes(SMS_KEY) && r.includes('"force":true') && r.includes('"keyRootChangeDeclared":true')), JSON.stringify(records));
        assert.ok(records.every((r) => !r.includes(CANARY)));
      }
      const own = run(['core', 'set', '--secret', MAIL_KEY], { input: 'k-' + CANARY + '\n' });
      assert.equal(own.status, 0, own.stdout + own.stderr);
      const seeded = run(['seed', '--keys', SMS_KEY, '--with-secrets']);
      assert.match(seeded.stdout, /Platform secrets not seeded \(platform-config-key-root-change-declared\)/, seeded.stdout + seeded.stderr);
    } finally {
      if (before == null) await db.deletePlatformKv(KEY_ROOT_CHECK_ROW);
      else await db.setPlatformKv(KEY_ROOT_CHECK_ROW, before);
      forgetRecordedKeyRootsForTests();
      await clean();
    }
  });

  it('[KRWR4] while a change of the key root is declared: import of a platform secret refused unless --force (warned); the rows of this core imported; revert never writes a secret back', async () => {
    const { KEY_ROOT_CHECK_ROW } = require('business/src/keys/keyRootGuard.ts');
    const { keyRootCheck, forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
    const before = await db.getPlatformKv(KEY_ROOT_CHECK_ROW);
    const value = JSON.stringify({ single: { url: 'https://sms.example.com/send', method: 'POST', headers: { authorization: 'Bearer krwr4-' + CANARY } } });
    assert.equal(run(['set', '--secret', SMS_KEY], { input: value + '\n' }).status, 0);
    assert.equal(run(['core', 'set', '--secret', MAIL_KEY], { input: 'k-' + CANARY + '\n' }).status, 0);
    const doc = JSON.parse(run(['export']).stdout);
    assert.equal(pc.isSealed(doc.entries[SMS_KEY]), true);
    assert.equal(pc.isSealed(doc.cores[coreId][MAIL_KEY]), true);
    const platformFile = nodePath.join(os.tmpdir(), uniqueName('krwr4-platform', 30) + '.json');
    const coreFile = nodePath.join(os.tmpdir(), uniqueName('krwr4-core', 30) + '.json');
    fs.writeFileSync(platformFile, JSON.stringify({ entries: doc.entries }));
    fs.writeFileSync(coreFile, JSON.stringify({ entries: {}, cores: doc.cores }));
    const c1 = keyRootCheck(adminKey);
    const c2 = keyRootCheck('krwr4-a-new-key-root-' + 'n'.repeat(24));
    try {
      await clean();
      await db.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1, c2], writtenAt: Date.now(), coreId, change: { from: c1, to: c2, startedAt: Date.now(), by: coreId } }));
      const refused = run(['import', platformFile]);
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, /nothing imported: refused \(platform-config-key-root-change-declared\): A change of the key root is declared: the secret services\.mfa\.methods\.sms\.endpoints is sealed under the key root of the core that sealed it .* repeat with --force/);
      assert.equal(await pc.getEntry(db, SMS_KEY), null, 'nothing written');
      // A secret of this core is sealed under core.secretsKey: not refused.
      const own = run(['import', coreFile, '--with-core-rows']);
      assert.equal(own.status, 0, own.stdout + own.stderr);
      assert.equal(pc.isSealed((await pc.getCoreEntry(db, coreId, MAIL_KEY)).value), true);
      const forced = run(['import', platformFile, '--force']);
      assert.equal(forced.status, 0, forced.stdout + forced.stderr);
      assert.match(forced.stderr, /services\.mfa\.methods\.sms\.endpoints written during a declared change of the key root \(forced\)/);
      assert.deepEqual((await pc.getEntry(db, SMS_KEY)).value, doc.entries[SMS_KEY], 'written as it is');
      const records = await trailRecords('admin.cli.platformConfig.set');
      if (records != null) {
        const fp = doc.entries[SMS_KEY].fp;
        assert.ok(records.some((r) => r.includes(SMS_KEY) && r.includes(fp) && r.includes('"force":true') && r.includes('"keyRootChangeDeclared":true')), JSON.stringify(records));
      }
      // The history keeps a secret by its fingerprint: a revert never writes it back, --force or not.
      const change = (await pc.listHistory(db)).find((h) => h.changes.some((c) => c.key === SMS_KEY));
      for (const extra of [[], ['--force']]) {
        const reverted = run(['revert', String(change.rev), ...extra]);
        assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
        assert.match(reverted.stderr, /nothing reverted:\n {2}services\.mfa\.methods\.sms\.endpoints: a sensitive value/);
      }
      assert.deepEqual((await pc.getEntry(db, SMS_KEY)).value, doc.entries[SMS_KEY], 'left as it was');
      assert.ok(outputs.every((o) => !o.includes(CANARY)));
    } finally {
      fs.rmSync(platformFile, { force: true });
      fs.rmSync(coreFile, { force: true });
      if (before == null) await db.deletePlatformKv(KEY_ROOT_CHECK_ROW);
      else await db.setPlatformKv(KEY_ROOT_CHECK_ROW, before);
      forgetRecordedKeyRootsForTests();
      await clean();
    }
  });

  it('[PSCL1] set --secret from stdin or a private file, never an argument; get, list, status by fingerprint', async () => {
    const value = JSON.stringify({ single: { url: 'https://sms.example.com/send', method: 'POST', headers: { authorization: 'Bearer ' + CANARY } } });
    const refused = run(['set', SMS_KEY, value]);
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, /never given as an argument/);
    assert.equal(await pc.getEntry(db, SMS_KEY), null);
    const set = run(['set', '--secret', SMS_KEY], { input: value + '\n' });
    assert.equal(set.status, 0, set.stderr);
    assert.match(set.stdout, /sealed in the platform store \(secret, set, fingerprint [0-9a-f]{8}\)/);
    assert.equal(pc.isSealed((await pc.getEntry(db, SMS_KEY)).value), true);
    // From a file only its owner may read.
    const file = nodePath.join(os.tmpdir(), uniqueName('pscl', 20) + '.txt');
    fs.writeFileSync(file, 'k-' + CANARY, { mode: 0o644 });
    try {
      const open = run(['core', 'set', '--secret', MAIL_KEY, '--value-file', file]);
      assert.equal(open.status, 1);
      assert.match(open.stderr, /readable by other users/);
      fs.chmodSync(file, 0o600);
      const own = run(['core', 'set', '--secret', MAIL_KEY, '--value-file', file]);
      assert.equal(own.status, 0, own.stderr);
    } finally {
      fs.unlinkSync(file);
    }
    assert.equal(pc.isSealed((await pc.getCoreEntry(db, coreId, MAIL_KEY)).value), true);
    for (const args of [['get', SMS_KEY], ['list'], ['core', 'get', MAIL_KEY], ['core', 'list'], ['secrets', 'status'], ['history'], ['core', 'history']]) {
      const res = run(args);
      assert.equal(res.status, 0, args.join(' ') + ': ' + res.stderr);
    }
    const status = run(['secrets', 'status']);
    assert.match(status.stdout, new RegExp(SMS_KEY.replace(/\./g, '\\.') + ': row \\(secret, set, fingerprint [0-9a-f]{8}\\), opens here: yes, applied'));
    assert.match(status.stdout, /services\.email\.key: row \(secret, set, fingerprint [0-9a-f]{8}\), opens here: yes/);
    // A core without its key: cannot open its own secrets.
    const other = run(['core', 'get', MAIL_KEY], { extraEnv: { core__secretsKey: 'pscl-another-key-' + 'z'.repeat(32) } });
    assert.match(other.stdout, /"opensHere": false/);
  });

  it('[PSCL2] export holds sealed objects (or none with --no-secrets); import writes them as they are and refuses a clear secret', async () => {
    const input = JSON.stringify({ single: { url: 'https://sms.example.com/send', headers: { authorization: 'Bearer ' + CANARY } } });
    assert.equal(run(['set', '--secret', SMS_KEY], { input }).status, 0);
    const exported = run(['export']);
    assert.equal(exported.status, 0, exported.stderr);
    const doc = JSON.parse(exported.stdout);
    assert.equal(pc.isSealed(doc.entries[SMS_KEY]), true);
    const bare = JSON.parse(run(['export', '--no-secrets']).stdout);
    assert.equal(bare.entries[SMS_KEY], undefined);
    const file = nodePath.join(os.tmpdir(), uniqueName('pscl-export', 30) + '.json');
    try {
      await clean();
      fs.writeFileSync(file, JSON.stringify(doc));
      const imported = run(['import', file]);
      assert.equal(imported.status, 0, imported.stderr);
      await pc.loadScope(config, db, coreId);
      await withMemoryConfig({ 'auth:keyRoot': adminKey }, async () => {
        await pc.loadScope(config, db, coreId);
        assert.equal(config.get('services:mfa:methods:sms:endpoints:single:headers:authorization'), 'Bearer ' + CANARY, 'the imported row opens');
      });
      fs.writeFileSync(file, JSON.stringify({ [SMS_KEY]: JSON.parse(input) }));
      const clear = run(['import', file]);
      assert.equal(clear.status, 1);
      assert.match(clear.stderr, /written in clear in this file: refused/);
    } finally {
      fs.unlinkSync(file);
    }
  });

  it('[PSCL3] seed --with-secrets seals this core\'s file secrets where no row exists; the trail records each write by fingerprint', async () => {
    const since = Date.now() / 1000 - 1;
    const plain = run(['seed', '--keys', MAIL_KEY], { extraEnv: { services__email__key: 'k-' + CANARY } });
    assert.notEqual(plain.status, 0, 'a per-core key is not a platform key of the seed');
    const seeded = run(['seed', '--with-secrets', '--keys', MAIL_KEY], { extraEnv: { services__email__key: 'k-' + CANARY } });
    assert.equal(seeded.status, 0, seeded.stderr);
    assert.match(seeded.stdout, /written {2}services\.email\.key \(row of this core, sealed for services\.email\.url="[^"]*"\)/);
    assert.equal(pc.isSealed((await pc.getCoreEntry(db, coreId, MAIL_KEY)).value), true);
    const unset = run(['core', 'unset', MAIL_KEY]);
    assert.equal(unset.status, 0, unset.stderr);
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
      const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.coreConfig.set', 'action-admin.cli.coreConfig.unset', 'action-admin.cli.platformConfig.set'] }]] }] }))
        .filter((e) => e.time >= since).map((e) => e.content);
      assert.ok(records.length >= 2, JSON.stringify(records));
      assert.ok(!JSON.stringify(records).includes(CANARY));
      assert.ok(records.every((r) => JSON.stringify(r).includes('"secret":true')), JSON.stringify(records));
    }
  });

  it('[PSCL5] with the canary in this core\'s files (the environment): every read, the files report, the cache, the export and a removal', async () => {
    const fileEnv = {
      services__email__key: 'fk-' + CANARY,
      services__email__smtp__auth__user: 'file-user',
      services__email__smtp__auth__pass: 'fp-' + CANARY,
      services__email__smtp__host: 'smtp-a.example.com',
      sso__providers__okta__issuer: 'https://okta.example.com',
      sso__providers__okta__clientId: 'okta-client',
      sso__providers__okta__clientSecret: 'fs-' + CANARY,
      oauth__extensionOptions__vendor: 'xo-' + CANARY
    };
    // A row of each secret beside the files' values (another value).
    assert.equal(run(['core', 'set', '--secret', MAIL_KEY], { input: 'row-k-other\n', extraEnv: fileEnv }).status, 0);
    const auth = run(['core', 'set', '--secret', AUTH_KEY], { input: JSON.stringify({ user: 'u', pass: 'row-other' }), extraEnv: fileEnv });
    assert.equal(auth.status, 0, auth.stderr);
    assert.match(auth.stdout, /sealed for services\.email\.smtp\.host="smtp-a\.example\.com"/, 'the destination is printed');
    // The sign-in providers of the files, sealed into a row of this core from its shell.
    const ssoSeed = run(['seed', '--with-secrets', '--keys', 'sso.providers'], { extraEnv: fileEnv });
    assert.equal(ssoSeed.status, 0, ssoSeed.stderr);
    assert.match(ssoSeed.stdout, /written {2}sso\.providers \(row of this core\)/);
    // The OAuth extension's options of the files, sealed into a platform row from this core's shell.
    const xoSeed = run(['seed', '--with-secrets', '--keys', 'oauth.extensionOptions'], { extraEnv: fileEnv });
    assert.equal(xoSeed.status, 0, xoSeed.stderr);
    assert.match(xoSeed.stdout, /written {2}oauth\.extensionOptions/);
    assert.equal(pc.isSealed((await pc.getEntry(db, 'oauth.extensionOptions')).value), true);
    for (const args of [['list'], ['get', SMS_KEY], ['get', 'oauth.extensionOptions'], ['core', 'list'], ['core', 'get', MAIL_KEY], ['core', 'get', AUTH_KEY], ['core', 'get', 'sso.providers'],
      ['secrets', 'status'], ['files-report'], ['cache', 'show'], ['export'], ['history'], ['core', 'history']]) {
      run(args, { extraEnv: fileEnv });
    }
    assert.equal(run(['unset', 'oauth.extensionOptions'], { extraEnv: fileEnv }).status, 0);
    // The signing keys from this core's shell (the API refuses their whole value): `set --secret`, the reads, the
    // removal; the trail names the kids and thumbprints before and after, no output holds the key.
    const signingKeys = require('oauth2/src/signingKeys.ts');
    const skPem = require('node:crypto').generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const skThumbprint = signingKeys.publicThumbprint(signingKeys.parseSigningKey('pscl-sk', skPem).key);
    const skSince = Date.now() / 1000 - 1;
    const skFrom = outputs.length;
    const skSet = run(['set', '--secret', 'oauth.signingKeys'], { input: JSON.stringify([{ kid: 'pscl-sk', privateKeyPem: skPem, createdAt: Date.now() }]), extraEnv: fileEnv });
    assert.equal(skSet.status, 0, skSet.stderr);
    assert.equal(pc.isSealed((await pc.getEntry(db, 'oauth.signingKeys')).value), true);
    for (const args of [['get', 'oauth.signingKeys'], ['signing-keys', 'status'], ['list'], ['secrets', 'status'], ['export'], ['history']]) {
      const res = run(args, { extraEnv: fileEnv });
      assert.equal(res.status, 0, args.join(' ') + ': ' + res.stderr);
    }
    assert.equal(run(['unset', 'oauth.signingKeys'], { extraEnv: fileEnv }).status, 0);
    const skLines = skPem.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
    const skSlices = [skLines.join('').slice(0, 48), skLines[Math.floor(skLines.length / 2)], skLines.join('').slice(-60, -12)];
    for (const out of outputs.slice(skFrom)) {
      assert.ok(!out.includes('PRIVATE KEY') && skSlices.every((s) => !out.includes(s)), 'no output holds the key: ' + out.slice(0, 200));
    }
    const storage = require('storages').auditStorage;
    assert.equal(config.get('audit:active'), true, 'the test configuration audits');
    assert.equal(storage?.acceptsPlatformTrail?.(), true, 'the audit storage keeps the platform trail (PostgreSQL and SQLite both do)');
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const skTrail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    const skRecords = (await skTrail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.platformConfig.set', 'action-admin.cli.platformConfig.unset'] }]] }] }))
      .filter((e) => e.time >= skSince && e.content?.record?.target?.key === 'oauth.signingKeys').map((e) => e.content);
    const setRecord = skRecords.find((c) => c.action === 'admin.cli.platformConfig.set');
    const unsetRecord = skRecords.find((c) => c.action === 'admin.cli.platformConfig.unset');
    assert.deepEqual(setRecord?.record?.keys, { before: null, after: [{ kid: 'pscl-sk', thumbprint: skThumbprint }] }, JSON.stringify(skRecords));
    assert.deepEqual(unsetRecord?.record?.keys, { before: [{ kid: 'pscl-sk', thumbprint: skThumbprint }], after: null }, JSON.stringify(skRecords));
    assert.ok(skSlices.every((s) => !JSON.stringify(skRecords).includes(s)));
    assert.equal(run(['core', 'unset', 'sso.providers'], { extraEnv: fileEnv }).status, 0);
    assert.equal(run(['core', 'unset', MAIL_KEY], { extraEnv: fileEnv }).status, 0);
    assert.equal(run(['core', 'unset', AUTH_KEY], { extraEnv: fileEnv }).status, 0);
    const status = run(['secrets', 'status'], { extraEnv: fileEnv });
    assert.match(status.stdout, /core\.secretsKey: no other core publishes the same key/);
    // A core-info row left by a former core with the same key check: named, with the hint that it may be a former core.
    const check = pc.openingKey('core', { get: () => undefined, getLocal: (p) => p === 'core:secretsKey' ? CORE_KEY : undefined }).check;
    await db.setCoreInfo('psclformer', { id: 'psclformer', ip: null, ipv6: null, cname: null, hosting: null, available: false, secretsKey: true, secretsKeyCheck: check });
    try {
      const shared = run(['secrets', 'status'], { extraEnv: fileEnv });
      assert.match(shared.stdout, /WARNING core\.secretsKey: core\(s\) psclformer hold the same key/);
      assert.match(shared.stdout, /or a former core whose core-info row is still listed \(once that row is removed, `node bin\/platform-config\.js core prune <coreId>` removes its rows\)/);
    } finally {
      await db.deleteCoreInfo('psclformer');
    }
  });

  it('[PSCL6] import of an export with the SMS second factor on: the checks read the sealed endpoints opened, no --force needed; without endpoints still refused', async () => {
    const input = JSON.stringify({ single: { url: 'https://sms.example.com/send', method: 'POST', headers: { authorization: 'Bearer ' + CANARY } } });
    assert.equal(run(['set', '--secret', SMS_KEY], { input }).status, 0);
    const doc = JSON.parse(run(['export']).stdout);
    assert.equal(pc.isSealed(doc.entries[SMS_KEY]), true);
    const smsOn = { 'services.mfa.methods.sms.active': true, 'services.mfa.methods.sms.mode': 'single' };
    const file = nodePath.join(os.tmpdir(), uniqueName('pscl-sms', 30) + '.json');
    try {
      await clean();
      // Without the endpoints: the boot checks refuse it, as before.
      fs.writeFileSync(file, JSON.stringify({ ...doc, entries: { ...doc.entries, ...smsOn, [SMS_KEY]: undefined } }));
      const missing = run(['import', file]);
      assert.equal(missing.status, 1, missing.stdout);
      assert.match(missing.stderr, /needs an endpoint url for single/);
      assert.equal(await pc.getEntry(db, 'services.mfa.methods.sms.active'), null, 'nothing imported');
      // With the sealed endpoints of the export: imported, no --force.
      fs.writeFileSync(file, JSON.stringify({ ...doc, entries: { ...doc.entries, ...smsOn } }));
      const imported = run(['import', file]);
      assert.equal(imported.status, 0, imported.stderr);
      assert.doesNotMatch(imported.stdout + imported.stderr, /--force|boot checks/);
      assert.equal((await pc.getEntry(db, 'services.mfa.methods.sms.active')).value, true);
      assert.equal(pc.isSealed((await pc.getEntry(db, SMS_KEY)).value), true);
      // The endpoints in the store, SMS turned on with `set`: the check reads the stored row opened too.
      assert.equal(run(['unset', 'services.mfa.methods.sms.active']).status, 0);
      const set = run(['set', 'services.mfa.methods.sms.active', 'true']);
      assert.equal(set.status, 0, set.stderr);
    } finally {
      fs.unlinkSync(file);
      await clean();
    }
  });

  it('[PSCL7] an import of the same export repairs a row whose time was changed in the store; an untouched row is still skipped', async () => {
    const input = JSON.stringify({ single: { url: 'https://sms.example.com/send', headers: { authorization: 'Bearer ' + CANARY } } });
    assert.equal(run(['set', '--secret', SMS_KEY], { input }).status, 0);
    const doc = JSON.parse(run(['export']).stdout);
    const file = nodePath.join(os.tmpdir(), uniqueName('pscl7', 20) + '.json');
    try {
      fs.writeFileSync(file, JSON.stringify(doc));
      // Untouched: nothing written.
      const rev = await pc.currentRev(db);
      assert.equal(run(['import', file]).status, 0);
      assert.equal(await pc.currentRev(db), rev, 'the very same sealed object over an untouched row: skipped');
      // The row's time changed in the store: the row no longer opens.
      const row = JSON.parse(await db.getPlatformKv(pc.ROW_PREFIX + SMS_KEY));
      row.updatedAt += 1000;
      await db.setPlatformKv(pc.ROW_PREFIX + SMS_KEY, JSON.stringify(row));
      await withMemoryConfig({ 'auth:keyRoot': adminKey }, async () => {
        assert.equal((await pc.notAppliedRows(config, db)).get(SMS_KEY)?.reason, 'secret-damaged');
      });
      const repaired = run(['import', file]);
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.ok(await pc.currentRev(db) > rev, 'written again');
      const fixed = await pc.getEntry(db, SMS_KEY);
      assert.equal(fixed.updatedAt, fixed.value.at);
      await withMemoryConfig({ 'auth:keyRoot': adminKey }, async () => {
        assert.equal((await pc.notAppliedRows(config, db)).get(SMS_KEY), undefined, 'opens again');
      });
    } finally {
      fs.unlinkSync(file);
      await clean();
    }
  });

  it('[PSCL8] a URL of the destination prints as its origin and path: no query, no user-info', async () => {
    const urlEnv = { services__email__url: 'https://u:pw-' + CANARY + '@mail-a.example.com/send?key=' + CANARY + '#' + CANARY, services__email__key: 'fk-' + CANARY };
    const seeded = run(['seed', '--with-secrets', '--keys', MAIL_KEY], { extraEnv: urlEnv });
    assert.equal(seeded.status, 0, seeded.stderr);
    assert.match(seeded.stdout, /sealed for services\.email\.url="https:\/\/mail-a\.example\.com\/send"\)/);
    const set = run(['core', 'set', '--secret', MAIL_KEY], { input: 'row-k-other\n', extraEnv: urlEnv });
    assert.equal(set.status, 0, set.stderr);
    assert.match(set.stdout, /sealed for services\.email\.url="https:\/\/mail-a\.example\.com\/send"/);
    assert.deepEqual(leaks([seeded.stdout, seeded.stderr, set.stdout, set.stderr], CANARY), []);
    assert.equal(run(['core', 'unset', MAIL_KEY], { extraEnv: urlEnv }).status, 0);
  });

  describe('[PSRK] re-key after a change of the key root or of core.secretsKey', function () {
    const OLD_ROOT = 'psrk-former-root-' + 'r'.repeat(40);
    const OLD_CORE_KEY = 'psrk-former-core-key-' + 'c'.repeat(40);
    const THIRD_ROOT = 'psrk-third-root-' + 't'.repeat(40);
    const OTHER_CORE = 'psrkother';
    const otlp = require('business/src/observability/otlpHeaders.ts');
    const secretsMod = require('business/src/platformConfig/secrets.ts');
    const coreRowsMod = require('business/src/platformConfig/coreRows.ts');
    const BY = { kind: 'cli', coreId: 'psrk' };
    const reader = (values) => ({ get: (p) => values[p], getLocal: (p) => values[p] });
    const files = [];
    const keyFile = (content, mode = 0o600) => {
      const file = nodePath.join(os.tmpdir(), uniqueName('psrk-key', 24));
      fs.writeFileSync(file, content + '\n', { mode });
      fs.chmodSync(file, mode);
      files.push(file);
      return file;
    };
    const smsValue = (header) => ({ single: { url: 'https://sms.example.com/send', method: 'POST', headers: { authorization: header } } });
    afterEach(async () => {
      for (const f of files.splice(0)) { try { fs.unlinkSync(f); } catch { /* gone */ } }
      await clean();
      await db.deleteObservabilityValue('otlp-headers');
      await db.deleteObservabilityValue('otlp-endpoint');
    });

    it('[PSRK1] the platform rows sealed under the former root are sealed again under auth.keyRoot, values and destinations kept; the telemetry headers too; another core\'s rows untouched', async () => {
      const old = reader({ 'auth:keyRoot': OLD_ROOT, 'core:id': coreId });
      await pc.setEntry(db, SMS_KEY, smsValue('Bearer rk-' + CANARY), BY, { seal: pc.writeSealer('platform', coreId, old) });
      const otherCfg = reader({ 'core:secretsKey': 'psrk-other-core-key-' + 'o'.repeat(40), 'core:id': OTHER_CORE });
      await coreRowsMod.setCoreEntry(db, OTHER_CORE, SMS_KEY, smsValue('Bearer other'), BY, { seal: pc.writeSealer('core', OTHER_CORE, otherCfg) });
      const otherRaw = await db.getPlatformKv(pc.CORE_ROW_PREFIX + OTHER_CORE + '/' + SMS_KEY);
      await db.setObservabilityValue('otlp-headers', otlp.sealHeaders(otlp.headersKey(OLD_ROOT), { 'x-api-key': 'h-' + CANARY }, 'https://otlp.example.com'));
      const before = await pc.getEntry(db, SMS_KEY);
      const rev = await pc.currentRev(db);
      const res = run(['secrets', 'rekey', '--old-root-file', keyFile(OLD_ROOT)]);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /platform rows: 1 sealed again, 0 already under the current key, 0 left/);
      assert.match(res.stdout, /telemetry headers: sealed again/);
      assert.match(res.stdout, /Restart nothing/);
      const after = await pc.getEntry(db, SMS_KEY);
      const current = secretsMod.openingKey('platform', reader({ 'auth:keyRoot': adminKey }));
      assert.equal(after.value.kc, current.check);
      assert.notEqual(after.value.fp, before.value.fp, 'a fingerprint changes with the key');
      assert.deepEqual(secretsMod.open('platform', coreId, SMS_KEY, after.value, after.updatedAt, current).value, smsValue('Bearer rk-' + CANARY));
      assert.equal(await pc.currentRev(db), rev + 1, 'one revision per row');
      assert.equal(await db.getPlatformKv(pc.CORE_ROW_PREFIX + OTHER_CORE + '/' + SMS_KEY), otherRaw, 'another core\'s rows untouched');
      const headers = otlp.openHeaders(otlp.headersKey(adminKey), await db.getObservabilityValue('otlp-headers'));
      assert.deepEqual([headers.form, headers.endpoint, headers.headers['x-api-key']], ['v2', 'https://otlp.example.com', 'h-' + CANARY]);
      // Again: nothing left to do.
      const again = run(['secrets', 'rekey', '--old-root-file', keyFile(OLD_ROOT)]);
      assert.equal(again.status, 0, again.stderr);
      assert.match(again.stdout, /0 sealed again, 1 already under the current key/);
      assert.match(again.stdout, /telemetry headers: already under the current key root/);
    });

    it('[PSRK2] the rows of this core sealed under a former core.secretsKey are sealed again under the current one, destinations kept', async () => {
      const old = reader({ 'core:secretsKey': OLD_CORE_KEY, 'core:id': coreId, 'services:email:url': 'https://mail-a.example.com/' });
      await coreRowsMod.setCoreEntry(db, coreId, MAIL_KEY, 'k-' + CANARY, BY, { seal: pc.writeSealer('core', coreId, old, (p) => old.get(p)) });
      const before = await pc.getCoreEntry(db, coreId, MAIL_KEY);
      const res = run(['core', 'secrets', 'rekey', '--old-key-file', keyFile(OLD_CORE_KEY)]);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /rows of core .*: 1 sealed again/);
      const after = await pc.getCoreEntry(db, coreId, MAIL_KEY);
      const current = secretsMod.openingKey('core', reader({ 'core:secretsKey': CORE_KEY }));
      const opened = secretsMod.open('core', coreId, MAIL_KEY, after.value, after.updatedAt, current);
      assert.equal(opened.value, 'k-' + CANARY);
      assert.deepEqual(opened.dest, { 'services.email.url': 'https://mail-a.example.com/' }, 'the destination sealed with it is kept');
      assert.equal(after.value.dest != null, before.value.dest != null);
    });

    it('[PSRK3] a dry run writes nothing; a row under a third key is left (exit 2); a key file other users may read is refused', async () => {
      const old = reader({ 'auth:keyRoot': OLD_ROOT, 'core:id': coreId });
      await pc.setEntry(db, SMS_KEY, smsValue('Bearer dry'), BY, { seal: pc.writeSealer('platform', coreId, old) });
      const raw = await db.getPlatformKv(pc.ROW_PREFIX + SMS_KEY);
      const dry = run(['secrets', 'rekey', '--old-root-file', keyFile(OLD_ROOT), '--dry-run']);
      assert.equal(dry.status, 0, dry.stderr);
      assert.match(dry.stdout, /1 would be sealed again/);
      assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + SMS_KEY), raw, 'nothing written');
      const third = run(['secrets', 'rekey', '--old-root-file', keyFile(THIRD_ROOT)]);
      assert.equal(third.status, 2, third.stdout + third.stderr);
      assert.match(third.stdout, /services\.mfa\.methods\.sms\.endpoints: opens under neither key: left as it is/);
      assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + SMS_KEY), raw, 'left');
      const open = run(['secrets', 'rekey', '--old-root-file', keyFile(OLD_ROOT, 0o644)]);
      assert.equal(open.status, 1);
      assert.match(open.stderr, /readable by other users/);
      const noFile = run(['secrets', 'rekey']);
      assert.notEqual(noFile.status, 0, 'the key file is required');
      assert.match(noFile.stderr, /--old-root-file/);
      const misplaced = run(['secrets', 'status', '--dry-run']);
      assert.notEqual(misplaced.status, 0);
      assert.match(misplaced.stderr, /--dry-run goes with/);
    });

    it('[PSRK4] no output holds a key or the canary; the re-key is recorded in the platform trail', async () => {
      const since = Date.now() / 1000 - 1;
      const old = reader({ 'auth:keyRoot': OLD_ROOT, 'core:id': coreId });
      await pc.setEntry(db, SMS_KEY, smsValue('Bearer t-' + CANARY), BY, { seal: pc.writeSealer('platform', coreId, old) });
      const res = run(['secrets', 'rekey', '--old-root-file', keyFile(OLD_ROOT)]);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      for (const out of outputs) {
        for (const secret of [OLD_ROOT, OLD_CORE_KEY, THIRD_ROOT, adminKey, CORE_KEY]) assert.ok(!out.includes(secret), 'a key printed');
        assert.deepEqual(leaks([out], CANARY), [], 'the canary printed');
      }
      const storage = require('storages').auditStorage;
      if (config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
        const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
        const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
        const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.platformConfig.rekey', 'action-admin.cli.coreConfig.rekey'] }]] }] }))
          .filter((e) => e.time >= since).map((e) => e.content);
        assert.ok(records.length >= 1, JSON.stringify(records));
        assert.ok(records.every((r) => JSON.stringify(r).includes('"rekey":true') && !JSON.stringify(r).includes(CANARY)), JSON.stringify(records));
      }
    });
  });

  it('[PSCL4] no output of the tool holds the canary', () => {
    assert.deepEqual(leaks(outputs, CANARY), []);
    assert.ok(outputs.length > 10);
  });
});

/**
 * The forms a canary may take in a text: itself, URL-encoded, and its base64
 * and base64url at each of the three alignments (inside `Bearer <canary>`,
 * `\0user\0<canary>`, a JSON document), cut where the bytes around it change
 * the characters.
 */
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

/** The texts that hold a form of `canary` (each cut to 300 characters). */
function leaks (texts, canary) {
  const forms = needles(canary);
  return texts.filter((t) => forms.some((n) => t.includes(n))).map((t) => t.slice(0, 300));
}

/** Captures every log line of the process at the logger prototype (every level, before any redaction). */
function captureLogs () {
  const seen = [];
  const { getLogger } = require('@pryv/boiler');
  const proto = Object.getPrototypeOf(getLogger('psrw-capture'));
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

/** A plain SMTP server on a free local port that records the AUTH PLAIN credentials it is given. */
function fakeSmtp () {
  const auths = [];
  const froms = [];
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    socket.setEncoding('utf8');
    let buf = '';
    let data = false;
    let plain = false;
    socket.write('220 psrw ESMTP\r\n');
    socket.on('data', (chunk) => {
      buf += chunk;
      for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') { data = false; socket.write('250 queued\r\n'); }
          continue;
        }
        const cmd = line.toUpperCase();
        if (cmd.startsWith('MAIL FROM:')) froms.push(line.slice('MAIL FROM:'.length).trim());
        if (plain) { plain = false; auths.push(Buffer.from(line, 'base64').toString('utf8')); socket.write('235 ok\r\n'); } else if (cmd.startsWith('EHLO')) socket.write('250-psrw\r\n250-AUTH PLAIN\r\n250 OK\r\n');
        else if (cmd.startsWith('AUTH PLAIN')) {
          const given = line.split(' ')[2];
          if (given == null) { plain = true; socket.write('334 \r\n'); } else { auths.push(Buffer.from(given, 'base64').toString('utf8')); socket.write('235 ok\r\n'); }
        } else if (cmd === 'DATA') { data = true; socket.write('354 go\r\n'); } else if (cmd === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ auths, froms, connections: () => connections, port: server.address().port, close: () => new Promise((resolve) => server.close(() => resolve())) }));
  });
}
