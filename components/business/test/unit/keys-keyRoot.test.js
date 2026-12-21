/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');

const {
  readKeyRoot, purposeKey, keyRootCheck, describeKeyRoot, KEY_ROOT_UNSET_PROBLEM, KEY_ROOT_EQUALS_ADMIN_KEY_WARNING
} = require('../../src/keys/keyRoot.ts');
const { keyRootAtBoot, verifyKeyRoot, parseCheckRow, KEY_ROOT_CHECK_ROW } = require('../../src/keys/keyRootGuard.ts');
const { deriveKey, encryptJson, decryptJson } = require('../../src/acme/AtRestEncryption.ts');
const { resolveTokenProtection, createTokenProtection } = require('../../src/accesses/tokenProtection.ts');
const { resolveIdentityKey, resolveLinkKey } = require('../../src/autoDeletion/state.ts');
const { deriveLinkToken, linkTokenMatches } = require('../../src/autoDeletion/transfer.ts');
const { ledgerKey, userIdHash, usernameHash, writeErasureRecord, readErasureRecord } = require('../../src/erasureLedger/index.ts');
const { setupChecks } = require('../../src/admin/setupChecks.ts');
const { peerAuthConfigProblems, peerCallAuthorization, verifyPeerCall } = require('../../src/auth/peerSignature.ts');

/** A config reader over `a:b:c` keys. */
const configOf = (values) => ({ get: (key) => values[key] });

// A root equal to a former admin key, a rotated admin key, another root.
const ROOT = 'the-former-admin-key-0123456789abcdef';
const NEW_ADMIN = 'a-rotated-admin-key-0123456789abcdef';
const OTHER_ROOT = 'another-key-root-0123456789abcdef01234';

/** Every purpose label derived from the root (unchanged by the key root). */
const LABELS = [
  'access-token-hash-v1', 'access-token-enc-v1', 'session-id-hash-v1', 'session-id-enc-v1', 'access-integrity-enc-v1',
  'outbound-credential-enc-v1', 'store-key-hash-v1', 'account-auto-deletion-identity-v1', 'account-transfer-link-v1',
  'erasure-ledger-v1', 'mfa-totp-secrets-v1', 'observability-otlp-headers', 'mfa-sms-destination-v1',
  'platform-config-cache-v1:core-a'
];

/** The platform store rows the key-root check uses, in memory. */
function memoryKv (rows = new Map()) {
  let writes = 0;
  return {
    rows,
    get writes () { return writes; },
    async getPlatformKv (key) { return rows.has(key) ? rows.get(key) : null; },
    async setPlatformKvIfAbsent (key, value) {
      if (rows.has(key)) return false;
      writes++;
      rows.set(key, value);
      return true;
    },
    async setPlatformKv (key, value) { writes++; rows.set(key, value); },
    async deletePlatformKv (key) { rows.delete(key); },
    async listPlatformKvEntries (prefix) { return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
}

function boot (kv, config, coreId = 'core-a') {
  const out = { log: [], warn: [] };
  return keyRootAtBoot({ kv, config, coreId, log: (m) => out.log.push(m), warn: (m) => out.warn.push(m) }).then((status) => ({ status, ...out }));
}

async function refusal (promise) {
  try { await promise; } catch (err) { return err; }
  assert.fail('the start should have been refused');
}

/**
 * [KRT] the key root: one source for every derived key, apart from the admin
 * key; a root equal to the former admin key gives the same keys.
 */
describe('[KRT] keys/keyRoot', () => {
  it('[KRT1] readKeyRoot: auth.keyRoot first, else auth.adminAccessKey, else null; a non-string root throws', () => {
    assert.deepEqual(readKeyRoot(configOf({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': NEW_ADMIN })), { ikm: ROOT, source: 'keyRoot' });
    assert.deepEqual(readKeyRoot(configOf({ 'auth:keyRoot': '', 'auth:adminAccessKey': ROOT })), { ikm: ROOT, source: 'adminAccessKey' });
    assert.deepEqual(readKeyRoot(configOf({ 'auth:adminAccessKey': ROOT })), { ikm: ROOT, source: 'adminAccessKey' });
    assert.equal(readKeyRoot(configOf({})), null);
    assert.equal(purposeKey(configOf({}), 'store-key-hash-v1'), null);
    assert.throws(() => readKeyRoot(configOf({ 'auth:keyRoot': 42, 'auth:adminAccessKey': ROOT })), /auth\.keyRoot must be a string/);
  });

  it('[KRT2] zero migration: under auth.keyRoot = X every purpose key equals the key of a config whose admin key is X', () => {
    const upgraded = configOf({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': NEW_ADMIN });
    const legacy = configOf({ 'auth:adminAccessKey': ROOT });
    for (const label of LABELS) {
      const key = purposeKey(upgraded, label);
      assert.deepEqual(key, deriveKey(ROOT, label), label);
      assert.deepEqual(key, purposeKey(legacy, label), label);
      assert.notDeepEqual(key, deriveKey(NEW_ADMIN, label), label);
    }
  });

  it('[KRT3] keyRootCheck: a stable 16-hex value, different for another root', () => {
    assert.equal(keyRootCheck(ROOT), '8050cabe6bf92533');
    assert.match(keyRootCheck(OTHER_ROOT), /^[0-9a-f]{16}$/);
    assert.notEqual(keyRootCheck(OTHER_ROOT), keyRootCheck(ROOT));
    // not the admin key fingerprint nor a hash of the root itself
    assert.ok(!createHmac('sha256', ROOT).update('check').digest('hex').startsWith(keyRootCheck(ROOT)));
  });

  it('[KRT4] describeKeyRoot: refuses a bad root and an unset one, warns while equal to the admin key, silent otherwise', () => {
    const base = { 'auth:adminAccessKey': NEW_ADMIN, 'auth:filesReadTokenSecret': 'files-secret-0123456789abcdef', 'storages:engines:rqlite:auth:password': 'rqlite-password-0123456789abcdef' };
    const problemsOf = (root, production = false) => describeKeyRoot(configOf({ ...base, 'auth:keyRoot': root }), { production }).problems;
    assert.match(problemsOf(42)[0], /must be a string/);
    assert.match(problemsOf('REPLACE ME')[0], /placeholder/);
    assert.match(problemsOf('changeme')[0], /placeholder/);
    assert.deepEqual(problemsOf('short-root'), [], 'a short root is refused in production only, as the admin key is');
    assert.match(problemsOf('short-root', true)[0], /shorter than/);
    assert.match(problemsOf('dev-only-admin-access-key', true)[0], /public development/);
    assert.match(problemsOf(base['auth:filesReadTokenSecret'])[0], /must differ from auth\.filesReadTokenSecret/);
    assert.match(problemsOf(base['storages:engines:rqlite:auth:password'])[0], /must differ from the rqlite password/);
    // cluster.peerKey equal to the root: refused with the peer key's own checks
    const peer = peerAuthConfigProblems((k) => ({ 'cluster:peerKey': ROOT, 'auth:keyRoot': ROOT })[k]);
    assert.ok(peer.some((p) => /cluster\.peerKey must differ from auth\.keyRoot/.test(p.message)), JSON.stringify(peer));

    const ok = describeKeyRoot(configOf({ ...base, 'auth:keyRoot': ROOT }));
    assert.deepEqual([ok.problems, ok.warnings, ok.source], [[], [], 'keyRoot']);
    const unset = describeKeyRoot(configOf(base));
    assert.deepEqual([unset.problems, unset.warnings, unset.source], [[KEY_ROOT_UNSET_PROBLEM], [], 'adminAccessKey']);
    const same = describeKeyRoot(configOf({ ...base, 'auth:keyRoot': NEW_ADMIN }));
    assert.deepEqual([same.problems, same.warnings], [[], [KEY_ROOT_EQUALS_ADMIN_KEY_WARNING]]);
    // no admin key either: nothing is derived, nothing to say (the boot requires the admin key anyway)
    assert.deepEqual(describeKeyRoot(configOf({})).warnings, []);
    // no message carries a value
    for (const m of [...problemsOf(base['auth:filesReadTokenSecret']), ...same.warnings, ...unset.problems]) {
      assert.ok(!m.includes(NEW_ADMIN) && !m.includes(base['auth:filesReadTokenSecret']), m);
    }
  });

  it('[KRT5] each resolver keeps its dedicated key first and gives the same keys under a root equal to the former admin key', () => {
    const legacy = configOf({ 'auth:adminAccessKey': ROOT });
    const upgraded = configOf({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': NEW_ADMIN });
    const rotatedNoRoot = configOf({ 'auth:adminAccessKey': NEW_ADMIN });
    const dedicated = Buffer.alloc(32, 7).toString('base64');

    // tokens: same kid, envelopes open across the two configurations
    const tpLegacy = resolveTokenProtection(legacy);
    const tpUpgraded = resolveTokenProtection(upgraded);
    assert.equal(tpUpgraded.kid, tpLegacy.kid);
    assert.notEqual(resolveTokenProtection(rotatedNoRoot).kid, tpLegacy.kid);
    const hash = tpLegacy.hashAccessToken('user-1', 'a-token');
    assert.equal(tpUpgraded.hashAccessToken('user-1', 'a-token'), hash);
    assert.equal(tpUpgraded.openAccessToken('user-1', hash, tpLegacy.sealAccessToken('user-1', hash, 'a-token')), 'a-token');
    assert.equal(tpUpgraded.openSecret('ctx', tpLegacy.sealSecret('ctx', 'endpoint')), 'endpoint');
    const withTokensKey = resolveTokenProtection(configOf({ 'auth:accessTokensKey': dedicated, 'auth:keyRoot': OTHER_ROOT }));
    assert.equal(withTokensKey.kid, createTokenProtection(Buffer.from(dedicated, 'base64')).kid, 'auth.accessTokensKey wins');

    // transfer identity and links
    assert.deepEqual(resolveIdentityKey(null, readKeyRoot(upgraded).ikm), resolveIdentityKey(null, ROOT));
    assert.deepEqual(resolveLinkKey(null, readKeyRoot(upgraded).ikm), resolveLinkKey(null, ROOT));
    assert.deepEqual(resolveIdentityKey(dedicated, ROOT), Buffer.from(dedicated, 'base64'), 'identitySecretsKey wins');
    assert.deepEqual(resolveLinkKey(dedicated, ROOT), deriveKey(Buffer.from(dedicated, 'base64'), 'account-transfer-link-v1'));

    // erasure ledger: same keyId and hashes; the explicit key wins
    assert.equal(ledgerKey(upgraded).keyId, ledgerKey(legacy).keyId);
    assert.equal(userIdHash(ledgerKey(upgraded), 'u1'), userIdHash(ledgerKey(legacy), 'u1'));
    assert.notEqual(ledgerKey(rotatedNoRoot).keyId, ledgerKey(legacy).keyId);
    const explicit = configOf({ 'accountErasure:ledger:hmacKey': dedicated, 'auth:keyRoot': OTHER_ROOT });
    assert.deepEqual(ledgerKey(explicit).key, Buffer.from(dedicated, 'base64'));
    assert.throws(() => ledgerKey(configOf({})), /set accountErasure\.ledger\.hmacKey, auth\.keyRoot or auth\.adminAccessKey/);
  });

  it('[KRT6] TOTP and the store-key hashes follow auth.keyRoot of the live configuration; a dedicated TOTP key wins', async () => {
    const { injectTestConfigSnapshot } = require('test-helpers/src/withInjectedConfig.ts');
    const { getConfigSync } = require('@pryv/boiler');
    const { resolveTotpKey, TOTP_KEY_PURPOSE } = require('../../src/mfa/totpKeys.ts');
    const { storeKeyHash, STORE_KEY_HASH_PURPOSE } = require('../../src/auth/storeKeyHash.ts');
    const { TotpService } = require('../../src/mfa/TotpService.ts');
    const { base32Decode, totpCode } = require('../../src/mfa/totp.ts');
    const adminKey = getConfigSync().get('auth:adminAccessKey');
    const dedicated = Buffer.alloc(32, 9).toString('base64');
    assert.deepEqual(await resolveTotpKey({ secretsKey: dedicated }), Buffer.from(dedicated, 'base64'));

    // An enrolment under the admin key alone (no root)...
    const profile = {};
    const totp = new TotpService({});
    const { secret } = await totp.enroll('alice', profile, {});
    const legacyHash = storeKeyHash('203.0.113.7');
    assert.deepEqual(await resolveTotpKey({}), deriveKey(adminKey, TOTP_KEY_PURPOSE));
    assert.equal(legacyHash, createHmac('sha256', deriveKey(adminKey, STORE_KEY_HASH_PURPOSE)).update('203.0.113.7').digest('hex'));
    // ...verifies once auth.keyRoot holds that value and the admin key is rotated
    let restore = injectTestConfigSnapshot({ auth: { keyRoot: adminKey, adminAccessKey: NEW_ADMIN } });
    try {
      assert.equal(getConfigSync().get('auth:adminAccessKey'), NEW_ADMIN);
      const code = totpCode(base32Decode(secret));
      await totp.verify('alice', profile, { body: { code } });
      assert.equal(storeKeyHash('203.0.113.7'), legacyHash, 'budgets and challenges keep their keys');
    } finally { restore(); }
    // another root: another key (the start refuses it, see [KRG])
    restore = injectTestConfigSnapshot({ auth: { keyRoot: OTHER_ROOT } });
    try {
      assert.notEqual(storeKeyHash('203.0.113.7'), legacyHash);
      assert.deepEqual(await resolveTotpKey({}), deriveKey(OTHER_ROOT, TOTP_KEY_PURPOSE));
    } finally { restore(); }
  });

  it('[KRT7] setup checks: key-root is blocking while unset, warn while equal to the admin key, ok once set apart', () => {
    const run = (values) => setupChecks({ config: configOf({ 'auth:adminAccessKey': NEW_ADMIN, ...values }), certificates: [], pendingMigrations: 0, now: Date.now() })
      .find((c) => c.id === 'key-root');
    const unset = run({});
    assert.equal(unset.status, 'blocking');
    assert.match(unset.detail, /auth\.keyRoot is not set/);
    const same = run({ 'auth:keyRoot': NEW_ADMIN });
    assert.equal(same.status, 'warn');
    assert.match(same.detail, /equals auth\.adminAccessKey: rotate auth\.adminAccessKey/);
    const ok = run({ 'auth:keyRoot': ROOT });
    assert.equal(ok.status, 'ok');
    for (const c of [unset, same, ok]) assert.ok(!c.detail.includes(ROOT) && !c.detail.includes(NEW_ADMIN), c.detail);
  });

  it('[KRT8] rolling upgrade: a core with auth.keyRoot and one without (same admin key) compute the same keys and read each other\'s ledger rows', async () => {
    const core1 = configOf({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': ROOT });
    const core2 = configOf({ 'auth:adminAccessKey': ROOT });
    assert.deepEqual(purposeKey(core1, 'store-key-hash-v1'), purposeKey(core2, 'store-key-hash-v1'));
    const kv = memoryKv();
    const facts = { userId: 'u-rolling', username: 'Rolling', startedAt: 1, deletedAt: 2, trigger: 'holder', coreId: 'core-a', stepsCompleted: [], auditMode: 'erase', attempts: 1, serverVersion: null };
    await writeErasureRecord(kv, ledgerKey(core1), facts);
    const read = await readErasureRecord(kv, ledgerKey(core2), 'u-rolling');
    assert.equal(read.usernameHash, usernameHash(ledgerKey(core2), 'rolling'));
    // the two cores pass the same key-root check
    await boot(kv, core2, 'core-b');
    assert.equal((await boot(kv, core1)).status.state, 'match');
    // core 1 then rotates its admin key, calls between cores signed with the peer key: they still pass
    const peerKey = 'a-core-to-core-key-0123456789abcdef';
    const rotated = configOf({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': NEW_ADMIN, 'cluster:peerKey': peerKey, 'cluster:peerAuth': 'signed-only', 'core:id': 'core-a' });
    assert.equal((await boot(kv, rotated)).status.state, 'match');
    const body = JSON.stringify({ a: 1 });
    const auth = peerCallAuthorization(rotated, { url: 'https://core-b.example.com', method: 'POST', path: '/system/ext-id/holds', body });
    assert.ok(!auth.authorization.includes(NEW_ADMIN), 'the admin key is not sent');
    assert.deepEqual(verifyPeerCall(auth.authorization, peerKey, { method: 'POST', path: '/system/ext-id/holds', ownHosts: ['core-b.example.com'], body }), { from: 'core-a' });
  });

  it('[KRT9] rollback: what this release writes under (root A, admin B) reads under (admin A, no root), as an earlier release sees it', async () => {
    const written = configOf({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': NEW_ADMIN });
    const earlier = configOf({ 'auth:adminAccessKey': ROOT });
    const tp = resolveTokenProtection(written);
    const hash = tp.hashAccessToken('user-1', 'tok');
    assert.equal(resolveTokenProtection(earlier).openAccessToken('user-1', hash, tp.sealAccessToken('user-1', hash, 'tok')), 'tok');
    const kv = memoryKv();
    const facts = { userId: 'u-rollback', username: 'rb', startedAt: 1, deletedAt: 2, trigger: 'holder', coreId: null, stepsCompleted: [], auditMode: 'erase', attempts: 1, serverVersion: null };
    await writeErasureRecord(kv, ledgerKey(written), facts);
    assert.notEqual(await readErasureRecord(kv, ledgerKey(earlier), 'u-rollback'), null);
    const identityKey = resolveIdentityKey(null, readKeyRoot(written).ikm);
    const envelope = encryptJson({ name: 'Bea' }, identityKey, 'auto-deletion-identity:u1');
    assert.deepEqual(decryptJson(envelope, resolveIdentityKey(null, readKeyRoot(earlier).ikm), 'auto-deletion-identity:u1'), { name: 'Bea' });
    const link = deriveLinkToken(resolveLinkKey(null, readKeyRoot(written).ikm), 'claim', 'u1', 'salt');
    assert.ok(linkTokenMatches(resolveLinkKey(null, readKeyRoot(earlier).ikm), 'claim', 'u1', 'salt', link));
  });
});

/**
 * [KRG] the key-root check of the start: the row of the platform store, a
 * root that does not match refuses the start.
 */
describe('[KRG] keys/keyRootGuard', () => {
  it('[KRG1] first start writes the row once; later starts do not rewrite it; a read-only check never writes', async () => {
    const kv = memoryKv();
    const cfg = configOf({ 'auth:adminAccessKey': ROOT });
    assert.equal((await verifyKeyRoot(kv, cfg)).state, 'absent');
    assert.equal(kv.writes, 0, 'verifyKeyRoot is read-only');
    const first = await boot(kv, cfg);
    assert.equal(first.status.state, 'match');
    assert.equal(first.log.length, 1);
    assert.match(first.log[0], /recorded the key root of this platform \(from auth\.adminAccessKey\)/);
    const row = parseCheckRow(kv.rows.get(KEY_ROOT_CHECK_ROW));
    assert.deepEqual({ ...row, writtenAt: 0 }, { v: 1, checks: [keyRootCheck(ROOT)], writtenAt: 0, coreId: 'core-a' });
    const stored = kv.rows.get(KEY_ROOT_CHECK_ROW);
    const second = await boot(kv, configOf({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': NEW_ADMIN }), 'core-b');
    assert.equal(second.status.state, 'match');
    assert.deepEqual([second.log, second.warn], [[], []]);
    assert.equal(kv.rows.get(KEY_ROOT_CHECK_ROW), stored, 'not rewritten');
    assert.equal(kv.writes, 3, 'the check row once, then the progress row of each start');
    assert.ok(kv.rows.has('key-root/core/core-a') && kv.rows.has('key-root/core/core-b'));
    assert.ok(!stored.includes(ROOT), 'the row holds no root');
  });

  it('[KRG2] a changed admin key without auth.keyRoot, or another root, refuses the start with what to set', async () => {
    const kv = memoryKv();
    await boot(kv, configOf({ 'auth:adminAccessKey': ROOT }));
    const rotated = await refusal(boot(kv, configOf({ 'auth:adminAccessKey': NEW_ADMIN })));
    assert.equal(rotated.name, 'KeyRootMismatchError');
    assert.match(rotated.message, /auth\.keyRoot is not set and auth\.adminAccessKey is not the value the data was written under/);
    assert.match(rotated.message, /set auth\.keyRoot to the previous value of auth\.adminAccessKey/);
    const other = await refusal(boot(kv, configOf({ 'auth:keyRoot': OTHER_ROOT, 'auth:adminAccessKey': ROOT })));
    assert.equal(other.name, 'KeyRootMismatchError');
    assert.match(other.message, /auth\.keyRoot is not the value the data was written under/);
    for (const err of [rotated, other]) {
      assert.ok(!err.message.includes(ROOT) && !err.message.includes(NEW_ADMIN) && !err.message.includes(OTHER_ROOT), err.message);
    }
    assert.equal((await boot(kv, configOf({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': NEW_ADMIN }))).status.state, 'match');
  });

  it('[KRG3] two cores starting together converge on one row; a core joined with another root is refused', async () => {
    const kv = memoryKv();
    const [a, b] = await Promise.all([
      boot(kv, configOf({ 'auth:keyRoot': ROOT }), 'core-a'),
      boot(kv, configOf({ 'auth:adminAccessKey': ROOT }), 'core-b')
    ]);
    assert.deepEqual([a.status.state, b.status.state], ['match', 'match']);
    assert.equal(kv.writes, 3, 'one check row, two progress rows');
    // A row written by the other core between this core's read and its write.
    const racing = memoryKv();
    const late = {
      ...racing,
      getPlatformKv: racing.getPlatformKv,
      async setPlatformKvIfAbsent (key) {
        racing.rows.set(key, JSON.stringify({ v: 1, checks: [keyRootCheck(OTHER_ROOT)], writtenAt: 1, coreId: 'core-z' }));
        return false;
      }
    };
    assert.equal((await refusal(boot(late, configOf({ 'auth:keyRoot': ROOT })))).name, 'KeyRootMismatchError');
  });

  it('[KRG6] the start reads the row at the strongest consistency; a write lost to another core with the row still not readable refuses, never passes', async () => {
    // A store with a strong read (getCoreRow): the start uses it, the read-only check does not.
    const kv = memoryKv();
    const strongReads = [];
    kv.getCoreRow = async (prefix, key) => { strongReads.push(prefix + key); return kv.getPlatformKv(prefix + key); };
    await boot(kv, configOf({ 'auth:adminAccessKey': ROOT }));
    assert.deepEqual(strongReads, [KEY_ROOT_CHECK_ROW]);
    await verifyKeyRoot(kv, configOf({ 'auth:adminAccessKey': ROOT }));
    assert.equal(strongReads.length, 1);
    // The write is lost and the row stays absent: refused.
    const lost = { getPlatformKv: async () => null, getCoreRow: async () => null, setPlatformKvIfAbsent: async () => false };
    const err = await refusal(boot(lost, configOf({ 'auth:adminAccessKey': ROOT })));
    assert.match(err.message, /did not return the key-root row after another core wrote it; start again/);
  });

  it('[KRG4] a row that is not one is reported and left alone; a root in the checks list passes', async () => {
    const kv = memoryKv(new Map([[KEY_ROOT_CHECK_ROW, 'not json']]));
    const res = await boot(kv, configOf({ 'auth:adminAccessKey': ROOT }));
    assert.equal(res.status.state, 'unreadable');
    assert.match(res.warn[0], /is not readable/);
    assert.equal(kv.rows.get(KEY_ROOT_CHECK_ROW), 'not json');
    const two = memoryKv(new Map([[KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [keyRootCheck(OTHER_ROOT), keyRootCheck(ROOT)], writtenAt: 1, coreId: null })]]));
    assert.equal((await boot(two, configOf({ 'auth:keyRoot': ROOT }))).status.state, 'match');
    assert.equal(parseCheckRow(JSON.stringify({ v: 2, checks: [] })), null);
    assert.equal(parseCheckRow(JSON.stringify({ v: 1, checks: [3] })), null);
  });

  it('[KRG5] the start runs the key-root check before the token checks: its refusal comes first', async () => {
    const { tokensAtRestAtBoot } = require('storages/interfaces/_shared/tokenProtection.ts');
    const kv = memoryKv();
    await boot(kv, configOf({ 'auth:adminAccessKey': ROOT }));
    let probed = 0;
    const tokensAtRest = {
      probeTokensAtRest: async () => { probed++; throw Object.assign(new Error('foreign'), { name: 'ForeignTokenKeyError' }); },
      protectTokensAtRest: async () => { probed++; throw Object.assign(new Error('foreign'), { name: 'ForeignTokenKeyError' }); }
    };
    const guard = () => keyRootAtBoot({ kv, config: configOf({ 'auth:adminAccessKey': NEW_ADMIN }), coreId: 'core-a', log: () => {}, warn: () => {} });
    for (const autoRun of [true, false]) {
      const err = await refusal(tokensAtRestAtBoot({ tokensAtRest, autoRun, log: () => {}, warn: () => {}, keyRootGuard: guard }));
      assert.equal(err.name, 'KeyRootMismatchError');
    }
    assert.equal(probed, 0, 'the token checks did not run');
  });
});
