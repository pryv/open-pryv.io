/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { fileIdentity } from '../fileIdentity.ts';
import { closeQuietly } from '../closeQuietly.ts';
import type { Logger } from '@pryv/boiler';
import type { DueTrails } from '../../../../interfaces/auditStorage/AuditStorage.ts';
const require = createRequire(import.meta.url);

const path = require('path');
const fs = require('fs/promises');
const SQLite3 = require('better-sqlite3');
const { LRUCache: LRU } = require('lru-cache');

const { UserDatabase, AuditUserDatabase } = require('./UserDatabase.ts');
const migrations = require('./migrations/index.ts');
const { _internals } = require('../_internals.ts');
const { isPlatformTrail, platformTrailDeletionError } = require('../../../../interfaces/auditStorage/AuditStorage.ts');

const CACHE_SIZE = 500;
const VERSION = '1.0.0';

/** Tests only: the uid `auditTrailsDueBefore` takes as this process's (null: the process's own). */
let probeOwnerUid: number | null = null;
function _setProbeOwnerUidTestOnly (uid: number | null): number | null {
  const previous = probeOwnerUid;
  probeOwnerUid = uid;
  return previous;
}

/** Whether the audit file holds a record with `time < beforeTime`: opened read-only (no initialisation), one statement, closed. */
function holdsRecordBefore (file: string, beforeTime: number): boolean {
  const db = new SQLite3(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare('SELECT 1 FROM events WHERE time < ? LIMIT 1').get(beforeTime) != null;
  } finally {
    db.close();
  }
}

interface UserDbLike { close: () => Promise<void> | void; init: () => Promise<void>; fileId?: string | null }
interface SqliteStorageOptions {
  max?: number;
  /** The databases hold the users' own events, not their audit trails. */
  userEvents?: boolean;
  [k: string]: unknown;
}

class SqliteStorage {
  initialized: boolean = false;
  userDBsCache!: { get: (key: string) => UserDbLike | undefined; set: (key: string, value: UserDbLike) => void; delete: (key: string) => void; clear: () => void };
  options: SqliteStorageOptions;
  id: string;
  logger: Logger;
  /** Opens in progress, shared by concurrent callers for the same user (null: an open of an existing file only, the file was not there). */
  pendingOpens: Map<string, Promise<UserDbLike | null>> = new Map();
  /** Audit storage only: whether records are chained, shared with every open database. */
  chain: { on: boolean } = { on: false };

  async init (): Promise<this> {
    if (this.initialized) {
      throw new Error('Database already initalized');
    }
    this.initialized = true;
    await _internals.userLocalDirectory.init();
    // The v0 files are audit trails: only an audit storage takes them over
    // (it writes the marker that stops the migration for good).
    if (this.options.userEvents !== true) await migrations.migrateUserDBsIfNeeded(this);
    this.logger.debug('DB initialized');
    return this;
  }

  constructor (id: string, options?: SqliteStorageOptions) {
    this.id = id;
    this.logger = _internals.getLogger(this.id + ':storage');
    this.options = options || {};
    const logger = this.logger;
    this.userDBsCache = new LRU({
      max: this.options.max || CACHE_SIZE,
      dispose: function (db: UserDbLike, key: string) { closeQuietly(() => db.close(), logger, 'database of ' + key); }
    });
  }

  getVersion (): string {
    return VERSION;
  }

  /**
   * @throws if not initialized
   */
  checkInitialized (): void {
    if (!this.initialized) throw new Error('Initialize db component before using it');
  }

  /**
   * get the database relative to a specific user
   *
   * A cached handle is only reused while it still points at the file on
   * disk (see `fileIdentity`): when another process deleted or replaced the
   * user's file (account deletion, restore), the stale handle is closed and
   * the file opened again. Costs one `stat` per call. A handle that left the
   * cache during that `stat` (evicted, `closeUser`, `deleteUser`) was closed
   * by its removal: it is never handed out, the user's database is resolved
   * again.
   */
  async forUser (userId: string): Promise<UserDbLike> {
    this.logger.debug('forUser: ' + userId);
    this.checkInitialized();
    const cached = await this.validCached(userId);
    if (cached != null) return cached;
    return await this.openShared(userId);
  }

  /**
   * The user's database when its file is there, else null: never creates the
   * file nor the user's directory (an account erased meanwhile stays without
   * one). The file is opened only if it exists at the open itself, not after a
   * separate check, so an erasure between a check and the open cannot have
   * the file created again.
   */
  async forUserIfPresent (userId: string): Promise<UserDbLike | null> {
    this.checkInitialized();
    const cached = await this.validCached(userId);
    if (cached != null) return cached;
    const current = this.userDBsCache.get(userId);
    if (current != null) return current;
    let pending = this.pendingOpens.get(userId);
    if (pending == null) {
      pending = openExisting(this, userId, this.logger).finally(() => { this.pendingOpens.delete(userId); });
      this.pendingOpens.set(userId, pending);
    }
    return await pending;
  }

  /** The cached handle while it still points at the user's file, else null (a stale handle is closed). */
  async validCached (userId: string): Promise<UserDbLike | null> {
    const cached = this.userDBsCache.get(userId);
    if (cached == null) return null;
    const sameFile = cached.fileId != null && await fileIdentity(this.existingPathForUser(userId)) === cached.fileId;
    const stillCached = this.userDBsCache.get(userId) === cached;
    if (sameFile && stillCached) return cached;
    // Another caller may have reopened it while we were checking.
    if (stillCached) {
      this.logger.debug(`forUser: ${this.id} database of ${userId} was removed or replaced, reopening`);
      this.userDBsCache.delete(userId); // dispose closes the stale handle
    }
    return null;
  }

  /**
   * Open the user's database once for all concurrent callers: two handles
   * opened in parallel would have the second `set` dispose (close) the
   * first while its caller still uses it. An open of an existing file only
   * (`forUserIfPresent`) that found none is followed by an ordinary open.
   */
  async openShared (userId: string): Promise<UserDbLike> {
    const current = this.userDBsCache.get(userId);
    if (current != null) return current;
    let pending = this.pendingOpens.get(userId);
    if (pending == null) {
      pending = open(this, userId, this.logger).finally(() => { this.pendingOpens.delete(userId); });
      this.pendingOpens.set(userId, pending);
    }
    return (await pending) ?? await this.openShared(userId);
  }

  /**
   * An audit storage keeps the platform trail under its reserved id, in a
   * directory of its own below the users path (see AuditStorage.ts); a store
   * of the users' own events does not.
   */
  acceptsPlatformTrail (): boolean {
    return this.options.userEvents !== true;
  }

  /**
   * Chain (`true`) or not (`false`, the initial state) the audit records
   * written from now on, by every database of this storage, open ones
   * included. Returns whether they are chained (never for a store of the
   * users' own events).
   */
  useAuditChain (on: boolean): boolean {
    this.chain.on = on === true && this.options.userEvents !== true;
    return this.chain.on;
  }

  /** The trails that have an audit database on this host (the platform trail included). */
  async auditChainTrails (): Promise<string[]> {
    this.checkInitialized();
    const ids: string[] = await _internals.userLocalDirectory.listUserIds();
    const out: string[] = [];
    for (const userId of ids) {
      try {
        await fs.access(this.existingPathForUser(userId));
        out.push(userId);
      } catch (_e) { /* no audit database there */ }
    }
    return out.sort();
  }

  /**
   * The trails holding a record older than `beforeTime`, after
   * `afterUserId`, at most `limit` (see the interface), never through the
   * handle cache (a walk would evict every handle the server holds). Per
   * file, in this order: `stat` (opens nothing; an absent file is no trail
   * here); a file whose owner is not this process's OS user is NOT opened
   * (a read-only open of a WAL file leaves `-wal` and `-shm` files owned by
   * whoever opens it, which the server may then be unable to write) and is
   * returned in `notOpened`; only then one read-only statement. A yield to
   * the event loop after each file. A file that cannot be examined (a
   * `stat` that fails other than by its absence, an open or a read that
   * fails) is returned in `failed` (and logged), never skipped in silence.
   */
  async auditTrailsDueBefore (beforeTime: number, afterUserId: string | null, limit: number): Promise<DueTrails> {
    this.checkInitialized();
    const ids: string[] = (await _internals.userLocalDirectory.listUserIds()).sort();
    const self = probeOwnerUid ?? (typeof process.getuid === 'function' ? process.getuid() : null);
    const due: string[] = [];
    const notOpened: Array<{ userId: string, uid: number }> = [];
    const failed: string[] = [];
    const fail = (userId: string, err: unknown): void => {
      failed.push(userId);
      this.logger.warn(`the audit file of ${userId} could not be examined to tell whether a retention is due (${(err as Error)?.message ?? String(err)})`);
    };
    for (const userId of ids) {
      if (due.length >= limit) break;
      if (afterUserId != null && !(userId > afterUserId)) continue;
      const file = this.existingPathForUser(userId);
      let owner: number | null = null;
      try {
        owner = (await fs.stat(file)).uid;
      } catch (err) {
        // Absent: no audit database there. Anything else: not examined.
        if ((err as { code?: string })?.code !== 'ENOENT') fail(userId, err);
      }
      if (owner != null && self != null && owner !== self) {
        notOpened.push({ userId, uid: owner });
      } else if (owner != null) {
        try {
          if (holdsRecordBefore(file, beforeTime)) due.push(userId);
        } catch (err) {
          fail(userId, err);
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { due, notOpened, failed, next: due.length >= limit && due.length > 0 ? due[due.length - 1] : null };
  }

  /**
   * close and delete the database relative to a specific user
   */
  async deleteUser (userId: string): Promise<void> {
    if (this.acceptsPlatformTrail() && isPlatformTrail(userId)) throw platformTrailDeletionError();
    this.logger.info('deleteUser: ' + userId);
    this.checkInitialized();
    this.userDBsCache.delete(userId); // dispose closes the local handle
    const dbPath = this.existingPathForUser(userId);
    // A WAL left next to a database created later under the same path
    // would be replayed into it.
    for (const file of [dbPath, dbPath + '-wal', dbPath + '-shm']) {
      try {
        await fs.unlink(file);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        this.logger.debug('deleteUser: Error' + err);
        throw err;
      }
    }
  }

  /**
   * Close this process's cached handle on the user's database, keeping the
   * file: the next `forUser` opens it again.
   */
  closeUser (userId: string): void {
    this.checkInitialized();
    this.userDBsCache.delete(userId); // dispose closes the local handle
  }

  close (): void {
    this.checkInitialized();
    this.userDBsCache.clear();
  }

  async dbgetPathForUser (userId: string): Promise<string> {
    // Refused for a database not there yet in an erased account's kept directory.
    return await _internals.userLocalDirectory.ensureUserFile(userId, this.id + '-' + this.getVersion() + '.sqlite');
  }

  /** The database file path, without creating its directory. */
  existingPathForUser (userId: string): string {
    return path.join(_internals.userLocalDirectory.getPathForUser(userId), databaseFileName(this.id));
  }
}

async function open (storage: SqliteStorage, userId: string, logger: Logger): Promise<UserDbLike> {
  logger.debug('open: ' + userId);
  const dbPath = await storage.dbgetPathForUser(userId);
  const Database = storage.options.userEvents === true ? UserDatabase : AuditUserDatabase;
  const db = new Database(logger, { dbPath, userId, chain: storage.chain });
  await db.init();
  db.fileId = await fileIdentity(dbPath);
  storage.userDBsCache.set(userId, db);
  return db;
}

/**
 * Open the user's database only if its file is there (null otherwise): the
 * path is not created (no `dbgetPathForUser`), and the open itself refuses a
 * missing file.
 */
async function openExisting (storage: SqliteStorage, userId: string, logger: Logger): Promise<UserDbLike | null> {
  const dbPath = storage.existingPathForUser(userId);
  const Database = storage.options.userEvents === true ? UserDatabase : AuditUserDatabase;
  let db: UserDbLike;
  try {
    db = new Database(logger, { dbPath, userId, chain: storage.chain, mustExist: true });
  } catch (err) {
    // Not there (the file, or the user's directory): nothing to open. A file
    // there that cannot be opened is the caller's.
    if (!await fileExists(dbPath)) return null;
    throw err;
  }
  await db.init();
  db.fileId = await fileIdentity(dbPath);
  storage.userDBsCache.set(userId, db);
  return db;
}

async function fileExists (file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch (err) {
    if ((err as { code?: string })?.code === 'ENOENT') return false;
    throw err;
  }
}

/** The file name of a storage's database in a user's directory. */
function databaseFileName (storageId: string): string {
  return storageId + '-' + VERSION + '.sqlite';
}

export { SqliteStorage, databaseFileName, _setProbeOwnerUidTestOnly };
