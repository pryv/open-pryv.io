/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Callback, UserOrId, Query, UpdateData, FindOptions } from 'storages/interfaces/_shared/types.ts';
import type { StoredStream } from 'storages/interfaces/_shared/domain.ts';
import type { PgDbLike } from './BaseStoragePG.ts';

const require = createRequire(import.meta.url);

/** Storage item for this collection: the canonical stored shape plus the
 *  legacy `singleActivity` flag this engine still round-trips. `path` (the
 *  ancestor ids an earlier release stored and never kept up to date on a
 *  move) is no column any more: one an item still carries (a backup of an
 *  early release) is dropped on insert. */
type StreamLike = StoredStream & { path?: string; singleActivity?: boolean };
type StreamRow = Record<string, unknown>;
type Update = UpdateData;
type Options = FindOptions;

const { BaseStoragePG } = require('./BaseStoragePG.ts') as typeof import('./BaseStoragePG.ts');
const { _internals } = require('../_internals.ts');
const timestamp = require('unix-timestamp');
const { treeUtils } = require('utils');

/**
 * PostgreSQL persistence for streams.
 */
class StreamsPG extends BaseStoragePG<StreamLike> {
  /** @param tableName another table of the same shape as `streams` (the managed store's) */
  constructor (db: PgDbLike, tableName: string = 'streams') {
    super(db);
    this.tableName = tableName;
    this.hasDeletedCol = true;
    this.hasHeadIdCol = false;
    this.defaultSort = 'name ASC';
  }

  rowToItem (row: StreamRow): StreamLike | null {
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

  _findInternal (userId: string, query: Query, options: Options, callback: Callback<Array<StreamLike | null>>): void {
    const { select, excludeProps } = this.buildSelect(options);
    const where = this.buildWhere(userId, query);
    const orderBy = this.buildOrderBy(options);
    const { clause: limitOffset } = this.buildLimitOffset(options, where.params, where.nextIdx);

    const sql = `SELECT ${select} FROM ${this.tableName} ${where.text} ${orderBy}${limitOffset}`;
    this.db.query(sql, where.params)
      .then((res: { rows: StreamRow[] }) => {
        const items = this.applyExclusions(this.rowsToItems(res.rows), excludeProps);
        callback(null, treeUtils.buildTree(items));
      })
      .catch(callback);
  }

  countAll (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.count(userOrUserId, {}, callback);
  }

  /** Every stream row of the user, deletion records included (`countAll` counts live streams). */
  countAllIncludingDeletions (userOrUserId: UserOrId, callback: Callback<number>): void {
    super.countAll(userOrUserId, callback);
  }

  insertOne (userOrUserId: UserOrId, stream: StreamLike, callback: Callback<StreamLike | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    // Bust AFTER the write completes (unconditionally, including ambiguous
    // failures) so a concurrent read landing during the write cannot re-cache a
    // pre-mutation tree past the invalidation. Pairs with the streams-cache
    // epoch fence: pre-commit reads are epoch-skipped or removed by this bust.
    const writeOver = _internals.cache.streamsWriteStarted(userId);
    const cb: Callback<StreamLike | null> = (err, res) => {
      _internals.cache.unsetUserData(userId);
      writeOver();
      callback(err, res);
    };
    super.insertOne(userOrUserId, withoutPath(stream), cb);
  }

  updateOne (userOrUserId: UserOrId, query: Query, updatedData: Update & { parentId?: unknown }, callback: Callback<StreamLike | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    // Capture the branch choice BEFORE delegating (super may mutate updatedData),
    // then bust after the write completes (see insertOne).
    const parentIdTouched = typeof updatedData.parentId !== 'undefined';
    const writeOver = _internals.cache.streamsWriteStarted(userId);
    const cb: Callback<StreamLike | null> = (err, res) => {
      if (parentIdTouched) { _internals.cache.unsetUserData(userId); } else { _internals.cache.unsetStreams(userId, 'local'); }
      writeOver();
      callback(err, res);
    };
    super.updateOne(userOrUserId, query, updatedData, cb);
  }

  delete (userOrUserId: UserOrId, query: Query, callback: Callback<{ modifiedCount: number }>): void {
    const userId = (typeof userOrUserId === 'string') ? userOrUserId : userOrUserId.id;
    // Bust after the soft-delete write completes (see insertOne).
    const writeOver = _internals.cache.streamsWriteStarted(userId);
    const cb: Callback<{ modifiedCount: number }> = (err, res) => {
      _internals.cache.unsetUserData(userId);
      writeOver();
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

  insertMany (userOrUserId: UserOrId, items: StreamLike[], callback: Callback<void>): void {
    const flatItems: StreamLike[] = treeUtils.flattenTree(items).map((s: StreamLike) => {
      const copy = withoutPath(s);
      if (copy.deleted) {
        delete copy.parentId;
      }
      return copy;
    });
    super.insertMany(userOrUserId, flatItems, callback);
  }
}

/** A copy of `stream` without the `path` an early release stored. */
function withoutPath (stream: StreamLike): StreamLike {
  const copy = Object.assign({}, stream);
  delete copy.path;
  return copy;
}

export { StreamsPG };
