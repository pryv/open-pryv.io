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
 * [MGCF] bin/migrate.js and bin/migrate-platform.js take `--config <file>` as
 * their siblings do: a host-config file the core layers on top. A missing
 * file (or `--config` without one) is refused before anything is opened:
 * boiler would skip it silently and the tool would act on the default store.
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { childTestEnv } = require('test-helpers');

const ROOT = path.resolve(__dirname, '../../../');

function runCli (file, args) {
  // The stores the --config file leaves out are this process's, not the defaults.
  const i = args.indexOf('--config');
  const res = spawnSync('node', [path.join(ROOT, 'bin', file), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...childTestEnv({ configFile: i === -1 ? undefined : args[i + 1] }) },
    timeout: 60000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[MGCF] migrate tools: --config <file>', function () {
  this.timeout(120000);

  let tmpDir, hostConfig;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-cli-config-'));
    hostConfig = path.join(tmpDir, 'host-config.yml');
    fs.writeFileSync(hostConfig, 'auth:\n  adminAccessKey: migrate-cli-config-test-key\n');
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('[MGCF1] --help of both tools lists --config', () => {
    for (const file of ['migrate.js', 'migrate-platform.js']) {
      const res = runCli(file, ['--help']);
      assert.strictEqual(res.status, 0, file + ': ' + res.stdout + res.stderr);
      assert.match(res.stdout, /--config <file>/, file);
    }
  });

  it('[MGCF2] a --config file that does not exist, or a --config without a file, is refused, exit 1', () => {
    const missing = path.join(tmpDir, 'no-such-file.yml');
    for (const [file, args, pattern] of [
      ['migrate.js', ['status', '--config', missing], /--config: file not found/],
      ['migrate.js', ['status', '--config'], /--config requires a file/],
      ['migrate-platform.js', ['--from', 'rqlite', '--to', 'postgresql', '--dry-run', '--config', missing], /--config: file not found/],
      ['migrate-platform.js', ['--from', 'rqlite', '--to', 'postgresql', '--dry-run', '--config'], /--config requires a file/]
    ]) {
      const res = runCli(file, args);
      assert.strictEqual(res.status, 1, file + ' ' + args.join(' ') + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, pattern, file + ' ' + args.join(' '));
    }
  });

  it('[MGCF3] migrate.js reads --config and its file as an option, not an unknown flag', () => {
    // No command: the usage error comes before any storage is opened.
    const res = runCli('migrate.js', ['--config', hostConfig]);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.doesNotMatch(res.stderr, /Unknown flag/);
    assert.match(res.stderr, /Usage:/);
  });
});
