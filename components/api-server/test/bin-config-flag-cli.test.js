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
const { configFileArg } = require('utils/src/configFileFlag.ts');

const REPO_ROOT = path.resolve(__dirname, '../../../');

function runTool (tool, args, extraEnv = {}) {
  // What the --config file leaves out comes from this process, not the defaults.
  const configFile = configFileArg(args) ?? undefined;
  const res = spawnSync('node', [path.join(REPO_ROOT, 'bin', tool), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...childTestEnv({ configFile }), ...extraEnv },
    timeout: 30000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[BTCF] bin/ tools: a bad --config is refused before the configuration loads', function () {
  this.timeout(60000);

  let tmpDir, hostConfig, missing;
  before(() => {
    // The platform engine named in this file exists nowhere: a run that reads
    // the file stops at the storage init, before any store is reached.
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bin-config-flag-'));
    hostConfig = path.join(tmpDir, 'host-config-' + cuid.slug() + '.yml');
    missing = path.join(tmpDir, 'no-such-file.yml');
    fs.writeFileSync(hostConfig, `
auth:
  adminAccessKey: bin-config-flag-test-key
storages:
  base:
    engine: sqlite
  platform:
    engine: btcfnoengine
  engines:
    sqlite:
      path: ${path.join(tmpDir, 'users')}
`);
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const refused = (tool, args, status, pattern, extraEnv) => {
    const res = runTool(tool, args, extraEnv);
    const what = tool + ' ' + args.join(' ') + ': ';
    assert.strictEqual(res.status, status, what + res.stdout + res.stderr);
    assert.match(res.stderr, pattern, what + res.stderr);
    assert.doesNotMatch(res.stderr, /Unknown storage engine|unknown option|Unknown option/i, what + 'refused before boiler starts');
  };

  it('[BTCF1] keys.js, audit-chain.js, admin.js and the server refuse a missing file in every form, a flag without a file and a repeated flag', () => {
    const cases = [
      ['keys.js', ['status'], 1],
      ['audit-chain.js', ['verify'], 2],
      ['admin.js', ['limits', 'report'], 2],
      ['master.js', [], 1]
    ];
    for (const [tool, args, status] of cases) {
      refused(tool, [...args, '--config', missing], status, /--config: file not found: .*no-such-file\.yml/);
      refused(tool, [...args, '--config=' + missing], status, /--config: file not found: .*no-such-file\.yml/);
      refused(tool, [...args, '--config='], status, /--config requires a file/);
      refused(tool, [...args, '--config', hostConfig, '--config=' + hostConfig], status, /--config: given 2 times/);
      refused(tool, args, status, /--config: file not found: .*\(the environment's config\)/, { config: missing });
    }
    // The tools that parse --config themselves keep refusing a flag followed by another one.
    refused('keys.js', ['status', '--config', '--json'], 1, /--config requires a file/);
  });

  it('[BTCF2] dns-records.js, which never checked --config, and certificates.js refuse a missing file too', () => {
    refused('dns-records.js', ['list', '--config', missing], 1, /--config: file not found/);
    refused('dns-records.js', ['list'], 1, /--config: file not found/, { config: missing });
    refused('certificates.js', ['status', '--config', missing], 1, /--config: file not found/);
    refused('certificates.js', ['drop', '--yes', '--config=' + missing], 1, /--config: file not found/);
  });

  it('[BTCF3] --config=<file> loads the file, as --config <file> does (its platform engine is the one refused)', () => {
    for (const [tool, args] of [['dns-records.js', ['list']], ['platform-backloop-cleanup.js', []]]) {
      for (const flag of [['--config', hostConfig], ['--config=' + hostConfig]]) {
        const res = runTool(tool, [...args, ...flag]);
        const what = tool + ' ' + flag.join(' ') + ': ';
        assert.strictEqual(res.status, 1, what + res.stdout + res.stderr);
        assert.doesNotMatch(res.stderr, /unknown option/i, what + res.stderr);
        assert.match(res.stderr, /Unknown storage engine "btcfnoengine"/, what + res.stderr);
      }
    }
  });

  it('[BTCF4] bootstrap.js: every command refuses a bad --config before the configuration loads, and takes --config <file> and --config=<file>', () => {
    const commands = [
      ['new-core', '--id', 'core-x', '--ip', '203.0.113.9'],
      ['reissue-cert', 'core-x'],
      ['request-cert', '--token-file', missing],
      ['remove-core', 'core-x'],
      ['init-ca-holder'],
      ['list-tokens'],
      ['applied-index']
    ];
    for (const args of commands) {
      refused('bootstrap.js', [...args, '--config', missing], 1, /--config: file not found: .*no-such-file\.yml/);
      refused('bootstrap.js', [...args, '--config=' + missing], 1, /--config: file not found: .*no-such-file\.yml/);
      refused('bootstrap.js', [...args, '--config='], 1, /--config requires a file/);
      refused('bootstrap.js', [...args, '--config', hostConfig, '--config=' + hostConfig], 1, /--config: given 2 times/);
      refused('bootstrap.js', args, 1, /--config: file not found: .*\(the environment's config\)/, { config: missing });
    }
    // Wherever the flag stands (before the command, between the command and its core id), a missing file is refused.
    refused('bootstrap.js', ['--config', missing, 'remove-core', 'core-x'], 1, /--config: file not found: .*no-such-file\.yml/);
    refused('bootstrap.js', ['remove-core', '--config=' + missing, 'core-x'], 1, /--config: file not found: .*no-such-file\.yml/);
    // The file is read: remove-core stops at the platform engine it names. The flag takes no positional with it.
    for (const flag of [['--config', hostConfig], ['--config=' + hostConfig]]) {
      for (const args of [['remove-core', 'core-x', ...flag], [...flag, 'remove-core', 'core-x'], ['remove-core', ...flag, 'core-x']]) {
        const res = runTool('bootstrap.js', args);
        const what = 'bootstrap.js ' + args.join(' ') + ': ';
        assert.strictEqual(res.status, 1, what + res.stdout + res.stderr);
        assert.doesNotMatch(res.stderr, /not an option|Usage:|needs a core id/i, what + res.stderr);
        assert.match(res.stderr, /Unknown storage engine "btcfnoengine"/, what + res.stderr);
      }
    }
  });
});
