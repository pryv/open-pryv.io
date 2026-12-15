/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
import type { FillResult } from './auditStreamIndex.ts';
import type { DueTrails } from '../../../interfaces/auditStorage/AuditStorage.ts';
const require = createRequire(import.meta.url);

const { LRUCache: LRU } = require('lru-cache');
const { UserAuditDatabasePG, AUDIT_CHAIN_LOCK_CLASS } = require('./UserAuditDatabasePG.ts');
const { _internals } = require('./_internals.ts');
const { isPlatformTrail, platformTrailDeletionError } = require('../../../interfaces/auditStorage/AuditStorage.ts');
const { StreamIndexState, ensureAuditStreamIndex } = require('./auditStreamIndex.ts');

const CACHE_SIZE = 500;
const VERSION = '1.0.0';

type DbLike = {
  ensureConnect: () => Promise<void>;
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  withTransaction: <T>(fn: (client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<T>) => Promise<T>;
  connectDedicated?: (applicationName: string) => Promise<unknown>;
  close: () => Promise<void>;
};
type StreamIndexStateLike = { complete: boolean; isComplete: () => boolean; refresh: () => Promise<boolean> };
type FillLog = { info?: (msg: string) => void; warn?: (msg: string) => void; error?: (msg: string) => void };
type UserAuditDbLike = { init: () => Promise<void>; close: () => void };
type UserDbsLRU = {
  get: (key: string) => UserAuditDbLike | undefined;
  set: (key: string, value: UserAuditDbLike) => void;
  delete: (key: string) => void;
  clear: () => void;
};

class AuditStoragePG {
  initialized: boolean = false;
  userDBsCache: UserDbsLRU;
  db: DbLike;
  /**
   * Pool for the long reads only: STREAMED reads, which hold a connection for
   * the whole response, and the summary's grouped counts. Separate from `db`
   * so a slow reader can never queue an audit
   * write behind it. Falls back to `db` when a caller builds this storage with
   * one pool (tests, and any embedder that predates the split).
   */
  readDb: DbLike;
  logger: Logger;
  /** Whether the users index is in this database (base storage on PostgreSQL). */
  seesUsersIndex: boolean;
  /** Shared with the per-user handles, cached ones included. */
  guard: { on: boolean } = { on: false };
  /** Whether records are chained; shared with the per-user handles, cached ones included. */
  chain: { on: boolean } = { on: false };
  /**
   * Whether `audit_event_streams` is complete (see auditStreamIndex.ts),
   * shared with the per-user handles: read at init, then again in the
   * background when older than STREAM_INDEX_RECHECK_MS, so a worker learns
   * within that delay that a fill ended or that the state was reset.
   */
  streamIndex: StreamIndexStateLike;

  constructor (db: DbLike, readDb?: DbLike, options: { seesUsersIndex?: boolean } = {}) {
    this.db = db;
    this.readDb = readDb ?? db;
    this.seesUsersIndex = options.seesUsersIndex === true;
    this.logger = _internals.getLogger('audit-storage-pg');
    this.streamIndex = new StreamIndexState(this.db);
    this.userDBsCache = new LRU({
      max: CACHE_SIZE,
      dispose: function (db: UserAuditDbLike) { db.close(); }
    });
  }

  async init (): Promise<this> {
    if (this.initialized) throw new Error('Database already initialized');
    this.initialized = true;
    await this.db.ensureConnect();
    if (this.readDb !== this.db) await this.readDb.ensureConnect();
    await this.streamIndex.refresh();
    this.logger.info('Audit storage (PG) initialized');
    return this;
  }

  /**
   * Fill `audit_event_streams` until complete (see auditStreamIndex.ts):
   * the start does it before serving. Idempotent; one query once complete.
   */
  async ensureStreamIndex (options: { logger?: FillLog; batchRows?: number } = {}): Promise<FillResult> {
    this.checkInitialized();
    const res = await ensureAuditStreamIndex(this.db, options);
    await this.streamIndex.refresh();
    return res;
  }

  getVersion (): string {
    return VERSION;
  }

  checkInitialized (): void {
    if (!this.initialized) throw new Error('Initialize db component before using it');
  }

  async forUser (userId: string): Promise<UserAuditDbLike> {
    this.checkInitialized();
    let userDb = this.userDBsCache.get(userId);
    if (!userDb) {
      const fresh: UserAuditDbLike = new UserAuditDatabasePG(this.db, userId, this.logger, this.readDb, this.guard, this.streamIndex, this.chain);
      await fresh.init();
      this.userDBsCache.set(userId, fresh);
      userDb = fresh;
    }
    return userDb;
  }

  /**
   * Refuse (`true`) or accept (`false`, also the initial state) records of a
   * user id the users index does not hold: an erased account. Without effect
   * when the users index is not in this database.
   * @returns whether such records are refused from now on
   */
  refuseUnindexedUsers (on: boolean): boolean {
    this.guard.on = on && this.seesUsersIndex;
    return this.guard.on;
  }

  /** The platform trail is kept here, under its reserved id (see AuditStorage.ts). */
  acceptsPlatformTrail (): boolean {
    return true;
  }

  /**
   * Chain (`true`) or not (`false`, the initial state) the records written
   * from now on, by every per-user handle, cached ones included.
   */
  useAuditChain (on: boolean): boolean {
    this.chain.on = on === true;
    return this.chain.on;
  }

  /** The trails kept here: every user id with records or an audit chain head, the platform trail's included. */
  async auditChainTrails (): Promise<string[]> {
    this.checkInitialized();
    const res = await this.readDb.query('SELECT user_id FROM audit_events GROUP BY user_id UNION SELECT user_id FROM audit_chain_head ORDER BY 1');
    return res.rows.map((r) => String(r.user_id));
  }

  /**
   * The trails holding a record older than `beforeTime`, after
   * `afterUserId`, at most `limit` (see the interface): one statement, a
   * walk over the distinct user ids of `idx_audit_time_id` (user_id, time,
   * eventid), each tested by its first entry, that stops once `limit` trails
   * are found. Ids in the database's order of text.
   */
  async auditTrailsDueBefore (beforeTime: number, afterUserId: string | null, limit: number): Promise<DueTrails> {
    this.checkInitialized();
    const res = await this.readDb.query(
      'WITH RECURSIVE trail_ids(user_id) AS (' +
      '  (SELECT user_id FROM audit_events WHERE user_id > $1 ORDER BY user_id LIMIT 1)' +
      '  UNION ALL' +
      '  SELECT (SELECT e.user_id FROM audit_events e WHERE e.user_id > trail_ids.user_id ORDER BY e.user_id LIMIT 1) FROM trail_ids WHERE trail_ids.user_id IS NOT NULL' +
      ') SELECT user_id FROM trail_ids WHERE user_id IS NOT NULL AND EXISTS (SELECT 1 FROM audit_events d WHERE d.user_id = trail_ids.user_id AND d.time < $2) LIMIT $3',
      [afterUserId ?? '', beforeTime, limit]);
    const due = res.rows.map((r) => String(r.user_id));
    return { due, notOpened: [], failed: [], next: due.length >= limit && due.length > 0 ? due[due.length - 1] : null };
  }

  async deleteUser (userId: string): Promise<void> {
    if (isPlatformTrail(userId)) throw platformTrailDeletionError();
    this.logger.info('deleteUser: ' + userId);
    this.userDBsCache.delete(userId);
    // The records and their audit chain together, under the trail's chain
    // lock: a chained write of this trail running now ends first, one coming
    // after finds no head and starts a new chain. No users_index row is
    // touched here, so no lock cycle with a guarded write.
    await this.db.withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [AUDIT_CHAIN_LOCK_CLASS, userId]);
      await client.query('DELETE FROM audit_events WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM audit_chain WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM audit_chain_head WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM audit_checkpoints WHERE user_id = $1', [userId]);
    });
    // The delete trigger removed the account's rows; this also removes what a
    // trigger disabled at some point left behind. Deliberately not one
    // transaction with the statement above: each is idempotent, so running
    // this again after a failure between them completes it.
    await this.db.query('DELETE FROM audit_event_streams WHERE user_id = $1', [userId]);
  }

  /**
   * Tests only (refused outside `NODE_ENV=test`): remove every audit record,
   * the platform trail's included. The cleanup at the end of a test run,
   * which removes every account of the test database: without it their
   * records outlive them and accumulate from run to run.
   */
  async deleteAllTestOnly (): Promise<void> {
    if (process.env.NODE_ENV !== 'test') throw new Error('deleteAllTestOnly: test runs only (NODE_ENV=test)');
    this.checkInitialized();
    this.userDBsCache.clear();
    await this.db.query('DELETE FROM audit_events');
    await this.db.query('DELETE FROM audit_event_streams');
    await this.db.query('DELETE FROM audit_chain');
    await this.db.query('DELETE FROM audit_chain_head');
    await this.db.query('DELETE FROM audit_checkpoints');
  }

  close (): void {
    this.checkInitialized();
    this.userDBsCache.clear();
    if (this.db) this.db.close().catch(() => {});
    if (this.readDb && this.readDb !== this.db) this.readDb.close().catch(() => {});
  }
}

export { AuditStoragePG };
