/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [WRRS] the rolling restart of a core's workers, on a real cluster (a
 * primary process wired as bin/master.js wires it, HTTP workers on one port):
 * the port keeps answering while each worker is replaced (two workers, and
 * one), the old pids are gone, no exit is counted as a crash; a replacement
 * that dies before it listens stops the run, the old workers keep serving and
 * keep their roles; a message to a worker the run disconnected does not end
 * the primary; a shutdown during a run ends the draining worker and forks
 * nothing more; an old worker that dies while its replacement boots is
 * replaced when the replacement fails.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWorkerRoles } from '../../src/workerRollingRestart.ts';

const PRIMARY = fileURLToPath(new URL('../fixtures/rolling-restart/primary.js', import.meta.url));

async function freePort () {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function get (port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', agent: false, timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ ok: res.statusCode === 200, pid: body }));
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}

function alive (pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startPrimary (env = {}) {
  const port = await freePort();
  const child = fork(PRIMARY, [], { env: { ...process.env, RR_PORT: String(port), ...env }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const messages = [];
  const waiters = [];
  let exited = false;
  child.on('exit', () => { exited = true; for (const w of waiters.splice(0)) w(); });
  child.on('message', (m) => {
    messages.push(m);
    for (const w of waiters.splice(0)) w();
  });
  const next = async (op) => {
    for (let i = 0; i < 600; i++) {
      const found = messages.find((m) => m.op === op);
      if (found != null) return found;
      if (exited) throw new Error('the primary ended before ' + op);
      await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 100); });
    }
    throw new Error('no ' + op + ' from the primary');
  };
  const ready = await next('ready');
  const pids = new Set(ready.pids);
  const stop = () => {
    for (const m of messages) for (const pid of m.allPids ?? []) pids.add(pid);
    if (!exited) { try { child.send({ op: 'stop' }); } catch { /* gone */ } }
    // Nothing of a test outlives it (a disconnected worker does not end with its primary).
    setTimeout(() => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }, 300);
  };
  return { child, port, ready, next, stop, hasExited: () => exited };
}

async function underLoad (p, during) {
  const run = { stop: false };
  let failures = 0;
  let answered = 0;
  const seen = new Set();
  const load = (async () => {
    while (!run.stop) {
      const r = await get(p.port);
      if (r.ok) { answered++; seen.add(r.pid); } else failures++;
    }
  })();
  const result = await during();
  run.stop = true;
  await load;
  return { result, failures, answered, seen };
}

describe('[WRRS] rolling restart of the workers', function () {
  this.timeout(60000);

  it('[WRRS1] two workers replaced one at a time: the port keeps answering, the old pids are gone, no crash counted', async () => {
    const p = await startPrimary();
    try {
      assert.equal(p.ready.pids.length, 2);
      assert.equal((await get(p.port)).ok, true);
      const { result: done, failures, answered, seen } = await underLoad(p, async () => {
        p.child.send({ op: 'restart' });
        return await p.next('done');
      });
      assert.equal(done.reply.started, true, 'the request is answered at once, the run starts');
      assert.equal(done.reply.state.state, 'running');
      // The master's start time: `idle` after a start means a master started since.
      assert.equal(typeof done.reply.state.masterStartedAt, 'number');
      assert.ok(done.reply.state.masterStartedAt <= done.reply.state.startedAt);
      assert.equal(done.state.masterStartedAt, done.reply.state.masterStartedAt);
      assert.equal(done.againStarted, false, 'one run at a time');
      assert.equal(done.state.state, 'done', JSON.stringify(done.state));
      assert.deepEqual({ total: done.state.total, replaced: done.state.replaced }, { total: 2, replaced: 2 });
      assert.equal(done.pids.length, 2, 'two workers again');
      for (const pid of p.ready.pids) assert.ok(!done.pids.includes(pid), 'old worker ' + pid + ' is gone');
      assert.equal(done.crashes, 0, 'no exit counted as a crash');
      assert.equal(done.forks, 4, 'two forks at start, one per replaced worker');
      assert.equal(failures, 0, 'every request answered during the restart (' + answered + ' answered)');
      assert.ok(answered > 5, 'requests ran during the restart');
      assert.ok(done.pids.some((pid) => seen.has(String(pid))), 'a new worker answered');
      assert.ok(done.pids.includes(done.holderPid), 'the role moved to a new worker');
    } finally {
      p.stop();
    }
  });

  it('[WRRS1B] one worker: replaced with no request refused (no sibling to answer meanwhile)', async () => {
    const p = await startPrimary({ RR_WORKERS: '1' });
    try {
      assert.equal(p.ready.pids.length, 1);
      const { result: done, failures, answered } = await underLoad(p, async () => {
        p.child.send({ op: 'restart' });
        return await p.next('done');
      });
      assert.equal(done.state.state, 'done', JSON.stringify(done.state));
      assert.equal(done.pids.length, 1);
      assert.notEqual(done.pids[0], p.ready.pids[0]);
      assert.equal(failures, 0, 'every request answered during the restart (' + answered + ' answered)');
      assert.ok(answered > 5, 'requests ran during the restart');
    } finally {
      p.stop();
    }
  });

  it('[WRRS2] a replacement that dies before it listens stops the run: the old workers keep serving and their roles, nothing counted as a crash nor forked again', async () => {
    const p = await startPrimary();
    try {
      p.child.send({ op: 'restart', failReplacement: true });
      const done = await p.next('done');
      assert.equal(done.state.state, 'failed');
      // On a loaded machine the replacement may not even reach its crash within
      // the listen timeout: either way it is a failed replacement, and what
      // matters is asserted below (the run stopped, the old workers serve).
      assert.match(done.state.error, /died before it listened|did not listen within \d+s/);
      assert.match(done.state.error, /keeps serving/);
      assert.equal(done.state.replaced, 0);
      assert.deepEqual(done.pids, p.ready.pids, 'the old workers still run');
      assert.equal(done.crashes, 0);
      assert.equal(done.forks, 3, 'one failed replacement, not forked again');
      // The role the replacement took at fork is back with the worker it replaced (not freed:
      // a later fork would run it a second time).
      assert.ok(p.ready.pids.includes(done.holderPid), 'the role holder is an old worker: ' + done.holderPid);
      assert.equal((await get(p.port)).ok, true);
    } finally {
      p.stop();
    }
  });

  it('[WRRS3] a message to a worker the run disconnected (still finishing its requests) does not end the primary', async () => {
    const p = await startPrimary();
    try {
      p.child.send({ op: 'restart', sendToDraining: true });
      const done = await p.next('done');
      assert.equal(done.state.state, 'done', JSON.stringify(done.state));
      assert.ok(done.warnings.length > 0, 'the failed message was reported, not thrown');
      assert.equal(p.hasExited(), false);
    } finally {
      p.stop();
    }
  });

  it('[WRRS4] a shutdown during a run: the draining worker and every other end, no worker is forked after it started', async () => {
    const p = await startPrimary({ RR_DRAIN_MS: '20000' });
    let shut;
    try {
      p.child.send({ op: 'restart', shutdownOnDrain: true });
      shut = await p.next('shutdown-done');
      assert.equal(shut.code, 0);
      assert.equal(shut.forks, 3, 'the two workers and the first replacement: nothing forked once the shutdown started');
      for (let i = 0; i < 30 && shut.allPids.some(alive); i++) await sleep(100);
      assert.deepEqual(shut.allPids.filter(alive), [], 'no worker left running, the draining one included');
    } finally {
      p.stop();
    }
  });

  it('[WRRS5] an old worker that dies while its replacement boots, then a replacement that fails: a new worker is started, holding the role', async () => {
    const p = await startPrimary();
    try {
      p.child.send({ op: 'restart', failReplacement: true, killOld: true });
      const done = await p.next('done');
      assert.equal(done.state.state, 'failed');
      assert.match(done.state.error, /ended meanwhile/);
      assert.equal(done.crashes, 0);
      assert.equal(done.forks, 4, 'two at start, the failed replacement, the plain replacement');
      assert.equal(done.pids.length, 2, 'two workers again');
      assert.ok(done.pids.includes(done.holderPid), 'the role is held by a live worker: ' + done.holderPid);
    } finally {
      p.stop();
    }
  });

  it('[WRRS6] roles: a fork takes the free roles and those of the worker it replaces; a move hands them on or frees them', () => {
    const roles = createWorkerRoles(['webhooks', 'loop']);
    assert.deepEqual(roles.forFork(), ['webhooks', 'loop']);
    roles.assign(1, ['webhooks', 'loop']);
    assert.deepEqual(roles.forFork(), [], 'held');
    assert.deepEqual(roles.forFork(1), ['webhooks', 'loop'], 'the replacement of their holder');
    roles.assign(2, roles.forFork(1));
    roles.move(2, 1);
    assert.equal(roles.holder('webhooks'), 1, 'handed back');
    roles.move(1, null);
    assert.equal(roles.holder('loop'), null, 'freed');
  });
});
