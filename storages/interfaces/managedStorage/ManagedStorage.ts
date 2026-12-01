/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * managedStorage: where the managed store (`_managed`) keeps its data. The
 * managed store holds, per account, streams and events the platform owner
 * controls; they live apart from the account's own data, so they can outlive
 * the account (retention) and be backed up on their own.
 *
 * An engine declaring this storage type exports
 * `createManagedDataStore(options)`. It returns a `@pryv/datastore` DataStore
 * (streams, events, `supports`, `newTransaction`, `deleteUser`,
 * `getUserStorageInfos`), registered in the mall under the id `_managed`, which
 * also carries the methods of `ManagedStorage` below.
 *
 * Contract of the DataStore part, beyond the SDK's:
 * - `deleteUser` does nothing: an account deletion never erases managed data
 *   by itself (the deletion decides, through `retainUser` or `purgeUser`).
 * - `getUserStorageInfos` answers `{}`: managed data never counts in the
 *   account's storage report.
 * - v1 refusals, each an `invalid-operation` error: attachments (create,
 *   update, add, read, delete), high-frequency series event types
 *   (`series:*`).
 * - A stream created or moved under the store root receives `parentId` `*`
 *   from the mall and stores it as a root (null parent).
 *
 * Interface version 1 (see ../versions.ts and ../README.md).
 */

import type { StoredEvent, StoredStream } from '../_shared/domain.ts';

/** `storages.managed` of the configuration, as handed to the factory. */
export type ManagedStorageConfig = {
  /** The engine; null or absent: the base engine. */
  engine?: string | null;
  /** PostgreSQL only: connection of a database of its own (own pool); null: the engine database. */
  postgresql?: Record<string, unknown> | null;
  /** SQLite only: `path`, the root directory; null: `var-pryv/managed-users`. */
  sqlite?: { path?: string | null } | null;
};

export type ManagedStorageOptions = {
  config: ManagedStorageConfig;
};

/** The record kept for the managed data of an erased account. */
export type RetentionRecord = {
  userId: string;
  /** Seconds since the epoch. */
  deletedAt: number;
  /** The fields below are the caller's (`retainUser`), kept as given. */
  coreId?: string | null;
  /** Keyed hash of the username (never the username in clear). */
  usernameHash?: string | null;
  usernameHashKeyId?: string | null;
  /**
   * Seconds since the epoch: when the storage last wrote this record (set by
   * `retainUser`, whatever the caller gives). An incremental backup writes the
   * data of the records written since the previous run.
   */
  retainedAt?: number;
  /**
   * `orphan`: written by the adoption of managed rows found without an
   * account, a retention record or an erasure in progress (the sweep's
   * orphan pass). Absent: written by the account erasure.
   */
  origin?: 'orphan';
  /**
   * Orphans only: where `deletedAt` comes from: `ledger` (the erasure
   * ledger's record of the account, its erasure's start) or `adoption` (the
   * adoption time, no ledger record).
   */
  deletedAtSource?: 'ledger' | 'adoption';
};

export type ManagedCounts = { streams: number; events: number };

/** Query of `getRetainedEvents`: stream ids are in-store ids, their descendants included. */
export type RetainedEventsQuery = {
  streams?: string[];
  fromTime?: number | null;
  toTime?: number | null;
  types?: string[];
  limit?: number | null;
  skip?: number | null;
  sortAscending?: boolean;
};

export interface ManagedStorage {
  /** Creates the tables or the root directory; run once before any other call. */
  initStorage (): Promise<void>;
  /** Live (not deleted) streams and events of the account, trashed included. */
  countUserData (userId: string): Promise<ManagedCounts>;
  /** Writes (or replaces) the retention record of an erased account's data, stamped `retainedAt` now. */
  retainUser (userId: string, record: Record<string, unknown> & { deletedAt: number }): Promise<void>;
  getRetained (userId: string): Promise<RetentionRecord | null>;
  /** Retention records, oldest deletion first. */
  listRetained (options?: { limit?: number | null, skip?: number | null }): Promise<RetentionRecord[]>;
  /** The stream tree, trashed streams included, deletion records excluded. */
  getRetainedStreams (userId: string): Promise<StoredStream[]>;
  /** Events in any state but deleted (trashed included). */
  getRetainedEvents (userId: string, query?: RetainedEventsQuery): Promise<StoredEvent[]>;
  /**
   * Removes every stream, event and the retention record of the account: the
   * data first, the record last (an interrupted purge never leaves data
   * without its record).
   */
  purgeUser (userId: string): Promise<void>;
  /**
   * The ids holding at least one stream or event row in any state (deletion
   * records included), ascending, keyset paged: `after` excluded (null: from
   * the first), `limit` default 1000. Reading never creates storage.
   */
  listUserIdsWithData (options?: { after?: string | null, limit?: number | null }): Promise<string[]>;
  /**
   * Backup: every stream row of the account (trashed streams and deletion
   * records included), flat (no `children`), parents before their children.
   * Reading never creates the account's storage: no data, no rows.
   */
  exportUserStreams (userId: string): Promise<StoredStream[]>;
  /** Backup: every event row of the account (trashed, deleted and history versions included), one at a time. */
  exportUserEvents (userId: string): AsyncIterable<StoredEvent>;
  /** Restore: writes stream rows as `exportUserStreams` gives them, to an account holding none of their ids. */
  importUserStreams (userId: string, streams: StoredStream[]): Promise<void>;
  /** Restore: writes event rows as `exportUserEvents` gives them, to an account holding none of their ids. */
  importUserEvents (userId: string, events: StoredEvent[]): Promise<void>;
  close (): Promise<void>;
}

const REQUIRED_METHODS = [
  'initStorage',
  'countUserData',
  'retainUser',
  'getRetained',
  'listRetained',
  'getRetainedStreams',
  'getRetainedEvents',
  'purgeUser',
  'listUserIdsWithData',
  'exportUserStreams',
  'exportUserEvents',
  'importUserStreams',
  'importUserEvents',
  'close'
] as const;

/** Default page of `listUserIdsWithData`. */
export const USER_IDS_PAGE = 1000;

/** The data store id the mall registers the managed store under. */
export const MANAGED_STORE_ID = '_managed';

/**
 * @throws when a required method is missing
 */
export function validateManagedStorage (instance: unknown): ManagedStorage {
  const obj = instance as Record<string, unknown>;
  for (const method of REQUIRED_METHODS) {
    if (typeof obj[method] !== 'function') {
      throw new Error(`ManagedStorage implementation missing method: ${method}`);
    }
  }
  return instance as ManagedStorage;
}
