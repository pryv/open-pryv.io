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
const { childStorageEngineEnv } = require('test-helpers');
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
    env: { ...process.env, ...childStorageEngineEnv(), ...env },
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
    assert.ok(config.get('auth:keyRoot') == null || config.get('auth:keyRoot') === '', 'the test configuration sets no key root');
    // The row, as the master's start writes it for this configuration.
    await keyRootAtBoot({ kv: platformDB, config, coreId: 'single', log: () => {}, warn: () => {} });
    row = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    assert.ok(row != null);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-cli-'));
    secrets = [adminKey, OTHER_ROOT];
    for (const label of [LEDGER_KEY_PURPOSE, TOTP_KEY_PURPOSE, IDENTITY_KEY_PURPOSE, 'access-token-hash-v1', 'store-key-hash-v1']) {
      secrets.push(...forms(deriveKey(adminKey, label)));
    }
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function assertNoSecret (text, what) {
    for (const s of secrets) assert.ok(!text.includes(s), what + ' prints a secret');
  }

  it('[KYA1] `status`: per purpose where the key comes from, the check value and the row state; no key printed', () => {
    const res = runCli('keys.js', ['status']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Key root: auth\.adminAccessKey \(legacy: auth\.keyRoot is not set\), check value [0-9a-f]{16}/);
    assert.ok(res.stdout.includes(keyRootCheck(adminKey)));
    assert.match(res.stdout, /Platform store row key-root\/check: match/);
    for (const id of ['access-tokens', 'totp', 'transfer-identity', 'transfer-links', 'erasure-ledger', 'store-key-hashes', 'observability', 'platform-config-secrets']) {
      assert.match(res.stdout, new RegExp('^  ' + id + ': ', 'm'), id);
    }
    assert.ok(res.stdout.includes('key id ' + ledgerKey(getConfigSync()).keyId), 'the ledger key id');
    assertNoSecret(res.stdout + res.stderr, 'status');
    const json = runCli('keys.js', ['status', '--json']);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.platformRow, 'match');
    assert.equal(parsed.root.source, 'adminAccessKey');
    assertNoSecret(json.stdout, 'status --json');
    assert.equal(runCli('keys.js', ['status'], { auth__keyRoot: OTHER_ROOT }).status, 2, 'exit 2 on a mismatch');
    assert.equal(runCli('keys.js', ['bogus']).status, 1);
  });

  it('[KYA2] `pin`: the dedicated keys in a new 0600 file only; the pinned purposes keep their key ids once the root changes; refused on a mismatch', () => {
    const out = path.join(tmp, 'pin.yml');
    const res = runCli('keys.js', ['pin', '--out', out]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    const fragment = yaml.load(fs.readFileSync(out, 'utf8'));
    const totp = fragment.services.mfa.methods.totp.secretsKey;
    const identity = fragment.account.autoDeletion.transfer.identitySecretsKey;
    const ledger = fragment.accountErasure.ledger.hmacKey;
    assert.equal(totp, deriveKey(adminKey, TOTP_KEY_PURPOSE).toString('base64'));
    assert.equal(identity, deriveKey(adminKey, IDENTITY_KEY_PURPOSE).toString('base64'));
    assert.equal(ledger, deriveKey(adminKey, LEDGER_KEY_PURPOSE).toString('base64'));
    assertNoSecret(res.stdout + res.stderr, 'pin');
    assert.match(res.stdout, /claim and decline links/);
    // never overwritten
    const again = runCli('keys.js', ['pin', '--out', out]);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /exists/);
    assert.equal(runCli('keys.js', ['pin']).status, 1, '--out is required');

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
    const pinnedHere = runCli('keys.js', ['status'], pinnedEnv);
    assert.equal(pinnedHere.status, 0);
    assert.match(pinnedHere.stdout, /erasure-ledger: dedicated key \(accountErasure\.ledger\.hmacKey\), pinned/);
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
  });

  it('[KYA3] the tools that derive keys from the root refuse a root that is not the platform\'s, and never write the row', async () => {
    const env = { auth__keyRoot: OTHER_ROOT };
    const cases = [
      ['access-tokens.js', ['status']],
      ['erasures.js', ['--list']],
      ['migrate.js', ['status']],
      ['platform-config.js', ['list']],
      ['observability.js', ['show']],
      ['integrity-check.js', ['--platform']]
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
    assert.equal(match.status, 'warn', 'auth.keyRoot is not set in the test configuration');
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
