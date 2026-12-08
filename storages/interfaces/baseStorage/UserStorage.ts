/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * UserStorage: common contract for all user-scoped BaseStorage subclasses
 * (Accesses, Profile, Streams, Webhooks).
 *
 * These are constructor/prototype-based classes, so we use the **validate**
 * pattern: check that all required methods exist on the instance's prototype chain.
 */

import type { Callback, UserOrId, StoredItem, Query, UpdateData, FindOptions, SizeFigure } from '../_shared/types.ts';
import type { JsonGuard, JsonSet } from '../_shared/jsonPath.ts';

export interface CollectionInfo {
  name: string | null;
  useUserId: string;
}

/**
 * Generic over the stored item shape: collections bind `T` (e.g.
 * `UserStorage<StoredAccess>`); engine bases implement against the default
 * `StoredItem`. Find-family results carry `T | null` because projections
 * and deletion records can reduce rows to partial documents.
 */
export interface UserStorage<T extends StoredItem = StoredItem> {
  getCollectionInfo (userOrUserId: UserOrId): CollectionInfo;

  find (userOrUserId: UserOrId, query: Query, options: FindOptions, callback: Callback<Array<T | null>>): void;
  findOne (userOrUserId: UserOrId, query: Query, options: FindOptions, callback: Callback<T | null>): void;
  /** Inserts accept partial items: applyDefaults mints missing id/defaults. */
  insertOne (userOrUserId: UserOrId, item: Partial<T>, callback: Callback<T | null>): void;
  findOneAndUpdate (userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<T | null>): void;
  updateOne (userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<T | null>): void;
  updateMany (userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<{ modifiedCount: number }>): void;
  /**
   * Conditional update of JSON values inside ONE item, atomic across processes:
   * the sets are applied only if every guard holds, in a single statement.
   * `query` must select at most one item: a query matching several would
   * write them all and still answer false. Calls back `true` when the item
   * matched and was written. Contract: interfaces/_shared/jsonPath.ts.
   */
  compareAndSetJson (userOrUserId: UserOrId, query: Query, guards: JsonGuard[], sets: JsonSet[], callback: Callback<boolean>): void;

  /** Soft-delete (stamps `deleted`); counts like updateMany. */
  delete (userOrUserId: UserOrId, query: Query, callback: Callback<{ modifiedCount: number }>): void;
  removeOne (userOrUserId: UserOrId, query: Query, callback: Callback<number>): void;
  removeMany (userOrUserId: UserOrId, query: Query, callback: Callback<number>): void;
  removeAll (userOrUserId: UserOrId, callback: Callback<number>): void;

  count (userOrUserId: UserOrId, query: Query, callback: Callback<number>): void;
  countAll (userOrUserId: UserOrId, callback: Callback<number>): void;

  /**
   * Bytes of the stored JSON form of one top-level field of the live items (no
   * deletion record, no history version; nothing stored counts 0): how many
   * are above `cap`, and the largest. The stored form may be a few bytes
   * larger than the value's JSON, never smaller.
   */
  fieldSizes (userOrUserId: UserOrId, field: string, cap: number): Promise<SizeFigure>;

  findDeletions (userOrUserId: UserOrId, deletedSince: number, options: FindOptions, callback: Callback<Array<T | null>>): void;

  // Cross-user iteration (per-user DBs on SQLite, shared tables on PG)
  iterateAll (): AsyncGenerator<T | null>;

  // Migration methods (backup, restore, engine migration): one user's whole
  // collection, deletion records and history versions included
  exportAll (userOrUserId: UserOrId, callback: Callback<Array<T | null>>): void;
  /** A restore targets an empty collection: an id already stored or repeated
   *  (and, for accesses, a live token or name already in use) refuses the
   *  whole batch with a duplicate error (`isDuplicate`), nothing written. */
  importAll (userOrUserId: UserOrId, data: T[], callback: Callback<void>): void;
  clearAll (userOrUserId: UserOrId, callback: Callback<number>): void;
}

const REQUIRED_METHODS: string[] = [
  'getCollectionInfo',
  'find',
  'findOne',
  'insertOne',
  'findOneAndUpdate',
  'updateOne',
  'updateMany',
  'compareAndSetJson',
  'delete',
  'removeOne',
  'removeMany',
  'removeAll',
  'count',
  'countAll',
  'fieldSizes',
  'findDeletions',
  // Cross-user iteration
  'iterateAll',
  // Migration methods
  'exportAll',
  'importAll',
  'clearAll'
];

function validateUserStorage (instance: unknown): UserStorage {
  const obj = instance as Record<string, unknown>;
  for (const method of REQUIRED_METHODS) {
    if (typeof obj[method] !== 'function') {
      throw new Error(`UserStorage implementation missing method: ${method}`);
    }
  }
  return obj as unknown as UserStorage;
}

export { validateUserStorage, REQUIRED_METHODS };
