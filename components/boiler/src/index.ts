/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Pryv Boiler module.
 * @module boiler
 */

import type { ExtraDef, LateSyncStep } from './config.ts';
import { Config, PLATFORM_STORE_SCOPE, CORE_STORE_SCOPE, STORE_CACHE_SCOPE, STORE_SCOPES, isStoreScope } from './config.ts';
import * as logging from './logging.ts';

const config = new Config();

const boiler = {
  /**
   * get a Logger
   */
  getLogger: logging.getLogger,
  /**
   * Prefered way to get the configuration. Resolves once the sync +
   * async init lifecycle has completed.
   *
   * `ready()` is the stronger-contract sibling; prefer it from any
   * module that needs to assert that config is fully loaded AND
   * validated. `getConfig()` is retained for callers that only need
   * "loaded" semantics.
   */
  getConfig,
  /**
   * Resolves once the configuration is fully loaded AND has passed
   * any registered boot-time validators. Today this is semantically
   * equivalent to `getConfig()` because the `config-validation`
   * plugin runs as part of `initASync()` and `process.exit(1)`s on
   * problems, so reaching `ready()` is itself the validation pass.
   *
   * Use this in factories that capture or read config: it documents
   * the contract ("config is ready to trust") AT THE CALL SITE
   * instead of relying on tribal knowledge about which plugins ran.
   */
  ready,
  /**
   * Sync access to the fully-loaded configuration. Throws if boiler
   * init() hasn't been called or if async config-loading is still
   * pending. Use this from request/test paths that are guaranteed to
   * run post-init.
   */
  getConfigSync,
  /**
   * Escape hatch for pre-init reads. With `warnOnly: true`, returns the
   * config object whether or not async loading has completed (logging
   * the early read at debug level); without it, throws when config is
   * partial, like `getConfigSync()`. Use `true` only for call sites that
   * genuinely run before init resolves (e.g. test-helpers fixture
   * pre-computation, integrity-check module-top config capture).
   * @param warnOnly - accept a read of the partially loaded config
   */
  getConfigUnsafe,

  /**
   * Init Boiler, should be called just once when starting an APP
   * @param options.appName - the name of the Application used by Logger and debug
   *   (process.env.PRYV_BOILER_SUFFIX appended when set)
   * @param [options.baseConfigDir] - (optional) directory to use to look for configs (default: cwd)
   * @param [options.baseFilesDir] - (optional) directory for relative `file://` URLs (default: cwd)
   * @param [options.extraConfigs] - (optional) an array of extra files, data, URLs or plugins to load
   * @param [options.skipOverrideConfig] - (optional) skip override-config.yml and
   *   bootstrap-config.yml, and the `lateSync` steps (default: true when NODE_ENV=test)
   * @param [options.lateSync] - (optional) steps run once the synchronous configuration
   *   is loaded, before the logger is set up (e.g. the platform configuration's boot cache)
   * @param [fullyLoadedCallback] - (optional) called when the config is fully loaded
   */
  init
};

// Canonical structural logger contract: matches the Logger class in
// logging.ts (all methods variadic). Import with
// `import type { Logger } from '@pryv/boiler';` instead of redeclaring.
type LogFn = (...args: unknown[]) => void;
type Logger = { debug: LogFn; info: LogFn; warn: LogFn; error: LogFn };
// Canonical structural config-read contract (what getConfig() resolves to,
// seen from consumers). Import instead of redeclaring per file.
type ConfigLike = { get (key: string): unknown; has (key: string): boolean };
type ConfigInstance = InstanceType<typeof Config>;
type InitOptions = {
  appName: string;
  appNameWithoutPostfix?: string;
  baseConfigDir?: string;
  baseFilesDir?: string;
  extraConfigs?: ExtraDef[];
  skipOverrideConfig?: boolean;
  /** Steps run once the synchronous configuration is loaded, before the logger (skipped with `skipOverrideConfig`). */
  lateSync?: LateSyncStep[];
  [k: string]: unknown;
};
type LoadedCallback = (config: ConfigInstance) => void;

let logger!: Logger;
let configInitialized = false;
let configInitCalledWithName: string | null = null;

function init (options: InitOptions, fullyLoadedCallback?: LoadedCallback) {
  if (configInitCalledWithName) {
    logger.warn('Skipping initalization! boiler is already initialized with appName: ' + configInitCalledWithName);
    return boiler;
  }

  // append the value of process.env.PRYV_BOILER_SUFFIX if present
  options.appNameWithoutPostfix = options.appName;
  if (process.env.PRYV_BOILER_SUFFIX) options.appName += process.env.PRYV_BOILER_SUFFIX;

  logging.setGlobalName(options.appName);
  configInitCalledWithName = options.appName;
  // Default `skipOverrideConfig` to true under NODE_ENV=test so a
  // developer's local config/override-config.yml (gitignored, used for
  // `NODE_ENV=development node bin/master.js`) does not bleed into any
  // test process, including child processes spawned by the
  // test-helpers SpawnContext, which inherit NODE_ENV from the parent.
  // Callers can still pass `skipOverrideConfig: false` to force the
  // load if they need it.
  const skipOverride = options.skipOverrideConfig !== undefined
    ? options.skipOverrideConfig === true
    : process.env.NODE_ENV === 'test';
  config.initSync({
    baseConfigDir: options.baseConfigDir,
    baseFilesDir: options.baseFilesDir,
    extras: options.extraConfigs,
    appName: options.appNameWithoutPostfix,
    skipOverrideConfig: skipOverride,
    lateSync: options.lateSync
  }, logging);

  logger = logging.getLogger('boiler');

  config.initASync().then((config: ConfigInstance) => {
    configInitialized = true;
    if (fullyLoadedCallback) fullyLoadedCallback(config);
  }, (err: unknown) => {
    // An async source that fails (a config URL answering an error, a missing
    // file) leaves the config incomplete: the process cannot start. Said in
    // the log before exiting, after a short delay for the log to be written.
    logger.error('Config loading failed: ' + ((err as Error)?.message ?? String(err)), err);
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 100);
  });

  return boiler;
}

async function getConfig () {
  if (!configInitCalledWithName) {
    throw (new Error('boiler must be initialized with init() before using getConfig()'));
  }
  /* eslint-disable-next-line no-unmodified-loop-condition */
  while (!configInitialized) {
    await new Promise(resolve => setTimeout(resolve, 100)); // wait 100ms
  }
  return config;
}

/**
 * Stronger-contract sibling of `getConfig()`. Resolves once
 * configuration is fully loaded AND has passed any registered
 * boot-time validators (today: the `config-validation` plugin in
 * `config/plugins/config-validation.js`, registered as a `pluginAsync`
 * in the api-server's `extraConfigs`, which `process.exit(1)`s if
 * `REQUIRED_WHEN` fails or `REPLACE` / `${VAR}` sentinels remain in
 * the tree).
 *
 * On the current codebase this is semantically equivalent to
 * `getConfig()`: by the time `initASync` resolves, every registered
 * `plugin` / `pluginAsync` (including config-validation) has had its
 * `load(config)` invoked. The validator is `process.exit(1)`, so if
 * we reach this point, validation passed.
 *
 * Use this in factories: it documents the "trust this config"
 * contract AT THE CALL SITE.
 */
async function ready () {
  return getConfig();
}

/**
 * Sync access to the fully-loaded config. Throws if boiler hasn't been
 * init()'d or if async config-loading is still pending. Prefer this
 * over `getConfigUnsafe()` everywhere except the legitimate pre-init
 * site (integrity fixture-time read).
 */
function getConfigSync () {
  if (!configInitCalledWithName) {
    throw (new Error('boiler must be initialized with init() before using getConfigSync()'));
  }
  if (!configInitialized) {
    throw (new Error('Config loaded before being fully initialized — use getConfigUnsafe(true) only if you genuinely need pre-init access'));
  }
  return config;
}

/**
 * Pre-init escape hatch. With `warnOnly: true` returns the partial
 * config (logged at debug level). Without (or with false) throws like `getConfigSync`.
 *
 * KEEP THIS for the legitimate pre-init sites, e.g.:
 *   - components/business/src/integrity/integrity.ts (module-top
 *     capture; test-helpers/data/events.ts fixture pre-computation
 *     races against boiler init).
 *
 * Anywhere else, use `getConfigSync()`.
 */
function getConfigUnsafe (warnOnly?: boolean): ConfigInstance {
  if (!configInitCalledWithName) {
    throw (new Error('boiler must be initialized with init() before using getConfigUnsafe()'));
  }
  if (!configInitialized) {
    if (warnOnly) {
      // The caller asked for a pre-init read (see the sites listed above): expected, not a warning.
      logger.debug('config read before being fully initialized (accepted by the caller)');
    } else {
      throw (new Error('Config loaded before being fully initialized'));
    }
  }
  return config;
}

// Named exports so consumers using `const { getConfig, getLogger } =
// require('@pryv/boiler')` (and the deep `require('@pryv/boiler')` whole-
// module pattern) both keep working under Node 24 require(esm).
const { getLogger } = logging;
export { boiler, getLogger, getConfig, ready, getConfigSync, getConfigUnsafe, init, PLATFORM_STORE_SCOPE, CORE_STORE_SCOPE, STORE_CACHE_SCOPE, STORE_SCOPES, isStoreScope };
export type { Logger, LogFn, ConfigLike };
export default boiler;
