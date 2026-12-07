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
/* global initTests, initCore, assert */

/**
 * [CJSO] The command-line tools keep stdout for their output: their logs go to
 * stderr, so `--json` output parses whole even with console logs on (as the
 * production configuration has them).
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');

const ROOT = path.resolve(__dirname, '../../../');
const BIN = path.join(ROOT, 'bin');

function runCli (file, args) {
  const res = spawnSync('node', [path.join(BIN, file), ...args], {
    cwd: ROOT,
    // console logs on at info, as `production-config.yml` has them
    env: { ...process.env, ...childStorageEngineEnv(), LOGS: 'info' },
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 1e8
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[CJSO] command-line tools: logs on stderr, output on stdout', function () {
  this.timeout(0);

  before(async function () {
    await initTests();
    await initCore();
  });

  it('[CJSO1] every tool that starts the configuration sends its console logs to stderr', () => {
    // bin/master.js is the server: its logs are its output
    const tools = fs.readdirSync(BIN).filter((f) => f.endsWith('.js') && f !== 'master.js');
    const missing = [];
    let checked = 0;
    for (const file of tools) {
      const src = fs.readFileSync(path.join(BIN, file), 'utf8');
      if (!src.includes("require('@pryv/boiler').init(")) continue;
      checked++;
      if (!/data: \{ logs: \{ console: \{ stderr: true \} \} \}/.test(src)) missing.push(file);
    }
    assert.ok(checked > 20, checked + ' tools checked');
    assert.deepStrictEqual(missing, []);
  });

  it('[CJSO2] `admin.js limits report --json` and `cmc audit-peers --json`: stdout is the JSON document only', () => {
    for (const args of [['limits', 'report', '--json'], ['cmc', 'audit-peers', '--offline', '--json']]) {
      const res = runCli('admin.js', args);
      assert.ok(res.status === 0 || res.status === 1, args.join(' ') + ': ' + res.stderr);
      // the logs were on, and went to stderr
      assert.match(res.stderr, /\[admin:/, args.join(' '));
      assert.doesNotMatch(res.stdout, /\[admin:/, args.join(' '));
      assert.strictEqual(typeof JSON.parse(res.stdout), 'object', args.join(' '));
    }
  });

  it('[CJSO3] `platform-config.js export`: stdout is the JSON document only', () => {
    const res = runCli('platform-config.js', ['export']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /\[platform-config:/);
    assert.ok(Array.isArray(Object.keys(JSON.parse(res.stdout).entries)));
  });
});
