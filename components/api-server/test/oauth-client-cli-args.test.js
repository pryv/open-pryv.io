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

const path = require('path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('child_process');
const cuid = require('cuid');
const { childTestEnv } = require('test-helpers');

const CLI = path.resolve(__dirname, '../../../bin/oauth-client.js');
const REPO_ROOT = path.resolve(__dirname, '../../../');

function runCli (args) {
  // What the --config file leaves out comes from this process, not the defaults.
  const i = args.indexOf('--config');
  const res = spawnSync('node', [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...childTestEnv({ configFile: i === -1 ? undefined : args[i + 1] }) },
    timeout: 30000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[OCCF] bin/oauth-client.js --config', function () {
  this.timeout(60000);

  let tmpDir, hostConfig;
  before(() => {
    // The platform engine named in this file exists nowhere: a run that reads
    // the file stops at the storage init, before any store is reached.
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-client-cli-'));
    hostConfig = path.join(tmpDir, 'host-config-' + cuid.slug() + '.yml');
    fs.writeFileSync(hostConfig, `
auth:
  adminAccessKey: oauth-client-cli-test-key
storages:
  base:
    engine: sqlite
  platform:
    engine: occfgnoengine
  engines:
    sqlite:
      path: ${path.join(tmpDir, 'users')}
`);
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('[OCCF2] --help says every command takes --config <file>', () => {
    const res = runCli(['--help']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Every command takes --config <file>/);
  });

  it('[OCCF3] bind, unbind and show load the --config file (its platform engine is the one refused)', () => {
    for (const args of [['bind', 'Cli.cfg', '--username', 'alice'], ['unbind', 'Cli.cfg'], ['show', 'Cli.cfg']]) {
      const res = runCli([...args, '--config', hostConfig]);
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      assert.doesNotMatch(res.stderr, /unknown flag/);
      assert.match(res.stderr, /Unknown storage engine "occfgnoengine"/, args[0] + ': ' + res.stderr);
    }
  });

  it('[OCCF4] a --config file that does not exist, or --config without a file, is refused, exit 1', () => {
    let res = runCli(['bind', 'Cli.cfg', '--username', 'alice', '--config', path.join(tmpDir, 'no-such-file.yml')]);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /--config: file not found/);
    res = runCli(['unbind', 'Cli.cfg', '--config', '--force']);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /--config: file not found: --force/);
  });
});
