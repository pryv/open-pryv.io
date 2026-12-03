/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Base test helpers for all components
 * Provides common Pattern C test initialization
 */

// Pre-seed per-worker env vars BEFORE boiler.init runs in
// `api-server-tests-config.ts` below. boiler reads `process.env` once
// at `init()` and locks values into its env-store. If we wait for
// `mochaHooks.beforeAll` or even `parallelWorkerSetup` module-load, the
// env mirror lands too late — `components/cache/src/index.ts` calls
// `loadConfiguration().catch()` at module-load which fires
// `getConfig().then(c => c.get('tcpBroker:port'))`. That read happens
// against the boiler env-store, locking the wrong port.
// helpers-base.ts is the earliest reliable per-worker entry point —
// mocha workers `require:` test/helpers.js → test-helpers/helpers-base.ts
// transitively, and MOCHA_WORKER_ID is set by mocha at worker fork
// before any code in the worker process runs.
//
// Worker-only: parent mocha process doesn't have MOCHA_WORKER_ID set;
// applying stride=0 in the parent would pin the broker to 4222 there
// and the workers (which inherit env at fork) would then collide on
// EADDRINUSE. Gating on MOCHA_WORKER_ID confines the override to
// worker processes, and overrides any inherited-from-parent value.
if (process.env.MOCHA_PARALLEL === '1' && process.env.MOCHA_WORKER_ID != null) {
  const wid = parseInt(process.env.MOCHA_WORKER_ID, 10);
  const stride = (Number.isFinite(wid) && wid >= 0 ? wid : 0) * 10;
  process.env.storages__engines__rqlite__url = `http://localhost:${4011 + stride}`;
  process.env.tcpBroker__port = String(4222 + stride);
  // Mirror PG database name too, so TestServerContext-forked
  // api-server children (hfs-server, root-seq etc.) talk to the SAME
  // per-worker database as the test parent. Without this, parent writes
  // to `pryv-node-test-w1` but forked children read from default
  // `pryv-node-test` → 404 on every fixture lookup.
  process.env.storages__engines__postgresql__database = `pryv-node-test-w${wid}`;
}

require('./api-server-tests-config.ts');
const { getConfig, getConfigUnsafe } = require('@pryv/boiler');

// Apply the STORAGE_ENGINE=sqlite override at MODULE LOAD time so every
// test component (audit / cache / mall / ... that loads helpers-base.ts
// directly via its own test/helpers.js) picks up the engine override —
// not just api-server which loads helpers-c.ts. Without this, the
// non-api-server matrix components would boot with the default engine
// (postgresql) while api-server's process ran SQLite — Pattern A
// child cores' cross-engine writes then leaked into the next
// component's `checkIndexAndPlatformIntegrity` hook.
//
// SCOPE: SQLite only. Under STORAGE_ENGINE=postgresql we leave the
// default-config values in place — overriding via `cfg.set()` here
// (memory scope, highest priority) blocks later `injectTestConfig`
// resets that mall tests rely on and timed them out under matrix
// mode. The default engine is already PG, so this is a no-op move.
//
// We DELIBERATELY leave `storages:audit:engine` alone in all modes: the
// audit component, which loads only helpers-base.ts, runs on its default
// engine in the matrix and on PostgreSQL through `just test-pg-audit`.
require('./testStorageEngines.ts').applyTestStorageEngine();

// platform.piiMode defaults to "hashed" since 2.0.0-rc.3, and Platform.init
// refuses to boot when piiHmacKey is unset. EVERY component test boots
// Platform through this base helper, so inject a fixed test pepper at
// module-load here (memory scope, survives injectTestConfig resets) — the
// matrix then exercises the production-default hashed path. Multi-core
// child cores set the same value via core-process.js + PII_HMAC_KEY. An
// operator opting a real deployment OUT sets platform.piiMode: cleartext.
{
  const cfg = getConfigUnsafe(true);
  cfg.set('platform:piiHmacKey', process.env.PII_HMAC_KEY || 'WLthDQK7GoYZINg7uIeWN9eANnj2BSh4zEZmRPyR5y0=');
}

const storage = require('storage');
const supertest = require('supertest');
const { getApplication } = require('api-server/src/application.ts');
const { databaseFixture } = require('test-helpers');
const { pubsub } = require('messages');
const userLocalDirectory = require('storage').userLocalDirectory;
const { removeTestUserDirectory } = require('./removeTestUserDirectory.ts');

let initTestsDone = false;
let initCoreDone = false;
let options: any = {};
const _global: any = global as any;

/**
 * Once per process: load the config into `global.config`, then run the
 * `beforeInitTests` option
 */
async function initTests () {
  if (initTestsDone) return;
  initTestsDone = true;
  _global.config = await getConfig();
  // Expose snapshot/restore helpers as globals so tests reaching
  // `config` as a global also get `withInjectedConfig` /
  // `injectTestConfigSnapshot` without an explicit require.
  const { withInjectedConfig, injectTestConfigSnapshot } = require('./withInjectedConfig.ts');
  _global.withInjectedConfig = withInjectedConfig;
  _global.injectTestConfigSnapshot = injectTestConfigSnapshot;
  await userLocalDirectory.init();
  // Counterparty calls (consent, delegation, OAuth notices): after their URL
  // checks, go through `globalThis.fetch`, which the suites replace with an
  // in-process shim; the guarded client has its own unit tests.
  require('business/src/outbound/peerFetch.ts').setPeerTransportForTests((url: string, init: RequestInit) => globalThis.fetch(url, init));

  if (options.beforeInitTests) {
    await options.beforeInitTests();
  }
}

/**
 * Once per process, after `initTests`: start the in-process API server with the
 * `testConfig` and `methods` options, and set the globals the tests use (`app`,
 * `coreRequest`, `getNewFixture`, `notifications`, ...)
 */
async function initCore () {
  if (initCoreDone) return;
  initCoreDone = true;

  // Build config
  // Parallel mode: each worker has its own in-memory cache that cannot be
  // invalidated by other workers' direct DB modifications (fixture
  // inserts/deletes). Without transport, cache entries become stale and cause
  // spurious 403/404 errors. Only disable caching when truly parallel.
  const isParallelMode = process.env.MOCHA_PARALLEL === '1';
  const testConfig = {
    dnsLess: { isActive: true },
    // The CMC retry loop queues records (the suites assert them) but its
    // background schedulers never run in the test core: a tick landing
    // during a test would process the records the test drives by hand.
    cmc: { retryLoop: { startScheduler: false } },
    ...(isParallelMode ? { caching: { isActive: false } } : {}),
    ...options.testConfig
  };
  _global.config.injectTestConfig(testConfig);

  // Hook before app initialization
  if (options.beforeInitCore) {
    await options.beforeInitCore();
  }

  await require('storages').init(_global.config);
  _global.app = getApplication();
  await _global.app.initiate();

  // Get StorageLayer (now initialized by app) for engine-agnostic fixtures
  const storageLayer = await storage.getStorageLayer();

  // Reconfigure test dependencies for the selected engine
  const dependencies = require('./dependencies.ts');
  await dependencies.init();

  _global.getNewFixture = function () {
    const fixture = databaseFixture(storageLayer);
    // Add profile helper — uses StorageLayer.profile (engine-agnostic)
    fixture.context.profile = async (username: any, profileData: any) => {
      const user = { id: username };
      await new Promise<void>((resolve) => {
        storageLayer.profile.removeOne(user, { id: profileData.id }, () => resolve());
      });
      await new Promise((resolve, reject) => {
        storageLayer.profile.insertOne(user, { id: profileData.id, data: profileData.data }, (err: any, result: any) => {
          if (err) reject(err);
          else resolve(result);
        });
      });
    };
    return fixture;
  };

  // Initialize notifications
  _global.testMsgs = [];
  const testNotifier = {
    emit: (...args: any[]) => _global.testMsgs.push(args)
  };
  pubsub.setTestNotifier(testNotifier);
  pubsub.status.emit(pubsub.SERVER_READY);

  // Notification tracking helpers
  _global.notifications = {
    reset: () => { _global.testMsgs = []; },
    count: (type: any, username: any) => {
      return _global.testMsgs.filter((msg: any) =>
        msg[0] === type && (username == null || msg[1] === username)
      ).length;
    },
    eventsChanged: (username: any) => _global.notifications.count('test-events-changed', username),
    streamsChanged: (username: any) => _global.notifications.count('test-streams-changed', username),
    accountChanged: (username: any) => _global.notifications.count('test-account-changed', username),
    accessesChanged: (username: any) => _global.notifications.count('test-accesses-changed', username),
    all: () => _global.testMsgs
  };

  // Load API methods based on options
  const methods = options.methods || ['events', 'streams', 'service', 'auth/login', 'auth/register', 'accesses', 'account', 'profile', 'webhooks', 'shared-secrets', 'utility', 'mfa', 'delegations', 'externalIds', 'accountAutoDeletion', 'addressAliases', 'audit'];

  for (const method of methods) {
    const mod = require(`api-server/src/methods/${method}.ts`);
    // Node 24 require(esm) returns a namespace; the registration function lives on .default
    const loaded = (mod && mod.default) || mod;
    if (typeof loaded === 'function') {
      await loaded(_global.app.api);
    }
  }

  // Bind ONE server for the whole run and hand supertest the listening server
  // rather than the bare app.
  //
  // Given an app that is not listening, supertest binds a fresh ephemeral port
  // per request and tears it down afterwards. Over a full suite that is
  // thousands of bind/close cycles, and the resulting port churn is a real
  // source of cross-talk: a connection can land on a port that has just been
  // recycled, so a request occasionally receives a response that belongs to
  // some other listener on the machine, or a desynchronised one. That shows up
  // as unrelated suites failing at random under load (spurious 404s, socket
  // "Parse Error", hook timeouts) while every one of them passes in isolation.
  //
  // Passing an already-listening server makes supertest reuse it: one port for
  // the entire run.
  const coreServer = _global.app.expressApp.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    coreServer.once('listening', resolve);
    coreServer.once('error', reject);
  });
  // Keeping the process alive is the runner's business, not this socket's.
  coreServer.unref();
  _global.coreServer = coreServer;
  _global.coreRequest = supertest(coreServer);

  // Hook after initialization
  if (options.afterInitCore) {
    await options.afterInitCore();
  }
}

/**
 * Set the options (`testConfig`, `methods`, the `beforeInitTests`,
 * `beforeInitCore` and `afterInitCore` hooks) and the base globals, plus those
 * of `opts.globals`
 */
function init (opts: any = {}) {
  options = opts;

  // Base globals
  const baseGlobals = {
    initCore,
    initTests,
    assert: require('node:assert'),
    cuid: require('cuid'),
    charlatan: require('charlatan'),
    sinon: require('sinon'),
    path: require('path'),
    _: require('lodash')
  };

  // Merge with component-specific globals
  Object.assign(global, baseGlobals, opts.globals || {});
}

const SLOW_CHECK_MS = 5000;
// The per-test integrity hooks get their own limit instead of the suite's
// (20 s for api-server): a hook timeout stops the whole run. On SQLite
// almost all of the check is the users index side: it opens the files of
// every user directory the index does not list (see
// `removeOrphanUserDirectories`, which keeps their number down). Those reads
// are synchronous: with about a thousand such directories the check took 0.2
// to 2 s on an idle machine and reached 78 s with sibling suites loading it
// (load average about twice the cores), the event loop blocked throughout (no
// watchdog line, mocha reports the timeout only once the check returns).
const INTEGRITY_HOOK_TIMEOUT_MS = 180000;
// A user directory changed more recently than this is left to the next
// check: an account another process is registering has its directory before
// its index entry.
const ORPHAN_DIRECTORY_MIN_AGE_MS = 10000;
// The full check runs once per test file (at its first test, once the
// storages are up) and once at the end of the run, not before and after
// every test: its cost grows with the users a suite holds, and twice per
// test made a long SQLite suite pay it thousands of times. A problem left
// by a file is reported at the next file's first test, naming that file.
// INTEGRITY_CHECK_EACH_TEST=1 checks before and after every test again, to
// find the test that left it.
const INTEGRITY_CHECK_EACH_TEST = process.env.INTEGRITY_CHECK_EACH_TEST === '1';

/**
 * Get the mocha root hooks: parallel worker setup / teardown, removal of the
 * users a run leaves, platform and users index integrity checks (none of the
 * latter with `isParallelMode` or `MOCHA_PARALLEL=1`)
 */
function getMochaHooks (isParallelMode = false) {
  const fs = require('fs');
  const util = require('util');
  const path = require('path');

  let usersIndex: any, platform: any;
  const integrityHooksOn = !(isParallelMode || process.env.MOCHA_PARALLEL === '1');
  // The test file whose start was checked last (per-file mode), the file of
  // the last test seen (checked or not: some files switch the check off),
  // and the file seen before that one.
  let checkedFile: string | null = null;
  let seenFile: string | null = null;
  let previousFile: string | null = null;

  /** False when the check is switched off or the storages are not up yet (see beforeEach). */
  function integrityCheckReady (): boolean {
    if (process.env.DISABLE_INTEGRITY_CHECK === '1') return false;
    return require('storages').storageLayer != null;
  }

  async function initIndexPlatform () {
    if (usersIndex != null) return;
    const { getUsersLocalIndex } = require('storage');
    usersIndex = await getUsersLocalIndex();
    platform = require('platform').platform;
    await platform.init();
  }

  async function checkIndexAndPlatformIntegrity (title: any) {
    // A check still running after SLOW_CHECK_MS is reported with the side it
    // is on: a rare hang of this hook (mocha timeout) stops the whole run, and
    // the report tells the init from the platform side from the users index
    // side. Armed at entry, so the whole hook is covered. A hook that took
    // longer than SLOW_CHECK_MS is reported once more at its end: a stall
    // outside the awaits (a blocked event loop delays the watchdog too) is
    // still visible after the fact.
    const started = Date.now();
    let side = 'init';
    const watch = setTimeout(() => {
      process.stderr.write(`[integrity hook] ${title}: ${side} check still running after ${Date.now() - started} ms\n`);
    }, SLOW_CHECK_MS);
    watch.unref();
    const checks: any[] = [];
    try {
      await initIndexPlatform();
      side = 'platform';
      checks.push(await platform.checkIntegrity());
      side = 'users index';
      checks.push(await usersIndex.checkIntegrity());
    } finally {
      clearTimeout(watch);
      const took = Date.now() - started;
      if (took > SLOW_CHECK_MS) process.stderr.write(`[integrity hook] ${title}: took ${took} ms\n`);
    }
    for (const check of checks) {
      if (check.errors.length > 0) {
        const checkStr = util.inspect(checks, false, null, true);
        // Most often NOT a product bug: leftover users from another
        // component's suite (or an aborted run) desync platform vs
        // repository, and every test in this suite then fails here.
        throw new Error(`${title} => Check should be empty \n${checkStr}\n` +
          'HINT: this usually means stale test DBs (a prior suite or aborted run ' +
          'left users behind) — run `just clean-test-data` and retry before ' +
          'suspecting the code under test.');
      }
    }
    await removeOrphanUserDirectories();
  }

  /**
   * SQLite (per-user files), after a check that passed: removes the user
   * directories the users index does not list. The check reports each such
   * directory that holds rows, so these hold none. Accounts a test deletes
   * with `usersRepository.deleteOne` or `deleteAll` keep their directory
   * (the account deletion flow wipes it as a step of its own), and so do
   * accounts a suite leaves behind once a later reset wipes the index; the
   * check opens the files of every one of them, so left in place they cost
   * more at each file of the run. The platform trail is not an account and
   * stays.
   */
  async function removeOrphanUserDirectories () {
    if (process.env.STORAGE_ENGINE !== 'sqlite') return;
    const { isPlatformTrail } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const userIds: string[] = await userLocalDirectory.listUserIds();
    // Read after the directories: an account registered meanwhile is known.
    const indexed = new Set(Object.values(await usersIndex.getAllByUsername()));
    const settledBefore = Date.now() - ORPHAN_DIRECTORY_MIN_AGE_MS;
    for (const userId of userIds) {
      if (indexed.has(userId) || isPlatformTrail(userId)) continue;
      let changed: number;
      try {
        changed = (await fs.promises.stat(userLocalDirectory.getPathForUser(userId))).mtimeMs;
      } catch {
        continue; // removed meanwhile
      }
      if (changed > settledBefore) continue;
      await removeTestUserDirectory(userId);
    }
  }

  /**
   * Removes every account the run leaves behind: repository, platform rows,
   * user directories (with the SQLite audit files they hold) and the audit
   * records of an audit storage that keeps them elsewhere (PostgreSQL), the
   * platform trail's included. Suites create users in many ways (fixtures,
   * dynamic data sets, registrations through a spawned server) and many never
   * remove them; once another component's run wipes the shared platform
   * store, such a user stays in the repository without its platform rows and
   * the next run fails the integrity hook before its first test. Audit
   * records left behind make every later run slower (a fill of the audit
   * index walks them all).
   * Sequential runs only (parallel workers own their databases), and only
   * when this run opened the storages. `PRYV_TEST_KEEP_DATA=1` keeps the data
   * for inspection.
   */
  async function removeRunUsers () {
    if (process.env.MOCHA_PARALLEL === '1' || process.env.PRYV_TEST_KEEP_DATA === '1') return;
    const storages = require('storages');
    if (storages.storageLayer == null) return;
    const { getUsersRepository } = require('business/src/users/index.ts');
    const usersRepository = await getUsersRepository();
    await usersRepository.deleteAll();
    await userLocalDirectory.init();
    for (const userId of await userLocalDirectory.listUserIds()) {
      await userLocalDirectory.deleteUserDirectory(userId);
    }
    const auditStorage = storages.auditStorage;
    if (typeof auditStorage?.deleteAllTestOnly === 'function') {
      try {
        await auditStorage.deleteAllTestOnly();
      } catch (err: unknown) {
        // Not a failure of the run, but never silent: the next runs inherit them.
        process.stderr.write(`[run cleanup] audit records not removed: ${(err as Error)?.message ?? err}\n`);
      }
    }
  }

  return {
    async beforeAll (this: any) {
      // Spawning worker-private rqlited can take 5-10s on slower boxes
      // (with PG/SQLite init on top). The default mocha
      // hook timeout doubles in parallel mode (2s → 4s in `.mocharc.js`)
      // but that's still too tight for the OS-level fork + readyz wait.
      // api-server overrides `timeout: 10000` so it inherits 20s and
      // works; other components (audit/cache/storages/...) use the 2s
      // default and timeout out. Set the hook-local timeout explicitly
      // to 30s so it doesn't depend on the per-component mocharc
      // timeout setting at all.
      this.timeout(30000);
      // Apply per-worker config overrides + spawn the worker-private
      // rqlited BEFORE any config-reading code runs (the
      // previewsDirPath lookup below, storages.init() in initCore, …).
      // No-op in non-parallel mode (host rqlited at 4001 serves the
      // sequential matrix unchanged).
      const { setupParallelWorker } = require('./parallelWorkerSetup.ts');
      await setupParallelWorker();

      const config = await getConfig();
      const previewsDirPath = config.get('storages:engines:filesystem:previewsDirPath');
      if (!fs.existsSync(previewsDirPath)) {
        fs.mkdirSync(previewsDirPath, { recursive: true });
      }
      // Static event fixtures (test-helpers/data/events.ts) defer their
      // integrity attachment until post-init. Trigger that here,
      // after `await getConfig()`, so any test consumer that reads
      // `testData.events` directly (rather than going through
      // `resetEvents`) still sees integrity-ready events.
      const { ensureIntegrity: ensureEventsIntegrity } = require('./data/events.ts');
      ensureEventsIntegrity();

      // Matrix-mode hygiene (SQLite only): between component runs the
      // persistent platform DB (rqlite at :4001) AND the per-user-file
      // SQLite index keep state from earlier components — api-server's
      // `versioning.test.js [VE07]` registers users via POST /users
      // with no explicit cleanup and the leftover users produce a
      // 1-vs-N drift in the `checkIndexAndPlatformIntegrity`
      // hook of the next matrix component (mall, …).
      //
      // Under PG the cleanup paths already keep things in sync via
      // the shared `users` table — and the wipe destabilises the
      // `[ASTE]` audit suite under matrix mode — so the gate is
      // `STORAGE_ENGINE === 'sqlite'`.
      //
      // Also skipped for api-server (PRYV_IS_API_SERVER_TEST=1 set by
      // helpers-c.ts) — api-server runs FIRST in the matrix, has no
      // upstream pollution to clean, and racing with helpers-c.ts
      // `dependencies.init()` regresses `[ACUP07]`/`[EVNT]`.
      if (process.env.STORAGE_ENGINE === 'sqlite' &&
          process.env.PRYV_IS_API_SERVER_TEST !== '1') {
        try {
          await require('storages').init(config);
          const { platform } = require('platform');
          await platform.init();
          await platform.deleteAll();
          const { getUsersLocalIndex } = require('storage');
          const idx = await getUsersLocalIndex();
          await idx.init();
          // With the index wiped, no user directory is reachable any more:
          // remove them all, or the integrity check reports their rows as
          // orphans and opens the files of every leftover on each test.
          await userLocalDirectory.init();
          for (const userId of await userLocalDirectory.listUserIds()) {
            await userLocalDirectory.deleteUserDirectory(userId);
          }
          await idx.deleteAll();
        } catch (_e) {
          // not configured for this component — nothing to wipe.
        }
      }
    },
    async afterAll (this: any) {
      // Match beforeAll's generous timeout — teardown can need to wait
      // for SIGTERM + rqlited fsync (up to 5s SIGKILL fallback).
      this.timeout(30000);
      const { teardownParallelWorker } = require('./parallelWorkerSetup.ts');
      try {
        // Per-file mode: the state the last file left.
        if (integrityHooksOn && !INTEGRITY_CHECK_EACH_TEST && checkedFile != null && integrityCheckReady()) {
          this.timeout(30000 + INTEGRITY_HOOK_TIMEOUT_MS);
          await checkIndexAndPlatformIntegrity('END of run, after ' + path.basename(seenFile ?? checkedFile));
        }
        await removeRunUsers();
      } finally {
        await teardownParallelWorker();
      }
    },
    // Platform/usersIndex integrity hooks (see INTEGRITY_CHECK_EACH_TEST).
    // Two skip gates apply before the hook body even runs:
    //   - isParallelMode arg: caller explicitly opts out (e.g. components
    //     without platform/usersIndex storage like business / webhooks).
    //   - process.env.MOCHA_PARALLEL === '1': parallel mode globally
    //     skips the platform check pending a fix for a 1-user
    //     drift between platform DB and users repository per test under
    //     parallel-worker setup. The clean()-time integrityFinalCheck on
    //     events + accesses still runs in both modes.
    ...(!integrityHooksOn
      ? {}
      : {
          async beforeEach (this: any) {
            // Skip the integrity check if the storages barrel hasn't
            // been initialised yet. The check's
            // `initIndexPlatform()` → `getUsersLocalIndex()` → `ensureBarrel()`
            // path would otherwise call `storages.init()` with NO config arg —
            // before the test-scope `injectTestConfig(testConfig)` has applied
            // the `STORAGE_ENGINE=sqlite` override staged by helpers-c.ts —
            // locking pluginLoader to the default engine across the whole
            // suite. Pure-unit Pattern C tests that run
            // before any `initCore()` don't manipulate storage state anyway,
            // so skipping the check pre-initCore is safe.
            const file: string = this.currentTest.file ?? '(no file)';
            if (file !== seenFile) {
              previousFile = seenFile;
              seenFile = file;
            }
            if (!integrityCheckReady()) return;
            if (!INTEGRITY_CHECK_EACH_TEST && file === checkedFile) return;
            const previous = previousFile;
            checkedFile = file;
            this.timeout(INTEGRITY_HOOK_TIMEOUT_MS);
            await checkIndexAndPlatformIntegrity(INTEGRITY_CHECK_EACH_TEST
              ? 'BEFORE ' + this.currentTest.title
              : 'BEFORE ' + this.currentTest.title + ' (first test of ' + path.basename(file) +
                (previous != null ? ', after ' + path.basename(previous) : '') + ')');
          },
          async afterEach (this: any) {
            if (!INTEGRITY_CHECK_EACH_TEST || !integrityCheckReady()) return;
            this.timeout(INTEGRITY_HOOK_TIMEOUT_MS);
            await checkIndexAndPlatformIntegrity('AFTER ' + this.currentTest.title);
          }
        })
  };
}

export { init, initTests, initCore, getMochaHooks };
