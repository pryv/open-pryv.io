/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Storage plugin loader.
 *
 * Discovers and loads storage engine plugins from storages/engines/.
 * Each engine has a manifest.json declaring supported storageTypes and an
 * entrypoint exporting, per storage type, the functions listed in
 * REQUIRED_EXPORTS (initStorageLayer, getDataStoreModule, createPlatformDB, etc.).
 *
 * Usage:
 *   const pluginLoader = require('storages/pluginLoader.ts');
 *   await pluginLoader.init(config);
 *   const engine = pluginLoader.getEngineModule(pluginLoader.getEngineFor('platformStorage'));
 *   const platformDB = engine.createPlatformDB();
 */

import { createRequire } from 'node:module';
import type { ConfigLike } from '@pryv/boiler';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const path = require('path');
const fs = require('fs');
const { validateManifest, VALID_STORAGE_TYPES } = require('./manifest-schema.ts');
const { INTERFACE_VERSIONS } = require('./interfaces/versions.ts');

interface EngineManifest {
  entrypoint: string;
  storageTypes: string[];
  interfaceVersions?: Record<string, number>;
  [k: string]: unknown;
}

interface EngineEntry {
  manifest: EngineManifest;
  dir: string;
  module: Record<string, unknown> | null;
}

interface ResolvedConfig {
  [storageType: string]: { engine: string } | undefined;
}

const ENGINES_DIR = path.join(__dirname, 'engines');

// storageType → required exported methods
const REQUIRED_EXPORTS = {
  baseStorage: ['initStorageLayer', 'getUserAccountStorage', 'getUsersLocalIndex', 'getTokensAtRest'],
  platformStorage: ['createPlatformDB'],
  dataStore: ['getDataStoreModule'],
  seriesStorage: ['createSeriesConnection'],
  fileStorage: ['createFileStorage'],
  auditStorage: ['createAuditStorage'],
  managedStorage: ['createManagedDataStore']
};

/**
 * Engine registry: engineName → { manifest, module, dir }
 */
const engines: Record<string, EngineEntry> = {};

/**
 * Resolved config: storageType → { engine: string }, for the configured types only
 */
let resolvedConfig: ResolvedConfig | null = null;

let initialized = false;

/**
 * Discover and register all engine plugins from the engines/ directory.
 * Does NOT load any engine code: reads and validates the manifests and checks
 * that each entrypoint file exists (modules load on first getEngineModule()).
 */
function discover () {
  if (!fs.existsSync(ENGINES_DIR)) return;

  const entries = fs.readdirSync(ENGINES_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const engineDir = path.join(ENGINES_DIR, entry.name);
    const manifestPath = path.join(engineDir, 'manifest.json');

    if (!fs.existsSync(manifestPath)) continue;

    const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    const manifest = validateManifest(rawManifest, engineDir);

    // Engine name is the folder name (package metadata belongs in package.json)
    const engineName = entry.name;

    const entrypointPath = path.join(engineDir, manifest.entrypoint);
    if (!fs.existsSync(entrypointPath)) {
      throw new Error(`Engine "${engineName}": entrypoint not found at ${entrypointPath}`);
    }

    engines[engineName] = {
      manifest,
      dir: engineDir,
      module: null // lazy-loaded on first getEngineModule()
    };
  }
}

/**
 * Refuse an engine whose interface version differs from this server's for
 * any storage type it declares (a type without a declared version counts
 * as 1). Versions are major-only, so a lower and a higher version are both
 * incompatible. Pure: reads the manifest only, never the engine's code.
 * @throws {Error} naming the engine, the storage type and both versions
 */
function checkInterfaceVersions (engineName: string, manifest: EngineManifest,
  hostVersions: Readonly<Record<string, number>> = INTERFACE_VERSIONS): void {
  for (const storageType of manifest.storageTypes) {
    const host = hostVersions[storageType];
    if (host == null) continue; // unknown types are refused by validateManifest
    const declaredVersion = manifest.interfaceVersions?.[storageType];
    const declared = declaredVersion ?? 1;
    if (declared === host) continue;
    const implemented = declaredVersion == null
      ? `implements interface version 1 (no "interfaceVersions.${storageType}" in its manifest)`
      : `implements interface version ${declared}`;
    if (declared < host) {
      throw new Error(
        `Engine "${engineName}": storageType "${storageType}" ${implemented}, ` +
        `this server requires version ${host}. Update the engine (see storages/interfaces/README.md).`
      );
    }
    throw new Error(
      `Engine "${engineName}": storageType "${storageType}" ${implemented}, ` +
      `this server provides version ${host}. Use a server release that provides version ${declared}, ` +
      'or an older engine (see storages/interfaces/README.md).'
    );
  }
}

/**
 * Validate that all discovered engines export the required methods
 * for their declared storageTypes (loads every engine's code). Called after
 * discover().
 */
function validateEngineExports () {
  for (const [engineName, engine] of Object.entries(engines)) {
    const mod = getEngineModule(engineName);
    for (const storageType of engine.manifest.storageTypes) {
      const required = REQUIRED_EXPORTS[storageType as keyof typeof REQUIRED_EXPORTS];
      if (!required) continue;
      for (const method of required) {
        if (typeof mod[method] !== 'function') {
          throw new Error(
            `Engine "${engineName}" declares storageType "${storageType}" ` +
            `but does not export required method "${method}"`
          );
        }
      }
    }
  }
}

/**
 * Get the module for an engine, loading it if needed.
 */
function getEngineModule (engineName: string): Record<string, unknown> {
  const engine = engines[engineName];
  if (!engine) {
    throw new Error(`Unknown storage engine "${engineName}". Discovered: ${Object.keys(engines).join(', ') || '(none)'}`);
  }
  if (!engine.module) {
    engine.module = require(path.join(engine.dir, engine.manifest.entrypoint));
  }
  return engine.module!;
}

/**
 * Short config names for storage types.
 * Config uses: storages.base.engine, storages.platform.engine, etc.
 */
const SHORT_NAMES = {
  baseStorage: 'base',
  dataStore: 'base', // shares engine with baseStorage
  platformStorage: 'platform',
  seriesStorage: 'series',
  fileStorage: 'file',
  auditStorage: 'audit',
  managedStorage: 'managed' // null or absent: the base engine (see storages/index.ts)
};

/**
 * Resolve which engine handles which storageType from config.
 *
 * Config format:
 *   storages:
 *     base:
 *       engine: postgresql
 *     platform:
 *       engine: rqlite
 *     series:
 *       engine: postgresql
 *     file:
 *       engine: filesystem
 *     audit:
 *       engine: sqlite
 *     managed:
 *       engine: ...   (optional: the base engine when absent)
 *     engines:
 *       postgresql: { host: ..., port: ..., ... }
 *       sqlite: { path: ... }
 *       ...
 *
 * A storage type with no configured engine resolves to null (getEngineFor).
 * For testing with a different engine, override the config values
 * (e.g. via the config's injectTestConfig or a separate config file).
 *
 * @param config - @pryv/boiler config instance
 */
function resolveConfig (config: ConfigLike): void {
  resolvedConfig = {};

  for (const storageType of VALID_STORAGE_TYPES) {
    const shortName = (SHORT_NAMES as Record<string, string>)[storageType];
    let engineName: string | undefined;

    // Config: storages.<shortName>.engine
    if (shortName && config.has(`storages:${shortName}:engine`)) {
      engineName = config.get(`storages:${shortName}:engine`) as string | undefined;
    }

    if (engineName) {
      // Fail fast if the configured engine doesn't declare this storageType
      // in its manifest. Without this check, a misconfigured engine name
      // (e.g. `storages.platform.engine: filesystem`: that engine only
      // implements fileStorage) surfaces much later as a
      // cryptic "PlatformDB implementation missing method: <X>" from the
      // interface validator, with no hint that the root cause is the
      // engine selection. The `engineMeta &&` guard preserves "unknown
      // engine" being reported by getEngineModule at the next call site.
      const engineMeta = engines[engineName];
      if (engineMeta && !engineMeta.manifest.storageTypes.includes(storageType)) {
        const supporters = Object.entries(engines)
          .filter(([_, m]) => m.manifest.storageTypes.includes(storageType))
          .map(([name, _]) => name);
        throw new Error(
          `Configured engine "${engineName}" for storages.${shortName}.engine ` +
          `but engine manifest does not declare storageType "${storageType}". ` +
          `Engines declaring "${storageType}": ${supporters.join(', ') || '(none)'}`
        );
      }
      resolvedConfig[storageType] = { engine: engineName };
    }
  }
}

/**
 * Initialize the plugin loader: discover engines, resolve config.
 * @param config - @pryv/boiler config instance
 */
async function init (config: ConfigLike): Promise<void> {
  if (initialized) return;
  discover();
  // Before validateEngineExports(), which loads each engine's code: a stale
  // engine is refused with this message, not with whatever its import throws.
  for (const [engineName, engine] of Object.entries(engines)) {
    checkInterfaceVersions(engineName, engine.manifest);
  }
  validateEngineExports();
  resolveConfig(config);
  initialized = true;
}

/**
 * Get the resolved engine name for a storageType (null when none is configured).
 */
function getEngineFor (storageType: string): string | null {
  if (!resolvedConfig) {
    throw new Error('pluginLoader not initialized. Call init(config) first.');
  }
  const entry = resolvedConfig[storageType];
  return entry ? entry.engine : null;
}

/**
 * List all discovered engine names.
 */
function listEngines () {
  return Object.keys(engines);
}

/**
 * Get manifest for a discovered engine.
 */
function getManifest (engineName: string): EngineManifest | null {
  const engine = engines[engineName];
  return engine ? engine.manifest : null;
}

/**
 * Reset state (for testing).
 */
function reset () {
  for (const key of Object.keys(engines)) {
    delete engines[key];
  }
  resolvedConfig = null;
  initialized = false;
}

export {
  init,
  discover,
  getEngineFor,
  getEngineModule,
  listEngines,
  getManifest,
  reset,
  checkInterfaceVersions,
  REQUIRED_EXPORTS,
  VALID_STORAGE_TYPES,
  INTERFACE_VERSIONS
};
