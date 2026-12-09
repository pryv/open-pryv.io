/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * rqlite `schema_migrations` facade for the engine-agnostic migration runner
 * (see `storages/interfaces/migrations/`).
 *
 * Tracks a single JSON value in the existing `keyValue` table:
 *   key:   'migrations/version'
 *   value: { "version": N, "updated_at": <ISO timestamp> }
 *
 * The row is upserted on each bump (the last write is kept). Raft serializes
 * the version write, not the migration: the capability has no `withLock`, so
 * two cores booting together could both run a pending migration (the runner
 * warns when it applies one without a lock).
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const KEY = 'migrations/version';

type RqliteDbLike = {
  query: (sql: string, params?: unknown[]) => Promise<Array<{ value: string }>>;
  execute: (sql: string, params?: unknown[]) => Promise<unknown>;
};

class SchemaMigrationsRqlite {
  db: RqliteDbLike;

  constructor (db: RqliteDbLike) {
    this.db = db;
  }

  async getVersion (): Promise<number> {
    const rows = await this.db.query('SELECT value FROM keyValue WHERE key = ?', [KEY]);
    if (rows.length === 0) return 0;
    try {
      const parsed = JSON.parse(rows[0].value);
      return typeof parsed.version === 'number' ? parsed.version : 0;
    } catch (_) {
      return 0;
    }
  }

  async setVersion (version: number): Promise<void> {
    if (!Number.isInteger(version) || version < 1) {
      throw new Error(`schema_migrations version must be a positive integer, got ${version}`);
    }
    const value = JSON.stringify({ version, updated_at: new Date().toISOString() });
    await this.db.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [KEY, value]
    );
  }

  /** For tests: drop the tracking row. */
  async _resetForTests (): Promise<void> {
    await this.db.execute('DELETE FROM keyValue WHERE key = ?', [KEY]);
  }
}

const noopLogger = { debug () {}, info () {}, warn () {}, error () {} };

/**
 * Build the capability object the MigrationRunner consumes.
 */
function buildMigrationsCapability (db: RqliteDbLike, getLogger?: (name: string) => unknown): unknown {
  const path = require('path');
  if (!db) throw new Error('rqlite engine: db argument required to build migrations capability');
  const store = new SchemaMigrationsRqlite(db);
  return {
    id: 'rqlite',
    migrationsDir: path.resolve(__dirname, '..', 'migrations'),
    getVersion: () => store.getVersion(),
    setVersion: (v: number) => store.setVersion(v),
    buildContext: () => ({ db, logger: getLogger ? getLogger('migrations-rqlite') : noopLogger })
  };
}

export { SchemaMigrationsRqlite, buildMigrationsCapability };
