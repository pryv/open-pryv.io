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

/**
 * Node-local reads (`PlatformReadMode`) against the real `bin-ext/rqlited`: a
 * two-node cluster on loopback, a leader and a non-voter. A read the follower
 * answers from its own copy is proved by answering it with the leader
 * stopped; the freshness bound by the refusal of a copy that did not hear
 * from the leader within it. Network latency cannot be shown here: on
 * loopback the replication delay is what is measured and logged.
 *
 * Every node listens on free loopback ports with data directories of its own;
 * the rqlite the other suites use is never touched. Needs `bin-ext/rqlited`
 * (the suite fails without it, unless SKIP_2CORE=1 skips it explicitly).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { buildArgs } = require('../src/rqliteProcess.ts');
const { DBrqlite, RqliteNoAnswerError } = require('../src/DBrqlite.ts');
const storage = require('oauth2/src/storage.ts');

require('test-helpers/src/api-server-tests-config.ts');
const { requireRqlited } = require('test-helpers/src/requireRqlited.ts');

const RQLITED_BIN = path.resolve(__dirname, '../../../../bin-ext/rqlited');
const BOOT_TIMEOUT_MS = 30_000;

describe('[RQLI] node-local platform reads (real rqlited, leader + non-voter)', function () {
  this.timeout(120_000);

  let tmpDir;
  const procs = [];
  let ports;
  let nodeA = null;
  let leader, follower;
  const aUrl = () => 'http://127.0.0.1:' + ports.aHttp;
  const bUrl = () => 'http://127.0.0.1:' + ports.bHttp;

  before(async function () {
    requireRqlited(RQLITED_BIN, this, '[RQLI] node-local platform reads');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-rqlite-local-'));
    ports = { aHttp: await freePort(), aRaft: await freePort(), bHttp: await freePort(), bRaft: await freePort() };
    await startA();
    const nodeB = spawnRqlited('node-b', nodeArgs('node-b', ports.bHttp, ports.bRaft,
      { nonVoter: true, join: '127.0.0.1:' + ports.aRaft }));
    await waitForReady(ports.bHttp, nodeB);
    await waitForMembers(aUrl(), ['node-a', 'node-b']);
    leader = new DBrqlite(aUrl());
    await leader.init();
    follower = new DBrqlite(bUrl());
    await waitFor(async () => (await follower.query('SELECT 1 FROM keyValue LIMIT 1', [], 'none')) != null, 15_000, 'the table on the follower');
    // `/readyz?sync` answered: node-local reads are used from now on.
    assert.equal(await follower.syncLocalReads(), true);
  });

  after(async function () {
    this.timeout(30_000);
    for (const proc of procs) await stopProc(proc);
    if (tmpDir != null) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('[RQLI1] a row written through the leader is read on the follower with `local`', async () => {
    const started = Date.now();
    await leader.setPlatformKv('rqli1', 'v1');
    const delay = await pollUntil(async () => (await follower.getPlatformKv('rqli1', 'local')) === 'v1', 5000);
    console.log(`      [RQLI1] replication delay on loopback: ${delay} ms (write included: ${Date.now() - started} ms)`);
  });

  it('[RQLI2] with the leader stopped, the follower answers from its copy within the freshness bound, never beyond', async () => {
    await leader.setPlatformKv('rqli2', 'v2');
    await pollUntil(async () => (await follower.getPlatformKv('rqli2', 'local')) === 'v2', 5000);
    const patient = new DBrqlite(bUrl(), { localReadFreshnessMs: 60_000, readWaitMs: 0 });
    const strict = new DBrqlite(bUrl(), { localReadFreshnessMs: 200, readWaitMs: 0 });
    assert.equal(await patient.syncLocalReads(), true);
    assert.equal(await strict.syncLocalReads(), true);
    await stopProc(nodeA);
    const stoppedAt = Date.now();
    try {
      assert.equal(await patient.getPlatformKv('rqli2', 'localHit'), 'v2', 'answered by the follower alone');
      await assert.rejects(patient.getPlatformKv('rqli2'), RqliteNoAnswerError, 'a default read needs the leader');
      // That unanswered read cleared the in-sync mark: the next one goes to the (absent) leader.
      await assert.rejects(patient.getPlatformKv('rqli2', 'localHit'), RqliteNoAnswerError);

      await sleep(Math.max(0, 1000 - (Date.now() - stoppedAt)));
      await assert.rejects(strict.getPlatformKv('rqli2', 'localHit'), RqliteNoAnswerError,
        'refused as stale, then no leader');
      // The refused answer, as rqlited gives it (once, for the record).
      const res = await fetch(bUrl() + '/db/query?level=none&freshness=200ms&freshness_strict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([['SELECT value FROM keyValue WHERE key = ?', 'rqli2']])
      });
      console.log(`      [RQLI2] stale-read answer: HTTP ${res.status} ${(await res.text()).trim()}`);
    } finally {
      await startA();
      await waitForMembers(aUrl(), ['node-a', 'node-b']);
      await waitFor(async () => { await leader.setPlatformKv('rqli2-back', 'x'); return true; }, 15_000, 'the leader answers writes');
      await waitFor(async () => await follower.syncLocalReads(), 15_000, 'the follower in sync again');
    }
  });

  it('[RQLI3] an operator revoke reaches the follower\'s own copy (`local` reads)', async () => {
    const client = { clientId: 'app-x', clientName: 'App X', redirectUris: ['https://app-x.example/cb'] };
    await storage.setClient(leader, client);
    await pollUntil(async () => (await follower.getPlatformKv('oauth-client/app-x', 'local')) != null, 5000);
    const started = Date.now();
    await storage.deleteClient(leader, 'app-x');
    const returned = Date.now() - started;
    // The poll timeout is the assertion; the delay is a measurement (loopback).
    const tombstone = await pollUntil(async () => (await storage.getRevokedAt(follower, 'app-x', 'local')) != null, 5000);
    const gone = await pollUntil(async () => (await follower.getPlatformKv('oauth-client/app-x', 'local')) == null, 5000);
    console.log(`      [RQLI3] the revoke took ${returned} ms; the follower's copy had the tombstone ${tombstone} ms later, the row gone ${gone} ms after that`);
    assert.equal(await storage.getClient(follower, 'app-x', 'localHit'), null);
  });

  it('[RQLI4] read-your-writes: a session index written through the follower is read back at once with `localHit`', async () => {
    for (let i = 0; i < 20; i++) {
      const token = 'rqli4-token-' + i;
      await storage.setSessionIndex(follower, token, {
        userId: 'u' + i, accessId: 'a' + i, clientId: 'app-y', coreId: 'core-b', expiresAt: Date.now() + 60_000
      });
      const row = await storage.getSessionIndex(follower, token, 'localHit');
      assert.notEqual(row, null, 'index ' + i);
      assert.equal(row.accessId, 'a' + i);
    }
  });

  // --- helpers -------------------------------------------------------------

  async function startA () {
    nodeA = spawnRqlited('node-a', nodeArgs('node-a', ports.aHttp, ports.aRaft, {}));
    await waitForReady(ports.aHttp, nodeA);
  }

  function nodeArgs (name, httpPort, raftPort, { nonVoter = false, join = null }) {
    const dataDir = path.join(tmpDir, name + '-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const args = buildArgs({ coreId: name, dataDir, httpPort, raftPort, nonVoter, auth: null });
    if (join != null) {
      const dd = args.pop();
      args.push('-join', join, '-join-attempts', '3', '-join-interval', '500ms', dd);
    }
    return args;
  }

  function spawnRqlited (name, args) {
    const proc = spawn(RQLITED_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    proc._name = name;
    proc._logs = [];
    proc.stdout.on('data', (d) => { proc._logs.push(`[${name}] ${d.toString().trim()}`); });
    proc.stderr.on('data', (d) => { proc._logs.push(`[${name}:err] ${d.toString().trim()}`); });
    procs.push(proc);
    return proc;
  }

  async function waitForReady (httpPort, proc) {
    const start = Date.now();
    while (Date.now() - start < BOOT_TIMEOUT_MS) {
      if (proc.exitCode != null) break;
      try {
        if ((await fetch(`http://127.0.0.1:${httpPort}/readyz`)).ok) return;
      } catch { /* not up yet */ }
      await sleep(200);
    }
    throw new Error(`${proc._name} not ready (exit ${proc.exitCode}):\n${proc._logs.slice(-20).join('\n')}`);
  }

  async function waitForMembers (url, names) {
    await waitFor(async () => {
      const res = await fetch(url + '/nodes?nonvoters');
      if (!res.ok) return false;
      const nodes = await res.json();
      return names.every((n) => nodes[n]?.reachable === true);
    }, BOOT_TIMEOUT_MS, 'cluster members ' + names.join(', '));
  }
});

/** Polls `check` every 10 ms until true; answers the time it took (ms). */
async function pollUntil (check, timeoutMs) {
  const start = Date.now();
  for (;;) {
    if (await check()) return Date.now() - start;
    if (Date.now() - start > timeoutMs) throw new Error(`not reached within ${timeoutMs} ms`);
    await sleep(10);
  }
}

function freePort () {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor (check, timeoutMs, what) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    try {
      if (await check()) return;
    } catch (err) {
      lastError = err;
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}` + (lastError ? `: ${lastError.message}` : ''));
}

async function stopProc (proc) {
  if (proc == null || proc.exitCode != null || proc.signalCode != null) return;
  await new Promise((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => { if (proc.exitCode == null && proc.signalCode == null) proc.kill('SIGKILL'); }, 10_000).unref();
  });
}

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
