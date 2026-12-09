/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Callback, UserOrId, Query, UpdateData, FindOptions } from 'storages/interfaces/_shared/types.ts';
import type { StoredStream } from 'storages/interfaces/_shared/domain.ts';
import type { DbRow } from './BaseStorageSQLite.ts';
import type { SqliteDb } from '../types.ts';

const require = createRequire(import.meta.url);

/** Storage item for this collection: the canonical stored shape plus the
 *  legacy `singleActivity` flag this engine still round-trips. `path` (the
 *  ancestor ids an earlier release kept in each row and never kept up to date
 *  on a move) is no longer stored: dropped on insert, removed from the rows
 *  of a database at its first use (`onUserDbReady`), stripped on read. */
type StreamItem = StoredStream & { path?: string; singleActivity?: boolean };
type Options = FindOptions;
type Update = UpdateData;

const { BaseStorageSQLite } = require('./BaseStorageSQLite.ts') as typeof import('./BaseStorageSQLite.ts');
const timestamp = require('unix-timestamp');
const { treeUtils } = require('utils');
const { _internals } = require('../_internals.ts');
const concurrentSafeWrite = require('../concurrentSafeWrite.ts');

class StreamsSQLite extends BaseStorageSQLite<StreamItem> {
  constructor () {
    super();
    this.tableName = 'streams';
    this.hasDeletedCol = true;
    this.hasHeadIdCol = false;
    this.defaultSort = 'json_extract(data, \'$.name\') ASC';
  }

  rowToItem (row: DbRow): StreamItem | null {
    const item = super.rowToItem(row);
    if (item) {
      delete item.path;
      if (item.trashed === false) delete item.trashed;
      if (item.singleActivity === false) delete item.singleActivity;
      if (item.deleted != null) {
        return { id: item.id, deleted: item.deleted };
      }
    }
    return item;
  }

  find (userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<StreamItem[]>): void {
    super.find(userOrUserId, query, options, (err: Error | null, items?: Array<StreamItem | null>) => {
      if (err) return callback(err);
      callback(null, treeUtils.buildTree(items));
    });
  }

  findIncludingDeletionsAndVersions (userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<StreamItem[]>): void {
    super.findIncludingDeletionsAndVersions(userOrUserId, query, options, (err: Error | null, items?: Array<StreamItem | null>) => {
      if (err) return callback(err);
      callback(null, treeUtils.buildTree(items));
    });
  }

  countAll (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.count(userOrUserId, {}, callback);
  }

  /** Every stream row of the user, deletion records included (`countAll` counts live streams). */
  countAllIncludingDeletions (userOrUserId: UserOrId, callback: Callback<number>): void {
    super.countAll(userOrUserId, callback);
  }

  insertOne (userOrUserId: UserOrId, stream: StreamItem, callback: Callback<StreamItem | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    // Bust AFTER the write completes (unconditionally) so a concurrent read
    // landing during the write cannot re-cache a pre-mutation tree past the
    // invalidation. Pairs with the streams-cache epoch fence.
    const writeOver = _internals.cache?.streamsWriteStarted(userId);
    const cb: Callback<StreamItem | null> = (err, res) => {
      if (_internals.cache) _internals.cache.unsetUserData(userId);
      writeOver?.();
      callback(err, res);
    };
    super.insertOne(userOrUserId, withoutPath(stream), cb);
  }

  /**
   * The `path` an earlier release kept in each row's data, removed once per
   * opened database, before its first use (a restart runs it once more,
   * finding nothing).
   */
  protected async onUserDbReady (udb: { db: SqliteDb, readyTables?: Set<string> }): Promise<void> {
    const table = this.tableName as string;
    if (udb.readyTables?.has(table)) return;
    await concurrentSafeWrite.execute(() => {
      udb.db.prepare(`UPDATE ${table} SET data = json_remove(data, '$.path') WHERE json_type(data, '$.path') IS NOT NULL`).run();
    });
    udb.readyTables?.add(table);
  }

  updateOne (userOrUserId: UserOrId, query: Query, updatedData: Update & { parentId?: unknown }, callback: Callback<StreamItem | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    // Capture the branch choice before delegating, bust after the write (see insertOne).
    const parentIdTouched = typeof updatedData.parentId !== 'undefined';
    const writeOver = _internals.cache?.streamsWriteStarted(userId);
    const cb: Callback<StreamItem | null> = (err, res) => {
      if (_internals.cache) {
        if (parentIdTouched) { _internals.cache.unsetUserData(userId); } else { _internals.cache.unsetStreams(userId, 'local'); }
      }
      writeOver?.();
      callback(err, res);
    };
    super.updateOne(userOrUserId, query, updatedData, cb);
  }

  delete (userOrUserId: UserOrId, query: Query, callback: Callback<{ modifiedCount: number }>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    // Bust after the soft-delete write completes (see insertOne).
    const writeOver = _internals.cache?.streamsWriteStarted(userId);
    const cb: Callback<{ modifiedCount: number }> = (err, res) => {
      if (_internals.cache) _internals.cache.unsetUserData(userId);
      writeOver?.();
      callback(err, res);
    };
    this.updateMany(userOrUserId, query, {
      $set: { deleted: timestamp.now() },
      $unset: {
        name: 1,
        parentId: 1,
        clientData: 1,
        trashed: 1,
        created: 1,
        createdBy: 1,
        modified: 1,
        modifiedBy: 1
      }
    }, cb);
  }

  insertMany (userOrUserId: UserOrId, items: StreamItem[], callback: Callback<void>): void {
    const flat: StreamItem[] = treeUtils.flattenTree(items).map((s: StreamItem) => {
      const copy = withoutPath(s);
      if (copy.deleted) delete copy.parentId;
      return copy;
    });
    super.insertMany(userOrUserId, flat, callback);
  }
}

/** A copy of `stream` without the `path` an earlier release stored. */
function withoutPath (stream: StreamItem): StreamItem {
  const copy = Object.assign({}, stream);
  delete copy.path;
  return copy;
}

export { StreamsSQLite };
