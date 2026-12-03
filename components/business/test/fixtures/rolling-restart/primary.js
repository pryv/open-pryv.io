/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * A cluster primary for the rolling restart test (workerRollingRestart.test.js):
 * HTTP workers on one port (`RR_WORKERS`, default 2), wired as bin/master.js
 * wires them: the roles of the API workers (`createWorkerRoles`, one role
 * here), the guard on messages to a closed channel (`guardWorkerErrors`), the
 * `exit` handler (`handleExit` first: a planned exit is neither counted as a
 * crash nor replaced; a crash frees its roles and is replaced), the master
 * shutdown (`beforeStop` / `otherWorkers`).
 *
 * Driven over IPC by the test: `{ op: 'restart', failReplacement?, killOld?,
 * sendToDraining?, shutdownOnDrain? }` answers `{ op: 'done', state, pids,
 * crashes, forks, holderPid, warnings }` once the run ended, or `{ op:
 * 'shutdown-done', code, forks, allPids }` when the shutdown ran.
 */

import cluster from 'node:cluster';
import { fileURLToPath } from 'node:url';
import {
  createRollingRestart, restartRequestHandler, createWorkerRoles, guardWorkerErrors, RESTART_REQUEST
} from '../../../src/workerRollingRestart.ts';
import { createMasterShutdown } from '../../../src/masterShutdown.ts';

const port = Number(process.env.RR_PORT);
const count = Number(process.env.RR_WORKERS ?? '2');
const drainMs = Number(process.env.RR_DRAIN_MS ?? '300');
let crashes = 0;
let forks = 0;
let options = {};
const kinds = new Map();
const allPids = [];
const warnings = [];
const roles = createWorkerRoles(['webhooks']);

cluster.setupPrimary({ exec: fileURLToPath(new URL('./worker.js', import.meta.url)) });
guardWorkerErrors(cluster, (msg) => warnings.push(msg));

function fork (kind, replacing = null) {
  forks++;
  const taken = roles.forFork(replacing?.id ?? null);
  const worker = cluster.fork({ RR_PORT: String(port), RR_CRASH: options.failReplacement === true && replacing != null ? '1' : '0' });
  kinds.set(worker.id, kind);
  roles.assign(worker.id, taken);
  allPids.push(worker.process.pid);
  worker.on('disconnect', () => {
    // A reply the master sends late, to a worker the run disconnected.
    if (options.sendToDraining === true) setImmediate(() => { try { worker.send({ type: 'late-reply' }); } catch { /* thrown: also fine */ } });
    if (options.shutdownOnDrain === true && !shutdown.isShuttingDown()) shutdown.shutdown('SIGTERM');
  });
  if (options.killOld === true && replacing != null) replacing.process.kill('SIGKILL');
  return worker;
}

const restart = createRollingRestart({
  workers: () => Object.values(cluster.workers).filter((w) => w != null && kinds.has(w.id)).map((w) => ({ worker: w, kind: kinds.get(w.id) })),
  fork: (kind, replacing) => fork(kind, replacing),
  roles,
  onReplacedDied: (kind) => {
    options = { ...options, failReplacement: false, killOld: false };
    fork(kind);
  },
  log: () => {},
  listenTimeoutMs: 10000,
  drainMs,
  killMs: 1000
});

const shutdown = createMasterShutdown({
  cluster,
  beforeStop: () => restart.stop(),
  otherWorkers: () => restart.retiring(),
  stopRqlite: async () => {},
  log: () => {},
  workersTimeoutMs: 3000,
  exit: (code) => {
    process.send({ op: 'shutdown-done', code, forks, allPids });
    setTimeout(() => process.exit(code), 100);
  }
});

let stopping = false;
cluster.on('exit', (worker) => {
  kinds.delete(worker.id);
  if (stopping) return;
  if (shutdown.isShuttingDown()) return shutdown.onWorkerExit();
  if (restart.handleExit(worker)) return;
  crashes++;
  roles.move(worker.id, null);
  fork('api');
});
cluster.on('disconnect', () => shutdown.onWorkerExit());

const pids = () => Object.values(cluster.workers).filter((w) => w != null && kinds.has(w.id)).map((w) => w.process.pid).sort();

let listening = 0;
cluster.on('listening', () => {
  listening++;
  if (listening === count) process.send({ op: 'ready', pids: pids() });
});

process.on('message', async (msg) => {
  if (msg?.op === 'restart') {
    options = msg;
    // As a worker asks it (the API route): the master's handler answers at once.
    const replies = [];
    restartRequestHandler(restart, () => {})({ send: (m) => replies.push(m) }, { type: RESTART_REQUEST, requestId: 'r1', op: 'start' });
    const again = restart.start();
    await restart.idle();
    if (shutdown.isShuttingDown()) return;
    // Let the exits of the run be handled.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const holder = roles.holder('webhooks');
    const holderPid = holder == null ? null : cluster.workers[holder]?.process.pid ?? null;
    process.send({ op: 'done', reply: replies[0], againStarted: again.started, state: restart.state(), pids: pids(), crashes, forks, holderPid, warnings, allPids });
  } else if (msg?.op === 'stop') {
    stopping = true;
    for (const w of Object.values(cluster.workers)) if (w != null) { kinds.delete(w.id); w.process.kill('SIGKILL'); }
    setTimeout(() => process.exit(0), 100);
  }
});

for (let i = 0; i < count; i++) fork('api');
