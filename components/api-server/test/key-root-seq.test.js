/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, injectTestConfigSnapshot */

/**
 * The key root `auth.keyRoot` on a running core, on this engine: the admin
 * key rotated with the root set to its former value changes no stored key,
 * and the start refuses a root that is not the platform's.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { getConfigSync } = require('@pryv/boiler');
const { childTestEnv } = require('test-helpers');
const { resolveTokenProtection } = require('business/src/accesses/tokenProtection.ts');
const { ledgerKey, writeErasureRecord, readErasureRecord, usernameHash, LEDGER_PREFIX, userIdHash } = require('business/src/erasureLedger/index.ts');
const { transferIdentityKey, transferLinkKey } = require('api-server/src/methods/helpers/autoDeletionPolicy.ts');
const { deriveLinkToken, linkTokenMatches, newSalt } = require('business/src/autoDeletion/transfer.ts');
const { encryptJson, decryptJson } = require('business/src/acme/AtRestEncryption.ts');
const { KEY_ROOT_CHECK_ROW, parseCheckRow } = require('business/src/keys/keyRootGuard.ts');
const { keyRootCheck } = require('business/src/keys/keyRoot.ts');
const { tokensAtRestAtBoot } = require('storages/interfaces/_shared/tokenProtection.ts');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const NEW_ADMIN = 'a-rotated-admin-key-' + 'k3yR00t'.repeat(4);

describe('[KRAC] the key root on a running core', function () {
  this.timeout(60000);

  let fixtures, platformDB, formerAdminKey;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    platformDB = require('storages').platformDB;
    formerAdminKey = getConfigSync().get('auth:adminAccessKey');
    assert.equal(getConfigSync().get('auth:keyRoot'), formerAdminKey, 'the test configuration sets the key root to its admin key');
  });

  /** The start's check, on this core's platform store and live configuration. */
  async function start () {
    const out = { log: [], warn: [] };
    const tokensAtRest = { probeTokensAtRest: async () => ({ columnsReady: true, clearRows: false }), protectTokensAtRest: async () => ({}) };
    await tokensAtRestAtBoot({ tokensAtRest, autoRun: false, log: (m) => out.log.push(m), warn: (m) => out.warn.push(m) });
    return out;
  }

  async function refused (promise) {
    try { await promise; } catch (err) { return err; }
    assert.fail('the start should have been refused');
  }

  it('[KRAC1] admin key rotated with auth.keyRoot = its former value: tokens, sessions, ledger rows, transfer identity and links, all as before; only the new key opens /system', async () => {
    const username = cuid();
    const user = await fixtures.user(username);
    const personalToken = cuid();
    await user.access({ type: 'personal', token: personalToken });
    await user.session(personalToken);
    const userId = user.attrs.id;
    const kidBefore = resolveTokenProtection(getConfigSync()).kid;
    // A ledger row, a transfer identity envelope and a claim link, under the admin key alone.
    const erasedId = 'krac1-' + cuid();
    await writeErasureRecord(platformDB, ledgerKey(getConfigSync()), {
      userId: erasedId, username: 'Krac1-' + erasedId, startedAt: 1, deletedAt: 2, trigger: 'holder', coreId: null, stepsCompleted: [], auditMode: 'erase', attempts: 1, serverVersion: null
    });
    const identity = encryptJson({ name: 'Bea' }, transferIdentityKey(getConfigSync()), 'krac1');
    const salt = newSalt();
    const claimLink = deriveLinkToken(transferLinkKey(getConfigSync()), 'claim', userId, salt);

    const restore = injectTestConfigSnapshot({ auth: { keyRoot: formerAdminKey, adminAccessKey: NEW_ADMIN } });
    try {
      const config = getConfigSync();
      assert.equal(config.get('auth:adminAccessKey'), NEW_ADMIN);
      await start(); // the key-root check passes
      assert.equal(resolveTokenProtection(config).kid, kidBefore, 'no stored token is under another key: no foreign-key refusal');
      const res = await coreRequest.get('/' + username + '/accesses').set('Authorization', personalToken);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const row = await readErasureRecord(platformDB, ledgerKey(config), erasedId);
      assert.ok(row != null, 'the ledger row is found by user id');
      assert.equal(row.usernameHash, usernameHash(ledgerKey(config), 'krac1-' + erasedId), 'and by username');
      assert.deepEqual(decryptJson(identity, transferIdentityKey(config), 'krac1'), { name: 'Bea' });
      assert.ok(linkTokenMatches(transferLinkKey(config), 'claim', userId, salt, claimLink));
      // The new admin key is the bearer now; the former value, still the root, is not.
      const app = globalThis.app;
      if (!app.systemAPI.has('system.getUserInfo')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
      const withNew = await coreRequest.get('/system/user-info/' + username).set('Authorization', NEW_ADMIN);
      assert.equal(withNew.status, 200, JSON.stringify(withNew.body));
      const withFormer = await coreRequest.get('/system/user-info/' + username).set('Authorization', formerAdminKey);
      assert.equal(withFormer.status, 404, JSON.stringify(withFormer.body));
    } finally {
      restore();
      await platformDB.deletePlatformKv(LEDGER_PREFIX + userIdHash(ledgerKey(getConfigSync()), erasedId));
    }
  });

  it('[KRAC2] the start: the row is written once, never by a command-line tool; another root is refused before the token checks', async () => {
    await platformDB.deletePlatformKv(KEY_ROOT_CHECK_ROW);
    // A command-line tool reads the stores and never writes the row.
    const cli = spawnSync('node', [path.join(REPO_ROOT, 'bin/access-tokens.js'), 'status'], { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, ...childTestEnv() }, timeout: 45000 });
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    assert.equal(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW), null, 'bin/access-tokens.js status wrote the row');

    const first = await start();
    assert.ok(first.log.some((l) => /recorded the key root of this platform/.test(l)), JSON.stringify(first.log));
    const stored = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    assert.deepEqual(parseCheckRow(stored).checks, [keyRootCheck(formerAdminKey)]);
    const again = await start();
    assert.deepEqual(again.log, []);
    assert.equal(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW), stored, 'not rewritten');

    // Admin key changed, no root (the configuration check refuses it first; here the key-root check alone): refused,
    // and by the key-root check (not the token checks).
    let restore = injectTestConfigSnapshot({ auth: { keyRoot: '', adminAccessKey: NEW_ADMIN } });
    try {
      const err = await refused(start());
      assert.equal(err.name, 'KeyRootMismatchError');
      assert.match(err.message, /set auth\.keyRoot to the previous value of auth\.adminAccessKey/);
    } finally { restore(); }
    // With the root set to the former value: starts.
    restore = injectTestConfigSnapshot({ auth: { keyRoot: formerAdminKey, adminAccessKey: NEW_ADMIN } });
    try {
      await start();
    } finally { restore(); }
    assert.equal(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW), stored);
  });

  it('[KRC3b] each start records the progress row of this core (its check value, its release); a command-line tool writes none', async () => {
    const { keyRootProgressRowKey, parseProgressRow } = require('business/src/keys/keyRootGuard.ts');
    const { getAPIVersion } = require('middleware/src/project_version.ts');
    const key = keyRootProgressRowKey(String(getConfigSync().get('core:id') ?? 'single'));
    await platformDB.deletePlatformKv(key);
    spawnSync('node', [path.join(REPO_ROOT, 'bin/keys.js'), 'status'], { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, ...childTestEnv() }, timeout: 45000 });
    assert.equal(await platformDB.getPlatformKv(key), null, 'bin/keys.js status wrote a progress row');
    await start();
    const row = parseProgressRow(await platformDB.getPlatformKv(key));
    assert.ok(row != null, 'the start wrote its progress row');
    assert.equal(row.check, keyRootCheck(formerAdminKey));
    assert.equal(row.previous, null);
    assert.equal(row.release, String(await getAPIVersion()));
    // A refused start does not move it.
    const written = await platformDB.getPlatformKv(key);
    const restore = injectTestConfigSnapshot({ auth: { keyRoot: '', adminAccessKey: NEW_ADMIN } });
    try {
      await refused(start());
    } finally { restore(); }
    assert.equal(await platformDB.getPlatformKv(key), written);
  });

  it('[KRBC2] the start (the master\'s key-root check, before it forks): a boot cache signed under a former root the platform row no longer records is not applied and its file removed; one under the root in effect stays', async () => {
    const crypto = require('node:crypto');
    const fs = require('node:fs');
    const os = require('node:os');
    const bootCache = require('business/src/platformConfig/bootCache.ts');
    const pc = require('business/src/platformConfig/index.ts');
    const { keyRootProgressRowKey } = require('business/src/keys/keyRootGuard.ts');
    const { forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
    const NEW_ROOT = 'krbc2-the-new-key-root-of-at-least-thirty-two-chars';
    const config = getConfigSync();
    const localId = config.getLocal('core:id');
    const cacheCoreId = typeof localId === 'string' && localId !== '' ? localId : 'single';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krbc2-'));
    const file = path.join(dir, 'platform-config-cache.json');
    /** A cache file as the master writes it, its mac keyed by HKDF(root, "platform-config-cache-v1:" + core id). */
    const writeFile = (root) => {
      const content = { v: 1, coreId: cacheCoreId, rev: 1, writtenAt: Date.now(), release: 'krbc2', platform: { 'service.name': 'KRBC2 cached name' }, core: {} };
      const key = Buffer.from(crypto.hkdfSync('sha256', root, Buffer.alloc(0), 'platform-config-cache-v1:' + cacheCoreId, 32));
      fs.writeFileSync(file, JSON.stringify({ ...content, mac: crypto.createHmac('sha256', key).update(bootCache.canonical(content)).digest('hex') }), { mode: 0o600 });
    };
    /** A master that starts: nothing noted, the store not loaded yet, the file read before the store (the boiler lateSync step of bin/master.js). */
    const freshMaster = () => {
      forgetRecordedKeyRootsForTests();
      pc.setLoadedStateForTests(null);
      const state = bootCache.loadBootCache(config, { path: file });
      assert.equal(state.usedAtBoot, true, JSON.stringify(state));
      assert.deepEqual(state.keys.platform, ['service.name']);
      assert.equal(bootCache.cacheInScope(), true);
    };
    const progressKey = keyRootProgressRowKey(String(config.get('core:id') ?? 'single'));
    const checkBefore = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    const progressBefore = await platformDB.getPlatformKv(progressKey);
    // The TOTP and identity keys move with this root (no pin in this test): this core's record of them starts afresh.
    const envelopesKey = require('business/src/keys/envelopeKeys.ts').envelopesRowKey(String(config.get('core:id') ?? 'single'));
    const envelopesBefore = await platformDB.getPlatformKv(envelopesKey);
    await platformDB.deletePlatformKv(envelopesKey);
    const loadedBefore = pc.loadedState();
    const restore = injectTestConfigSnapshot({ auth: { keyRoot: NEW_ROOT, keyRootPrevious: formerAdminKey } });
    try {
      // A finished change: the row records the new root only.
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [keyRootCheck(NEW_ROOT)], writtenAt: Date.now(), coreId: cacheCoreId }));
      writeFile(formerAdminKey);
      freshMaster();
      await start();
      assert.equal(bootCache.cacheInScope(), false, 'the cached values are not applied');
      assert.deepEqual(bootCache.bootCacheState().keys.platform, []);
      assert.ok(bootCache.bootCacheState().dropped.includes('platform:service.name'), JSON.stringify(bootCache.bootCacheState()));
      assert.notEqual(config.getScopeAndValue('service:name')?.scope, 'store-cache');
      assert.equal(fs.existsSync(file), false, 'the file removed');
      // Signed under the root in effect: kept.
      writeFile(NEW_ROOT);
      freshMaster();
      await start();
      assert.equal(bootCache.cacheInScope(), true);
      assert.equal(fs.existsSync(file), true);
    } finally {
      restore();
      bootCache.clearCacheScope(config);
      bootCache.resetBootCacheStateForTests();
      forgetRecordedKeyRootsForTests();
      pc.setLoadedStateForTests(loadedBefore);
      if (checkBefore == null) await platformDB.deletePlatformKv(KEY_ROOT_CHECK_ROW);
      else await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, checkBefore);
      if (progressBefore == null) await platformDB.deletePlatformKv(progressKey);
      else await platformDB.setPlatformKv(progressKey, progressBefore);
      if (envelopesBefore == null) await platformDB.deletePlatformKv(envelopesKey);
      else await platformDB.setPlatformKv(envelopesKey, envelopesBefore);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[KRAC3] rollback: what is written under (root A, admin B) reads under (admin A, no root), as an earlier release sees it', async () => {
    const erasedId = 'krac3-' + cuid();
    const restore = injectTestConfigSnapshot({ auth: { keyRoot: formerAdminKey, adminAccessKey: NEW_ADMIN } });
    let identity, claimLink;
    const salt = newSalt();
    try {
      const config = getConfigSync();
      await writeErasureRecord(platformDB, ledgerKey(config), {
        userId: erasedId, username: erasedId, startedAt: 1, deletedAt: 2, trigger: 'holder', coreId: null, stepsCompleted: [], auditMode: 'erase', attempts: 1, serverVersion: null
      });
      identity = encryptJson({ dateOfBirth: '1970-01-01' }, transferIdentityKey(config), 'krac3');
      claimLink = deriveLinkToken(transferLinkKey(config), 'claim', erasedId, salt);
    } finally { restore(); }
    // The admin key, no root: as an earlier release reads it.
    const config = getConfigSync();
    const asEarlier = injectTestConfigSnapshot({ auth: { keyRoot: '' } });
    try {
      assert.equal(config.get('auth:adminAccessKey'), formerAdminKey);
      assert.equal(config.get('auth:keyRoot'), '');
      assert.ok(await readErasureRecord(platformDB, ledgerKey(config), erasedId) != null);
      assert.deepEqual(decryptJson(identity, transferIdentityKey(config), 'krac3'), { dateOfBirth: '1970-01-01' });
      assert.ok(linkTokenMatches(transferLinkKey(config), 'claim', erasedId, salt, claimLink));
    } finally {
      asEarlier();
      await platformDB.deletePlatformKv(LEDGER_PREFIX + userIdHash(ledgerKey(config), erasedId));
    }
  });

  it('[KRAC4] backup and restore: the restore resolves the same identity and ledger keys before and after the rotation', async () => {
    const RestoreOrchestrator = require('business/src/backup/RestoreOrchestrator.ts').default;
    const { rebindIdentityEnvelope } = require('business/src/autoDeletion/state.ts');
    const before = await new RestoreOrchestrator()._transferIdentityKey();
    const ledgerBefore = ledgerKey(getConfigSync()).keyId;
    const envelope = encryptJson({ name: 'Bea' }, before, 'transfer-identity:source-id');
    const restore = injectTestConfigSnapshot({ auth: { keyRoot: formerAdminKey, adminAccessKey: NEW_ADMIN } });
    try {
      const orchestrator = new RestoreOrchestrator();
      orchestrator.ledgerConfig = getConfigSync();
      orchestrator.platformDB = platformDB;
      const after = await orchestrator._transferIdentityKey();
      assert.deepEqual(after, before);
      // re-bound to another user id, as a restore under another id does
      const rebound = rebindIdentityEnvelope(envelope, after, 'source-id', 'target-id');
      assert.deepEqual(decryptJson(rebound, before, 'transfer-identity:target-id'), { name: 'Bea' });
      const ledger = orchestrator._erasureLedger();
      assert.ok(ledger != null && 'key' in ledger, 'the restore consults the ledger: ' + JSON.stringify(ledger));
      assert.equal(ledger.key.keyId, ledgerBefore, 'an account erased after the backup is still refused');
    } finally { restore(); }
  });
});
