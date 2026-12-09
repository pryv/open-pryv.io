/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileIdentity } from '../fileIdentity.ts';
import { closeQuietly } from '../closeQuietly.ts';

/**
 * Per-user SQLite file holding the baseStorage tables
 * (accesses, profile, streams, webhooks) for a single user. File path:
 * `<userLocalDirectory base>/<c1>/<c2>/<c3>/<userId>/baseStorage-<version>.sqlite`
 * (`getPathForUser`: the shard levels are the id's last three characters).
 *
 * Schema per table: minimal, with id + (optional) head_id + deleted as
 * proper columns for fast filtering, and everything else packed into a
 * JSON `data` TEXT column:
 *
 *   CREATE TABLE <name> (
 *     id      TEXT PRIMARY KEY,
 *     head_id TEXT,                    -- when withHeadId
 *     deleted INTEGER,                  -- when withDeleted
 *     data    TEXT NOT NULL
 *   );
 *   CREATE INDEX … ON <name>(deleted) WHEN withDeleted
 *   CREATE INDEX … ON <name>(head_id) WHEN withHeadId
 */
import type { SqliteDb } from '../types.ts';
const require = createRequire(import.meta.url);

const path = require('path');
const fs = require('fs');
const SQLite3 = require('better-sqlite3');
const { LRUCache: LRU } = require('lru-cache');

const concurrentSafeWrite = require('../concurrentSafeWrite.ts');
const { _internals } = require('../_internals.ts');

const CACHE_SIZE = 500;
const baseStorageLogger = _internals.lazyLogger('sqlite-base-storage');
const VERSION = '1.0.0';
type UserDbLRU = {
  get: (key: string) => UserBaseStorageDb | undefined;
  set: (key: string, value: UserBaseStorageDb) => void;
  delete: (key: string) => void;
};

class UserBaseStorageDb {
  static cache: UserDbLRU = new LRU({
    max: CACHE_SIZE,
    dispose (db: UserBaseStorageDb, key: string) { closeQuietly(() => db.db?.close(), baseStorageLogger, 'base storage database of ' + key); }
  });

  /** Opens in progress, shared by concurrent callers for the same user. */
  static pendingOpens: Map<string, Promise<UserBaseStorageDb>> = new Map();

  /**
   * A cached handle is only reused while it still points at the file on
   * disk (see `fileIdentity`): when the user's directory was wiped (account
   * deletion, here or in another process) or the file replaced (restore),
   * the stale handle is closed and the file opened again. Costs one `stat`
   * per call. A handle that left the cache during that `stat` (evicted)
   * was closed by its removal: it is never handed out.
   */
  static async forUser (userId: string): Promise<UserBaseStorageDb> {
    const cached = UserBaseStorageDb.cache.get(userId);
    if (cached != null) {
      const sameFile = cached.fileId != null && await fileIdentity(cached.dbPath) === cached.fileId;
      const stillCached = UserBaseStorageDb.cache.get(userId) === cached;
      if (sameFile && stillCached) return cached;
      // Another caller may have reopened it while we were checking.
      if (stillCached) UserBaseStorageDb.cache.delete(userId); // dispose closes the stale handle
    }
    const current = UserBaseStorageDb.cache.get(userId);
    if (current != null) return current;
    // Open once for all concurrent callers: a second `set` would dispose
    // (close) the first handle while its caller still uses it.
    let pending = UserBaseStorageDb.pendingOpens.get(userId);
    if (pending == null) {
      pending = UserBaseStorageDb.open(userId).finally(() => { UserBaseStorageDb.pendingOpens.delete(userId); });
      UserBaseStorageDb.pendingOpens.set(userId, pending);
    }
    return await pending;
  }

  static async open (userId: string): Promise<UserBaseStorageDb> {
    // Refused for a database not there yet in an erased account's kept directory.
    const dbPath: string = await _internals.userLocalDirectory.ensureUserFile(userId, `baseStorage-${VERSION}.sqlite`);
    const inst = new UserBaseStorageDb(dbPath);
    inst.userId = userId;
    await inst.init();
    inst.fileId = await fileIdentity(dbPath);
    UserBaseStorageDb.cache.set(userId, inst);
    return inst;
  }

  /** The database file path, without creating its directory. */
  static existingPathForUser (userId: string): string {
    return path.join(_internals.userLocalDirectory.getPathForUser(userId), `baseStorage-${VERSION}.sqlite`);
  }

  static evict (userId: string): void {
    UserBaseStorageDb.cache.delete(userId);
  }

  db!: SqliteDb;
  dbPath: string;
  fileId: string | null = null;
  /** The user this database belongs to (set by `open`). */
  userId: string | null = null;
  knownTables: Set<string> = new Set();
  /** Tables whose rows were checked by a collection's first-use hook (see `BaseStorageSQLite.onUserDbReady`). */
  readyTables: Set<string> = new Set();

  constructor (dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new SQLite3(dbPath);
  }

  async init (): Promise<void> {
    await concurrentSafeWrite.initWALAndConcurrentSafeWriteCapabilities(this.db);
  }

  async ensureTable (name: string, opts: { withDeleted: boolean, withHeadId: boolean }): Promise<void> {
    if (this.knownTables.has(name)) return;
    const cols: string[] = ['id TEXT PRIMARY KEY'];
    if (opts.withHeadId) cols.push('head_id TEXT');
    if (opts.withDeleted) cols.push('deleted INTEGER');
    cols.push('data TEXT NOT NULL');

    await concurrentSafeWrite.execute(() => {
      this.db.prepare(`CREATE TABLE IF NOT EXISTS ${name} (${cols.join(', ')})`).run();
    });
    if (opts.withDeleted) {
      await concurrentSafeWrite.execute(() => {
        this.db.prepare(`CREATE INDEX IF NOT EXISTS ${name}_deleted ON ${name}(deleted)`).run();
      });
    }
    if (opts.withHeadId) {
      await concurrentSafeWrite.execute(() => {
        this.db.prepare(`CREATE INDEX IF NOT EXISTS ${name}_head_id ON ${name}(head_id)`).run();
      });
    }
    this.knownTables.add(name);
  }

  close (): void {
    if (this.db) {
      this.db.close();
      this.db = null as unknown as SqliteDb;
    }
  }
}

export { UserBaseStorageDb };
