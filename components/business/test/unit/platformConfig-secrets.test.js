/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PSEC] secrets in the platform store: the sealed object (envelope, key
 * check, fingerprint, destination), the two keys (the key root for the
 * platform rows, `core.secretsKey` for the rows of a core), what a load
 * applies (opened values in memory only), the destination binding, the
 * per-core switch, the seed and the import of sealed values.
 * [PSBK] the boot cache holds a secret sealed, opened with this core's key.
 * [PSMG] rows of secret keys seen by a release without them, and a row
 * sealed under another root.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config } = require('@pryv/boiler/src/config.ts');
const pc = require('business/src/platformConfig/index.ts');
const coreRows = require('business/src/platformConfig/coreRows.ts');
const secrets = require('business/src/platformConfig/secrets.ts');
const bootCache = require('business/src/platformConfig/bootCache.ts');

const noop = () => {};
const logging = { getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }), initLoggerWithConfig: noop };
const BY = Object.freeze({ kind: 'cli', coreId: 'psec-core' });
const CORE_ID = 'psec-core';
const ROOT = 'psec-key-root-' + 'r'.repeat(40);
const CORE_KEY = 'psec-core-secrets-key-' + 'k'.repeat(40);
const ADMIN_KEY = 'psec-admin-key-' + 'a'.repeat(40);
// A distinctive value: searched for in every byte the store and the cache hold.
const CANARY = 'PSEC-canary-Zq81xw-' + 'v'.repeat(12);

function memoryKv () {
  const rows = new Map();
  const likeRe = (prefix) => new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '.').replace(/%/g, '.*'));
  return {
    rows,
    async getPlatformKv (k) { return rows.has(k) ? rows.get(k) : null; },
    async setPlatformKv (k, v) { rows.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { if (rows.has(k)) return false; rows.set(k, v); return true; },
    async replacePlatformKvIfValue (k, old, v) {
      if (rows.get(k) !== old) return false;
      if (v == null) rows.delete(k); else rows.set(k, v);
      return true;
    },
    async listPlatformKvEntries (prefix) { const re = likeRe(prefix); return [...rows].filter(([k]) => re.test(k)).map(([key, value]) => ({ key, value })); },
    dump () { return [...rows].map(([k, v]) => k + '=' + v).join('\n'); }
  };
}

const SECRET = Object.freeze({ sensitive: true, stepUp: true, ownerOnly: true });
const PLATFORM = Object.freeze({
  'psec.token': { schema: { type: 'string', minLength: 1, maxLength: 200 }, appliesAt: 'live', capability: 'config', ...SECRET, secret: true, perCore: true },
  'psec.plain': { schema: { type: 'string', maxLength: 200 }, appliesAt: 'live', sensitive: false, capability: 'config' }
});
const CORE = Object.freeze({
  'psec.host': { schema: { type: 'string', minLength: 1, maxLength: 100 }, appliesAt: 'live', sensitive: false, stepUp: true, ownerOnly: true, capability: 'coreConfig' },
  'psec.cred': {
    schema: { type: 'object', additionalProperties: false, required: ['user', 'pass'], properties: { user: { type: 'string', maxLength: 100 }, pass: { type: 'string', maxLength: 200 } } },
    appliesAt: 'live',
    capability: 'coreConfig',
    ...SECRET,
    replaces: true,
    secret: { boundTo: ['psec.host'] }
  }
});

describe('[PSEC] secrets in the platform store', function () {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psec-'));
    fs.writeFileSync(path.join(dir, 'default-config.yml'), 'http:\n  port: 3000\n');
    pc.setSchemaForTests({ ...PLATFORM });
    pc.setCoreSchemaForTests({ ...CORE });
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    pc.setSchemaForTests(null);
    pc.setCoreSchemaForTests(null);
    pc.setLoadedStateForTests(null);
    bootCache.resetBootCacheStateForTests();
  });

  /** A boiler configuration whose operator's layer holds `local` over the keys of this core. */
  function boilerConfig (local = {}, { root = ROOT, coreKey = CORE_KEY } = {}) {
    const base = { core: { id: CORE_ID }, auth: { adminAccessKey: ADMIN_KEY } };
    if (root != null) base.auth.keyRoot = root;
    if (coreKey != null) base.core.secretsKey = coreKey;
    const merged = structuredClone(base);
    for (const [k, v] of Object.entries(local)) merged[k] = { ...(merged[k] ?? {}), ...v };
    fs.writeFileSync(path.join(dir, 'override-config.yml'), JSON.stringify(merged));
    return new Config().initSync({ baseConfigDir: dir }, logging);
  }

  const material = (family, config) => secrets.openingKey(family, config);

  it('[PSEC1] seal and open, both families; the padding hides the length of a value', () => {
    const config = boilerConfig();
    for (const family of ['platform', 'core']) {
      const k = material(family, config);
      const sealed = secrets.seal(family, CORE_ID, 'psec.token', CANARY, 1234, k);
      assert.equal(secrets.isSealed(sealed), true);
      assert.ok(!JSON.stringify(sealed).includes(CANARY), 'no clear value in the sealed object');
      assert.deepEqual(secrets.open(family, CORE_ID, 'psec.token', sealed, 1234, k), { value: CANARY, dest: undefined, hasDest: false });
      assert.equal(sealed.fp, secrets.fingerprintWith(k, 'psec.token', CANARY));
      const short = secrets.seal(family, CORE_ID, 'psec.token', 'abc', 1, k);
      const long = secrets.seal(family, CORE_ID, 'psec.token', 'x'.repeat(200), 1, k);
      assert.equal(short.enc.length, long.enc.length, 'equal envelope lengths for 3 and 200 bytes');
    }
    assert.notEqual(material('platform', config).check, material('core', config).check, 'two keys');
  });

  it('[PSEC3] a moved or tampered envelope does not open; a wrong key is told apart (by the key check)', () => {
    const config = boilerConfig();
    const k = material('core', config);
    const sealed = secrets.seal('core', CORE_ID, 'psec.cred', { user: 'u', pass: CANARY }, 50, k, { 'psec.host': 'a' });
    const refusal = (o) => 'refused' in o ? o.refused : 'opened';
    assert.equal(refusal(secrets.open('core', CORE_ID, 'psec.cred', sealed, 50, k)), 'opened');
    assert.equal(refusal(secrets.open('core', CORE_ID, 'psec.other', sealed, 50, k)), 'secret-damaged', 'another key');
    assert.equal(refusal(secrets.open('core', 'psec-other-core', 'psec.cred', sealed, 50, k)), 'secret-damaged', 'another core');
    assert.equal(refusal(secrets.open('platform', CORE_ID, 'psec.cred', sealed, 50, { ...k })), 'secret-damaged', 'the other family');
    assert.equal(refusal(secrets.open('core', CORE_ID, 'psec.cred', sealed, 51, k)), 'secret-damaged', 'another time of the row');
    assert.equal(refusal(secrets.open('core', CORE_ID, 'psec.cred', { ...sealed, at: 51 }, 51, k)), 'secret-damaged', 'a time swapped with the row');
    const other = material('core', boilerConfig({}, { coreKey: 'psec-another-key-' + 'z'.repeat(40) }));
    assert.equal(refusal(secrets.open('core', CORE_ID, 'psec.cred', sealed, 50, other)), 'secret-key', 'another key: by the key check');
    assert.equal(refusal(secrets.open('core', CORE_ID, 'psec.cred', sealed, 50, null)), 'secret-key', 'no key');
    const bytes = Buffer.from(sealed.enc, 'base64');
    bytes[bytes.length - 1] ^= 1;
    assert.equal(refusal(secrets.open('core', CORE_ID, 'psec.cred', { ...sealed, enc: bytes.toString('base64') }, 50, k)), 'secret-damaged', 'a flipped byte');
    assert.equal(refusal(secrets.open('core', CORE_ID, 'psec.cred', { ...sealed, fp: '00000000' }, 50, k)), 'secret-damaged', 'a fingerprint swapped');
    for (const o of [secrets.open('core', CORE_ID, 'psec.other', sealed, 50, k), secrets.open('core', CORE_ID, 'psec.cred', sealed, 50, other)]) {
      assert.ok(!o.detail.includes(CANARY));
    }
    assert.equal(secrets.isSealed({ ...sealed, extra: 1 }), false, 'nothing else in a sealed object');
    assert.equal(secrets.isSealed({ ...sealed, enc: 'not base64!' }), false);
  });

  it('[PSEC4] the sealing keys: a platform secret needs auth.keyRoot (not the admin key), a secret of a core its core.secretsKey of 32 characters at least', () => {
    assert.ok('material' in secrets.sealingKey('platform', boilerConfig()));
    const legacy = boilerConfig({}, { root: null });
    assert.equal(secrets.sealingKey('platform', legacy).problem.id, 'platform-config-key-root-unset');
    assert.ok(secrets.openingKey('platform', legacy) != null, 'the legacy root still opens');
    assert.equal(secrets.sealingKey('core', boilerConfig({}, { coreKey: null })).problem.id, 'core-secrets-key-missing');
    assert.equal(secrets.sealingKey('core', boilerConfig({}, { coreKey: 'short-key' })).problem.id, 'core-secrets-key-missing');
    assert.match(secrets.CORE_SECRETS_KEY_MISSING_MESSAGE, /core\.secretsKey/);
    // The boot check of the key.
    assert.deepEqual(secrets.describeCoreSecretsKey(boilerConfig()).problems, []);
    assert.deepEqual(secrets.describeCoreSecretsKey(boilerConfig({}, { coreKey: null })).problems, []);
    assert.equal(secrets.describeCoreSecretsKey(boilerConfig({}, { coreKey: 'short' })).problems.length, 1);
    assert.equal(secrets.describeCoreSecretsKey(boilerConfig({}, { coreKey: ROOT })).problems.length, 1, 'equal to the key root');
    assert.equal(secrets.describeCoreSecretsKey(boilerConfig({}, { coreKey: 'REPLACE ME please, a long placeholder' })).problems.length, 1);
    for (const p of secrets.describeCoreSecretsKey(boilerConfig({}, { coreKey: ROOT })).problems) assert.ok(!p.includes(ROOT));
  });

  it('[PSEC5] a write seals; a load opens in memory only; history and audit see a fingerprint; the same value is not written twice', async () => {
    const db = memoryKv();
    const config = boilerConfig();
    await assert.rejects(pc.setEntry(db, 'psec.token', CANARY, BY), (err) => err instanceof pc.SecretKeyError, 'a secret write without a sealer');
    const opts = { seal: pc.writeSealer('platform', CORE_ID, config) };
    const written = await pc.setEntry(db, 'psec.token', CANARY, BY, opts);
    assert.equal(pc.isSealed(written.after.value), true);
    assert.ok(!db.dump().includes(CANARY), 'no clear value in the store');
    const again = await pc.setEntry(db, 'psec.token', CANARY, BY, opts);
    assert.equal(again.revBumped, false, 'the same value: no write');
    await pc.loadScope(config, db, CORE_ID);
    assert.equal(config.get('psec:token'), CANARY, 'what the readers get');
    const applied = pc.appliedRows();
    assert.equal(applied.platform[0].value, CANARY);
    assert.equal(pc.isSealed(applied.platform[0].stored), true);
    assert.ok(!pc.serialize(applied.platform[0]).includes('stored'), 'the sealed copy is not serialized as a row');
    const history = await pc.listHistory(db);
    assert.deepEqual(history[0].changes[0].after, { set: true, fingerprint: written.after.value.fp });
    assert.ok(!JSON.stringify(history).includes(CANARY));
    assert.match(pc.revertProblem(history[0].changes[0], null), /sensitive/);
  });

  it('[PSEC6] a clear value in a secret row is never applied; a sealed object in a row of another key is refused by its schema', async () => {
    const db = memoryKv();
    const config = boilerConfig({ psec: { token: 'files', plain: 'files' } });
    await db.setPlatformKv(pc.ROW_PREFIX + 'psec.token', JSON.stringify({ value: CANARY, updatedAt: 1, updatedBy: BY }));
    const sealed = secrets.seal('platform', CORE_ID, 'psec.plain', 'x', 1, material('platform', config));
    await db.setPlatformKv(pc.ROW_PREFIX + 'psec.plain', JSON.stringify({ value: sealed, updatedAt: 1, updatedBy: BY }));
    await pc.loadScope(config, db, CORE_ID);
    assert.equal(config.get('psec:token'), 'files');
    assert.equal(config.get('psec:plain'), 'files');
    assert.equal(pc.rowLoadable('psec.token', CANARY), false);
    assert.equal(pc.rowLoadable('psec.plain', sealed), false);
  });

  it('[PSEC7] a credential bound to a destination applies only where this core\'s destination is the one sealed with it', async () => {
    const db = memoryKv();
    const config = boilerConfig({ psec: { host: 'smtp-a' } });
    const sealer = { seal: pc.writeSealer('core', CORE_ID, config, (p) => config.getLocal(p)) };
    await coreRows.setCoreEntry(db, CORE_ID, 'psec.cred', { user: 'u', pass: CANARY }, BY, sealer);
    await pc.loadScope(config, db, CORE_ID);
    assert.deepEqual(config.get('psec:cred'), { user: 'u', pass: CANARY });
    // The destination moved (a row of the host): the credential is not sent there.
    await coreRows.setCoreEntry(db, CORE_ID, 'psec.host', 'smtp-b', BY);
    await pc.loadScope(config, db, CORE_ID);
    assert.equal(config.get('psec:host'), 'smtp-b');
    assert.equal(config.get('psec:cred'), undefined, 'no stored credential sent to another host');
    const why = (await pc.notAppliedCoreRows(config, db, CORE_ID)).get('psec.cred');
    assert.equal(why.reason, 'secret-destination');
    assert.ok(!why.detail.includes(CANARY) && !why.detail.includes('smtp-a'));
    // Back to the host it was entered for.
    await coreRows.setCoreEntry(db, CORE_ID, 'psec.host', 'smtp-a', BY);
    await pc.loadScope(config, db, CORE_ID);
    assert.deepEqual(config.get('psec:cred'), { user: 'u', pass: CANARY });
    assert.ok(!db.dump().includes(CANARY));
  });

  it('[PSEC9] platform.configStore.secrets: false: no secret row applied on this core', async () => {
    const db = memoryKv();
    const writer = boilerConfig();
    await pc.setEntry(db, 'psec.token', CANARY, BY, { seal: pc.writeSealer('platform', CORE_ID, writer) });
    const config = boilerConfig({ platform: { configStore: { secrets: false } }, psec: { token: 'files' } });
    assert.equal(pc.configStoreSettings(config).secrets, false);
    await pc.loadScope(config, db, CORE_ID);
    assert.equal(config.get('psec:token'), 'files');
    assert.equal((await pc.notAppliedRows(config, db)).get('psec.token').reason, 'secrets-off');
    const bad = boilerConfig({ platform: { configStore: { secrets: 'maybe' } } });
    assert.equal(pc.configStoreSettings(bad).secrets, false, 'fails closed');
    assert.equal(require('business/src/platformConfig/localSwitch.ts').describeConfigStore(bad).problems.length, 1);
  });

  it('[PSECA] a row of this core sealed under another core.secretsKey (a restored store, a lost key) is reported, never applied, never fatal', async () => {
    const db = memoryKv();
    const before = boilerConfig({ psec: { host: 'h' } }, { coreKey: 'psec-former-key-' + 'f'.repeat(40) });
    await coreRows.setCoreEntry(db, CORE_ID, 'psec.cred', { user: 'u', pass: CANARY }, BY, { seal: pc.writeSealer('core', CORE_ID, before, (p) => before.getLocal(p)) });
    const config = boilerConfig({ psec: { host: 'h' } });
    await pc.loadScope(config, db, CORE_ID);
    assert.equal(config.get('psec:cred'), undefined);
    assert.equal((await pc.notAppliedCoreRows(config, db, CORE_ID)).get('psec.cred').reason, 'secret-key');
  });

  it('[PSECB] the seed: a secret is skipped without a sealer (the API), sealed with one (the shell)', async () => {
    const db = memoryKv();
    const config = boilerConfig({ psec: { token: CANARY, host: 'h' } });
    const skipped = await pc.seed(config, db, BY, ['psec.token']);
    assert.deepEqual(skipped.skipped, [{ key: 'psec.token', reason: pc.SECRET_SEED_SKIP }]);
    const sealed = await pc.seed(config, db, BY, ['psec.token'], { seal: pc.writeSealer('platform', CORE_ID, config) });
    assert.deepEqual(sealed.written, ['psec.token']);
    assert.ok(!db.dump().includes(CANARY));
    const own = await coreRows.seedCore(boilerConfig({ psec: { cred: { user: 'u', pass: CANARY }, host: 'h' } }), db, CORE_ID, BY, ['psec.cred']);
    assert.equal(own.skipped[0].reason, pc.SECRET_SEED_SKIP);
  });

  it('[PSECC] an import writes a sealed value as it is (at its own time) and refuses a clear one this way', async () => {
    const source = memoryKv();
    const config = boilerConfig();
    const written = await pc.setEntry(source, 'psec.token', CANARY, BY, { seal: pc.writeSealer('platform', CORE_ID, config) });
    const target = memoryKv();
    const imported = await pc.setEntry(target, 'psec.token', written.after.value, BY, { asSealed: true });
    assert.equal(imported.after.updatedAt, written.after.value.at);
    await pc.loadScope(config, target, CORE_ID);
    assert.equal(config.get('psec:token'), CANARY);
    await assert.rejects(pc.setEntry(target, 'psec.token', CANARY, BY, { asSealed: true }), (err) => err instanceof pc.InvalidValueError);
    await assert.rejects(pc.setEntry(target, 'psec.plain', written.after.value, BY, { asSealed: true }), (err) => err instanceof pc.InvalidValueError);
  });

  it('[PSECD] the local values a row hides: a secret by its fingerprint only', async () => {
    const db = memoryKv();
    const config = boilerConfig({ psec: { token: 'the files\' ' + CANARY } });
    await pc.setEntry(db, 'psec.token', CANARY, BY, { seal: pc.writeSealer('platform', CORE_ID, config) });
    const out = await pc.localOverrides(config, db);
    assert.equal(out.length, 1);
    assert.deepEqual(Object.keys(out[0].local).sort(), ['fingerprint', 'set']);
    assert.ok(!JSON.stringify(out).includes(CANARY));
    const same = boilerConfig({ psec: { token: CANARY } });
    assert.deepEqual(await pc.localOverrides(same, db), [], 'equal by fingerprint');
  });

  it('[PSECE] the SMS method of a process is built again when its settings change (a changed endpoint applies at the next use)', () => {
    const mfa = require('business/src/mfa/index.ts');
    const cfg = (header) => mfa.normalizeMfaConfig({
      active: true,
      methods: { sms: { active: true, mode: 'single', endpoints: { single: { url: 'https://sms.example.com/send', method: 'POST', body: '', headers: { authorization: header } } } } }
    });
    const a = mfa.getMFAMethod('sms', cfg('Bearer a'));
    assert.equal(mfa.getMFAMethod('sms', cfg('Bearer a')), a, 'the same settings: the same instance');
    const b = mfa.getMFAMethod('sms', cfg('Bearer b'));
    assert.notEqual(b, a);
    assert.equal(b.service.headers.authorization, 'Bearer b');
  });

  describe('[PSBK] the boot cache', function () {
    afterEach(() => { pc.setLoadedStateForTests(null); bootCache.resetBootCacheStateForTests(); });

    it('[PSBK1] holds a secret sealed as the store holds it, opened with this core\'s key at a start', async () => {
      const file = path.join(dir, 'psbk1-cache.json');
      const db = memoryKv();
      const config = boilerConfig({ psec: { host: 'h' }, platform: { configStore: { cacheFile: file } } });
      await pc.setEntry(db, 'psec.token', CANARY, BY, { seal: pc.writeSealer('platform', CORE_ID, config) });
      await coreRows.setCoreEntry(db, CORE_ID, 'psec.cred', { user: 'u', pass: CANARY }, BY, { seal: pc.writeSealer('core', CORE_ID, config, (p) => config.getLocal(p)) });
      await pc.loadScope(config, db, CORE_ID);
      assert.equal(bootCache.writeBootCache(config), 'written');
      const bytes = fs.readFileSync(file, 'utf8');
      assert.ok(!bytes.includes(CANARY), 'no clear value in the file');
      const content = JSON.parse(bytes);
      assert.equal(pc.isSealed(content.platform['psec.token']), true);
      assert.equal(pc.isSealed(content.core['psec.cred']), true);
      // A start while the store does not answer.
      pc.setLoadedStateForTests(null);
      const fresh = boilerConfig({ psec: { host: 'h' }, platform: { configStore: { cacheFile: file } } });
      const state = bootCache.loadBootCache(fresh, { path: file });
      assert.equal(state.usedAtBoot, true);
      assert.deepEqual(state.dropped, []);
      assert.equal(fresh.get('psec:token'), CANARY);
      assert.deepEqual(fresh.get('psec:cred'), { user: 'u', pass: CANARY });
      const shown = bootCache.describeCacheFile(fresh);
      assert.ok(!JSON.stringify(shown).includes(CANARY));
      assert.equal(shown.entries.find((e) => e.key === 'psec.token').secret.fingerprint, content.platform['psec.token'].fp);
    });

    it('[PSBK2] another core.secretsKey opens none of this core\'s secrets; the switch off caches none', async () => {
      const file = path.join(dir, 'psbk2-cache.json');
      const db = memoryKv();
      const config = boilerConfig({ psec: { host: 'h' }, platform: { configStore: { cacheFile: file } } });
      await coreRows.setCoreEntry(db, CORE_ID, 'psec.cred', { user: 'u', pass: CANARY }, BY, { seal: pc.writeSealer('core', CORE_ID, config, (p) => config.getLocal(p)) });
      await pc.loadScope(config, db, CORE_ID);
      bootCache.writeBootCache(config);
      const content = JSON.parse(fs.readFileSync(file, 'utf8'));
      const other = boilerConfig({ psec: { host: 'h' } }, { coreKey: 'psbk-other-' + 'o'.repeat(40) });
      const judged = bootCache.judgeCache(other, content);
      assert.deepEqual(judged.entries, []);
      assert.equal(judged.refused[0].id, 'core:psec.cred');
      const off = boilerConfig({ psec: { host: 'h' }, platform: { configStore: { secrets: false } } });
      assert.deepEqual(bootCache.judgeCache(off, content).entries, []);
      // Another destination since: refused too.
      const moved = boilerConfig({ psec: { host: 'elsewhere' } });
      assert.deepEqual(bootCache.judgeCache(moved, content).entries, []);
    });
  });

  describe('[PSMG] mixed releases', function () {
    it('[PSMG1] a release without the secret keys skips their rows and keeps its files', async () => {
      const db = memoryKv();
      const config = boilerConfig({ psec: { token: 'files' } });
      await pc.setEntry(db, 'psec.token', CANARY, BY, { seal: pc.writeSealer('platform', CORE_ID, config) });
      pc.setSchemaForTests({ 'psec.plain': PLATFORM['psec.plain'] });
      try {
        await pc.loadScope(config, db, CORE_ID);
        assert.equal(config.get('psec:token'), 'files');
      } finally {
        pc.setSchemaForTests({ ...PLATFORM });
      }
    });

    it('[PSMG2] a platform row sealed under another key root is reported (secret-key) and the load goes on', async () => {
      const db = memoryKv();
      const other = boilerConfig({}, { root: 'psmg-another-root-' + 'q'.repeat(40) });
      await pc.setEntry(db, 'psec.token', CANARY, BY, { seal: pc.writeSealer('platform', CORE_ID, other) });
      await pc.setEntry(db, 'psec.plain', 'stored', BY);
      const config = boilerConfig({ psec: { token: 'files' } });
      await pc.loadScope(config, db, CORE_ID);
      assert.equal(config.get('psec:token'), 'files');
      assert.equal(config.get('psec:plain'), 'stored', 'the other rows apply');
      assert.equal((await pc.notAppliedRows(config, db)).get('psec.token').reason, 'secret-key');
    });
  });
});

describe('[PSEC] the secret keys of this release', function () {
  it('[PSECF] the files report: a secret line is one key, compared with its sealed row by fingerprint, never by value', () => {
    const { filesReport } = require('business/src/platformConfig/filesReport.ts');
    const cfg = {
      get: (p) => ({ 'core:id': CORE_ID, 'core:secretsKey': CORE_KEY, 'auth:keyRoot': ROOT }[p]),
      getLocal: (p) => ({ 'core:id': CORE_ID, 'core:secretsKey': CORE_KEY, 'auth:keyRoot': ROOT }[p])
    };
    const value = { user: 'u', pass: CANARY };
    const sealed = secrets.seal('core', CORE_ID, 'services.email.smtp.auth', value, 7, secrets.openingKey('core', cfg), { 'services.email.smtp.host': 'h', 'services.email.smtp.port': 587 });
    const scopes = [
      { name: 'override-file', tree: { services: { email: { smtp: { auth: value } } } } },
      { name: 'default-file', tree: { services: { email: { smtp: { auth: { user: '', pass: '' } } } } } }
    ];
    const row = { key: 'services.email.smtp.auth', value: sealed, updatedAt: 7, updatedBy: BY };
    const lines = filesReport({ scopes, rows: new Map(), config: cfg, coreRows: new Map([['services.email.smtp.auth', row]]), coreNotApplied: new Map(), notApplied: new Map() });
    const line = lines.find((l) => l.key === 'services.email.smtp.auth');
    assert.equal(line.status, 'removable', JSON.stringify(lines));
    assert.match(line.reason, /fingerprint/);
    assert.ok(!JSON.stringify(lines).includes(CANARY));
    const other = filesReport({ scopes: [{ ...scopes[0], tree: { services: { email: { smtp: { auth: { user: 'u', pass: 'other' } } } } } }, scopes[1]], rows: new Map(), config: cfg, coreRows: new Map([['services.email.smtp.auth', row]]), coreNotApplied: new Map(), notApplied: new Map() });
    assert.equal(other.find((l) => l.key === 'services.email.smtp.auth').status, 'movable');
  });

  const { SCHEMA, CORE_SCHEMA, secretOf } = require('business/src/platformConfig/schema.ts');

  it('[PSEC2] a secret key is sensitive, owner-only and step-up', () => {
    const keys = [];
    for (const [family, schema] of [['platform', SCHEMA], ['core', CORE_SCHEMA]]) {
      for (const [key, def] of Object.entries(schema)) {
        if (secretOf(def) == null) continue;
        keys.push(family + ':' + key);
        assert.deepEqual({ sensitive: def.sensitive, ownerOnly: def.ownerOnly, stepUp: def.stepUp }, { sensitive: true, ownerOnly: true, stepUp: true }, key);
        assert.equal(def.early, undefined, key + ' is not read before the store answers');
      }
    }
    assert.deepEqual(keys.sort(), ['core:services.email.key', 'core:services.email.smtp.auth', 'platform:services.mfa.methods.sms.endpoints']);
  });

  it('[PSEC8] the destination keys of a secret are keys of its family, owner-only and step-up', () => {
    const destinations = [];
    for (const schema of [SCHEMA, CORE_SCHEMA]) {
      for (const [key, def] of Object.entries(schema)) {
        for (const dest of secretOf(def)?.boundTo ?? []) {
          destinations.push(dest);
          assert.ok(Object.prototype.hasOwnProperty.call(schema, dest), key + ': ' + dest + ' is a key of its family');
          assert.equal(schema[dest].ownerOnly, true, dest);
          assert.equal(schema[dest].stepUp, true, dest);
        }
      }
    }
    assert.deepEqual([...new Set(destinations)].sort(), ['services.email.smtp.host', 'services.email.smtp.port', 'services.email.url']);
    assert.deepEqual({ ownerOnly: CORE_SCHEMA['services.email.smtp.secure'].ownerOnly, stepUp: CORE_SCHEMA['services.email.smtp.secure'].stepUp }, { ownerOnly: true, stepUp: true });
  });
});
