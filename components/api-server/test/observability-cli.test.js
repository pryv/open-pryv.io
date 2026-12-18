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

const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const cuid = require('cuid');

const CLI = path.resolve(__dirname, '../../../bin/observability.js');

function runCli (args, extraEnv = {}) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv(), ...extraEnv },
    encoding: 'utf8',
    timeout: 30000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[OBCLI] bin/observability.js CLI', () => {
  let platform;

  before(async function () {
    this.timeout(30000);
    await initTests();
    await initCore();
    const { getPlatform } = require('platform');
    platform = await getPlatform();
  });

  async function cleanup () {
    const rows = await platform._db?.getAllObservabilityValues?.() ||
      await require('storages').platformDB.getAllObservabilityValues();
    for (const { key } of rows) {
      await require('storages').platformDB.deleteObservabilityValue(key);
    }
  }

  afterEach(async () => {
    await cleanup();
  });

  it('[OC01] --help prints usage and exits 0', () => {
    const res = runCli(['--help']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /Usage:/);
    assert.match(res.stdout, /set-endpoint/);
    assert.match(res.stdout, /set-header/);
  });

  it('[OC02] show on a fresh cluster reports unset', () => {
    const res = runCli(['show']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /enabled:\s+false/);
    assert.match(res.stdout, /otlp endpoint:\s+\(unset\)/);
    assert.match(res.stdout, /otlp headers:\s+none sent by this core/);
    assert.match(res.stdout, /stored headers:\s+none/);
  });

  it('[OC03] set-endpoint + set-header + enable round-trip, secrets never echoed', async () => {
    const apiKey = 'test-key-' + cuid() + '-01234567890123456789';

    // Without an endpoint, `enable` must warn but still succeed.
    const enableBefore = runCli(['enable']);
    assert.strictEqual(enableBefore.status, 0, enableBefore.stderr);
    assert.match(enableBefore.stderr, /no endpoint is set/);

    const endpointRes = runCli(['set-endpoint', 'https://otlp.eu01.example.test']);
    assert.strictEqual(endpointRes.status, 0, endpointRes.stderr);

    const headerRes = runCli(['set-header', 'api-key', apiKey]);
    assert.strictEqual(headerRes.status, 0, headerRes.stderr);
    assert.match(headerRes.stdout, /encrypted at rest/);

    const showRes = runCli(['show']);
    assert.match(showRes.stdout, /enabled:\s+true/);
    assert.match(showRes.stdout, /otlp endpoint:\s+https:\/\/otlp\.eu01\.example\.test/);
    assert.match(showRes.stdout, /otlp headers:\s+1 sent by this core/);
    assert.match(showRes.stdout, /stored headers:\s+set, 1 header\(s\), fingerprint [0-9a-f]{8}, bound to its endpoint, which is the one in effect here/);
    // Neither a name nor the credential in `show` output.
    assert.doesNotMatch(showRes.stdout, /api-key/);
    assert.doesNotMatch(showRes.stdout, new RegExp(apiKey));
    assert.doesNotMatch(showRes.stderr, new RegExp(apiKey));
  });

  it('[OC04] set-endpoint rejects a malformed URL', () => {
    const res = runCli(['set-endpoint', 'not-a-url']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /not a valid URL/);
  });

  it('[OC05] set-endpoint refuses a non-HTTPS remote destination', () => {
    const res = runCli(['set-endpoint', 'http://otlp.example.test']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /refusing cleartext telemetry/);
  });

  it('[OC06] set-endpoint allows a plain-HTTP local collector', () => {
    // The usual zero-egress deployment: an OpenTelemetry Collector on the
    // same host, inside the operator's trust boundary.
    const res = runCli(['set-endpoint', 'http://localhost:4318']);
    assert.strictEqual(res.status, 0, res.stderr);
    const show = runCli(['show']);
    assert.match(show.stdout, /otlp endpoint:\s+http:\/\/localhost:4318/);
  });

  it('[OC09] set-endpoint allows a plain-HTTP collector on the container bridge', () => {
    // The sidecar shape the zero-egress guidance actually describes: the
    // collector is a separate container, so the core reaches it on the
    // bridge gateway rather than on loopback. Same trust boundary, no
    // certificate needed for a hop that never crosses a network.
    const res = runCli(['set-endpoint', 'http://172.17.0.1:4318']);
    assert.strictEqual(res.status, 0, res.stderr);
    const show = runCli(['show']);
    assert.match(show.stdout, /otlp endpoint:\s+http:\/\/172\.17\.0\.1:4318/);
  });

  it('[OC10] set-endpoint still refuses cleartext just outside private space', () => {
    // 172.15/16 and 172.32/16 bracket RFC1918's 172.16/12: an off-by-one in
    // the range check would open cleartext to the public internet.
    for (const url of ['http://172.15.0.1:4318', 'http://172.32.0.1:4318']) {
      const res = runCli(['set-endpoint', url]);
      assert.notStrictEqual(res.status, 0, url + ' must be refused');
      assert.match(res.stderr, /not host-local/);
    }
  });

  it('[OC07] clear-headers removes stored credentials', () => {
    runCli(['set-header', 'api-key', 'some-value-0123456789']);
    const clearRes = runCli(['clear-headers']);
    assert.strictEqual(clearRes.status, 0, clearRes.stderr);
    const show = runCli(['show']);
    assert.match(show.stdout, /stored headers:\s+none/);
  });

  it('[OC11] a write that this core\'s local value overrides succeeds and says so', () => {
    // A local endpoint (here from the environment, a configuration source like the files) wins.
    const local = { observability__otlp__endpoint: 'https://local-otlp.example.test' };
    const res = runCli(['set-endpoint', 'https://otlp.example.test'], local);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stderr, /observability\.otlp\.endpoint, which wins/);
    assert.match(res.stderr, /keeps its local value/);
    // without a local value: no warning
    const plain = runCli(['set-endpoint', 'https://otlp.example.test']);
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.doesNotMatch(plain.stderr, /which wins/);
    // a local `enabled: false` always wins
    const enable = runCli(['enable'], { observability__enabled: 'false' });
    assert.strictEqual(enable.status, 0, enable.stderr);
    assert.match(enable.stderr, /observability\.enabled: false, which wins/);
  });

  it('[OC12] set-header never copies this core\'s local headers into the store', async () => {
    const localValue = 'local-secret-' + cuid();
    const res = runCli(['set-header', 'api-key', 'stored-value-0123456789'],
      { observability__otlp__headers: JSON.stringify({ 'x-local': localValue }) });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stderr, /observability\.otlp\.headers, which wins/);
    // read without the local value: only the stored header
    const show = runCli(['show']);
    assert.match(show.stdout, /stored headers:\s+set, 1 header\(s\)/);
    assert.equal((await platform.getStoredObservabilityHeaders())['x-local'], undefined);
  });

  it('[OC14] show flags a stored header equal to this core\'s local one (as an earlier set-header copied it), value never printed', () => {
    const value = 'copied-secret-' + cuid();
    // stored as the earlier release did: the local value written to the store
    assert.strictEqual(runCli(['set-header', 'x-local', value]).status, 0);
    const local = { observability__otlp__headers: JSON.stringify({ 'x-local': value }) };
    const flagged = runCli(['show'], local);
    assert.strictEqual(flagged.status, 0, flagged.stderr);
    assert.match(flagged.stdout, /stored headers equal to this core's local value: 1/);
    assert.doesNotMatch(flagged.stdout, /x-local/, 'a count, never a name');
    assert.match(flagged.stdout, /clear-headers/);
    assert.doesNotMatch(flagged.stdout + flagged.stderr, new RegExp(value));
    // another local value, or none: no flag
    const other = runCli(['show'], { observability__otlp__headers: JSON.stringify({ 'x-local': 'another-value' }) });
    assert.doesNotMatch(other.stdout, /stored headers equal/);
    assert.doesNotMatch(runCli(['show']).stdout, /stored headers equal/);
  });

  it('[OC13] --config: a missing file is refused, and the file is not taken as the command', () => {
    const missing = runCli(['--config', 'config/no-such-file-oc13.yml', 'show']);
    assert.strictEqual(missing.status, 1);
    assert.match(missing.stderr, /--config: file not found/);
    // the file the tests run with (a --config file replaces the NODE_ENV one)
    const res = runCli(['--config', 'config/test-config.yml', 'show']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /enabled:/);
  });

  it('[OC08] disable clears the flag', async () => {
    runCli(['set-endpoint', 'https://otlp.example.test']);
    runCli(['enable']);

    const disableRes = runCli(['disable']);
    assert.strictEqual(disableRes.status, 0, disableRes.stderr);

    const showRes = runCli(['show']);
    assert.match(showRes.stdout, /enabled:\s+false/);
  });
});
