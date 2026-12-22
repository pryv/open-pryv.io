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
/* global initTests, initCore, coreRequest, assert */

/**
 * `bin/keys.js` and the key-root check of the command-line tools on this
 * engine's stores: `status` says where each key comes from and prints no key,
 * `pin` writes the dedicated keys to a protected file only, a tool run with
 * a key root that is not the platform's refuses before acting and never
 * writes the row, and `GET /system/setup/checks` reports the row.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');
const { getConfigSync } = require('@pryv/boiler');
const { childTestEnv } = require('test-helpers');
const { keyRootAtBoot, KEY_ROOT_CHECK_ROW } = require('business/src/keys/keyRootGuard.ts');
const { keyRootCheck } = require('business/src/keys/keyRoot.ts');
const { deriveKey } = require('business/src/acme/AtRestEncryption.ts');
const { ledgerKey, LEDGER_KEY_PURPOSE } = require('business/src/erasureLedger/index.ts');
const { TOTP_KEY_PURPOSE } = require('business/src/mfa/totpKeys.ts');
const { IDENTITY_KEY_PURPOSE } = require('business/src/autoDeletion/state.ts');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const OTHER_ROOT = 'another-key-root-for-the-cli-' + 'kEy5'.repeat(6);

function runCli (file, args, env = {}) {
  const res = spawnSync('node', [path.join(REPO_ROOT, 'bin', file), ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...childTestEnv(), ...env },
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 1e8
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/** Every form a key value could take in an output. */
function forms (buf) {
  return [buf.toString('base64'), buf.toString('hex'), buf.toString('base64url')];
}

describe('[KYA] bin/keys.js and the key-root check of the tools', function () {
  this.timeout(0);

  let platformDB, adminKey, tmp, secrets, row;

  before(async function () {
    await initTests();
    await initCore();
    platformDB = require('storages').platformDB;
    const config = getConfigSync();
    adminKey = config.get('auth:adminAccessKey');
    assert.equal(config.get('auth:keyRoot'), adminKey, 'the test configuration sets the key root to its admin key');
    // The row, as the master's start writes it for this configuration.
    await keyRootAtBoot({ kv: platformDB, config, coreId: 'single', log: () => {}, warn: () => {} });
    row = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    assert.ok(row != null);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-cli-'));
    secrets = [adminKey, OTHER_ROOT];
    for (const label of [LEDGER_KEY_PURPOSE, TOTP_KEY_PURPOSE, IDENTITY_KEY_PURPOSE, 'access-token-hash-v1', 'store-key-hash-v1']) {
      secrets.push(...forms(deriveKey(adminKey, label)), ...forms(deriveKey(OTHER_ROOT, label)));
    }
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function assertNoSecret (text, what) {
    for (const s of secrets) assert.ok(!text.includes(s), what + ' prints a secret');
  }

  it('[KYA1] `status`: per purpose where the key comes from, the check value and the row state; no key printed', () => {
    // Without auth.keyRoot (the legacy derivation, which a core refuses): status still runs, to show the state.
    const legacy = { auth__keyRoot: '' };
    const res = runCli('keys.js', ['status'], legacy);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Key root: auth\.adminAccessKey \(legacy: auth\.keyRoot is not set\), check value [0-9a-f]{16}/);
    assert.ok(res.stdout.includes(keyRootCheck(adminKey)));
    assert.match(res.stdout, /Platform store row key-root\/check: match/);
    for (const id of ['access-tokens', 'totp', 'transfer-identity', 'transfer-links', 'erasure-ledger', 'store-key-hashes', 'observability', 'platform-config-secrets']) {
      assert.match(res.stdout, new RegExp('^  ' + id + ': ', 'm'), id);
    }
    assert.ok(res.stdout.includes('key id ' + ledgerKey(getConfigSync()).keyId), 'the ledger key id');
    assertNoSecret(res.stdout + res.stderr, 'status');
    const json = runCli('keys.js', ['status', '--json'], legacy);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.platformRow, 'match');
    assert.equal(parsed.root.source, 'adminAccessKey');
    // the test configuration's root (its admin key): the same check value, from auth.keyRoot
    const configured = JSON.parse(runCli('keys.js', ['status', '--json']).stdout);
    assert.deepEqual([configured.root.source, configured.platformRow], ['keyRoot', 'match']);
    assertNoSecret(json.stdout, 'status --json');
    assert.equal(runCli('keys.js', ['status'], { auth__keyRoot: OTHER_ROOT }).status, 2, 'exit 2 on a mismatch');
    assert.equal(runCli('keys.js', ['bogus']).status, 1);
    // a store that cannot be reached: exit 1, the row not read, the purposes still listed
    const down = runCli('keys.js', ['status', '--json'], { storages__engines__rqlite__url: 'http://127.0.0.1:9' });
    assert.equal(down.status, 1, down.stdout + down.stderr);
    const downParsed = JSON.parse(down.stdout);
    assert.equal(downParsed.platformRow, 'not-read');
    assert.ok(downParsed.purposes.length > 5);
    assertNoSecret(down.stdout + down.stderr, 'status, store down');
  });

  it('[KYA2] `pin`: the dedicated keys in a new 0600 file only; the pinned purposes keep their key ids once the root changes; refused unless the row matches', async () => {
    const out = path.join(tmp, 'pin.yml');
    const res = runCli('keys.js', ['pin', '--out', out]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    const text = fs.readFileSync(out, 'utf8');
    assert.ok(text.includes('check value is ' + keyRootCheck(adminKey)), 'the file names its root by check value');
    const fragment = yaml.load(text);
    const totp = fragment.services.mfa.methods.totp.secretsKey;
    const ledger = fragment.accountErasure.ledger.hmacKey;
    // all three by default: the links mailed before keep verifying
    const identity = fragment.account.autoDeletion.transfer.identitySecretsKey;
    assert.equal(identity, deriveKey(adminKey, IDENTITY_KEY_PURPOSE).toString('base64'));
    assert.equal(totp, deriveKey(adminKey, TOTP_KEY_PURPOSE).toString('base64'));
    assert.equal(ledger, deriveKey(adminKey, LEDGER_KEY_PURPOSE).toString('base64'));
    assertNoSecret(res.stdout + res.stderr, 'pin');
    assert.doesNotMatch(res.stdout, /stop verifying/);
    assert.match(res.stdout, /A core joined later gets them from its bootstrap bundle/);
    // --include-identity: still accepted; with --purposes it adds the identity key
    const outId = path.join(tmp, 'pin-identity.yml');
    const withId = runCli('keys.js', ['pin', '--out', outId, '--purposes', 'erasure-ledger', '--include-identity']);
    assert.equal(withId.status, 0, withId.stdout + withId.stderr);
    const withIdFragment = yaml.load(fs.readFileSync(outId, 'utf8'));
    assert.equal(withIdFragment.account.autoDeletion.transfer.identitySecretsKey, identity);
    assert.equal(withIdFragment.services, undefined);
    assertNoSecret(withId.stdout + withId.stderr, 'pin --include-identity');
    const outPurposes = path.join(tmp, 'pin-x.yml');
    const viaPurposes = runCli('keys.js', ['pin', '--out', outPurposes, '--purposes', 'transfer-identity']);
    assert.equal(viaPurposes.status, 0, viaPurposes.stdout + viaPurposes.stderr);
    assert.deepEqual(Object.keys(yaml.load(fs.readFileSync(outPurposes, 'utf8'))), ['account']);
    const unknown = runCli('keys.js', ['pin', '--out', path.join(tmp, 'pin-y.yml'), '--purposes', 'access-tokens']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /not a purpose that can be pinned: access-tokens/);
    // never overwritten
    const again = runCli('keys.js', ['pin', '--out', out]);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /exists/);
    assert.equal(runCli('keys.js', ['pin']).status, 1, '--out is required');

    // status --pin-file: made from the platform's root; a file naming another root is flagged (exit 2)
    const checked = runCli('keys.js', ['status', '--pin-file', out]);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /made from the root with check value [0-9a-f]{16}, the root this platform recorded/);
    assert.match(checked.stdout, /services\.mfa\.methods\.totp\.secretsKey: not in effect here/);
    const foreign = path.join(tmp, 'pin-foreign.yml');
    fs.writeFileSync(foreign, text.replace(keyRootCheck(adminKey), keyRootCheck(OTHER_ROOT)), { mode: 0o600 });
    const flagged = runCli('keys.js', ['status', '--pin-file', foreign]);
    assert.equal(flagged.status, 2, flagged.stdout + flagged.stderr);
    assert.match(flagged.stdout, /NOT the root this platform recorded: do not apply it here/);
    assertNoSecret(checked.stdout + flagged.stdout, 'status --pin-file');
    // a damaged pin file: refused by position only, never with the YAML error's quote of the lines (keys included)
    const broken = path.join(tmp, 'pin-broken.yml');
    fs.writeFileSync(broken, text.replace(totp, totp + '\n\t- broken: ['), { mode: 0o600 });
    const damaged = runCli('keys.js', ['status', '--pin-file', broken]);
    assert.equal(damaged.status, 1, damaged.stdout + damaged.stderr);
    assert.match(damaged.stderr, /--pin-file is not valid YAML \(line \d+\)/);
    assert.ok(!(damaged.stdout + damaged.stderr).includes(totp), 'the TOTP key is not quoted');
    assert.ok(!(damaged.stdout + damaged.stderr).includes(ledger), 'the ledger key is not quoted');
    assertNoSecret(damaged.stdout + damaged.stderr, 'status --pin-file (damaged)');

    // The pinned settings, then another root: the ledger keeps its key id, the pinned purposes are dedicated.
    const pinnedEnv = {
      services__mfa__methods__totp__secretsKey: totp,
      account__autoDeletion__transfer__identitySecretsKey: identity,
      accountErasure__ledger__hmacKey: ledger
    };
    const status = runCli('keys.js', ['status'], { ...pinnedEnv, auth__keyRoot: OTHER_ROOT });
    assert.equal(status.status, 2, 'the root is not the platform\'s');
    assert.ok(status.stdout.includes('key id ' + ledgerKey(getConfigSync()).keyId), status.stdout);
    for (const id of ['totp', 'transfer-identity', 'erasure-ledger']) assert.match(status.stdout, new RegExp('^  ' + id + ': dedicated key', 'm'), id);
    const pinnedHere = runCli('keys.js', ['status', '--pin-file', out], pinnedEnv);
    assert.equal(pinnedHere.status, 0);
    assert.match(pinnedHere.stdout, /erasure-ledger: dedicated key \(accountErasure\.ledger\.hmacKey\), pinned/);
    assert.match(pinnedHere.stdout, /accountErasure\.ledger\.hmacKey: in effect here/);
    // a pinned purpose is left out of the next pin
    const out2 = path.join(tmp, 'pin2.yml');
    const skipped = runCli('keys.js', ['pin', '--out', out2, '--purposes', 'erasure-ledger'], pinnedEnv);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stdout, /already set, left as it is/);
    assert.ok(!fs.existsSync(out2));

    const refused = runCli('keys.js', ['pin', '--out', path.join(tmp, 'pin3.yml')], { auth__keyRoot: OTHER_ROOT });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /bin\/keys\.js pin: the key root of this configuration is not the one/);
    assert.ok(!fs.existsSync(path.join(tmp, 'pin3.yml')), 'nothing written');

    // No row yet: refused unless --unverified-root; an unreadable row: refused.
    await platformDB.deletePlatformKv(KEY_ROOT_CHECK_ROW);
    try {
      const absent = runCli('keys.js', ['pin', '--out', path.join(tmp, 'pin4.yml')]);
      assert.equal(absent.status, 1);
      assert.match(absent.stderr, /has not recorded its key root yet/);
      assert.ok(!fs.existsSync(path.join(tmp, 'pin4.yml')));
      const unverified = runCli('keys.js', ['pin', '--out', path.join(tmp, 'pin5.yml'), '--unverified-root']);
      assert.equal(unverified.status, 0, unverified.stdout + unverified.stderr);
      assert.match(unverified.stdout, /checked against nothing/);
      assert.equal(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW), null, 'pin wrote the row');
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, 'not json');
      const unreadable = runCli('keys.js', ['pin', '--out', path.join(tmp, 'pin6.yml'), '--unverified-root']);
      assert.equal(unreadable.status, 1);
      assert.match(unreadable.stderr, /cannot be checked against the platform row \(unreadable\)/);
      assert.ok(!fs.existsSync(path.join(tmp, 'pin6.yml')));
    } finally {
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, row);
    }
  });

  it('[KYA3] the tools that derive keys from the root refuse a root that is not the platform\'s, and never write the row', async () => {
    const env = { auth__keyRoot: OTHER_ROOT };
    const cases = [
      ['access-tokens.js', ['status']],
      ['erasures.js', ['--list']],
      ['migrate.js', ['status']],
      ['platform-config.js', ['list']],
      ['observability.js', ['show']],
      ['integrity-check.js', ['--platform']],
      ['reconcile-user-cores.js', ['--registrations']],
      ['oauth-client.js', ['purge-grants', 'some-client', '--yes']],
      ['mail.js', ['templates', 'list']]
    ];
    for (const [file, args] of cases) {
      const res = runCli(file, args, env);
      assert.equal(res.status, 1, file + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, new RegExp('bin/' + file.replace('.', '\\.') + ': the key root of this configuration is not the one'), file);
      assert.match(res.stderr, /auth\.keyRoot is not the value the data was written under/, file);
      assertNoSecret(res.stdout + res.stderr, file);
    }
    assert.equal(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW), row, 'the row is unchanged');
    // the same tools with the platform's root run
    assert.equal(runCli('access-tokens.js', ['status']).status, 0);
    // a missing row is not written by a tool (the next core start writes it)
    await platformDB.deletePlatformKv(KEY_ROOT_CHECK_ROW);
    try {
      const res = runCli('erasures.js', ['--list'], env);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.equal(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW), null, 'a tool wrote the row');
    } finally {
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, row);
    }
  });

  it('[KRM4] without auth.keyRoot the tools refuse to run (exit 1, the setting and the steps named, no value printed), bin/keys.js status still runs; the row is unchanged', async () => {
    const env = { auth__keyRoot: '' };
    for (const [file, args] of [['access-tokens.js', ['status']], ['erasures.js', ['--list']], ['platform-config.js', ['list']]]) {
      const res = runCli(file, args, env);
      assert.equal(res.status, 1, file + ': ' + res.stdout + res.stderr);
      assert.ok(res.stderr.includes('bin/' + file + ': auth.keyRoot is not set: since '), file + ': ' + res.stderr);
      assert.match(res.stderr, /set auth\.keyRoot to the current value of auth\.adminAccessKey on every core and restart/, file);
      assertNoSecret(res.stdout + res.stderr, file);
    }
    const pin = runCli('keys.js', ['pin', '--out', path.join(tmp, 'pin-unset.yml')], env);
    assert.equal(pin.status, 1, pin.stdout + pin.stderr);
    assert.match(pin.stderr, /bin\/keys\.js pin: auth\.keyRoot is not set: since /);
    assert.ok(!fs.existsSync(path.join(tmp, 'pin-unset.yml')), 'nothing written');
    assert.equal(runCli('keys.js', ['status'], env).status, 0, 'status shows the state');
    assert.equal(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW), row, 'the row is unchanged');
  });

  it('[KYA4] `GET /system/setup/checks`: the key-root check reports the platform row', async () => {
    const app = globalThis.app;
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    const keyRootCheckOf = async () => {
      const res = await coreRequest.get('/system/setup/checks').set('authorization', adminKey);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assertNoSecret(JSON.stringify(res.body), 'the checks');
      return res.body.checks.find((c) => c.id === 'key-root');
    };
    const match = await keyRootCheckOf();
    assert.equal(match.status, 'warn', 'auth.keyRoot equals the admin key in the test configuration');
    assert.match(match.detail, /The platform store row key-root\/check matches/);
    try {
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [keyRootCheck(OTHER_ROOT)], writtenAt: 1, coreId: 'other' }));
      const mismatch = await keyRootCheckOf();
      assert.equal(mismatch.status, 'blocking');
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, 'not json');
      assert.match((await keyRootCheckOf()).detail, /is not readable/);
      await platformDB.deletePlatformKv(KEY_ROOT_CHECK_ROW);
      assert.match((await keyRootCheckOf()).detail, /no key-root\/check row/);
    } finally {
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, row);
    }
  });
});
