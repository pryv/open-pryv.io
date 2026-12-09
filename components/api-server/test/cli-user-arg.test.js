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
/* global assert */

/**
 * [CUAR] The per-account operator tools refuse `--user` without a value
 * (given last, or followed by another option) instead of running on every
 * account of the core: a forgotten name must not turn a one-account rewrite
 * or revocation into a core-wide one. Refused before any storage is opened.
 */

const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');

const ROOT = path.resolve(__dirname, '../../../');

function runCli (file, args) {
  const res = spawnSync('node', [path.join(ROOT, 'bin', file), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...childStorageEngineEnv() },
    encoding: 'utf8',
    timeout: 60000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[CUAR] operator tools: `--user` needs a value', function () {
  this.timeout(0);

  const writers = [
    'hfs-author-scrub.js', 'cmc-scrub-credentials.js', 'events-stamp-backfill.js',
    'gather-former-series.js', 'hfs-duration-repair.js'
  ];

  it('[CUAR1] the rewriting tools refuse `--user` given last, and write nothing', () => {
    for (const file of writers) {
      const res = runCli(file, ['--user']);
      assert.strictEqual(res.status, 1, file + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /--user needs a username/, file);
      assert.doesNotMatch(res.stdout, /users scanned/, file);
    }
  });

  it('[CUAR2] `--revoke --user` and `--user --dry-run` are refused (the next option is not a name)', () => {
    for (const args of [['--revoke', '--user'], ['--user', '--dry-run']]) {
      const res = runCli('hfs-author-scrub.js', args);
      assert.strictEqual(res.status, 1, args.join(' ') + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /--user needs a username/);
      assert.doesNotMatch(res.stdout, /accesses revoked/);
    }
  });

  it('[CUAR3] the read-only tools refuse it too', () => {
    const audit = runCli('access-scope-audit.js', ['--user']);
    assert.strictEqual(audit.status, 1, audit.stdout + audit.stderr);
    assert.match(audit.stderr, /--user needs a username/);
    const check = runCli('integrity-check.js', ['--user']);
    assert.strictEqual(check.status, 1, check.stdout + check.stderr);
    assert.match(check.stderr, /--user needs a user id/);
  });
});
