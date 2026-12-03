/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Rolling restart of a core's workers by the master (`bin/master.js`), asked
 * by `POST /system/admin/core/restart-workers` over IPC: the API and HFS
 * workers are replaced one at a time, so a core keeps serving throughout
 * (the cluster shares each listening port between the old and the new one).
 *
 * For each worker: fork its replacement; wait until it listens; then
 * disconnect the old one (it stops accepting connections and finishes those
 * it holds), and end it with SIGTERM after `drainMs` (SIGKILL `killMs`
 * later). A replacement that dies or does not listen within
 * `listenTimeoutMs` stops the run: the old worker keeps serving, the
 * replacement is ended, and the run is `failed`.
 *
 * The exits this causes are planned, not crashes: the master's `exit`
 * handler asks `isPlannedExit` first, and neither counts them for the
 * restart back-off (workerRestartBackoff.ts) nor forks a replacement.
 *
 * The worker running the core's background loops (webhooks service, CMC
 * retry loop) is replaced like the others: its replacement takes the role
 * at fork (the master's `fork`), and both run it for at most the drain
 * period plus the time the old one takes to finish its current tick.
 *
 * Settings read by the master itself are not applied by this: a restart of
 * the service on the host is needed for them (`appliesAt: host-restart`).
 */

export const RESTART_REQUEST = 'core:restart-workers';
export const RESTART_REPLY = 'core:restart-workers:reply';

const DEFAULT_LISTEN_TIMEOUT_MS = 120_000;
const DEFAULT_DRAIN_MS = 10_000;
const DEFAULT_KILL_MS = 5_000;
/** The kinds of workers replaced (the previews worker loads no platform configuration). */
export const RESTARTED_KINDS: readonly string[] = Object.freeze(['api', 'hfs']);

export interface WorkerLike {
  id: number;
  process: { pid?: number; kill: (signal?: NodeJS.Signals) => unknown };
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener: (event: string, listener: (...args: unknown[]) => void) => unknown;
  disconnect: () => unknown;
  isDead?: () => boolean;
  send?: (message: unknown) => unknown;
}

export type RunState = {
  state: 'idle' | 'running' | 'done' | 'failed';
  startedAt?: number;
  finishedAt?: number;
  /** Workers to replace, and replaced so far. */
  total?: number;
  replaced?: number;
  error?: string;
};

export type RollingRestartOptions = {
  /** The live workers and their kind. */
  workers: () => Array<{ worker: WorkerLike; kind: string }>;
  /** Forks the replacement of `replacing` (same kind; the master hands it the old one's roles). */
  fork: (kind: string, replacing: WorkerLike) => WorkerLike;
  /** The replacement failed: the old worker keeps its roles. */
  onAbort?: (replacing: WorkerLike, candidate: WorkerLike) => void;
  /** Every worker was replaced (the master records the revision its workers now run). */
  onDone?: () => Promise<void> | void;
  /** Before the first fork (the master reloads its platform configuration). */
  beforeRun?: () => Promise<void> | void;
  log: (msg: string) => void;
  warn?: (msg: string) => void;
  listenTimeoutMs?: number;
  drainMs?: number;
  killMs?: number;
  now?: () => number;
};

export type RollingRestart = {
  /** Starts a run unless one is running; answers the state (the run goes on in the background). */
  start: () => { started: boolean; state: RunState };
  /** The state of the current or last run. */
  state: () => RunState;
  /** Whether the exit of this worker was caused by the run (not a crash). */
  isPlannedExit: (workerId: number) => boolean;
  /** The master's `exit` handler calls it for a planned exit. */
  forget: (workerId: number) => void;
  /** Resolves when the current run (if any) ends: tests. */
  idle: () => Promise<void>;
};

export function createRollingRestart (opts: RollingRestartOptions): RollingRestart {
  const listenTimeoutMs = opts.listenTimeoutMs ?? DEFAULT_LISTEN_TIMEOUT_MS;
  const drainMs = opts.drainMs ?? DEFAULT_DRAIN_MS;
  const killMs = opts.killMs ?? DEFAULT_KILL_MS;
  const now = opts.now ?? Date.now;
  const warn = opts.warn ?? opts.log;
  const planned = new Set<number>();
  let current: RunState = { state: 'idle' };
  let running: Promise<void> | null = null;

  /** Resolves 'listening', 'exit' or 'timeout', whichever comes first. */
  function waitListening (worker: WorkerLike): Promise<'listening' | 'exit' | 'timeout'> {
    return new Promise((resolve) => {
      const done = (what: 'listening' | 'exit' | 'timeout') => {
        clearTimeout(timer);
        worker.removeListener('listening', onListening);
        worker.removeListener('exit', onExit);
        resolve(what);
      };
      const onListening = () => done('listening');
      const onExit = () => done('exit');
      const timer = setTimeout(() => done('timeout'), listenTimeoutMs);
      worker.on('listening', onListening);
      worker.on('exit', onExit);
    });
  }

  /** Disconnects `worker`, then SIGTERM after `wait` ms and SIGKILL `killMs` later; resolves on its exit. */
  function retire (worker: WorkerLike, wait: number): Promise<void> {
    return new Promise((resolve) => {
      if (worker.isDead?.() === true) return resolve();
      let kill: NodeJS.Timeout | undefined;
      const onExit = () => {
        clearTimeout(term);
        clearTimeout(kill);
        resolve();
      };
      worker.on('exit', onExit);
      try { worker.disconnect(); } catch { /* already disconnected */ }
      const term = setTimeout(() => {
        try { worker.process.kill('SIGTERM'); } catch { /* gone */ }
        kill = setTimeout(() => {
          try { worker.process.kill('SIGKILL'); } catch { /* gone */ }
        }, killMs);
      }, wait);
    });
  }

  async function run (): Promise<void> {
    try {
      if (opts.beforeRun != null) await opts.beforeRun();
      const list = opts.workers().filter(({ worker, kind }) => RESTARTED_KINDS.includes(kind) && worker.isDead?.() !== true);
      current.total = list.length;
      current.replaced = 0;
      opts.log(`[restart-workers] replacing ${list.length} worker(s), one at a time`);
      for (const { worker: old, kind } of list) {
        if (old.isDead?.() === true) { current.replaced!++; continue; }
        planned.add(old.id);
        const candidate = opts.fork(kind, old);
        planned.add(candidate.id);
        const outcome = await waitListening(candidate);
        if (outcome !== 'listening') {
          planned.delete(old.id);
          opts.onAbort?.(old, candidate);
          if (outcome === 'timeout') await retire(candidate, 0);
          throw new Error(`the new ${kind} worker (pid ${candidate.process.pid}) ` +
            (outcome === 'exit' ? 'died before it listened' : `did not listen within ${Math.round(listenTimeoutMs / 1000)}s`) +
            `: the ${kind} worker pid ${old.process.pid} keeps serving`);
        }
        planned.delete(candidate.id);
        await retire(old, drainMs);
        current.replaced!++;
        opts.log(`[restart-workers] ${kind} worker pid ${old.process.pid} replaced by pid ${candidate.process.pid}`);
      }
      if (opts.onDone != null) await opts.onDone();
      current = { ...current, state: 'done', finishedAt: now() };
      opts.log(`[restart-workers] done: ${current.replaced} worker(s) replaced`);
    } catch (err) {
      current = { ...current, state: 'failed', finishedAt: now(), error: (err as Error).message };
      warn(`[restart-workers] stopped: ${(err as Error).message}`);
    }
  }

  return {
    start () {
      if (current.state === 'running') return { started: false, state: { ...current } };
      current = { state: 'running', startedAt: now() };
      // After the answer: nothing of the run happens in the caller's turn.
      running = new Promise<void>((resolve) => setImmediate(resolve)).then(run).finally(() => { running = null; });
      return { started: true, state: { ...current } };
    },
    state: () => ({ ...current }),
    isPlannedExit: (id) => planned.has(id),
    forget: (id) => { planned.delete(id); },
    idle: async () => { if (running != null) await running; }
  };
}

type RequestWorker = { send: (message: unknown) => unknown };

/**
 * The master's side of the request of a worker (`RESTART_REQUEST`, `op`:
 * `start` or `status`): answers at once with the state, the run goes on
 * after the answer (the worker that asked is replaced too).
 */
export function restartRequestHandler (restart: RollingRestart, log: (msg: string) => void): (worker: RequestWorker, msg: unknown) => void {
  return (worker, msg) => {
    const request = msg as { type?: string; requestId?: unknown; op?: unknown } | null;
    if (request == null || request.type !== RESTART_REQUEST || typeof request.requestId !== 'string') return;
    const answer = request.op === 'start' ? restart.start() : { started: false, state: restart.state() };
    try {
      worker.send({ type: RESTART_REPLY, requestId: request.requestId, started: answer.started, state: answer.state });
    } catch (err) {
      log('[restart-workers] reply to worker failed: ' + (err instanceof Error ? err.message : String(err)));
    }
  };
}
