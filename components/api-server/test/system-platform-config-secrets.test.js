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
      // The files moved under the row (an edit of this core's files).
      await withMemoryConfig({ 'services:email:smtp:host': 'smtp-c.example.com' }, async () => {
        await coreRequest.delete(corePath(HOST_KEY) + '?clearSecrets=false&force=false').set('authorization', adminKey);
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
        assert.deepEqual(config.get('services:email:smtp:auth'), { user: 'u', pass: CANARY }, 'applied');
        // Every read of the administration routes.
        for (const p of [platformPath(), platformPath(SMS_KEY), platformPath('history'), corePath(), corePath(AUTH_KEY), corePath(MAIL_KEY), corePath(SMS_KEY),
          corePath('history'), '/system/admin/config/effective']) {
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
        const hits = [...answers, ...seen].filter((text) => text.includes(CANARY) || text.includes(Buffer.from(CANARY).toString('base64').slice(0, 20)));
        assert.deepEqual(hits.map((h) => h.slice(0, 300)), [], 'the canary leaked');
        assert.ok(answers.length > 20);
      });
    } finally {
      for (const level of Object.keys(originals)) proto[level] = originals[level];
      try { fs.unlinkSync(cacheFile); } catch { /* not written */ }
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
          assert.equal(await mailing.readyInProcessMail(config.get('services:email')), true);
          await mailing.sendInProcess(() => mail.send({ type: 'welcome-email', lang: 'en', recipient: { email: 'psrw@example.com' }, substitutions: {} }));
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
    assert.match(seeded.stdout, /written {2}services\.email\.key \(row of this core\)/);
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

  it('[PSCL4] no output of the tool holds the canary', () => {
    const hits = outputs.filter((o) => o.includes(CANARY));
    assert.deepEqual(hits.map((h) => h.slice(0, 300)), []);
    assert.ok(outputs.length > 10);
  });
});

/** A plain SMTP server on a free local port that records the AUTH PLAIN credentials it is given. */
function fakeSmtp () {
  const auths = [];
  const server = net.createServer((socket) => {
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
    server.listen(0, '127.0.0.1', () => resolve({ auths, port: server.address().port, close: () => new Promise((resolve) => server.close(() => resolve())) }));
  });
}
