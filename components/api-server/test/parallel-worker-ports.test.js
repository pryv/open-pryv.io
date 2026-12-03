/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PWP] Parallel-mode worker ports: each checkout gets its own band, clear of
 * the host services checkouts run for sequential tests.
 */

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');
const { fileURLToPath } = require('node:url');
const setup = require('test-helpers/src/parallelWorkerSetup.ts');

const WORKERS = 14;
const CHECKOUTS = 3;

function portsOf (o) {
  return [o.httpPort, o.previewsPort, o.hfsPort, o.tcpBrokerPort, Number(new URL(o.rqliteUrl).port), o.rqliteRaftPort];
}

function withCheckoutIndex (index, fn) {
  const saved = process.env.PRYV_TEST_CHECKOUT_INDEX;
  process.env.PRYV_TEST_CHECKOUT_INDEX = String(index);
  try { return fn(); } finally {
    if (saved == null) delete process.env.PRYV_TEST_CHECKOUT_INDEX; else process.env.PRYV_TEST_CHECKOUT_INDEX = saved;
  }
}

describe('[PWP] parallel worker ports', () => {
  it('[PWP1] no two workers of any checkout share a port, and none hits a host service port', () => {
    // Host services of checkout N (0-based): PG 5432+N, rqlite 4001/4002 +100N,
    // tcpBroker 4222 +100N, InfluxDB 8086/8088 +100N, api http 3000/3001, hfs 4000.
    const host = new Set();
    for (let n = 0; n < CHECKOUTS; n++) {
      for (const p of [5432 + n, 4001 + 100 * n, 4002 + 100 * n, 4222 + 100 * n, 8086 + 100 * n, 8088 + 100 * n]) host.add(p);
    }
    for (const p of [3000, 3001, 4000]) host.add(p);
    const seen = new Map();
    for (let n = 0; n < CHECKOUTS; n++) {
      withCheckoutIndex(n, () => {
        for (let w = 0; w < WORKERS; w++) {
          for (const p of portsOf(setup.getPerWorkerOverrides(w))) {
            assert.ok(!host.has(p), `checkout ${n} worker ${w} uses host port ${p}`);
            assert.ok(!seen.has(p), `port ${p} used by ${seen.get(p)} and checkout ${n} worker ${w}`);
            seen.set(p, `checkout ${n} worker ${w}`);
          }
        }
      });
    }
  });

  it('[PWP2] the checkout index is derived from the rqlite port in test-config', () => {
    const cfg = (port) => 'storages:\n  engines:\n    postgresql:\n      port: 5433\n    rqlite:\n      url: http://localhost:' + port + '\n      raftPort: 4102\n';
    assert.equal(setup.checkoutIndexFromConfigText(cfg(4001)), 0);
    assert.equal(setup.checkoutIndexFromConfigText(cfg(4101)), 1);
    assert.equal(setup.checkoutIndexFromConfigText(cfg(4201)), 2);
    assert.equal(setup.checkoutIndexFromConfigText(cfg(4150)), 0, 'not on the 100 grid: first band');
    assert.equal(setup.checkoutIndexFromConfigText('storages: {}\n'), 0);
  });

  it('[PWP3] PRYV_TEST_CHECKOUT_INDEX wins over the config file', () => {
    withCheckoutIndex(7, () => assert.equal(setup.getCheckoutIndex(), 7));
  });

  describe('environment of a worker, set before boiler reads it', function () {
    this.timeout(60000);
    const componentsDir = fileURLToPath(new URL('../../', import.meta.url));
    const KEYS = ['storages__engines__rqlite__url', 'tcpBroker__port', 'storages__engines__postgresql__database'];
    // Loads `file` as a mocha worker does and reports every value given to the
    // watched variables on the way, and what boiler answers for them.
    const PROBE = `
      import { createRequire } from 'node:module';
      const require = createRequire(import.meta.url);
      const [file, keys] = [process.env.PROBE_FILE, JSON.parse(process.env.PROBE_KEYS)];
      const written = Object.fromEntries(keys.map((k) => [k, []]));
      process.env = new Proxy(process.env, {
        set (env, k, v) { if (k in written) written[k].push(String(v)); env[k] = v; return true; }
      });
      for (const hook of ['before', 'after', 'beforeEach', 'afterEach']) globalThis[hook] = () => {};
      require(file);
      const config = require('@pryv/boiler').getConfigUnsafe(true);
      const read = Object.fromEntries(keys.map((k) => [k, String(config.get(k.replaceAll('__', ':')))]));
      process.stdout.write('PROBE' + JSON.stringify({ written, read }), () => process.exit(0));
    `;

    async function probe (file, env) {
      const childEnv = { ...process.env, PRYV_TEST_CHECKOUT_INDEX: '20', PROBE_FILE: path.join(componentsDir, file), PROBE_KEYS: JSON.stringify(KEYS) };
      for (const k of ['MOCHA_PARALLEL', 'MOCHA_WORKER_ID', ...KEYS]) delete childEnv[k];
      Object.assign(childEnv, env);
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', PROBE], { cwd: path.join(componentsDir, 'api-server'), env: childEnv, maxBuffer: 1 << 24 });
      return JSON.parse(stdout.slice(stdout.indexOf('PROBE') + 'PROBE'.length));
    }

    for (const [i, file] of ['test-helpers/src/helpers-base.ts', 'hfs-server/test/acceptance/test-helpers.js'].entries()) {
      it(`[PWP${4 + i}] ${file}: the ports and the database of the worker, no other value on the way`, async () => {
        const o = withCheckoutIndex(20, () => setup.getPerWorkerOverrides(3));
        const expected = [o.rqliteUrl, String(o.tcpBrokerPort), o.postgresqlDatabase];
        const worker = await probe(file, { MOCHA_PARALLEL: '1', MOCHA_WORKER_ID: '3' });
        KEYS.forEach((k, n) => {
          assert.deepEqual([...new Set(worker.written[k])], [expected[n]], k);
          assert.equal(worker.read[k], expected[n], k);
        });
        const sequential = await probe(file, {});
        for (const k of KEYS) assert.deepEqual(sequential.written[k], [], 'sequential: ' + k);
      });
    }

    it('[PWP6] presetWorkerEnv() changes nothing outside a worker', () => {
      const saved = Object.fromEntries(['MOCHA_PARALLEL', 'MOCHA_WORKER_ID', ...KEYS].map((k) => [k, process.env[k]]));
      try {
        for (const k of KEYS) process.env[k] = 'unchanged';
        delete process.env.MOCHA_PARALLEL;
        process.env.MOCHA_WORKER_ID = '3';
        setup.presetWorkerEnv(); // sequential
        process.env.MOCHA_PARALLEL = '1';
        delete process.env.MOCHA_WORKER_ID;
        setup.presetWorkerEnv(); // the mocha parent
        for (const k of KEYS) assert.equal(process.env[k], 'unchanged', k);
      } finally {
        for (const [k, v] of Object.entries(saved)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
      }
    });
  });
});
