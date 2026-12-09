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
/* global initTests, initCore, getNewFixture, assert, cuid */

/**
 * [PRCL] bin/platform-pii-rotate.js against a booted core (hashed mode, the
 * test pepper as the new one): `status` and `up --dry-run` count every row
 * kind and write nothing; `--config` is taken like the other per-core tools,
 * a missing file refused; a wrong `--old-pepper` refused before any write.
 * The re-keying itself: platform unit suite and `[PRKE]` (on the engine).
 */

const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');

const ROOT = path.resolve(__dirname, '../../../');
const OLD_PEPPER = crypto.randomBytes(32).toString('base64');

function runCli (args, extraEnv = {}) {
  const res = spawnSync('node', [path.join(ROOT, 'bin/platform-pii-rotate.js'), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...childStorageEngineEnv(), ...extraEnv },
    encoding: 'utf8',
    timeout: 120000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[PRCL] bin/platform-pii-rotate.js CLI', function () {
  this.timeout(0);
  let fixtures, platform, username;

  before(async function () {
    await initTests();
    await initCore();
    platform = await require('platform').getPlatform();
    fixtures = getNewFixture();
    username = 'prcl' + cuid().toLowerCase().slice(1, 10);
    await fixtures.user(username, { email: cuid() + '@prcl.example.com' });
  });

  after(async function () { await fixtures.clean(); });

  it('[PRCL1] status and up --dry-run report every row kind and write nothing', async function () {
    const before = await platform.getAllUserCores?.();
    for (const args of [['status', '--old-pepper', OLD_PEPPER], ['up', '--old-pepper', OLD_PEPPER, '--dry-run']]) {
      const res = runCli(args);
      assert.strictEqual(res.status, 0, args.join(' ') + ': ' + res.stderr);
      assert.match(res.stdout, /DRY-RUN \(no writes\)/);
      for (const kind of ['user-core rows', 'user-unique rows', 'user-indexed rows', 'access-index rows', 'invitation rows', 'external ids']) {
        assert.match(res.stdout, new RegExp(kind), kind);
      }
      assert.match(res.stdout, /dns-record rows: stored in clear, unchanged/);
    }
    if (before != null) assert.deepStrictEqual(await platform.getAllUserCores(), before);
  });

  it('[PRCL2] --config: taken with its file, a missing file refused', function () {
    const missing = runCli(['status', '--old-pepper', OLD_PEPPER, '--config', 'config/no-such-file-prcl.yml']);
    assert.strictEqual(missing.status, 1);
    assert.match(missing.stderr, /--config: file not found/);
    // the file the tests run with (a --config file replaces the NODE_ENV one)
    const res = runCli(['status', '--old-pepper', OLD_PEPPER, '--config', 'config/test-config.yml']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stderr, /Unknown option/);
  });

  it('[PRCL4] a wrong --old-pepper (rows under neither pepper): refused with exit 3, nothing written, status too', async function () {
    // The account's rows are under the test pepper (the real outgoing one);
    // the core is set to a new pepper and given a wrong outgoing one.
    const newPepper = crypto.randomBytes(32).toString('base64');
    const owner = platform.hashFor('username', username);
    const coresBefore = await platform.getAllUserCores();
    const rowsBefore = await require('storages').platformDB.getAllForUser(owner);
    assert.ok(rowsBefore.length > 0);
    for (const args of [['up', '--old-pepper', OLD_PEPPER], ['status', '--old-pepper', OLD_PEPPER], ['up', '--old-pepper', OLD_PEPPER, '--dry-run']]) {
      const res = runCli(args, { platform__piiHmacKey: newPepper });
      assert.strictEqual(res.status, 3, args.join(' ') + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /no platform row found under --old-pepper nor under the new pepper for \d+ of \d+ account\(s\): /);
      assert.match(res.stderr, /Nothing written/);
      assert.doesNotMatch(res.stdout, /done\.|DRY-RUN/);
    }
    assert.deepStrictEqual(await platform.getAllUserCores(), coresBefore);
    assert.deepStrictEqual(await require('storages').platformDB.getAllForUser(owner), rowsBefore);
    assert.strictEqual(await require('storages').platformDB.getUserCore(new (require('platform/src/PiiHasher.ts').PiiHasher)(newPepper).hashFor('username', username)), null);
  });

  it('[PRCL3] --help says a rotation leaves DNS records as they are', function () {
    const res = runCli(['--help']);
    assert.strictEqual(res.status, 0);
    assert.match(res.stdout, /DNS records are stored in clear: a rotation leaves them as they are/);
    assert.doesNotMatch(res.stdout, /Re-add runtime DNS/);
  });
});
