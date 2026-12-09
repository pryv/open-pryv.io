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
 * handler asks `handleExit` first, and neither counts them for the restart
 * back-off (workerRestartBackoff.ts) nor forks a replacement. When the old
 * worker died while its replacement booted and the replacement then fails,
 * `onReplacedDied` asks the master to fork a plain replacement.
 *
 * The worker running the core's background loops (webhooks service, CMC
 * retry loop) is replaced like the others: its replacement takes the roles
 * at fork (`WorkerRoles`, the master's `fork`), and both run the webhooks
 * service for at most the drain period plus the time the old one takes to
 * end; the replacement starts the CMC retry loop once the old one ended
 * (cmc/src/bootRetryLoop.ts `predecessorGone`). A replacement that fails
 * hands them back to the old worker (or frees them when it is gone),
 * whichever of its exit and the run's abort comes first.
 *
 * A worker the run disconnected is no longer in `cluster.workers` but runs
 * until it ends: `retiring()` lists them for the master's shutdown, and
 * `stop()` (called first by the shutdown) ends them and the replacement
 * still booting at once, and forks nothing more. A message the master sends
 * to such a worker fails on its closed channel: `guardWorkerErrors` keeps
 * that failure from ending the master.
 *
 * Settings read by the master itself are not applied by this: a restart of
 * the service on the host is needed for them (`appliesAt: host-restart`).
 */

export const RESTART_REQUEST = 'core:restart-workers';
export const RESTART_REPLY = 'core:restart-workers:reply';

const DEFAULT_LISTEN_TIMEOUT_MS = 120_000;
const DEFAULT_DRAIN_MS = 10_000;
const DEFAULT_KILL_MS = 5_000;
/**
 * The kinds of workers replaced. The previews worker is not: the only
 * platform store value it reads (`auth.sessionMaxAge`) is read at use, and it
 * checks the store every platform.configPollSeconds.
 */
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
  /**
   * When this master started: the state lives in the master, so `idle` after
   * a start the caller made means the master restarted since (the service
   * was restarted, which replaced every worker), when this is later than the
   * start; else no run was ever started on it.
   */
  masterStartedAt?: number;
};

/**
 * The roles one API worker holds at a time (the webhooks service, the CMC
 * retry loop): a worker forked takes the free ones, and those of the worker
 * it replaces.
 */
export type WorkerRoles = {
  /** The roles a new worker takes: the free ones, and those held by `replacingId`. */
  forFork: (replacingId?: number | null) => string[];
  /** Records the roles a forked worker took. */
  assign: (workerId: number, roles: readonly string[]) => void;
  /** Moves every role `from` holds to `to` (null: freed). */
  move: (from: number, to: number | null) => void;
  /** The worker holding `role`, or null. */
  holder: (role: string) => number | null;
};

export function createWorkerRoles (names: readonly string[]): WorkerRoles {
  const holders = new Map<string, number | null>(names.map((n) => [n, null]));
  return {
    forFork: (replacingId) => names.filter((n) => holders.get(n) == null || (replacingId != null && holders.get(n) === replacingId)),
    assign: (workerId, roles) => { for (const r of roles) if (holders.has(r)) holders.set(r, workerId); },
    move: (from, to) => { for (const [r, id] of holders) if (id === from) holders.set(r, to); },
    holder: (role) => holders.get(role) ?? null
  };
}

type ClusterLike = { on: (event: 'fork', listener: (worker: { on: (event: 'error', listener: (err: Error) => void) => unknown }) => void) => unknown };

/**
 * A message the master sends to a worker whose channel is closed (one the
 * rolling restart disconnected, finishing its requests) fails with an `error`
 * event on that worker: without a listener it would end the master.
 */
export function guardWorkerErrors (cluster: ClusterLike, warn: (msg: string) => void): void {
  cluster.on('fork', (worker) => {
    worker.on('error', (err: Error) => warn('[workers] message to a worker not delivered: ' + (err?.message ?? String(err))));
  });
}

export type RollingRestartOptions = {
  /** The live workers and their kind. */
  workers: () => Array<{ worker: WorkerLike; kind: string }>;
  /** Forks the replacement of `replacing` (same kind; the master hands it the old one's roles through `roles`). */
  fork: (kind: string, replacing: WorkerLike) => WorkerLike;
  /** The roles of the API workers: handed back to the old worker when its replacement fails. */
  roles?: WorkerRoles;
  /** The old worker died while its replacement booted, and the replacement failed: the master forks a plain replacement. */
  onReplacedDied?: (kind: string, old: WorkerLike) => void;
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
  /**
   * The master's `exit` handler calls it first: true for an exit the run
   * caused (handled: the roles of a failed replacement go back to the worker
   * it replaced, or are freed), false for a crash.
   */
  handleExit: (worker: { id: number }) => boolean;
  /** Whether a replacement of this worker is booting now. */
  isBeingReplaced: (workerId: number) => boolean;
  /** The workers the run disconnected that have not ended yet (the master's shutdown waits for them). */
  retiring: () => WorkerLike[];
  /** The master shuts down: no fork after this, the retiring workers and a replacement still booting are ended now. */
  stop: () => void;
  /** Resolves when the current run (if any) ends: tests. */
  idle: () => Promise<void>;
};

const STOPPED_MESSAGE = 'the master is shutting down';

export function createRollingRestart (opts: RollingRestartOptions): RollingRestart {
  const listenTimeoutMs = opts.listenTimeoutMs ?? DEFAULT_LISTEN_TIMEOUT_MS;
  const drainMs = opts.drainMs ?? DEFAULT_DRAIN_MS;
  const killMs = opts.killMs ?? DEFAULT_KILL_MS;
  const now = opts.now ?? Date.now;
  const warn = opts.warn ?? opts.log;
  const planned = new Set<number>();
  /** A replacement still booting → the worker it replaces. */
  const candidates = new Map<number, WorkerLike>();
  /** Workers being retired → ends them now (SIGTERM, SIGKILL `killMs` later). */
  const retiringNow = new Map<WorkerLike, () => void>();
  let booting: WorkerLike | null = null;
  let stopping = false;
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
      const hurry = () => {
        clearTimeout(term);
        if (kill != null) return;
        try { worker.process.kill('SIGTERM'); } catch { /* gone */ }
        kill = setTimeout(() => {
          try { worker.process.kill('SIGKILL'); } catch { /* gone */ }
        }, killMs);
      };
      const onExit = () => {
        clearTimeout(term);
        clearTimeout(kill);
        retiringNow.delete(worker);
        resolve();
      };
      worker.on('exit', onExit);
      retiringNow.set(worker, hurry);
      try { worker.disconnect(); } catch { /* already disconnected */ }
      const term: NodeJS.Timeout = setTimeout(hurry, stopping ? 0 : wait);
    });
  }

  const isDead = (worker: WorkerLike) => worker.isDead?.() === true;

  async function run (): Promise<void> {
    try {
      if (opts.beforeRun != null) await opts.beforeRun();
      const list = opts.workers().filter(({ worker, kind }) => RESTARTED_KINDS.includes(kind) && !isDead(worker));
      current.total = list.length;
      current.replaced = 0;
      opts.log(`[restart-workers] replacing ${list.length} worker(s), one at a time`);
      for (const { worker: old, kind } of list) {
        if (stopping) throw new Error(STOPPED_MESSAGE);
        if (isDead(old)) { current.replaced!++; continue; }
        planned.add(old.id);
        const candidate = opts.fork(kind, old);
        planned.add(candidate.id);
        candidates.set(candidate.id, old);
        booting = candidate;
        const outcome = await waitListening(candidate);
        booting = null;
        candidates.delete(candidate.id);
        if (outcome !== 'listening' || stopping) {
          planned.delete(old.id);
          // The roles go back to the old worker (freed when it is gone);
          // a replacement that exited already had them moved by handleExit.
          opts.roles?.move(candidate.id, isDead(old) ? null : old.id);
          if (outcome !== 'exit') await retire(candidate, 0);
          if (stopping) throw new Error(STOPPED_MESSAGE);
          if (isDead(old)) opts.onReplacedDied?.(kind, old);
          throw new Error(`the new ${kind} worker (pid ${candidate.process.pid}) ` +
            (outcome === 'exit' ? 'died before it listened' : `did not listen within ${Math.round(listenTimeoutMs / 1000)}s`) +
            (isDead(old) ? `; the ${kind} worker pid ${old.process.pid} it replaced ended meanwhile: a new one is started` : `: the ${kind} worker pid ${old.process.pid} keeps serving`));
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

  const masterStartedAt = now();
  const view = (): RunState => ({ ...current, masterStartedAt });
  return {
    start () {
      if (current.state === 'running' || stopping) return { started: false, state: view() };
      current = { state: 'running', startedAt: now() };
      // After the answer: nothing of the run happens in the caller's turn.
      running = new Promise<void>((resolve) => setImmediate(resolve)).then(run).finally(() => { running = null; });
      return { started: true, state: view() };
    },
    state: view,
    isPlannedExit: (id) => planned.has(id),
    handleExit (worker) {
      if (!planned.has(worker.id)) return false;
      planned.delete(worker.id);
      // A replacement that died while it booted: its roles go back to the
      // worker it replaced, before the run's abort (which comes after this).
      const replaced = candidates.get(worker.id);
      opts.roles?.move(worker.id, replaced != null && !isDead(replaced) ? replaced.id : null);
      return true;
    },
    isBeingReplaced: (workerId) => [...candidates.values()].some((old) => old.id === workerId),
    retiring: () => [...retiringNow.keys()].filter((w) => !isDead(w)),
    stop () {
      stopping = true;
      for (const hurry of [...retiringNow.values()]) hurry();
      if (booting != null && !isDead(booting)) {
        try { booting.process.kill('SIGTERM'); } catch { /* gone */ }
      }
    },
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
