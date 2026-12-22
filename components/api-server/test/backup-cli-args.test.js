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

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { childTestEnv } = require('test-helpers');

const CLI = path.resolve(__dirname, '../../../bin/backup.js');
const REPO_ROOT = path.resolve(__dirname, '../../../');

function runCli (args) {
  const env = { ...process.env, ...childTestEnv() };
  delete env.PRYV_BACKUP_PASSPHRASE;
  const res = spawnSync('node', [CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 90000 });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/**
 * [BKUA] bin/backup.js command line: a mistyped option is an error that does
 * nothing (a cron job must not record a backup that was never written).
 */
describe('[BKUA] bin/backup.js command line', function () {
  this.timeout(120000);

  it('[BKUA1] an unknown option exits 1 with the usage on stderr, nothing written; --help exits 0', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-cli-args-'));
    try {
      const out = path.join(dir, 'backup');
      const res = runCli(['--output', out, '--recipent-pubkey', 'k.pem']);
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stderr, /Unknown argument: --recipent-pubkey/);
      assert.match(res.stderr, /Usage: node bin\/backup\.js/);
      assert.doesNotMatch(res.stdout, /Usage:/);
      assert.strictEqual(fs.existsSync(out), false, 'nothing written');
      const restore = runCli(['--restore', out, '--verify-integrty']);
      assert.strictEqual(restore.status, 1, restore.stdout + restore.stderr);
      assert.match(restore.stderr, /Unknown argument: --verify-integrty/);
      const help = runCli(['--help']);
      assert.strictEqual(help.status, 0, help.stdout + help.stderr);
      assert.match(help.stdout, /Usage: node bin\/backup\.js/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[BKUA2] --user without a value is refused (exit 1, nothing written), backup and restore', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-cli-args-'));
    try {
      const out = path.join(dir, 'backup');
      for (const args of [
        ['--output', out, '--user'],
        ['--output', out, '--user', '--no-compress'],
        ['--restore', out, '-u'],
        ['--restore', out, '--user', '--overwrite']
      ]) {
        const res = runCli(args);
        assert.strictEqual(res.status, 1, args.join(' ') + ': ' + res.stdout + res.stderr);
        assert.match(res.stderr, /--user needs a user id/, args.join(' '));
        assert.doesNotMatch(res.stdout, /Backing up|Restoring/, args.join(' '));
        assert.strictEqual(fs.existsSync(out), false, 'nothing written');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
