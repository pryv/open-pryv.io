/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Behaviours of the test fixtures that no product test covers.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnWorkers } = require('test-helpers/src/clusterFixture.ts');
const { ConditionVariable } = require('test-helpers/src/condition_variable.ts');

describe('[THFX] test fixtures', function () {
  it('[THFX1] clusterFixture stop() ends when a worker has already exited', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-thfx-'));
    const workerScript = path.join(dir, 'worker.cjs');
    fs.writeFileSync(workerScript, `process.on('message', (m) => {
      if (m.op === '__shutdown') process.exit(0);
      process.send({ requestId: m.requestId, ok: true });
    });`);
    try {
      const cluster = await spawnWorkers({ count: 2, workerScript });
      const exited = once(cluster.workers[0].child, 'exit');
      cluster.workers[0].child.kill('SIGKILL');
      await exited;
      let timer;
      const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('stop() did not end')), 5000); });
      await Promise.race([cluster.stop(), late]).finally(() => clearTimeout(timer));
      assert.ok(cluster.workers.every((w) => w.child.exitCode != null || w.child.signalCode != null));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[THFX3] a migration that fails is a failure of the run', async function () {
    const { runTestMigrations } = require('test-helpers/src/dependencies.ts');
    let ran = 0;
    await runTestMigrations(async () => ({ runAll: async () => { ran++; } }));
    assert.equal(ran, 1);
    await assert.rejects(runTestMigrations(async () => ({ runAll: async () => { throw new Error('migration 12 failed'); } })), /migration 12 failed/);
    await assert.rejects(runTestMigrations(async () => { throw new Error('no runner'); }), /no runner/);
  });

  it('[THFX4] a parallel worker ended by a signal does not exit as a success', async function () {
    const { spawn } = require('node:child_process');
    const helper = require.resolve('test-helpers/src/parallelWorkerSetup.ts');
    for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
      const child = spawn(process.execPath, ['--input-type=module', '-e',
        'const m = await import(' + JSON.stringify(helper) + '); m.registerCleanupHooks(); process.stdout.write("ready"); setInterval(() => {}, 1000);'],
      { stdio: ['ignore', 'pipe', 'inherit'] });
      await once(child.stdout, 'data');
      const exited = once(child, 'exit');
      child.kill(signal);
      assert.deepEqual(await exited, [code, null], signal);
    }
  });

  it('[THFX2] a released ConditionVariable waiter keeps no timer', async function () {
    const cv = new ConditionVariable();
    const waiting = cv.wait(60_000);
    const [waiter] = cv.waiters;
    cv.broadcast();
    await waiting;
    assert.equal(waiter.timeout._destroyed, true);
  });
});
