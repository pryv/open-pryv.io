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
/* global assert, initTests */

/**
 * [CTEV] `childTestEnv()` (test-helpers): a process a test starts with
 * `--config <file>` loads that file instead of config/test-config.yml, so the
 * connection settings of the test process (rqlite, PostgreSQL, the broker)
 * must reach it through the environment, or it would use the default ports
 * of another checkout running side by side.
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');
const { getConfigUnsafe } = require('@pryv/boiler');
const { childTestEnv, childStorageEngineEnv } = require('test-helpers');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const PROBE = path.join(__dirname, 'support/configProbe.js');
const KEYS = [
  'storages:engines:rqlite:url',
  'storages:engines:rqlite:raftPort',
  'storages:engines:postgresql:host',
  'storages:engines:postgresql:port',
  'storages:engines:postgresql:database',
  'storages:engines:postgresql:user',
  'tcpBroker:port'
];

/** The values the probe resolves for `KEYS`, started with `--config <file>` in `env`. */
function probe (configFile, env) {
  const res = spawnSync(process.execPath, [PROBE, '--config', configFile], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...env, PROBE_KEYS: JSON.stringify(KEYS) },
    timeout: 30000
  });
  assert.strictEqual(res.status, 0, (res.stdout || '') + (res.stderr || ''));
  const line = /^PROBE=(.*)$/m.exec(res.stdout || '');
  assert.ok(line, (res.stdout || '') + (res.stderr || ''));
  return JSON.parse(line[1]);
}

/** This environment without any storage or broker setting: what the files alone give a child. */
function bareEnv () {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !k.startsWith('storages__') && !k.startsWith('tcpBroker__') && k !== 'DATABASE_URL'));
}

describe('[CTEV] the environment of a process started by a test', function () {
  this.timeout(60000);

  let tmpDir, noStorageFile, config;
  before(async () => {
    await initTests();
    config = getConfigUnsafe(true);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-test-env-'));
    noStorageFile = path.join(tmpDir, 'host-config.yml');
    fs.writeFileSync(noStorageFile, 'auth:\n  adminAccessKey: child-test-env-key\n');
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('[CTEV1] a child on a --config file without storage keys reaches the rqlite, PostgreSQL and broker of this process', () => {
    const got = probe(noStorageFile, { ...bareEnv(), ...childTestEnv({ configFile: noStorageFile }) });
    for (const key of KEYS) {
      assert.strictEqual(String(got[key]), String(config.get(key)), key);
    }
  });

  it('[CTEV2] without it, the same child takes config/default-config.yml: the settings of a checkout with the default ports', () => {
    const defaults = yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8'));
    const got = probe(noStorageFile, bareEnv());
    assert.strictEqual(got['storages:engines:rqlite:url'], defaults.storages.engines.rqlite.url);
    assert.strictEqual(got['storages:engines:postgresql:port'], defaults.storages.engines.postgresql.port);
    assert.strictEqual(got['tcpBroker:port'], defaults.tcpBroker.port);
  });

  it('[CTEV3] a key the --config file sets is left to that file; the others still come from this process', () => {
    const file = path.join(tmpDir, 'own-rqlite.yml');
    fs.writeFileSync(file, 'storages:\n  engines:\n    rqlite:\n      url: http://127.0.0.1:9\n');
    const env = childTestEnv({ configFile: file });
    assert.ok(!('storages__engines__rqlite__url' in env), JSON.stringify(env));
    const got = probe(file, { ...bareEnv(), ...env });
    assert.strictEqual(got['storages:engines:rqlite:url'], 'http://127.0.0.1:9');
    assert.strictEqual(String(got['storages:engines:postgresql:port']), String(config.get('storages:engines:postgresql:port')));
    assert.strictEqual(String(got['tcpBroker:port']), String(config.get('tcpBroker:port')));
  });

  it('[CTEV4] the engines travel with the connection settings, no password or other secret does, and childStorageEngineEnv is the same function', () => {
    const env = childTestEnv();
    assert.strictEqual(childStorageEngineEnv, childTestEnv);
    assert.strictEqual(env.storages__base__engine, String(config.get('storages:base:engine')));
    assert.strictEqual(env.storages__engines__rqlite__url, String(config.get('storages:engines:rqlite:url')));
    for (const name of Object.keys(env)) {
      assert.doesNotMatch(name.split('__').pop(), /pass(word)?|secret|token|key$/i, name);
    }
  });
});
