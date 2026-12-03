/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * A cluster primary for the rolling restart test (workerRollingRestart.test.js):
 * two HTTP workers on one port, the rolling restart wired as bin/master.js
 * wires it (a planned exit is neither counted as a crash nor replaced).
 * Driven over IPC by the test: `{ op: 'restart', failReplacement? }` answers
 * `{ op: 'done', state, pids, crashes, forks }` once the run ended.
 */

import cluster from 'node:cluster';
import { fileURLToPath } from 'node:url';
import { createRollingRestart, restartRequestHandler, RESTART_REQUEST } from '../../../src/workerRollingRestart.ts';

const port = Number(process.env.RR_PORT);
let crashes = 0;
let forks = 0;
let failReplacement = false;
const kinds = new Map();

cluster.setupPrimary({ exec: fileURLToPath(new URL('./worker.js', import.meta.url)) });

function fork (kind) {
  forks++;
  const worker = cluster.fork({ RR_PORT: String(port), RR_CRASH: failReplacement ? '1' : '0' });
  kinds.set(worker.id, kind);
  return worker;
}

const restart = createRollingRestart({
  workers: () => Object.values(cluster.workers).filter((w) => w != null && kinds.has(w.id)).map((w) => ({ worker: w, kind: kinds.get(w.id) })),
  fork: (kind) => fork(kind),
  log: () => {},
  listenTimeoutMs: 10000,
  drainMs: 300,
  killMs: 1000
});

cluster.on('exit', (worker) => {
  kinds.delete(worker.id);
  if (restart.isPlannedExit(worker.id)) {
    restart.forget(worker.id);
    return;
  }
  crashes++;
  fork('api');
});

const pids = () => Object.values(cluster.workers).filter((w) => w != null && kinds.has(w.id)).map((w) => w.process.pid).sort();

let listening = 0;
cluster.on('listening', () => {
  listening++;
  if (listening === 2) process.send({ op: 'ready', pids: pids() });
});

process.on('message', async (msg) => {
  if (msg?.op === 'restart') {
    failReplacement = msg.failReplacement === true;
    // As a worker asks it (the API route): the master's handler answers at once.
    const replies = [];
    restartRequestHandler(restart, () => {})({ send: (m) => replies.push(m) }, { type: RESTART_REQUEST, requestId: 'r1', op: 'start' });
    const again = restart.start();
    await restart.idle();
    // Let the exits of the run be handled.
    await new Promise((resolve) => setTimeout(resolve, 200));
    process.send({ op: 'done', reply: replies[0], againStarted: again.started, state: restart.state(), pids: pids(), crashes, forks });
  } else if (msg?.op === 'stop') {
    for (const w of Object.values(cluster.workers)) if (w != null) { kinds.delete(w.id); w.process.kill('SIGKILL'); }
    setTimeout(() => process.exit(0), 100);
  }
});

fork('api');
fork('api');
