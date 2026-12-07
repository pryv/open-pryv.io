/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Engine-agnostic schema-migration runner.
 *
 * Consumes a list of `MigrationCapableEngine` objects and applies each
 * engine's pending migrations in filename order, raising the engine's
 * recorded version by one per successful migration.
 *
 * Filename format: `YYYYMMDD_HHMMSS_<slug>.js` (see `README.md`).
 */

import type { Migration, MigrationContext } from './migration.js';

import { createRequire } from 'node:module';

import type { LogFn } from '../_shared/types.ts';
const require = createRequire(import.meta.url);

const fs = require('fs');
const path = require('path');

export interface DiscoveredMigration {
  /** Absolute path to the file. */
  path: string;
  /** Bare filename, e.g. `20260414_143022_add_access_hash.js`. */
  filename: string;
  /** 1-based position after lex-sort. Equals the version it takes the engine to. */
  targetVersion: number;
  /** Loaded module. */
  module: Migration;
}

export interface MigrationCapableEngine {
  id: string;
  migrationsDir: string;
  getVersion (): Promise<number>;
  setVersion (version: number): Promise<void>;
  buildContext (): MigrationContext;
  /**
   * Run `fn` holding a lock shared by every process on the same database, so
   * two runners at once (a booting core and `bin/migrate.js up`, two cores)
   * never apply a migration twice. Optional: an engine without it runs
   * unlocked, with a warning when it applies a migration. Not re-entrant: a
   * migration never calls the runner.
   */
  withLock?<T> (fn: () => Promise<T>): Promise<T>;
}

export interface EngineStatus {
  engineId: string;
  currentVersion: number;
  discovered: DiscoveredMigration[];
  pending: DiscoveredMigration[];
}

export interface AppliedMigration {
  engineId: string;
  filename: string;
  fromVersion: number;
  toVersion: number;
  /** Milliseconds spent inside `up()`. */
  durationMs: number;
  /** True when invoked with `dryRun: true`: the migration was not actually executed. */
  dryRun: boolean;
}

interface RunOptions { targetVersion?: number; dryRun?: boolean }

interface RunnerOptions { logger?: { debug?: LogFn; info?: LogFn; warn?: LogFn; error?: LogFn } }

class MigrationRunner {
  engines: MigrationCapableEngine[];
  logger: { info: LogFn; warn: LogFn; error: LogFn; debug: LogFn };

  constructor (engines: MigrationCapableEngine[], { logger }: RunnerOptions = {}) {
    this.engines = engines;
    const noop = (): void => {};
    // Bind to the original logger instance: boiler's logger relies on
    // `this` inside `info()` / `warn()` / etc. Pulling the methods off
    // the object without binding loses `this` (TypeError:
    // this.log is not a function on first migration).
    this.logger = {
      info: logger?.info?.bind(logger) ?? noop,
      warn: logger?.warn?.bind(logger) ?? noop,
      error: logger?.error?.bind(logger) ?? noop,
      debug: logger?.debug?.bind(logger) ?? noop
    };
  }

  async status (): Promise<EngineStatus[]> {
    const out: EngineStatus[] = [];
    for (const engine of this.engines) {
      const discovered = discoverMigrations(engine.migrationsDir);
      const currentVersion = await engine.getVersion();
      const pending = discovered.filter(m => m.targetVersion > currentVersion);
      out.push({ engineId: engine.id, currentVersion, discovered, pending });
    }
    return out;
  }

  async runAll ({ targetVersion, dryRun = false }: RunOptions = {}): Promise<AppliedMigration[]> {
    const applied: AppliedMigration[] = [];
    for (const engine of this.engines) {
      // The version is read once the lock is held: a runner that waited for
      // another one then finds its migrations applied and skips them.
      const run = (): Promise<void> => this._runEngine(engine, applied, targetVersion, dryRun);
      if (dryRun || engine.withLock == null) await run();
      else await engine.withLock(run);
    }
    return applied;
  }

  /**
   * Apply (or, dry, list) one engine's pending migrations into `applied`.
   * @private
   */
  async _runEngine (engine: MigrationCapableEngine, applied: AppliedMigration[], targetVersion: number | undefined, dryRun: boolean): Promise<void> {
    const discovered = discoverMigrations(engine.migrationsDir);
    let current = await engine.getVersion();
    const cap = targetVersion ?? Number.POSITIVE_INFINITY;
    let saidUnlocked = false;

    for (const migration of discovered) {
      if (migration.targetVersion <= current) continue;
      if (migration.targetVersion > cap) break;

      if (dryRun) {
        applied.push({
          engineId: engine.id,
          filename: migration.filename,
          fromVersion: current,
          toVersion: migration.targetVersion,
          durationMs: 0,
          dryRun: true
        });
        current = migration.targetVersion;
        continue;
      }

      if (engine.withLock == null && !saidUnlocked) {
        this.logger.warn(`[migrations] ${engine.id}: no cross-process lock for this engine; ` +
          `two processes starting together may both apply ${migration.filename}`);
        saidUnlocked = true;
      }
      this.logger.info(`[migrations] ${engine.id}: applying ${migration.filename} (→ v${migration.targetVersion})`);
      const ctx = engine.buildContext();
      const t0 = Date.now();
      try {
        await migration.module.up(ctx);
      } catch (err: unknown) {
        this.logger.error(`[migrations] ${engine.id}: ${migration.filename} FAILED: ${(err as Error).message}`);
        throw err;
      }
      const durationMs = Date.now() - t0;
      await engine.setVersion(migration.targetVersion);
      current = migration.targetVersion;
      applied.push({
        engineId: engine.id,
        filename: migration.filename,
        fromVersion: current - 1,
        toVersion: current,
        durationMs,
        dryRun: false
      });
      this.logger.info(`[migrations] ${engine.id}: ${migration.filename} applied in ${durationMs}ms`);
    }
  }
}

/**
 * Discover migration files in a directory and return them lex-sorted.
 * Each file's `targetVersion` is its 1-based position in the sort.
 * Returns [] if the directory is missing or contains no .js files.
 */
function discoverMigrations (dir: string): DiscoveredMigration[] {
  if (!fs.existsSync(dir)) return [];
  const filenames: string[] = fs.readdirSync(dir)
    .filter((name: string) => name.endsWith('.js') && !name.startsWith('.') && !name.startsWith('_'))
    .sort();
  return filenames.map((filename: string, idx: number) => {
    const filepath = path.join(dir, filename);

    const mod = require(filepath);
    if (typeof mod.up !== 'function') {
      throw new Error(`Migration ${filepath} must export an 'up' function`);
    }
    return {
      path: filepath,
      filename,
      targetVersion: idx + 1,
      module: mod
    };
  });
}

/**
 * Build a runner from the storages barrel's active engines.
 * Each engine that is selected for at least one storage type, exports
 * `getMigrationsCapability()` and returns a non-null capability
 * participates. Discovered-but-unselected engines are skipped: their
 * backing store may not be running at all (e.g. rqlite when
 * `storages.platform.engine: postgresql`).
 */
async function createMigrationRunner ({ logger }: RunnerOptions = {}): Promise<MigrationRunner> {
  const storages = require('storages');
  const selectedEngines = new Set<string>();
  for (const storageType of storages.pluginLoader.VALID_STORAGE_TYPES) {
    const engineName = storages.pluginLoader.getEngineFor(storageType);
    if (engineName) selectedEngines.add(engineName);
  }
  const capabilities: MigrationCapableEngine[] = [];
  for (const engineName of storages.pluginLoader.listEngines()) {
    if (!selectedEngines.has(engineName)) continue;
    const mod = storages.pluginLoader.getEngineModule(engineName);
    if (typeof mod.getMigrationsCapability !== 'function') continue;
    const cap = mod.getMigrationsCapability();
    if (cap) capabilities.push(cap);
  }
  return new MigrationRunner(capabilities, { logger });
}

export {
  MigrationRunner,
  discoverMigrations,
  createMigrationRunner
};
