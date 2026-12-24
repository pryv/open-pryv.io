/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Storages barrel: eager init, single entry point for all storage instances.
 *
 * Call `init(config)` once at startup (api-server, test setup).
 * After that, access instances via getters: `require('storages').storageLayer`.
 */

import { createRequire } from 'node:module';
import type { ConfigLike as BoilerConfig } from '@pryv/boiler';
const require = createRequire(import.meta.url);

const cluster = require('node:cluster');
const pluginLoader = require('./pluginLoader.ts');
const internals = require('./internals.ts');
const { getConfig, getLogger } = require('@pryv/boiler');

// `storages:engines:<name>` config section: engine-specific fields plus the
// connection coordinates the series wiring reads directly.
type EngineConfig = { host?: string; port?: number; [k: string]: unknown };
type Instances = {
  databasePG: unknown;
  connection: unknown;
  storageLayer: unknown;
  userAccountStorage: unknown;
  usersLocalIndex: unknown;
  platformDB: unknown;
  auditStorage: unknown;
  seriesConnection: unknown;
  dataStoreModule: unknown;
  managedStore: unknown;
};

/**
 * Register all host internals that engines may need.
 * Called once during init(), after database connections are created.
 */
function registerInternals (config: BoilerConfig, databasePG: unknown, storageLayer: unknown) {
  // Live instances
  if (databasePG) internals.register('databasePG', databasePG);
  internals.register('storageLayer', storageLayer);

  // Static modules from storage
  internals.register('userLocalDirectory', require('storage/src/userLocalDirectory.ts'));
  internals.register('getEventFiles', require('storage/src/eventFiles/getEventFiles.ts').getEventFiles);

  // Cache component
  internals.register('cache', require('cache').default);

  // Interface factory
  internals.register('createUserAccountStorage', require('storages/interfaces/baseStorage/UserAccountStorage.ts').createUserAccountStorage);
}

/**
 * Resolve engine config from the storages:engines:<engineName> namespace.
 * The engine name is the folder name under storages/engines/.
 * Config structure: storages.engines.<engineName>.{...fields}
 */
function getEngineConfig (config: BoilerConfig, engineName: string): EngineConfig {
  return (config.get(`storages:engines:${engineName}`) || {}) as EngineConfig;
}

/**
 * Initialize all discovered engines whose requiredInternals are all registered,
 * calling their `init(config, getLogger, internals)` when they export one.
 * Engines whose internals aren't satisfied (e.g. postgresql, which needs
 * `databasePG`, when the base engine is sqlite) are silently skipped.
 */
function initEngines (config: BoilerConfig) {
  for (const engineName of pluginLoader.listEngines()) {
    const manifest = pluginLoader.getManifest(engineName);
    if (!manifest) continue;
    const required = manifest.requiredInternals || [];
    // Skip engines whose internals are not all registered
    if (!required.every((name: string) => internals.isRegistered(name))) continue;
    const resolved = internals.resolve(required, engineName);
    const engineConfig = getEngineConfig(config, engineName);
    const mod = pluginLoader.getEngineModule(engineName);
    if (typeof mod.init === 'function') {
      mod.init(engineConfig, getLogger, resolved);
    }
  }
}

let instances: Instances | null = null;
let initializing = false;

// Early-published reference: set as soon as created during init() so that
// code reading the barrel's `databasePG` export while init() runs finds it
// before `instances` is assembled (engines get it as the `databasePG` internal).
let _earlyDatabasePG: unknown = null;

/** How long a worker forked by a master started on its boot cache waits for the platform store at its start. */
const STORE_DOWN_INIT_WAIT_MS = 3000;

/** What the first `init` was told about the platform store (see `init`). */
let platformInitOpts: { platformStoreMayNotAnswer?: boolean; platformInitWaitMs?: number } = {};
/** Whether the process may go on without the platform store, and whether it answered at init. */
let platformStoreState: { mayNotAnswer: boolean; answered: boolean } = { mayNotAnswer: false, answered: true };

/**
 * Whether the platform store answered at `init` (`answered`), and whether
 * this process may go on without it (`mayNotAnswer`: a worker of a running
 * master, or a master starting on its boot cache).
 */
function platformStoreAtInit (): { mayNotAnswer: boolean; answered: boolean } {
  return { ...platformStoreState };
}

/**
 * Initialize all storage subsystems eagerly.
 * Fail-fast if any backing store is down; except the platform store with
 * `opts.platformStoreMayNotAnswer` (default: in a cluster worker), whose
 * table is then not created and whose later calls fail until it answers
 * (`platformStoreAtInit`). `opts.platformInitWaitMs`: how long to wait for it.
 *
 * @param [config] - @pryv/boiler config (fetched if omitted)
 */
async function init (config?: BoilerConfig, opts: { platformStoreMayNotAnswer?: boolean; platformInitWaitMs?: number } = {}) {
  if (instances || initializing) return;
  initializing = true;
  platformInitOpts = opts;
  try {
    await _doInit(config);
  } finally {
    // Always clear the guard. Without this, a mid-init throw leaves
    // `initializing` true forever: every later init() hits the early return
    // above, and callers that lazily trigger init (notably getMall's retry
    // after a failed build) silently get an uninitialized barrel rather than a
    // rebuilt one.
    initializing = false;
  }
}

async function _doInit (config?: BoilerConfig) {
  if (!config) config = await getConfig();
  const cfg = config!;
  await pluginLoader.init(cfg);

  // DATABASE_URL (Dokku / Heroku style) fills the PostgreSQL connection fields
  // still at their default-config values; explicit configuration wins.
  if (pluginLoader.listEngines().includes('postgresql')) {
    const { applyDatabaseUrl } = require('./engines/postgresql/src/databaseUrl.ts');
    const fromUrl: string[] = applyDatabaseUrl(cfg);
    if (fromUrl.length > 0) {
      getLogger('storages').info('PostgreSQL connection: ' + fromUrl.join(', ') + ' taken from DATABASE_URL');
    }
  }

  // Pre-populate getLogger and config on all engine _internals so that
  // the DatabasePG constructor (step 1) can use them before initEngines (step 3).
  for (const engineName of pluginLoader.listEngines()) {
    try {
      const { _internals: engineInternals } = require(`./engines/${engineName}/src/_internals.ts`);
      engineInternals.set('getLogger', getLogger);
      engineInternals.set('config', getEngineConfig(cfg, engineName));
    } catch (e) { /* engine may not have _internals.ts */ }
  }

  const { StorageLayer } = require('storage/src/StorageLayer.ts');

  // 1. Database connection (based on baseStorage engine)
  const baseEngine = pluginLoader.getEngineFor('baseStorage');
  let databasePG = null;
  if (baseEngine === 'postgresql') {
    const { DatabasePG } = require('./engines/postgresql/src/DatabasePG.ts');
    databasePG = new DatabasePG(cfg.get('storages:engines:postgresql'));
  }
  // sqlite: no shared `connection` object; the engine's initStorageLayer
  // creates DatabaseSQLite internally.
  const connection = databasePG || null;

  // Publish early so sub-component inits can find the connections
  _earlyDatabasePG = databasePG;
  _refreshExports();

  // 2. Register internals
  const storageLayer = new StorageLayer();
  registerInternals(cfg, databasePG, storageLayer);

  // 3. Initialize engines (must be before storageLayer.init which calls engine.initStorageLayer)
  initEngines(cfg);

  // 4. StorageLayer
  const integrityAccesses = require('business/src/integrity/index.ts').default.accesses;
  // Access tokens and session ids are stored as a keyed hash plus an encrypted
  // copy; throws when no key is configured (no unkeyed fallback).
  const tokenProtection = require('business/src/accesses/tokenProtection.ts').resolveTokenProtection(cfg);
  await storageLayer.init(connection, { integrityAccesses, tokenProtection });

  // 4.5 Content-query acceleration indexes (optional engine capability:
  // engines without it serve content queries by scan, which is correct).
  const bsModule = pluginLoader.getEngineModule(baseEngine);
  if (typeof bsModule.reconcileContentIndexes === 'function') {
    // Index builds run past any request time limit; cut short, one would
    // leave an invalid index rebuilt at every boot.
    await runMaintenance(() => bsModule.reconcileContentIndexes(cfg.get('storages:contentIndexes') || []));
  }

  // 5. UserAccountStorage (uses same engine as baseStorage)
  const uaModule = pluginLoader.getEngineModule(baseEngine);
  const userAccountStorage = uaModule.getUserAccountStorage();
  await userAccountStorage.init();

  // 6. UsersLocalIndex (wrapper singleton: caching, logging around raw DB)
  const usersLocalIndex = require('storage/src/usersLocalIndex.ts').default;
  await usersLocalIndex.init();

  // 7. PlatformDB
  const { validatePlatformDB } = require('storages/interfaces/platformStorage/PlatformDB.ts');
  const platEngine = pluginLoader.getEngineFor('platformStorage');
  const platModule = pluginLoader.getEngineModule(platEngine);
  const platformDB = platModule.createPlatformDB();
  // A worker of a running master, or a master starting on its boot cache
  // (`bin/master.js`), may start while the platform store does not answer:
  // the table exists (the platform already ran), the process goes on. A tool,
  // a test or any other process fails fast, as before.
  const mayNotAnswer = platformInitOpts.platformStoreMayNotAnswer ?? (cluster.isWorker === true);
  const storeDownStart = cluster.isWorker === true && process.env.PRYV_STORE_DOWN_START != null && process.env.PRYV_STORE_DOWN_START !== '';
  const waitMs = platformInitOpts.platformInitWaitMs ?? (storeDownStart ? STORE_DOWN_INIT_WAIT_MS : undefined);
  const answered = await platformDB.init(mayNotAnswer ? { mayNotAnswer: true, waitMs } : undefined);
  platformStoreState = { mayNotAnswer, answered: answered !== false };
  if (answered === false) {
    getLogger('storages').warn('the platform store did not answer at start: this process goes on without it (its reads and writes fail until it answers)');
  }
  validatePlatformDB(platformDB);

  // 7.5 AuditStorage (optional: skipped when no engine is configured for auditStorage)
  let auditStorage: unknown = null;
  const auditEngine = pluginLoader.getEngineFor('auditStorage');
  if (auditEngine) {
    const { validateAuditStorage } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const auditModule = pluginLoader.getEngineModule(auditEngine);
    auditStorage = auditModule.createAuditStorage();
    await (auditStorage as { init: () => Promise<void> }).init();
    validateAuditStorage(auditStorage);
  }

  // 8. Series connection (skip if engine missing or lacks support)
  let seriesConnection: unknown = null;
  const seriesEngine = pluginLoader.getEngineFor('seriesStorage');
  if (seriesEngine) {
    let seriesModule;
    try { seriesModule = pluginLoader.getEngineModule(seriesEngine); } catch (e) { /* engine not installed */ }
    if (seriesModule?.createSeriesConnection) {
      const { validateSeriesConnection } = require('storages/interfaces/seriesStorage/SeriesConnection.ts');
      // Pass the engine's storages:engines:<name> host/port + the PG connection (used by the postgresql series engine)
      const seriesConfig = getEngineConfig(cfg, seriesEngine);
      seriesConnection = await seriesModule.createSeriesConnection({
        host: seriesConfig.host,
        port: seriesConfig.port,
        databasePG // pass PG connection so engine doesn't re-enter the barrel
      });
      validateSeriesConnection(seriesConnection);
    }
  }

  // 9. DataStore module (for mall: uses same engine as baseStorage)
  const dsModule = pluginLoader.getEngineModule(baseEngine);
  const dataStoreModule = dsModule.getDataStoreModule();

  // 10. Managed store (storage type managedStorage), only when the platform
  // turned it on: the mall registers it as `_managed`.
  let managedStore: unknown = null;
  if (cfg.get('managedStorage:active') === true) {
    managedStore = await createManagedStore(cfg, baseEngine);
  }

  instances = {
    databasePG,
    connection,
    storageLayer,
    userAccountStorage,
    usersLocalIndex,
    platformDB,
    auditStorage,
    seriesConnection,
    dataStoreModule,
    managedStore
  };
  _refreshExports();
}

/**
 * The managed store of `storages.managed.engine` (default: the base engine),
 * its tables or directory created. Exported so tools and tests can build one
 * outside the boot.
 */
async function createManagedStore (cfg: BoilerConfig, baseEngine: string): Promise<unknown> {
  const engine = pluginLoader.getEngineFor('managedStorage') ?? baseEngine;
  const manifest = pluginLoader.getManifest(engine);
  if (manifest == null || !manifest.storageTypes.includes('managedStorage')) {
    throw new Error(`managedStorage is active but engine "${engine}" does not declare storageType "managedStorage"`);
  }
  const { validateManagedStorage } = require('storages/interfaces/managedStorage/ManagedStorage.ts');
  const mod = pluginLoader.getEngineModule(engine);
  // The location is stamped with this core's id (`core.id`, `single` when
  // unset, as the platform reads it): a location of another core refuses to mount.
  const coreId = String(cfg.get('core:id') || 'single');
  const store = mod.createManagedDataStore({ config: cfg.get('storages:managed') || {}, coreId });
  validateManagedStorage(store);
  await (store as { initStorage: () => Promise<void> }).initStorage();
  return store;
}

/**
 * Reset all state (for testing).
 */
function reset () {
  if (instances?.auditStorage) {
    try { (instances.auditStorage as { close: () => void }).close(); } catch (e) { /* ignore */ }
  }
  if (instances?.managedStore) {
    (instances.managedStore as { close: () => Promise<void> }).close().catch(() => { /* ignore */ });
  }
  instances = null;
  initializing = false;
  platformInitOpts = {};
  platformStoreState = { mayNotAnswer: false, answered: true };
  _earlyDatabasePG = null;
  _refreshExports();
  internals.clearAll();
  pluginLoader.reset();
}

// Live-bound named exports, updated by init() and reset() so consumers
// reading `require('storages').platformDB` always see the current value.
// Plain `let` exports satisfy ESM module-namespace getter semantics; under
// Node 24 require(esm) the CJS consumer's namespace object exposes them
// via getter functions backed by these bindings.
// `undefined` matches the original `instances?.X` getter behavior pre-init.
let databasePG: unknown;
let connection: unknown;
let storageLayer: unknown;
let userAccountStorage: unknown;
let usersLocalIndex: unknown;
let platformDB: unknown;
let auditStorage: unknown;
let seriesConnection: unknown;
let dataStoreModule: unknown;
let managedStore: unknown;

function _refreshExports (): void {
  databasePG = instances?.databasePG ?? _earlyDatabasePG ?? undefined;
  connection = instances?.connection;
  storageLayer = instances?.storageLayer;
  userAccountStorage = instances?.userAccountStorage;
  usersLocalIndex = instances?.usersLocalIndex;
  platformDB = instances?.platformDB;
  auditStorage = instances?.auditStorage;
  seriesConnection = instances?.seriesConnection;
  dataStoreModule = instances?.dataStoreModule;
  managedStore = instances?.managedStore ?? undefined;
}

/**
 * Test-only override for platformDB (unit tests swap in a stub platform store,
 * then restore the previous value). Replaces assigning the export, which ESM
 * forbids: module namespace properties are non-configurable.
 */
function _setPlatformDBForTest (db: unknown): void {
  platformDB = db;
}

let pgRunMaintenance: (<T>(fn: () => Promise<T>) => Promise<T>) | null = null;

/**
 * Run `fn` outside the database time limits that apply while serving
 * requests: long legitimate work in a request-serving process (account
 * erasure, background jobs, index builds). Elsewhere it only runs `fn`.
 */
function runMaintenance<T> (fn: () => Promise<T>): Promise<T> {
  if (pgRunMaintenance == null) {
    try {
      pgRunMaintenance = require('./engines/postgresql/src/DatabasePG.ts').runMaintenance;
    } catch (e) {
      pgRunMaintenance = (f) => f();
    }
  }
  return pgRunMaintenance!(fn);
}

/** The access-token-at-rest passes of the base storage engine (status, conversion, guard, rollback, re-key). */
type TokensAtRest = {
  probeTokensAtRest: () => Promise<{ columnsReady: boolean; clearRows: boolean }>;
  protectTokensAtRest: () => Promise<Record<string, number>>;
  tokensAtRestStatus: () => Promise<Record<string, unknown>>;
  unprotectTokensAtRest: () => Promise<Record<string, number>>;
  rekeyTokensAtRest: (previous: unknown[]) => Promise<Record<string, number | boolean>>;
};
function getTokensAtRest (): TokensAtRest {
  const mod = pluginLoader.getEngineModule(pluginLoader.getEngineFor('baseStorage'));
  if (typeof mod.getTokensAtRest !== 'function') {
    throw new Error('the base storage engine does not protect access tokens at rest');
  }
  const passes: TokensAtRest = mod.getTokensAtRest();
  // The conversion pass also removes the audit copies of the access hash, in
  // the AUDIT engine's storage (which need not be the base one: PostgreSQL
  // base with SQLite audit is the default pairing).
  return Object.assign({}, passes, {
    protectTokensAtRest: async (...args: unknown[]): Promise<Record<string, number>> => {
      const res = await (passes.protectTokensAtRest as (...a: unknown[]) => Promise<Record<string, number>>)(...args);
      const audit = await scrubAuditCopiesOfAccessIntegrity(res);
      return audit == null ? res : Object.assign({}, res, { auditRecords: audit.records, auditFailedUsers: audit.failedUsers });
    }
  });
}

/**
 * Run the audit engine's scrub of the access hash copied into access-write
 * records. `force` when the base pass converted rows: a previous image wrote
 * them after a rollback, and its audit records carry the hash again.
 */
async function scrubAuditCopiesOfAccessIntegrity (res: Record<string, number>): Promise<{ records: number; failedUsers: number } | null> {
  const auditEngine = pluginLoader.getEngineFor('auditStorage');
  if (auditEngine == null) return null;
  const am = pluginLoader.getEngineModule(auditEngine);
  if (typeof am.scrubAccessAuditIntegrity !== 'function') return null;
  const force = (res.accesses ?? 0) > 0 || (res.integrity ?? 0) > 0;
  return await am.scrubAccessAuditIntegrity({ force, auditStorage });
}

/** Whether the current call runs inside `runMaintenance` (false without PostgreSQL). */
function isInMaintenance (): boolean {
  try {
    return require('./engines/postgresql/src/DatabasePG.ts').isInMaintenance();
  } catch (e) {
    return false;
  }
}

export {
  init,
  reset,
  runMaintenance,
  isInMaintenance,
  getTokensAtRest,
  platformStoreAtInit,
  pluginLoader,
  databasePG,
  connection,
  storageLayer,
  userAccountStorage,
  usersLocalIndex,
  platformDB,
  auditStorage,
  seriesConnection,
  dataStoreModule,
  managedStore,
  createManagedStore,
  _setPlatformDBForTest
};
