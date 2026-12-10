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
 * Credentials on the rqlite HTTP API against the real `bin-ext/rqlited`:
 * one node started by `rqliteProcess.start()`, then a two-node cluster on
 * loopback (a leader and a non-voter, so the leader keeps its quorum while the
 * other node restarts) through the two phases of a rollout: every node sends
 * the credentials before any node requires them, because a follower forwards
 * a request with its credentials to the leader, which checks them.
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
const { spawn, execFileSync } = require('node:child_process');

const rqliteProcess = require('../src/rqliteProcess.ts');
const { buildArgs } = rqliteProcess;
const { DBrqlite, RqliteAuthError } = require('../src/DBrqlite.ts');
const { authFilePath, basicAuthHeader, writeAuthFile } = require('../src/auth.ts');

require('test-helpers/src/api-server-tests-config.ts');
const { requireRqlited } = require('test-helpers/src/requireRqlited.ts');

const RQLITED_BIN = path.resolve(__dirname, '../../../../bin-ext/rqlited');
const BOOT_TIMEOUT_MS = 30_000;
// Sized for a loaded CI runner: a join seen by every member takes well under a second otherwise.
const MEMBERS_TIMEOUT_MS = 60_000;
const NODES_PROBE_TIMEOUT = '2s';

const AUTH = { username: 'pryv', password: 'integration-password-0123456789abcdef', enforce: true };
const WRONG = { username: 'pryv', password: 'another-password-0123456789abcdef' };

describe('[RQAU] rqlite HTTP API credentials (real rqlited)', function () {
  this.timeout(180_000);

  let tmpDir;
  const procs = [];

  before(function () {
    requireRqlited(RQLITED_BIN, this, '[RQAU] rqlite HTTP API credentials');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-rqlite-auth-'));
  });

  after(async function () {
    this.timeout(30_000);
    if (rqliteProcess.isRunning()) await rqliteProcess.stop(() => {});
    for (const proc of procs) await stopProc(proc);
    if (tmpDir != null) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('[RQAU4] one node started with credentials: requires them on every route but /readyz, never shows the password', async () => {
    const dataDir = path.join(tmpDir, 'single-data');
    const httpPort = await freePort();
    const logs = [];
    await rqliteProcess.start({
      coreId: 'single-auth',
      binPath: RQLITED_BIN,
      dataDir,
      httpPort,
      raftPort: await freePort(),
      logFile: path.join(tmpDir, 'single.log'),
      auth: AUTH,
      log: (m) => logs.push(m)
    });
    try {
      // start() passed: readiness and the pid check of /status with the credentials.
      assert(logs.some((l) => /rqlited HTTP API credentials: required \(user pryv\)/.test(l)), logs.join('\n'));
      assert(logs.every((l) => !l.includes(AUTH.password)), 'no log line holds the password');
      const authFile = authFilePath(dataDir);
      assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);
      const url = 'http://127.0.0.1:' + httpPort;

      for (const [route, init] of [
        ['/db/execute', post([['CREATE TABLE IF NOT EXISTS t (k TEXT)']])],
        ['/db/query', post([['SELECT 1']])],
        ['/status', {}],
        ['/nodes', {}]
      ]) {
        const anonymous = await fetch(url + route, init);
        assert.equal(anonymous.status, 401, 'anonymous ' + route);
        const wrong = await fetch(url + route, withAuth(init, WRONG));
        assert.equal(wrong.status, 401, 'wrong password ' + route);
        const right = await fetch(url + route, withAuth(init, AUTH));
        assert.equal(right.status, 200, 'credentials ' + route);
      }
      assert.equal((await fetch(url + '/readyz')).status, 200, 'anonymous /readyz stays open');

      const db = new DBrqlite(url, { auth: AUTH });
      await db.init();
      await db.setPlatformKv('rqau4', 'value');
      assert.equal(await db.getPlatformKv('rqau4'), 'value');
      for (const options of [{}, { auth: WRONG }]) {
        const other = new DBrqlite(url, { ...options, readWaitMs: 0 });
        await assert.rejects(other.getPlatformKv('rqau4'), RqliteAuthError);
        await assert.rejects(other.setPlatformKv('rqau4', 'x'), RqliteAuthError);
      }

      // The argv holds the file path, /status no password.
      const status = await (await fetch(url + '/status', withAuth({}, AUTH))).json();
      const pid = status?.os?.pid;
      assert.equal(typeof pid, 'number');
      const argv = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
      assert.match(argv, /-auth /);
      assert(!argv.includes(AUTH.password), 'the process list does not show the password');
      assert(!JSON.stringify(status).includes(AUTH.password), '/status does not show the password');
    } finally {
      await rqliteProcess.stop(() => {});
    }
  });

  // --- two nodes ---------------------------------------------------------

  let ports = null;
  async function clusterPorts () {
    if (ports == null) {
      ports = { aHttp: await freePort(), aRaft: await freePort(), bHttp: await freePort(), bRaft: await freePort() };
    }
    return ports;
  }
  // Each node has its own credentials file, the same password in both.
  function nodeArgs (name, httpPort, raftPort, { enforce, nonVoter = false, join = null }) {
    const dataDir = path.join(tmpDir, name + '-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const authFile = authFilePath(dataDir);
    if (enforce) writeAuthFile(authFile, AUTH);
    const args = buildArgs({
      coreId: name,
      dataDir,
      httpPort,
      raftPort,
      nonVoter,
      auth: enforce ? AUTH : null,
      authFile
    });
    if (join != null) {
      const dd = args.pop();
      args.push('-join', join, '-join-attempts', '3', '-join-interval', '500ms', dd);
    }
    return args;
  }
  let nodeA = null;
  let nodeB = null;
  let joined = false;
  async function startA (enforce) {
    const { aHttp, aRaft } = await clusterPorts();
    nodeA = spawnRqlited('node-a', nodeArgs('node-a', aHttp, aRaft, { enforce }));
    await waitForReady(aHttp, nodeA);
  }
  async function startB (enforce, joinFresh = false) {
    const { aRaft, bHttp, bRaft } = await clusterPorts();
    nodeB = spawnRqlited('node-b', nodeArgs('node-b', bHttp, bRaft,
      { enforce, nonVoter: true, join: joinFresh ? '127.0.0.1:' + aRaft : null }));
    await waitForReady(bHttp, nodeB);
  }
  // A two-node cluster, both nodes requiring the credentials.
  async function enforcedCluster () {
    if (joined) return;
    // A test that failed half-way may have left nodes running: a second
    // rqlited on their ports and data dirs would leave the old ones answering
    // in its place. Start from scratch instead.
    await stopProc(nodeB);
    await stopProc(nodeA);
    for (const name of ['node-a', 'node-b']) fs.rmSync(path.join(tmpDir, name + '-data'), { recursive: true, force: true });
    await startA(true);
    await startB(true, true);
    await waitForMembers('http://127.0.0.1:' + ports.aHttp, ['node-a', 'node-b']);
    joined = true;
  }

  it('[RQAU5] both nodes enforced: a joiner without credentials is refused, with them it joins and forwards writes', async () => {
    const { aHttp, aRaft, bRaft } = await clusterPorts();
    await startA(true);
    // A joiner that does not present credentials (no -join-as).
    const refusedPort = await freePort();
    const refused = spawnRqlited('node-refused', nodeArgs('node-refused', refusedPort, bRaft,
      { enforce: false, nonVoter: true, join: '127.0.0.1:' + aRaft }));
    const code = await waitForExit(refused, BOOT_TIMEOUT_MS);
    assert.notEqual(code, null, 'the joiner exits');
    assert.notEqual(code, 0);
    assert.match(refused._logs.join('\n'), /unauthorized/);

    await startB(true, true);
    await waitForMembers('http://127.0.0.1:' + aHttp, ['node-a', 'node-b']);
    joined = true;

    const follower = new DBrqlite('http://127.0.0.1:' + ports.bHttp, { auth: AUTH });
    await follower.init();
    await follower.setPlatformKv('rqau5', 'through the follower');
    const leader = new DBrqlite('http://127.0.0.1:' + aHttp, { auth: AUTH });
    const rows = await leader.query('SELECT value FROM keyValue WHERE key = ?', ['rqau5'], 'strong');
    assert.equal(rows[0]?.value, 'through the follower');
  });

  it('[RQAU6] rollout, leader enforced and follower not: credentials sent to the follower work, none get the leader 401', async () => {
    await enforcedCluster();
    await stopProc(nodeB);
    await startB(false);
    const followerUrl = 'http://127.0.0.1:' + ports.bHttp;
    assert(!nodeB._args.includes('-auth'), 'the follower no longer requires credentials');

    const sends = new DBrqlite(followerUrl, { auth: AUTH });
    await sends.init();
    await sends.setPlatformKv('rqau6', 'v6');
    assert.equal(await sends.getPlatformKv('rqau6'), 'v6', 'weak read through the follower');

    const sendsNone = new DBrqlite(followerUrl, { readWaitMs: 0 });
    await assert.rejects(sendsNone.setPlatformKv('rqau6', 'x'), (err) => {
      assert(err instanceof RqliteAuthError, String(err));
      return true;
    });
    await assert.rejects(sendsNone.getPlatformKv('rqau6'), RqliteAuthError, 'a weak read is forwarded to the leader too');
  });

  it('[RQAU7] rollout, leader not enforced and follower enforced: credentials work on both nodes', async () => {
    await enforcedCluster();
    await stopProc(nodeB);
    await stopProc(nodeA);
    await startA(false);
    await startB(true);
    assert(!nodeA._args.includes('-auth'));
    assert(nodeB._args.includes('-auth'));
    for (const [name, port] of [['leader', ports.aHttp], ['follower', ports.bHttp]]) {
      const db = new DBrqlite('http://127.0.0.1:' + port, { auth: AUTH });
      await waitFor(async () => { await db.init(); return true; }, 15_000, `${name} answers writes`);
      await db.setPlatformKv('rqau7-' + name, name);
      assert.equal((await db.query('SELECT value FROM keyValue WHERE key = ?', ['rqau7-' + name], 'strong'))[0]?.value, name);
    }
    // The follower requires them itself.
    const none = new DBrqlite('http://127.0.0.1:' + ports.bHttp, { readWaitMs: 0 });
    await assert.rejects(none.getPlatformKv('rqau7-leader'), RqliteAuthError);
  });

  // --- helpers -------------------------------------------------------------

  function spawnRqlited (name, args) {
    const proc = spawn(RQLITED_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    proc._name = name;
    proc._args = args;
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

  // `/nodes` probes every member and, by default, waits up to 30 s for one
  // that does not answer: a single slow probe could use up the whole wait.
  // Each poll bounds its probes instead, and a failure reports what the
  // leader last answered (each member's reachability, leadership and probe
  // error) and the nodes' last log lines.
  async function waitForMembers (url, names) {
    let polls = 0;
    let last = 'no answer';
    try {
      await waitFor(async () => {
        polls++;
        const res = await fetch(url + `/nodes?nonvoters&timeout=${NODES_PROBE_TIMEOUT}`, withAuth({}, AUTH));
        const body = await res.text();
        last = `HTTP ${res.status} ${body}`;
        if (!res.ok) return false;
        const nodes = JSON.parse(body);
        return names.every((n) => nodes[n]?.reachable === true);
      }, MEMBERS_TIMEOUT_MS, 'cluster members ' + names.join(', '));
    } catch (err) {
      const logs = [nodeA, nodeB].filter((p) => p != null).flatMap((p) => p._logs.slice(-15));
      err.message += ` (${polls} polls)\nlast /nodes answer: ${last}\n${logs.join('\n')}`;
      throw err;
    }
  }
});

function post (body) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function withAuth (init, auth) {
  return { ...init, headers: { ...(init.headers || {}), Authorization: basicAuthHeader(auth) } };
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

function waitForExit (proc, timeoutMs) {
  if (proc.exitCode != null) return Promise.resolve(proc.exitCode);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    proc.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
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
