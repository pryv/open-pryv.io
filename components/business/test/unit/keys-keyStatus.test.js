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

/**
 * The derived keys of a configuration (`bin/keys.js status`), the pin of the
 * purposes that cannot be re-keyed (`bin/keys.js pin`), the key-root check of
 * the command-line tools and the platform row in the `key-root` setup check.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { describeKeys, pinSettings, pinFragment, pinFileCheckLine, pinFileReport, PINNABLE_IDS, DEFAULT_PIN_IDS } = require('../../src/keys/keyStatus.ts');
const { keyRootBeforeTool, keyRootAtBoot, recordedKeyRootChecks, KEY_ROOT_CHECK_ROW, KEY_ROOT_MISMATCH_ERROR_NAME } = require('../../src/keys/keyRootGuard.ts');
const { keyRootCheck } = require('../../src/keys/keyRoot.ts');
const { deriveKey, encryptJson, decryptJson } = require('../../src/acme/AtRestEncryption.ts');
const { resolveIdentityKey, resolveLinkKey, IDENTITY_KEY_PURPOSE } = require('../../src/autoDeletion/state.ts');
const { ledgerKey, userIdHash, writeErasureRecord, readErasureRecord, LEDGER_KEY_PURPOSE } = require('../../src/erasureLedger/index.ts');
const { resolveTotpKey, TOTP_KEY_PURPOSE } = require('../../src/mfa/totpKeys.ts');
const { setupChecks } = require('../../src/admin/setupChecks.ts');

const configOf = (values) => ({ get: (key) => values[key] });

const ROOT = 'the-key-root-of-this-platform-0123456789ab';
const OTHER_ROOT = 'another-key-root-0123456789abcdef01234';
const ADMIN = 'the-admin-key-of-this-platform-0123456789';

/** The platform store rows the check uses, in memory, counting writes and strong reads. */
function memoryKv (rows = new Map()) {
  const counts = { writes: 0, strong: 0 };
  return {
    rows,
    counts,
    async getPlatformKv (key) { return rows.has(key) ? rows.get(key) : null; },
    async getCoreRow (prefix, key) { counts.strong++; return rows.get(prefix + key) ?? null; },
    async setPlatformKvIfAbsent (key, value) { if (rows.has(key)) return false; counts.writes++; rows.set(key, value); return true; },
    async setPlatformKv (key, value) { counts.writes++; rows.set(key, value); },
    async deletePlatformKv (key) { rows.delete(key); },
    async listPlatformKvEntries (prefix) { return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
}

/** Every form a key value could take in an output. */
function forms (buf) {
  return [buf.toString('base64'), buf.toString('hex'), buf.toString('base64url')];
}

/** The configuration with a pin's settings added, under another root. */
function pinnedUnder (root, settings, extra = {}) {
  const values = { 'auth:keyRoot': root, 'auth:adminAccessKey': ADMIN, ...extra };
  for (const s of settings) values[s.setting.replace(/\./g, ':')] = s.value;
  return configOf(values);
}

describe('[KYS] the derived keys of a configuration', () => {
  it('[KYS1] per purpose: the dedicated key, the key root or the admin key; the check value; never a key', () => {
    const legacy = describeKeys(configOf({ 'auth:adminAccessKey': ADMIN }));
    assert.equal(legacy.root.source, 'adminAccessKey');
    assert.equal(legacy.root.setting, 'auth.adminAccessKey');
    assert.equal(legacy.root.check, keyRootCheck(ADMIN));
    for (const p of legacy.purposes) assert.equal(p.source, 'adminAccessKey', p.id);

    const dedicatedTokens = Buffer.alloc(32, 3).toString('base64');
    const independentTotp = Buffer.alloc(32, 7).toString('base64');
    const pinnedLedger = deriveKey(ROOT, LEDGER_KEY_PURPOSE).toString('base64');
    const status = describeKeys(configOf({
      'auth:keyRoot': ROOT,
      'auth:adminAccessKey': ADMIN,
      'auth:accessTokensKey': dedicatedTokens,
      'services:mfa:methods:totp:secretsKey': independentTotp,
      'accountErasure:ledger:hmacKey': pinnedLedger
    }));
    const by = Object.fromEntries(status.purposes.map((p) => [p.id, p]));
    assert.equal(status.root.source, 'keyRoot');
    assert.equal(status.root.check, keyRootCheck(ROOT));
    assert.equal(by['access-tokens'].source, 'dedicated');
    assert.equal(by['access-tokens'].from, 'auth.accessTokensKey');
    assert.equal(by['access-tokens'].pinnable, false);
    assert.match(by['access-tokens'].keyId, /^[0-9a-f]{8}$/);
    assert.equal(by.totp.source, 'dedicated');
    assert.equal(by.totp.pinned, false, 'a dedicated key apart from the root');
    assert.equal(by['erasure-ledger'].pinned, true, 'the key the root derives');
    assert.equal(by['erasure-ledger'].keyId, ledgerKey(configOf({ 'auth:keyRoot': ROOT })).keyId);
    assert.equal(by['transfer-identity'].source, 'keyRoot');
    assert.equal(by['transfer-identity'].from, 'auth.keyRoot');
    assert.equal(by['transfer-links'].source, 'keyRoot');
    for (const id of ['store-key-hashes', 'observability', 'sms-destinations', 'platform-config-secrets', 'boot-cache']) {
      assert.equal(by[id].source, 'keyRoot', id);
      assert.equal(by[id].pinnable, false, id);
    }
    // No secret in the status: neither the settings nor any key derived from them.
    const text = JSON.stringify(status);
    const secrets = [ROOT, ADMIN, dedicatedTokens, independentTotp, pinnedLedger];
    for (const label of [LEDGER_KEY_PURPOSE, TOTP_KEY_PURPOSE, IDENTITY_KEY_PURPOSE, 'account-transfer-link-v1', 'store-key-hash-v1', 'access-token-hash-v1']) {
      secrets.push(...forms(deriveKey(ROOT, label)), ...forms(deriveKey(ADMIN, label)));
    }
    for (const s of secrets) assert.ok(!text.includes(s), 'the status holds a secret');

    const none = describeKeys(configOf({}));
    assert.equal(none.root.source, null);
    assert.equal(none.root.check, null);
    assert.ok(none.purposes.every((p) => p.source === 'none'));
  });
});

describe('[KYP] the pin of ledger, TOTP and identity keys', () => {
  it('[KYP1] a pinned dedicated key is the same key: same ledger keyId and rows, the TOTP and identity envelopes open, after the root changed', async () => {
    const before = configOf({ 'auth:keyRoot': ROOT, 'auth:adminAccessKey': ADMIN });
    assert.deepEqual(pinSettings(before).settings.map((s) => s.id), DEFAULT_PIN_IDS, 'by default: all three');
    assert.deepEqual(DEFAULT_PIN_IDS, ['totp', 'transfer-identity', 'erasure-ledger']);
    const { settings, skipped } = pinSettings(before, PINNABLE_IDS);
    assert.deepEqual(settings.map((s) => s.id).sort(), [...PINNABLE_IDS].sort());
    assert.deepEqual(skipped, []);

    // Written under the root alone.
    const kv = memoryKv();
    const facts = { userId: 'u-pinned', username: 'Pinned', startedAt: 1, deletedAt: 2, trigger: 'holder', coreId: null, stepsCompleted: [], auditMode: 'erase', attempts: 1, serverVersion: null };
    await writeErasureRecord(kv, ledgerKey(before), facts);
    const identityKey = resolveIdentityKey(null, ROOT);
    const identity = encryptJson({ name: 'Bea' }, identityKey, 'transfer-identity:u-1');
    const totpKey = deriveKey(ROOT, TOTP_KEY_PURPOSE);

    // The pin, then another root: the pinned purposes do not move.
    const after = pinnedUnder(OTHER_ROOT, settings);
    assert.equal(ledgerKey(after).keyId, ledgerKey(before).keyId, 'the same ledger keyId');
    const row = await readErasureRecord(kv, ledgerKey(after), 'u-pinned');
    assert.ok(row != null, 'the ledger row is found by user id');
    assert.equal(userIdHash(ledgerKey(after), 'u-pinned'), userIdHash(ledgerKey(before), 'u-pinned'));
    const identitySetting = settings.find((s) => s.id === 'transfer-identity').value;
    assert.deepEqual(decryptJson(identity, resolveIdentityKey(identitySetting, OTHER_ROOT), 'transfer-identity:u-1'), { name: 'Bea' });
    const totpSetting = settings.find((s) => s.id === 'totp').value;
    assert.deepEqual(await resolveTotpKey({ secretsKey: totpSetting }), totpKey, 'the TOTP envelopes open under the pinned key');
    // A TOTP enrolment under the root, verified with the pin once the root changed (not without it).
    const { injectTestConfigSnapshot } = require('test-helpers/src/withInjectedConfig.ts');
    const { TotpService } = require('../../src/mfa/TotpService.ts');
    const { base32Decode, totpCode } = require('../../src/mfa/totp.ts');
    const profile = {};
    let secret;
    let restore = injectTestConfigSnapshot({ auth: { keyRoot: ROOT } });
    try { ({ secret } = await new TotpService({}).enroll('alice', profile, {})); } finally { restore(); }
    restore = injectTestConfigSnapshot({ auth: { keyRoot: OTHER_ROOT } });
    try {
      const code = totpCode(base32Decode(secret));
      // unpinned: the root change breaks it (the envelope does not open, not a configuration error)
      await assert.rejects(new TotpService({}).verify('alice', profile, { body: { code } }), /AtRestEncryption\.decrypt: authentication failed/);
      await new TotpService({ secretsKey: totpSetting }).verify('alice', profile, { body: { code } });
    } finally { restore(); }

    // Without the pin, the root change moves them all.
    const unpinned = configOf({ 'auth:keyRoot': OTHER_ROOT });
    assert.notEqual(ledgerKey(unpinned).keyId, ledgerKey(before).keyId);
    assert.throws(() => decryptJson(identity, resolveIdentityKey(null, OTHER_ROOT), 'transfer-identity:u-1'));

    // The status of the pinned configuration says so.
    const status = describeKeys(after);
    for (const id of PINNABLE_IDS) {
      const p = status.purposes.find((x) => x.id === id);
      assert.equal(p.source, 'dedicated', id);
      assert.equal(p.pinned, false, id + ': pinned from the former root, apart from the root in effect');
    }
    for (const p of describeKeys(pinnedUnder(ROOT, settings)).purposes.filter((x) => PINNABLE_IDS.includes(x.id))) {
      assert.equal(p.pinned, true, p.id + ': equal to the key of the root in effect');
    }
  });

  it('[KYP2] a purpose with its dedicated key is left out; no root, an unknown purpose: refused; the fragment nests the settings', () => {
    const own = Buffer.alloc(32, 5).toString('base64');
    const { settings, skipped } = pinSettings(configOf({ 'auth:adminAccessKey': ADMIN, 'services:mfa:methods:totp:secretsKey': own }), PINNABLE_IDS);
    assert.deepEqual(skipped, [{ id: 'totp', setting: 'services.mfa.methods.totp.secretsKey' }]);
    assert.deepEqual(settings.map((s) => s.id), ['transfer-identity', 'erasure-ledger']);
    // from the legacy root (the admin key) too: the keys in effect
    assert.equal(settings[1].value, deriveKey(ADMIN, LEDGER_KEY_PURPOSE).toString('base64'));
    // a value its resolver does not use (not a string) is not a dedicated key: pinned, and shown as from the root
    const numeric = configOf({ 'auth:keyRoot': ROOT, 'services:mfa:methods:totp:secretsKey': 12345 });
    assert.deepEqual(pinSettings(numeric).settings.map((s) => s.id), ['totp', 'transfer-identity', 'erasure-ledger']);
    assert.equal(describeKeys(numeric).purposes.find((p) => p.id === 'totp').source, 'keyRoot');
    assert.deepEqual(pinSettings(configOf({ 'auth:keyRoot': ROOT }), ['erasure-ledger']).settings.map((s) => s.id), ['erasure-ledger']);
    assert.throws(() => pinSettings(configOf({})), /no key root is set/);
    assert.throws(() => pinSettings(configOf({ 'auth:keyRoot': ROOT }), ['access-tokens']), /not a purpose that can be pinned/);
    const fragment = pinFragment(pinSettings(configOf({ 'auth:keyRoot': ROOT }), PINNABLE_IDS).settings);
    assert.equal(fragment.services.mfa.methods.totp.secretsKey, deriveKey(ROOT, TOTP_KEY_PURPOSE).toString('base64'));
    assert.equal(fragment.account.autoDeletion.transfer.identitySecretsKey, deriveKey(ROOT, IDENTITY_KEY_PURPOSE).toString('base64'));
    assert.equal(fragment.accountErasure.ledger.hmacKey, deriveKey(ROOT, LEDGER_KEY_PURPOSE).toString('base64'));
  });

  it('[KYP3] pinning the identity key moves the key new transfer links are made with; the status says the former links still verify', () => {
    const { settings } = pinSettings(configOf({ 'auth:keyRoot': ROOT }), ['transfer-identity']);
    assert.notDeepEqual(resolveLinkKey(settings[0].value, ROOT), resolveLinkKey(null, ROOT));
    const links = describeKeys(pinnedUnder(ROOT, settings)).purposes.find((p) => p.id === 'transfer-links');
    assert.equal(links.source, 'dedicated');
    assert.match(links.note, /links made under the key the root derives still verify/);
  });

  it('[KYP4] a pin file names its root by check value: compared with the platform row and the root in effect, booleans only', () => {
    const yaml = require('js-yaml');
    const made = configOf({ 'auth:keyRoot': ROOT });
    const { settings } = pinSettings(made);
    const text = pinFileCheckLine(keyRootCheck(ROOT)) + '\n' + yaml.dump(pinFragment(settings));
    assert.ok(text.includes(keyRootCheck(ROOT)));
    for (const s of settings) assert.ok(!pinFileCheckLine(keyRootCheck(ROOT)).includes(s.value));

    const applied = pinnedUnder(ROOT, settings);
    const here = pinFileReport(applied, text, yaml.load(text), [keyRootCheck(ROOT)]);
    assert.deepEqual(here, {
      check: keyRootCheck(ROOT),
      platformRoot: true,
      rootInEffect: true,
      settings: [
        { setting: 'services.mfa.methods.totp.secretsKey', applied: true },
        { setting: 'account.autoDeletion.transfer.identitySecretsKey', applied: true },
        { setting: 'accountErasure.ledger.hmacKey', applied: true }
      ]
    });
    // another platform: its row records another root; nothing applied there
    const elsewhere = pinFileReport(configOf({ 'auth:keyRoot': OTHER_ROOT }), text, yaml.load(text), [keyRootCheck(OTHER_ROOT)]);
    assert.equal(elsewhere.platformRoot, false);
    assert.equal(elsewhere.rootInEffect, false);
    assert.ok(elsewhere.settings.every((s) => !s.applied));
    // no row read; a file naming no root
    assert.equal(pinFileReport(made, text, yaml.load(text), null).platformRoot, null);
    assert.equal(pinFileReport(made, yaml.dump(pinFragment(settings)), pinFragment(settings), [keyRootCheck(ROOT)]).check, null);
    const json = JSON.stringify(here);
    for (const s of [ROOT, ...settings.map((x) => x.value)]) assert.ok(!json.includes(s), 'the report holds a secret');
  });
});

describe('[KYT] the key-root check of the command-line tools', () => {
  async function refusal (promise) {
    try { await promise; } catch (err) { return err; }
    assert.fail('the tool should have been refused');
  }

  it('[KYT1] read-only: a mismatch refuses with the tool named, a missing row is not written, a match passes, an unreadable row warns', async () => {
    const kv = memoryKv();
    const warnings = [];
    const warn = (m) => warnings.push(m);
    const absent = await keyRootBeforeTool({ kv, config: configOf({ 'auth:keyRoot': ROOT }), tool: 'bin/x.js', warn });
    assert.equal(absent.state, 'absent');
    assert.equal(kv.counts.writes, 0, 'a tool never writes the row');
    assert.ok(kv.counts.strong > 0, 'read at the strongest consistency');
    assert.match(warnings.join('\n'), /bin\/x\.js: the platform has not recorded its key root yet/, 'said, not silent');
    // no root at all and no row: warned, runs
    assert.equal((await keyRootBeforeTool({ kv, config: configOf({}), tool: 'bin/x.js', warn })).state, 'no-root');
    assert.match(warnings.join('\n'), /bin\/x\.js: no key root is set \(auth\.keyRoot, auth\.adminAccessKey\): not checked/);

    await keyRootAtBoot({ kv, config: configOf({ 'auth:keyRoot': ROOT }), coreId: 'core-a', log: () => {}, warn: () => {} });
    const stored = kv.rows.get(KEY_ROOT_CHECK_ROW);
    assert.equal((await keyRootBeforeTool({ kv, config: configOf({ 'auth:keyRoot': ROOT }), tool: 'bin/x.js', warn })).state, 'match');

    const err = await refusal(keyRootBeforeTool({ kv, config: configOf({ 'auth:keyRoot': OTHER_ROOT }), tool: 'bin/x.js', warn }));
    assert.equal(err.name, KEY_ROOT_MISMATCH_ERROR_NAME);
    assert.match(err.message, /^bin\/x\.js: the key root of this configuration is not the one/);
    assert.match(err.message, /auth\.keyRoot is not the value the data was written under/);
    assert.match(err.message, /Refusing to run/);
    assert.match(err.message, /bin\/keys\.js status/);
    for (const s of [ROOT, OTHER_ROOT, ADMIN]) assert.ok(!err.message.includes(s));
    // the admin key without auth.keyRoot: refused as unset, before the row is compared
    const unset = await refusal(keyRootBeforeTool({ kv, config: configOf({ 'auth:adminAccessKey': ADMIN }), tool: 'bin/x.js', warn }));
    assert.equal(unset.name, KEY_ROOT_MISMATCH_ERROR_NAME);
    assert.match(unset.message, /^bin\/x\.js: auth\.keyRoot is not set: since 2\.0\.0-rc\.\d+ a core without it does not start/);
    assert.match(unset.message, /Refusing to run/);
    for (const s of [ROOT, OTHER_ROOT, ADMIN]) assert.ok(!unset.message.includes(s));
    // no root at all while the platform has recorded one: refused
    const noRoot = await refusal(keyRootBeforeTool({ kv, config: configOf({ 'auth:accessTokensKey': Buffer.alloc(32, 1).toString('base64') }), tool: 'bin/x.js', warn }));
    assert.equal(noRoot.name, KEY_ROOT_MISMATCH_ERROR_NAME);
    assert.match(noRoot.message, /^bin\/x\.js: no key root is set \(neither auth\.keyRoot nor auth\.adminAccessKey\) while this platform has recorded one/);
    assert.deepEqual(await recordedKeyRootChecks(kv), [keyRootCheck(ROOT)]);
    assert.equal(kv.rows.get(KEY_ROOT_CHECK_ROW), stored, 'never rewritten');

    kv.rows.set(KEY_ROOT_CHECK_ROW, '{"v":9}');
    assert.equal(await recordedKeyRootChecks(kv), null);
    assert.equal((await keyRootBeforeTool({ kv, config: configOf({ 'auth:keyRoot': OTHER_ROOT }), tool: 'bin/x.js', warn })).state, 'unreadable');
    assert.match(warnings.join('\n'), /bin\/x\.js: the platform store row key-root\/check is not readable/);
    assert.equal(kv.rows.get(KEY_ROOT_CHECK_ROW), '{"v":9}');
    await assert.rejects(keyRootBeforeTool({ kv: null, config: configOf({ 'auth:keyRoot': ROOT }), tool: 'bin/x.js' }), /platform store is not initialised/);
  });

  it('[KYT2] every tool that opens the storages runs the check after opening them, or is exempt with its reason; none writes the row; only bin/keys.js declares or settles a change', () => {
    const repo = path.resolve(__dirname, '../../../..');
    // Read or write data under keys derived from the root (tokens and sessions through the storages included).
    const checked = [
      'bin/access-tokens.js', 'bin/admin.js', 'bin/erasures.js', 'bin/observability.js', 'bin/backup.js', 'bin/migrate.js',
      'bin/platform-config.js', 'bin/breach-scope.js', 'bin/integrity-check.js', 'bin/access-scope-audit.js',
      'bin/backfill-access-index.js', 'bin/hfs-author-scrub.js', 'bin/cmc-scrub-credentials.js', 'bin/keys.js',
      'bin/reconcile-user-cores.js', 'bin/oauth-client.js', 'bin/mail.js'
    ];
    const exempt = {
      'bin/master.js': 'the server: its start runs the writing check (keyRootAtBoot) before any worker serves',
      'bin/bootstrap.js': 'issues and applies join bundles: carries the root, derives no key from it; the joiner\'s own start checks it',
      'bin/audit-chain.js': 'verifies the audit chain with its own Ed25519 keys',
      'bin/dns-records.js': 'DNS records and their platform trail: no name hashed, no sealed value',
      'bin/certificates.js': 'the certificate and ACME account rows, sealed under letsEncrypt.atRestKey (not the root), and their platform trail',
      'bin/emails-unproved-report.js': 'reads the emails containers as stored: no key derived from the root',
      'bin/events-stamp-backfill.js': 'stamps events through the mall: sealed record values are written back as stored',
      'bin/gather-former-series.js': 'series data only',
      'bin/hfs-duration-repair.js': 'series data only',
      'bin/platform-backloop-cleanup.js': 'removes platform rows of one reserved username: no key derived from the root',
      'bin/platform-pii-migrate.js': 'platform PII hashes, keyed by platform.piiHmacKey, not the root',
      'bin/platform-pii-rotate.js': 'platform PII hashes, keyed by platform.piiHmacKey, not the root',
      'bin/sso-link.js': 'external-id links, keyed by platform.piiHmacKey, not the root',
      'tools/backup-roundtrip/seed-managed-retained.js': 'test tooling: seeds the managed store of a disposable test platform',
      'tools/coverage/pg-early-init.js': 'coverage hook: names storages.init in a comment, opens nothing',
      'components/api-server/bin/server': 'an API worker, forked by bin/master.js once its start ran the writing check',
      'components/api-server/bin/nightly': 'scheduled size computation through the application: reads sizes, derives no key from the root',
      'bin/migrate-platform.js': 'copies platform rows as stored, opening the platform store directly: no key derived from the root'
    };
    const STORAGES_INIT = /storages(?:\/index\.ts)?'\)\.init\(|storages\.init\(/;
    // Other ways a tool reaches the stores: the whole application, or the platform store opened directly.
    const OPENS_OTHERWISE = /getApplication\(\)|new DBrqlite\(/;
    const files = [];
    const walk = (rel, anyFile) => {
      for (const e of fs.readdirSync(path.join(repo, rel), { withFileTypes: true })) {
        const p = rel + '/' + e.name;
        if (e.isDirectory()) walk(p, anyFile);
        else if (anyFile || e.name.endsWith('.js')) files.push(p);
      }
    };
    walk('bin', false);
    walk('tools', false);
    // Component entry points (scheduled scripts carry no extension).
    for (const c of fs.readdirSync(path.join(repo, 'components'), { withFileTypes: true })) {
      if (c.isDirectory() && fs.existsSync(path.join(repo, 'components', c.name, 'bin'))) walk('components/' + c.name + '/bin', true);
    }
    const opening = files.filter((f) => {
      const src = fs.readFileSync(path.join(repo, f), 'utf8');
      return STORAGES_INIT.test(src) || OPENS_OTHERWISE.test(src);
    });
    assert.ok(opening.length >= 30, opening.length + ' tools open the storages');
    const unclassified = opening.filter((f) => !checked.includes(f) && exempt[f] == null);
    assert.deepEqual(unclassified, [], 'a tool that opens the storages must run the key-root check or be exempt with its reason');
    for (const f of [...checked, ...Object.keys(exempt)]) assert.ok(opening.includes(f), f + ' is listed but does not open the storages');
    for (const f of checked) assert.ok(exempt[f] == null, f + ' is both checked and exempt');
    for (const file of checked) {
      const src = fs.readFileSync(path.join(repo, file), 'utf8');
      assert.match(src, /keyRootBeforeTool\(\{ kv: /, file);
      assert.ok(src.indexOf('keyRootBeforeTool') > src.search(STORAGES_INIT), file + ': the check runs once the storages are open');
    }
    for (const file of files.filter((f) => f !== 'bin/master.js')) {
      const src = fs.readFileSync(path.join(repo, file), 'utf8');
      assert.doesNotMatch(src, /keyRootAtBoot|defaultKeyRootGuard|KEY_ROOT_CHECK_ROW|KEY_ROOT_PROGRESS_PREFIX|keyRootProgressRowKey|key-root\/core\//,
        file + ' must not write the key-root row nor a progress row');
    }
    // The two writers of a declared change: `bin/keys.js change-root` only.
    for (const file of files.filter((f) => f !== 'bin/keys.js')) {
      const src = fs.readFileSync(path.join(repo, file), 'utf8');
      assert.doesNotMatch(src, /declareKeyRootChange|settleKeyRootChange/, file + ' must not declare nor settle a change of the key root');
    }
    const keysSrc = fs.readFileSync(path.join(repo, 'bin/keys.js'), 'utf8');
    assert.match(keysSrc, /declareKeyRootChange\(/);
    assert.match(keysSrc, /settleKeyRootChange\(/);
    // The rows of the stored envelopes' keys (`key-root/envelopes/<core>`): the core start and `bin/keys.js rekey-envelopes` only.
    for (const file of files.filter((f) => f !== 'bin/keys.js')) {
      const src = fs.readFileSync(path.join(repo, file), 'utf8');
      assert.doesNotMatch(src, /writeEnvelopesRow|envelopesAtBoot|ENVELOPES_ROW_PREFIX|envelopesRowKey|key-root\/envelopes\//, file + ' must not write the envelopes row');
    }
    assert.match(keysSrc, /writeEnvelopesRow\(/);
  });
});

describe('[KYC] the key-root setup check reads the platform row', () => {
  const run = (values, keyRootRow) => setupChecks({ config: configOf({ 'auth:adminAccessKey': ADMIN, ...values }), certificates: [], pendingMigrations: 0, keyRootRow, now: Date.now() })
    .find((c) => c.id === 'key-root');

  it('[KYC1] match, mismatch, absent, unreadable, not read; the configuration part is kept', () => {
    const set = { 'auth:keyRoot': ROOT };
    const match = run(set, 'match');
    assert.equal(match.status, 'ok');
    assert.match(match.detail, /auth\.keyRoot is set and differs from the admin key\. The platform store row key-root\/check matches/);
    const mismatch = run(set, 'mismatch');
    assert.equal(mismatch.status, 'blocking');
    assert.match(mismatch.detail, /not the one the platform store row key-root\/check records/);
    const absent = run(set, 'absent');
    assert.equal(absent.status, 'warn');
    assert.match(absent.detail, /no key-root\/check row: the next core start records/);
    const unreadable = run(set, 'unreadable');
    assert.equal(unreadable.status, 'warn');
    assert.match(unreadable.detail, /not readable \(written by a later release, or damaged\)/);
    const notRead = run(set, null);
    assert.equal(notRead.status, 'warn');
    assert.match(notRead.detail, /could not be read/);
    // the configuration problem stays (auth.keyRoot unset is blocking on its own), the row adds to it
    const legacyMismatch = run({}, 'mismatch');
    assert.equal(legacyMismatch.status, 'blocking');
    assert.match(legacyMismatch.detail, /auth\.keyRoot is not set/);
    const legacyMatch = run({}, 'match');
    assert.equal(legacyMatch.status, 'blocking');
    assert.match(legacyMatch.detail, /auth\.keyRoot is not set/);
    // not given: the configuration alone, as before
    assert.equal(run(set, undefined).detail, 'auth.keyRoot is set and differs from the admin key.');
    // no root at all: no check
    assert.equal(setupChecks({ config: configOf({}), certificates: [], pendingMigrations: 0, keyRootRow: 'no-root', now: Date.now() }).find((c) => c.id === 'key-root'), undefined);
    for (const c of [match, mismatch, absent, unreadable, notRead, legacyMismatch]) {
      for (const s of [ROOT, ADMIN]) assert.ok(!c.detail.includes(s), c.detail);
    }
  });
});
