/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';

/**
 * Per-worker parallel-test harness.
 *
 * Implements the contract documented in
 * `docs/storage-isolation-for-parallel-tests.md`:
 *
 *   - applies a deterministic set of per-worker config overrides
 *     (PG database name, SQLite path, rqlite ports + dataDir, http ports,
 *      tcpBroker port, filesystem previews path) so
 *     concurrent mocha worker processes can't collide on shared storage
 *     state.
 *   - spawns a worker-private rqlited bound to the per-worker ports,
 *     tracking the PID for both in-process cleanup and out-of-band
 *     `just clean-test-data-parallel` recovery.
 *   - registers cleanup via mocha's `afterAll` + process `exit` +
 *     SIGINT/SIGTERM/SIGHUP so orphan rqliteds are never left behind on
 *     clean worker exit (best-effort on crash).
 *
 * Non-parallel mode (`MOCHA_PARALLEL` unset) is a no-op so the host
 * rqlited on the standard 4001/4002 ports keeps serving sequential
 * tests unchanged.
 */

import type { ChildProcess } from 'child_process';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// `parallelWorkerSetup.ts` lives at
// `<repo>/components/test-helpers/src/parallelWorkerSetup.ts`. The repo
// root is three levels up (src → test-helpers → components → repo).
// Resolve once at module-load — process.cwd() is unreliable here because
// scripts/components-run cd's into the component dir before mocha starts,
// so test workers' cwd is e.g. `components/api-server/` not the repo
// root.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// Per-worker ports live in a dedicated band, away from the host services a
// checkout runs for sequential tests (PostgreSQL, rqlite 4001/4002,
// tcpBroker 4222, ...), and each checkout gets its own band so parallel
// checkouts running `just test-parallel` at the same time do not collide:
//
//   port = PORT_BAND_BASE + checkoutIndex * CHECKOUT_BAND + workerId * PORT_STRIDE + slot
//
// with one slot per service inside a worker's stride. The former fixed
// bases (rqlite 4011 + id*10, tcpBroker 4222 + id*10, hfs 4000 + id*10)
// overlapped the host ports of the next checkout and each other.
const PORT_BAND_BASE = 20000;
const CHECKOUT_BAND = 1000;
const PORT_STRIDE = 10;

const SLOT_HTTP = 0;
const SLOT_PREVIEWS = 1;
const SLOT_HFS = 2;
const SLOT_TCP_BROKER = 3;
const SLOT_RQLITE_HTTP = 4;
const SLOT_RQLITE_RAFT = 5;

/** Host rqlite HTTP port of the first checkout; later checkouts add 100 each. */
const HOST_RQLITE_BASE_PORT = 4001;
const HOST_CHECKOUT_STEP = 100;

/**
 * Index of this checkout among parallel checkouts on the machine (0 for
 * the first). `PRYV_TEST_CHECKOUT_INDEX` wins; otherwise it is derived from
 * the rqlite port configured in `config/test-config.yml`, where each
 * checkout already sets its host services on offset ports. Read
 * synchronously: the overrides are computed at module load, before config.
 */
export function getCheckoutIndex (): number {
  const fromEnv = parseInt(process.env.PRYV_TEST_CHECKOUT_INDEX || '', 10);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv;
  if (cachedCheckoutIndex == null) cachedCheckoutIndex = checkoutIndexFromConfigFile();
  return cachedCheckoutIndex;
}
let cachedCheckoutIndex: number | null = null;

/** Exported for tests: parse the checkout index out of a test-config text. */
export function checkoutIndexFromConfigText (text: string): number {
  const m = /\n\s+rqlite:\s*\n(?:[^\n]*\n)*?\s+url:\s*\S*:(\d+)/.exec('\n' + text);
  if (m == null) return 0;
  const offset = parseInt(m[1], 10) - HOST_RQLITE_BASE_PORT;
  return offset > 0 && offset % HOST_CHECKOUT_STEP === 0 ? offset / HOST_CHECKOUT_STEP : 0;
}

function checkoutIndexFromConfigFile (): number {
  try {
    return checkoutIndexFromConfigText(fs.readFileSync(path.join(REPO_ROOT, 'config', 'test-config.yml'), 'utf8'));
  } catch {
    return 0;
  }
}

function workerPort (workerId: number, slot: number): number {
  return PORT_BAND_BASE + getCheckoutIndex() * CHECKOUT_BAND + workerId * PORT_STRIDE + slot;
}

interface WorkerOverrides {
  workerId: number;
  isParallel: boolean;
  postgresqlDatabase: string;
  sqlitePath: string;
  previewsDirPath: string;
  rqliteUrl: string;
  rqliteRaftPort: number;
  rqliteDataDir: string;
  httpPort: number;
  hfsPort: number;
  previewsPort: number;
  tcpBrokerPort: number;
  customExtensionsDir: string;
}

let rqliteChild: ChildProcess | null = null;
let cleanupRegistered = false;
let setupDone = false;
let pidFilePath: string | null = null;

/**
 * Compute the per-worker PG pool max so the aggregate connection count
 * stays below PG's `max_connections` even at high worker counts.
 *
 * Workers ≈ `MOCHA_JOBS` env or `max(2, cpus-1)` — same default as
 * `.mocharc.js` `defaultParallelJobs`. Estimated PG conns per worker:
 * `2 pools × max × 2 processes` (parent + DIM-spawned child).
 *
 * Budget defaults to 240, sized for the bumped dev PG (`max_connections=300`,
 * see `storages/engines/postgresql/scripts/setup` + `var-pryv/postgresql-data/
 * postgresql.conf`). Overridable via `PG_MAX_CONN_BUDGET` env for CI / hosts
 * still on the historical 100-conn default (use `PG_MAX_CONN_BUDGET=80`).
 *
 * Result is clamped to `[1, 4]` — `4` matches the historical low-worker
 * default; `1` is the safe floor for very high worker counts (pg-pool
 * serializes acquires per pool, fine because each test awaits its query
 * sequentially).
 */
export function computePgPoolMax (): number {
  const envJobs = parseInt(process.env.MOCHA_JOBS || '', 10);
  const workers = Number.isFinite(envJobs) && envJobs > 0
    ? envJobs
    : Math.max(2, require('node:os').cpus().length - 1);
  const envBudget = parseInt(process.env.PG_MAX_CONN_BUDGET || '', 10);
  const PG_BUDGET = Number.isFinite(envBudget) && envBudget > 0 ? envBudget : 240;
  const POOLS_PER_WORKER = 2;
  const PROCESSES_PER_WORKER = 2;
  const perWorker = Math.floor(PG_BUDGET / (workers * POOLS_PER_WORKER * PROCESSES_PER_WORKER));
  return Math.min(4, Math.max(1, perWorker));
}

/**
 * Returns the current mocha worker id. Defaults to 0 when the test
 * harness is running sequentially (or when mocha hasn't set
 * `MOCHA_WORKER_ID`).
 */
export function getWorkerId (): number {
  const raw = process.env.MOCHA_WORKER_ID;
  if (raw == null || raw === '') return 0;
  const id = parseInt(raw, 10);
  return Number.isFinite(id) && id >= 0 ? id : 0;
}

/**
 * True when mocha was invoked with `MOCHA_PARALLEL=1`. The harness only
 * activates in parallel mode; sequential matrices keep using the host
 * rqlited at the standard ports.
 */
export function isParallelMode (): boolean {
  return process.env.MOCHA_PARALLEL === '1';
}

/**
 * Computes the overrides of a worker (port band above, per-worker database
 * name and directories). Changes nothing: the harness applies them, only when
 * `isParallelMode()` is true, so sequential mode is untouched.
 */
export function getPerWorkerOverrides (workerId: number = getWorkerId()): WorkerOverrides {
  // Path-typed config values must be absolute so consumers don't
  // re-resolve them against an unpredictable cwd. Engines + bin/master.js
  // both call `path.isAbsolute(p) ? p : path.resolve(process.cwd(), p)`,
  // and test workers run from `components/<name>/`.
  return {
    workerId,
    isParallel: isParallelMode(),
    postgresqlDatabase: `pryv-node-test-w${workerId}`,
    sqlitePath: path.join(REPO_ROOT, `var-pryv/users-test-w${workerId}/`),
    previewsDirPath: path.join(REPO_ROOT, `var-pryv/previews-test-w${workerId}/`),
    rqliteUrl: `http://localhost:${workerPort(workerId, SLOT_RQLITE_HTTP)}`,
    rqliteRaftPort: workerPort(workerId, SLOT_RQLITE_RAFT),
    rqliteDataDir: path.join(REPO_ROOT, `var-pryv/rqlite-data-w${workerId}/`),
    httpPort: workerPort(workerId, SLOT_HTTP),
    hfsPort: workerPort(workerId, SLOT_HFS),
    previewsPort: workerPort(workerId, SLOT_PREVIEWS),
    tcpBrokerPort: workerPort(workerId, SLOT_TCP_BROKER),
    // Per-worker scratch dir for fixtures that previously wrote into the
    // shared `<repo>/custom-extensions/` directory (e.g. AP04's
    // `customAuthStepFn.js`). Lives under `var-pryv/` so it's gitignored
    // and swept by `just clean-test-data-parallel`. Sequential mode
    // (handled by `applyParallelWorkerConfig` early-return) keeps the
    // default folder from `paths-config.js`.
    customExtensionsDir: path.join(REPO_ROOT, `var-pryv/custom-extensions-w${workerId}/`)
  };
}

/**
 * Apply the per-worker config overrides via `config.set` (parallel mode
 * only). These settings are read lazily, so calling `set` before any factory
 * captures the value is enough to propagate.
 *
 * Idempotent — safe to call multiple times.
 */
export async function applyParallelWorkerConfig (): Promise<WorkerOverrides> {
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();
  const o = getPerWorkerOverrides();

  // Even in non-parallel mode we expose getPerWorkerOverrides() to
  // diagnostics, but we DO NOT mutate the config: tests would lose the
  // ability to talk to the host rqlited at 4001.
  if (!o.isParallel) return o;

  config.set('storages:engines:postgresql:database', o.postgresqlDatabase);
  // Shrink the PG pool in parallel mode so workers, each running
  // DIM-spawned child api-servers, don't saturate PG's `max_connections`
  // (see computePgPoolMax).
  config.set('storages:engines:postgresql:max', computePgPoolMax());
  config.set('storages:engines:sqlite:path', o.sqlitePath);
  config.set('storages:engines:filesystem:previewsDirPath', o.previewsDirPath);
  config.set('storages:engines:rqlite:url', o.rqliteUrl);
  config.set('storages:engines:rqlite:raftPort', o.rqliteRaftPort);
  config.set('storages:engines:rqlite:dataDir', o.rqliteDataDir);
  config.set('http:port', o.httpPort);
  config.set('http:hfsPort', o.hfsPort);
  config.set('http:previewsPort', o.previewsPort);
  config.set('tcpBroker:port', o.tcpBrokerPort);

  // Per-worker custom-extensions dir. api-server's application.ts reads this
  // key when resolving customAuthStepFn; in parallel
  // mode multiple workers would otherwise collide on the shared
  // `<repo>/custom-extensions/` path. Created up front so test fixtures
  // can write into it without a pre-flight mkdir each time.
  fs.mkdirSync(o.customExtensionsDir, { recursive: true });
  config.set('customExtensions:defaultFolder', o.customExtensionsDir);

  // Mirror the same overrides into `process.env` using boiler's `__`
  // path separator. Subprocesses spawned by tests (CLI tests via
  // `spawnSync('node', [bin/X.js])`, ProcessProxy children, the
  // reg-2core fork) inherit parent env by default; boiler's
  // `store.env({separator:'__'})` then picks these up at the
  // subprocess's own init time and aligns it with the per-worker
  // rqlite/PG/SQLite. The parent's in-memory `config.set` calls above
  // still win for the parent (memory > env in nconf priority).
  applyEnvMirror(o);

  return o;
}

/**
 * Mirror selected per-worker overrides into `process.env` using boiler's
 * `__` separator. These need to be set at MODULE LOAD time (before any
 * `getConfig()`-awaiting code resolves), so boiler picks them up via
 * `store.env({separator:'__'})` at its first init.
 *
 * Why module-load instead of `mochaHooks.beforeAll`-only:
 *   - admin CLI subprocesses (`bin/mail.js`, `bin/dns-records.js`,
 *     `bin/observability.js`) inherit `process.env` and re-init boiler
 *     from disk.
 *   - `components/cache/src/index.ts` calls `loadConfiguration().catch()`
 *     at module-load — that fires `getConfig().then(c => c.get('tcpBroker:port'))`
 *     and locks the tcp_pubsub broker port BEFORE `mochaHooks.beforeAll`
 *     runs `config.set('tcpBroker:port', ...)`. With the env mirror set
 *     at parallelWorkerSetup.ts load (transitively required from
 *     `test-helpers/src/index.ts`), boiler's env store has the right
 *     value when the first `getConfig()` resolves.
 *
 * Scoped:
 *   - `storages:engines:rqlite:url` — for CLI subprocesses.
 *   - `tcpBroker:port` — for cache-module module-load race + same for
 *     subprocesses.
 *
 * NOT mirrored (intentionally):
 *   - `http:port` etc. — `reg-2core` forks with explicit `CORE_PORT` env
 *     and mirroring `http__port` would override that via boiler's env
 *     store, triggering EADDRINUSE.
 *   - SQLite/filesystem: no current subprocess opens those
 *     independent of the parent. Expand selectively if/when needed. The
 *     PG database name is set in the environment by `presetWorkerEnv`.
 */
function applyEnvMirror (o: WorkerOverrides): void {
  process.env.storages__engines__rqlite__url = o.rqliteUrl;
  process.env.tcpBroker__port = String(o.tcpBrokerPort);
}

// Apply env mirror at MODULE LOAD so cache module's
// `loadConfiguration()` at-load `getConfig()` race resolves with the
// per-worker `tcpBroker:port`. No-op outside parallel mode.
if (isParallelMode()) {
  applyEnvMirror(getPerWorkerOverrides());
}

/**
 * Set this worker's environment (the mirror above and the PostgreSQL database
 * name, so forked children talk to the database of their parent). To be called
 * before `boiler.init()`: boiler reads `process.env` once, there. No-op outside
 * a mocha worker: in the mocha parent it would pin worker 0's ports, which the
 * workers inherit.
 */
export function presetWorkerEnv (): void {
  if (!isParallelMode() || process.env.MOCHA_WORKER_ID == null) return;
  const o = getPerWorkerOverrides();
  applyEnvMirror(o);
  process.env.storages__engines__postgresql__database = o.postgresqlDatabase;
}

/**
 * Spawn the worker-private rqlited. Returns once `/readyz` responds OK.
 * No-op when not in parallel mode (the host rqlited at 4001 serves
 * sequential tests).
 *
 * Idempotent — repeat calls within the same worker reuse the live
 * process.
 */
export async function spawnWorkerRqlited (o: WorkerOverrides): Promise<void> {
  if (!o.isParallel) return;
  if (rqliteChild != null && rqliteChild.exitCode == null) return;

  const httpPort = workerPort(o.workerId, SLOT_RQLITE_HTTP);
  const raftPort = o.rqliteRaftPort;
  const dataDir = path.isAbsolute(o.rqliteDataDir)
    ? o.rqliteDataDir
    : path.resolve(REPO_ROOT, o.rqliteDataDir);
  const binPath = path.resolve(REPO_ROOT, 'bin-ext', 'rqlited');

  if (!fs.existsSync(binPath)) {
    throw new Error(`[parallelWorkerSetup] rqlited binary missing at ${binPath} — run storages/engines/rqlite/scripts/setup`);
  }
  fs.mkdirSync(dataDir, { recursive: true });

  const args = [
    '-node-id', `single-w${o.workerId}`,
    '-http-addr', `0.0.0.0:${httpPort}`,
    '-http-adv-addr', `127.0.0.1:${httpPort}`,
    '-raft-addr', `127.0.0.1:${raftPort}`,
    dataDir
  ];
  // Note: raft tuning for faster startup was attempted but reverted —
  // rqlite enforces `LeaseTimeout <= HeartbeatTimeout <= ElectionTimeout`
  // and the defaults (500ms/1s/1s) are the floor without re-deriving all
  // three. Election dominates startup (~1s) but it's a one-time
  // per-worker cost, amortized across many test files per worker.

  // Bind to a local const so TS narrows non-null for the rest of the
  // function — the module-scoped `rqliteChild` would otherwise be
  // re-widened to `ChildProcess | null` at every subsequent use.
  const child = spawn(binPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false
  });
  rqliteChild = child;

  // Silently drain stdio so the child doesn't block on a full pipe.
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});

  child.on('error', (err: Error) => {
    process.stderr.write(`[parallelWorkerSetup w${o.workerId}] rqlited spawn error: ${err.message}\n`);
  });

  child.on('exit', () => {
    rqliteChild = null;
  });

  pidFilePath = path.join(dataDir, 'rqlited.pid');
  if (child.pid != null) {
    try {
      fs.writeFileSync(pidFilePath, String(child.pid));
    } catch {
      // Pidfile is a courtesy for external cleanup; don't fail the worker over it.
    }
  }

  registerCleanupHooks();

  await waitForRqliteReady(o.rqliteUrl, 30000, o.workerId);
}

/**
 * Stop the worker-private rqlited. Idempotent. Safe to call from both
 * `afterAll` and from signal handlers.
 *
 * Returns once the child is reaped or the 5-second SIGKILL fallback
 * fires.
 */
export async function stopWorkerRqlited (): Promise<void> {
  return new Promise((resolve) => {
    if (rqliteChild == null) {
      cleanupPidFile();
      return resolve();
    }
    const child = rqliteChild;
    rqliteChild = null;
    let resolved = false;
    child.once('exit', () => {
      if (resolved) return;
      resolved = true;
      cleanupPidFile();
      resolve();
    });
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    setTimeout(() => {
      if (resolved) return;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      resolved = true;
      cleanupPidFile();
      resolve();
    }, 5000).unref();
  });
}

/**
 * Apply the config overrides, spawn rqlited and create its schema (all
 * no-ops outside parallel mode). Used by mochaHooks.beforeAll in `helpers-base.ts`.
 */
export async function setupParallelWorker (): Promise<WorkerOverrides> {
  const o = await applyParallelWorkerConfig();
  await spawnWorkerRqlited(o);
  await initWorkerRqliteSchema(o);
  setupDone = true;
  return o;
}

/**
 * Create the `keyValue` table on the per-worker rqlited BEFORE any
 * test starts. Otherwise tests that
 * reach `Platform.deleteUser` / `getUserIndexedField` via fixture
 * cleanup (`fixtures.user(...)` calls `FixtureUser.remove` calls
 * `UsersRepository.deleteOne` calls `Platform.deleteUser` calls
 * `DBrqlite.getUserIndexedField`) BEFORE the worker's own `initCore`
 * runs `storages.init()` get an `rqlite SQL error: no such table:
 * keyValue` ([PCRO], [RGLG] class of failures).
 *
 * Idempotent (`CREATE TABLE IF NOT EXISTS`); cheap (<5ms after rqlited
 * is already at `readyz`-ok).
 */
async function initWorkerRqliteSchema (o: WorkerOverrides): Promise<void> {
  if (!o.isParallel) return;
  try {
    const { DBrqlite } = require('storages/engines/rqlite/src/DBrqlite.ts');
    const db = new DBrqlite(o.rqliteUrl);
    await db.init();
  } catch (err: any) {
    process.stderr.write(`[parallelWorkerSetup w${o.workerId}] DBrqlite.init failed: ${err.message}\n`);
    throw err;
  }
}

/**
 * Stop rqlited and drop its pidfile, if `setupParallelWorker` ran. Wired into
 * mochaHooks.afterAll; process exit and signals use a synchronous best-effort
 * variant (see `registerCleanupHooks`).
 */
export async function teardownParallelWorker (): Promise<void> {
  if (!setupDone) return;
  setupDone = false;
  await stopWorkerRqlited();
}

// --- internals ----------------------------------------------------------

async function waitForRqliteReady (url: string, timeoutMs: number, workerId: number): Promise<void> {
  const start = Date.now();
  const readyz = url.replace(/\/$/, '') + '/readyz';
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(readyz);
      if (res.ok) return;
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`[parallelWorkerSetup w${workerId}] rqlited at ${url} not ready within ${timeoutMs}ms`);
}

function cleanupPidFile (): void {
  if (pidFilePath == null) return;
  try { fs.unlinkSync(pidFilePath); } catch { /* gone already */ }
  pidFilePath = null;
}

export function registerCleanupHooks (): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;

  // Synchronous best-effort on exit: signal it, so
  // the rqlited process doesn't survive its parent worker.
  process.on('exit', () => {
    if (rqliteChild?.pid != null) {
      try { process.kill(rqliteChild.pid, 'SIGTERM'); } catch { /* gone */ }
    }
    if (pidFilePath != null) {
      try { fs.unlinkSync(pidFilePath); } catch { /* gone */ }
    }
  });

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => {
      // best-effort sync kill then exit
      if (rqliteChild?.pid != null) {
        try { process.kill(rqliteChild.pid, 'SIGTERM'); } catch { /* gone */ }
      }
      if (pidFilePath != null) {
        try { fs.unlinkSync(pidFilePath); } catch { /* gone */ }
      }
      // As a process ended by the signal: an interrupted worker is not a success.
      process.exit(128 + require('node:os').constants.signals[sig]);
    });
  }
}

export default {
  getWorkerId,
  isParallelMode,
  getPerWorkerOverrides,
  applyParallelWorkerConfig,
  spawnWorkerRqlited,
  stopWorkerRqlited,
  setupParallelWorker,
  teardownParallelWorker
};
