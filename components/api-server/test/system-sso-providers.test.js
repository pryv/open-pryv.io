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
 * [PSSO] the third-party sign-in settings of a core in the platform store:
 * the providers one at a time (a client secret kept with its issuer only),
 * the owner and second-factor gates, the boot's check on a row, and the
 * canary on a client secret.
 */

const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');
const { withMemoryConfig, withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const pc = require('business/src/platformConfig/index.ts');
const bootCache = require('business/src/platformConfig/bootCache.ts');

/* global initTests, initCore, coreRequest, assert */

const MIN = 60 * 1000;
const CANARY = 'PSSO-canary-8Kd3-' + 'q'.repeat(16);
const CORE_KEY = 'psso-core-secrets-key-' + 'k'.repeat(32);
const KEY = 'sso.providers';

describe('[PSSO] third-party sign-in providers of a core', function () {
  this.timeout(120000);
  let db, adminKey, coreId, config, keys;
  const roleUsers = [];
  const providersPath = (id = '', core = coreId) => '/system/admin/sso/' + core + '/providers' + (id === '' ? '' : '/' + id);
  const corePath = (key) => '/system/admin/core-config/' + coreId + '/' + key;

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.coreConfig.list')) await require('api-server/src/methods/systemCoreConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.ssoProviders.get')) await require('api-server/src/methods/systemSsoProviders.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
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
  after(reset);

  async function session (role, { mfaAt = Date.now() } = {}) {
    const userId = uniqueName('psso', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000, expiresAt: null });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const put = (id, body, auth = adminKey) => coreRequest.put(providersPath(id)).set('authorization', auth).send(body);
  const del = (id, auth = adminKey) => coreRequest.delete(providersPath(id)).set('authorization', auth);
  const get = () => coreRequest.get(providersPath()).set('authorization', adminKey);
  const google = (extra = {}) => ({ issuer: 'https://accounts.google.example.com', clientId: 'cid-g', clientSecret: 'g-' + CANARY, label: 'Google', ...extra });
  const opened = async () => {
    const row = await pc.getCoreEntry(db, coreId, KEY);
    if (row == null) return null;
    const secrets = require('business/src/platformConfig/secrets.ts');
    const o = secrets.open('core', coreId, KEY, row.value, row.updatedAt, secrets.openingKey('core', config));
    return o.value;
  };

  it('[PSSO2] a provider added, its label changed alone (the secret kept), its issuer changed alone refused, removed; the stored client secret reaches the registry after a start from the boot cache', async () => {
    const cacheFile = nodePath.join(os.tmpdir(), uniqueName('psso-cache', 30) + '.json');
    try {
      await withMemoryConfig({ ...keys, 'platform:configStore:cacheFile': cacheFile, 'sso:stateKey': 'Qm7xT2pL9vR4wZ8nB3kH6yJ1cF5gD0sAe4Ru' }, async () => {
        const added = await put('google', google());
        assert.equal(added.status, 200, JSON.stringify(added.body));
        assert.equal(added.body.stored.length, 1);
        assert.deepEqual(Object.keys(added.body.stored[0]).sort(), ['clientId', 'clientSecret', 'id', 'issuer', 'label']);
        assert.equal(added.body.stored[0].clientSecret.set, true);
        assert.match(added.body.stored[0].clientSecret.fingerprint, /^[0-9a-f]{8}$/);
        const fp = added.body.stored[0].clientSecret.fingerprint;
        assert.equal(added.body.restartPending, true, 'applies at the next start of the workers');
        // The label alone: the stored client secret is kept.
        const relabelled = await put('google', { issuer: google().issuer, clientId: 'cid-g', label: 'Google Workspace' });
        assert.equal(relabelled.status, 200, JSON.stringify(relabelled.body));
        assert.equal(relabelled.body.stored[0].label, 'Google Workspace');
        assert.equal(relabelled.body.stored[0].clientSecret.fingerprint, fp, 'the same client secret');
        assert.equal((await opened()).google.clientSecret, 'g-' + CANARY);
        // Another issuer without its secret: refused, nothing changed.
        const moved = await put('google', { issuer: 'https://other-idp.example.com', clientId: 'cid-g' });
        assert.equal(moved.status, 409, JSON.stringify(moved.body));
        assert.equal(moved.body.error.id, 'sso-provider-secret-bound');
        assert.equal((await opened()).google.issuer, google().issuer);
        // A new provider without a secret: refused too.
        assert.equal((await put('azure', { issuer: 'https://login.example.com', clientId: 'a' })).body.error?.id, 'sso-provider-secret-bound');
        assert.equal((await put('azure', { issuer: 'https://login.example.com', clientId: 'a', clientSecret: 'a-' + CANARY })).status, 200);
        // The rows that turn sign-in on, then the boot cache a restart reads.
        assert.equal((await coreRequest.put(corePath('sso.landingPageURL')).set('authorization', adminKey).send({ value: 'https://app.example.com/sso' })).status, 200);
        const on = await coreRequest.put(corePath('sso.enabled')).set('authorization', adminKey).send({ value: true });
        assert.equal(on.status, 200, JSON.stringify(on.body));
        await pc.loadScope(config, db, coreId);
        assert.equal(bootCache.writeBootCache(config), 'written');
        const cached = fs.readFileSync(cacheFile, 'utf8');
        assert.ok(!cached.includes(CANARY), 'sealed in the cache');
        const judged = bootCache.judgeCache(config, JSON.parse(cached));
        const providers = judged.entries.find((e) => e.family === 'core' && e.key === KEY)?.value;
        assert.ok(providers != null, JSON.stringify(judged.refused));
        assert.equal(judged.entries.find((e) => e.key === 'sso.enabled')?.value, true);
        const registry = require('sso/src/providers.ts').readProviders({ get: (p) => p === 'sso:providers' ? providers : undefined });
        assert.equal(registry.get('google').clientSecret, 'g-' + CANARY, 'what the sign-in routes mount with');
        assert.equal(registry.get('azure').clientSecret, 'a-' + CANARY);
        // Removed one by one; the last removes the row.
        const removed = await del('azure');
        assert.equal(removed.status, 200, JSON.stringify(removed.body));
        assert.deepEqual(removed.body.stored.map((p) => p.id), ['google']);
        assert.equal((await del('azure')).status, 404);
        assert.equal((await del('google')).status, 200);
        assert.equal(await pc.getCoreEntry(db, coreId, KEY), null);
        assert.deepEqual((await get()).body.stored, []);
        assert.ok(!JSON.stringify([added.body, relabelled.body, moved.body, removed.body]).includes(CANARY));
      });
    } finally {
      try { fs.unlinkSync(cacheFile); } catch { /* not written */ }
    }
  });

  it('[PSSO3] owner only with a recent second factor; another core\'s id refused; a row the boot would refuse is refused (embedded DNS, no sso.stateKey); a row this core cannot open is never changed partly', async () => {
    await withMemoryConfig(keys, async () => {
      const operator = await session('operator');
      const refused = await put('google', google(), operator);
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.permission, 'coreConfig:security');
      const stale = await session('owner', { mfaAt: Date.now() - 60 * MIN });
      assert.equal((await put('google', google(), stale)).body.error?.data?.stepUp, true);
      assert.equal((await del('google', stale)).body.error?.data?.stepUp, true);
      const owner = await session('owner');
      assert.equal((await put('google', google(), owner)).status, 200);
      const wrong = await coreRequest.get(providersPath('', 'psso-another-core')).set('authorization', adminKey);
      assert.equal(wrong.status, 409);
      assert.equal(wrong.body.error.id, 'core-config-wrong-core');
      assert.equal((await coreRequest.put(providersPath('x', 'psso-another-core')).set('authorization', adminKey).send(google())).body.error?.id, 'core-config-wrong-core');
      assert.equal((await put('Bad Id', google())).status, 400);
      // Turning sign-in on where the boot would refuse it.
      await withMemoryConfig({ 'sso:stateKey': 'Qm7xT2pL9vR4wZ8nB3kH6yJ1cF5gD0sAe4Ru', 'sso:landingPageURL': 'https://app.example.com/sso', 'dns:active': true }, async () => {
        const dns = await coreRequest.put(corePath('sso.enabled')).set('authorization', adminKey).send({ value: true });
        assert.equal(dns.status, 400, JSON.stringify(dns.body));
        assert.equal(dns.body.error.id, 'platform-config-cross-check');
        assert.match(dns.body.error.message, /single-core/);
      });
      await withMemoryConfig({ 'sso:stateKey': '', 'sso:landingPageURL': 'https://app.example.com/sso' }, async () => {
        const noKey = await coreRequest.put(corePath('sso.enabled')).set('authorization', adminKey).send({ value: true });
        assert.equal(noKey.status, 400, JSON.stringify(noKey.body));
        assert.match(noKey.body.error.message, /sso\.stateKey/);
      });
      // Pinned, switched off.
      await withMemoryConfig({ 'platform:configStore:localOnly': [KEY] }, async () => {
        assert.equal((await put('google', google())).body.error?.id, 'platform-config-pinned');
      });
      await withMemoryConfig({ 'platform:configStore:secrets': false }, async () => {
        assert.equal((await put('google', google())).body.error?.id, 'platform-config-secrets-off');
      });
      // Under another core.secretsKey: the stored row does not open here.
      await withMemoryConfig({ 'core:secretsKey': 'psso-another-key-' + 'z'.repeat(32) }, async () => {
        const raw = await db.getPlatformKv(pc.CORE_ROW_PREFIX + coreId + '/' + KEY);
        const view = await get();
        assert.equal(view.body.stored, null);
        assert.equal(view.body.storedNotOpened.reason, 'secret-key');
        const partial = await put('google', { issuer: google().issuer, clientId: 'x', label: 'L' });
        assert.equal(partial.status, 409, JSON.stringify(partial.body));
        assert.equal(partial.body.error.id, 'platform-config-secret-unreadable');
        assert.equal(partial.body.error.data.reason, 'secret-key');
        assert.equal(await db.getPlatformKv(pc.CORE_ROW_PREFIX + coreId + '/' + KEY), raw, 'left as it is');
      });
    });
  });

  it('[PSSO5] the lockdown (coreConfig read-only, the key read-only) and a stale ifRev refuse a change and write nothing; the answer names the files\' providers the row replaces', async () => {
    await withMemoryConfig(keys, async () => {
      const raw = () => db.getPlatformKv(pc.CORE_ROW_PREFIX + coreId + '/' + KEY);
      await withInjectedConfig({ admin: { lockdown: { capabilities: { coreConfig: 'readonly' } } } }, async () => {
        for (const res of [await put('google', google()), await del('google')]) {
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.error.id, 'admin-lockdown-capability');
        }
        assert.equal((await get()).status, 200, 'reads go on');
      });
      await withInjectedConfig({ admin: { lockdown: { platformConfig: { readonly: [KEY] } } } }, async () => {
        for (const res of [await put('google', google()), await del('google')]) {
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.error.id, 'admin-lockdown-key');
        }
      });
      assert.equal(await raw(), null, 'nothing written under the lockdown');
      const added = await put('google', google());
      assert.equal(added.status, 200, JSON.stringify(added.body));
      assert.equal(added.body.warnings, undefined, 'no provider in the files');
      const stored = await raw();
      const stale = added.body.rev - 1;
      const moved = await put('google', { ...google(), label: 'Stale', ifRev: stale });
      assert.equal(moved.status, 409, JSON.stringify(moved.body));
      assert.equal(moved.body.error.id, 'platform-config-rev-moved');
      const movedDel = await coreRequest.delete(providersPath('google') + '?ifRev=' + stale).set('authorization', adminKey);
      assert.equal(movedDel.status, 409, JSON.stringify(movedDel.body));
      assert.equal(movedDel.body.error.id, 'platform-config-rev-moved');
      assert.equal(await raw(), stored, 'nothing written on a stale revision');
      assert.equal((await put('google', { ...google(), label: 'Current', ifRev: added.body.rev })).status, 200);
      // The files hold providers the row lacks: named (ids only) in the answer, since the row replaces them whole.
      await withInjectedConfig({ sso: { providers: { filesidp: { issuer: 'https://files-idp.example.com', clientId: 'f', clientSecret: 'files-' + CANARY } } } }, async () => {
        const replaced = await put('azure', { issuer: 'https://login.example.com', clientId: 'a', clientSecret: 'a-' + CANARY });
        assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
        assert.equal(replaced.body.warnings.length, 1, JSON.stringify(replaced.body.warnings));
        assert.match(replaced.body.warnings[0], /filesidp \(from the files\) will no longer be offered/);
        assert.ok(!JSON.stringify(replaced.body).includes(CANARY));
        const left = await del('azure');
        assert.match(left.body.warnings?.[0] ?? '', /filesidp/);
        const last = await del('google');
        assert.equal(last.body.warnings, undefined, 'no row left: the files apply again');
      });
    });
  });

  it('[PSSO4] the canary: a client secret is never found in an answer, a refusal, the audit, a log or the cache file', async () => {
    const { seen, restore } = captureLogs();
    const since = Date.now() / 1000 - 1;
    const cacheFile = nodePath.join(os.tmpdir(), uniqueName('psso4-cache', 30) + '.json');
    const answers = [];
    const record = (res) => { answers.push(res.status + ' ' + JSON.stringify(res.body)); return res; };
    try {
      await withMemoryConfig({ ...keys, 'platform:configStore:cacheFile': cacheFile }, async () => {
        const owner = await session('owner');
        record(await put('google', google(), owner));
        record(await put('google', { ...google(), extra: CANARY }, owner));
        record(await put('google', { ...google(), clientSecret: 'x'.repeat(2000) + CANARY }, owner));
        record(await put('google', { issuer: 'https://' + 'i'.repeat(10) + '.example.com', clientId: 'c' }, owner));
        record(await put('azure', { issuer: 'not a url', clientId: 'c', clientSecret: CANARY }, owner));
        record(await coreRequest.put(corePath(KEY)).set('authorization', adminKey).send({ value: { okta: { issuer: 'https://okta.example.com', clientId: 'o', clientSecret: 'o-' + CANARY } } }));
        record(await coreRequest.put(corePath(KEY)).set('authorization', adminKey).send({ value: { okta: { issuer: 'https://okta.example.com', clientId: 'o', clientSecret: 'o-' + CANARY, other: CANARY } } }));
        record(await put('google', google(), owner));
        for (const p of [providersPath(), corePath(KEY), '/system/admin/core-config/' + coreId, '/system/admin/core-config/' + coreId + '/history', '/system/admin/config/effective']) {
          record(await coreRequest.get(p).set('authorization', adminKey));
        }
        record(await del('google', owner));
        await pc.loadScope(config, db, coreId);
        assert.equal(bootCache.writeBootCache(config), 'written');
        answers.push('cache ' + fs.readFileSync(cacheFile, 'utf8'));
        for (const { key, value } of await db.listPlatformKvEntries('core-config')) answers.push('row ' + key + '=' + value);
        const storage = require('storages').auditStorage;
        if (config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
          const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
          const deadline = Date.now() + 5000;
          let events = [];
          while (Date.now() < deadline) {
            const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
            events = (await trail.getEvents({ query: [] })).filter((e) => e.time >= since);
            if (events.some((e) => e.content?.record?.id === 'google' && e.content?.record?.secret === true)) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const acts = events.map((e) => e.content?.record).filter((r) => r?.key === KEY && r?.id != null);
          assert.ok(acts.length >= 2, 'the provider acts are recorded: ' + acts.length);
          assert.ok(acts.every((r) => typeof r.issuerChanged === 'boolean' && typeof r.secretChanged === 'boolean'), JSON.stringify(acts));
          answers.push('trail ' + JSON.stringify(events));
        }
      });
      assert.deepEqual(leaks([...answers, ...seen], CANARY), [], 'the canary leaked');
      assert.ok(answers.length > 10);
    } finally {
      restore();
      try { fs.unlinkSync(cacheFile); } catch { /* not written */ }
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

function captureLogs () {
  const seen = [];
  const { getLogger } = require('@pryv/boiler');
  const proto = Object.getPrototypeOf(getLogger('psso-capture'));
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
