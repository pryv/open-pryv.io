/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { UserStorage } from '../../../../interfaces/baseStorage/UserStorage.ts';

import type { StoredStream } from '../../../../interfaces/_shared/domain.ts';
const require = createRequire(import.meta.url);

const { fromCallback } = require('utils');
const assert = require('assert');
const ds = require('@pryv/datastore');

/** The PG streams storage handle is a BaseStoragePG instance — the UserStorage
 *  9-method contract plus its `.db` (used directly by createDeleted). */
type PgDbLike = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };
type UserStreamsStoragePG = UserStorage & { db: PgDbLike };
/** Datastore-level stream — the canonical stored shape. */
type StreamGetOptions = { includeTrashed?: boolean; childrenDepth?: number };
type DeletionsQuery = { deletedSince: number };
type DeletionsOptions = Record<string, unknown> | null;
type NodeCallback<T = unknown> = (err: Error | null | undefined, value?: T) => void;
type Store = {
  /** The streams table of `userStreamsStorage` (written directly by createDeleted). */
  table: string;
  /** The per-user streams tree cache key, or null to read storage every time. */
  cacheStoreId: string | null;
  userStreamsStorage: UserStreamsStoragePG;
  // own helper methods of the store literal, so `this.<helper>()` typechecks
  _getAllFromAccountAndCache (userId: string): Promise<StoredStream[]>;
  getDeletions (userId: string, query: DeletionsQuery, options?: DeletionsOptions): Promise<StoredStream[]>;
};

function pick<T extends Record<string, unknown>> (obj: T, keys: string[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) if (k in obj) out[k as keyof T] = obj[k as keyof T];
  return out;
}

const { _internals } = require('../_internals.ts');
const { treeUtils } = require('utils');

const STREAM_PROPERTIES = [
  'id', 'name', 'parentId', 'clientData', 'children',
  'trashed', 'created', 'createdBy', 'modified', 'modifiedBy'
];

/**
 * PostgreSQL data store: streams implementation.
 */
const USER_STREAMS_IMPL = {
  table: 'streams',
  cacheStoreId: 'local' as string | null,
  userStreamsStorage: null,

  init (this: Store, userStreamsStorage: UserStreamsStoragePG): void {
    this.userStreamsStorage = userStreamsStorage;
  },

  async get (this: Store, userId: string, query: StreamGetOptions): Promise<StoredStream[]> {
    const allStreams = await this._getAllFromAccountAndCache(userId);
    if (query.includeTrashed) {
      return structuredClone(allStreams);
    } else {
      return treeUtils.filterTree(allStreams, false, (stream: StoredStream) => !stream.trashed);
    }
  },

  async getOne (this: Store, userId: string, streamId: string, query: StreamGetOptions): Promise<StoredStream | null> {
    assert.ok(streamId !== '*' && streamId != null);

    const allStreams = await this._getAllFromAccountAndCache(userId);
    let stream: StoredStream | null = null;

    const foundStream = treeUtils.findById(allStreams, streamId);
    if (foundStream != null) {
      const childrenDepth = Object.hasOwnProperty.call(query, 'childrenDepth') ? query.childrenDepth! : -1;
      stream = cloneStream(foundStream, childrenDepth);
    }

    if (stream == null) return null;

    if (!query.includeTrashed) {
      if (stream.trashed) return null;
      stream.children = treeUtils.filterTree(stream.children, false, (s: StoredStream) => !s.trashed);
    }

    return stream;
  },

  async _getAllFromAccountAndCache (this: Store, userId: string): Promise<StoredStream[]> {
    if (this.cacheStoreId == null) {
      return (await fromCallback((cb: NodeCallback<unknown[]>) =>
        this.userStreamsStorage.find({ id: userId }, {}, null, cb))) as StoredStream[];
    }
    let allStreamsForAccount = _internals.cache.getStreams(userId, this.cacheStoreId);
    if (allStreamsForAccount != null) return allStreamsForAccount;

    // Capture the cache epoch before the storage read so a concurrent invalidation
    // landing during the await does not get a stale tree re-inserted (setAccessLogic-style fence).
    const cacheEpoch = _internals.cache.getStreamsEpoch(userId, this.cacheStoreId);
    allStreamsForAccount = (await fromCallback((cb: NodeCallback<unknown[]>) =>
      this.userStreamsStorage.find({ id: userId }, {}, null, cb))) as StoredStream[];
    _internals.cache.setStreams(userId, this.cacheStoreId, allStreamsForAccount, cacheEpoch);
    return allStreamsForAccount;
  },

  async getDeletions (this: Store, userId: string, query: DeletionsQuery, options?: DeletionsOptions): Promise<StoredStream[]> {
    const deletedStreams = await fromCallback((cb: NodeCallback<unknown[]>) =>
      this.userStreamsStorage.findDeletions({ id: userId }, query.deletedSince, options ?? null, cb));
    return deletedStreams as StoredStream[];
  },

  async createDeleted (this: Store, userId: string, streamData: StoredStream): Promise<void> {
    const db = this.userStreamsStorage.db;
    const writeOver = _internals.cache.streamsWriteStarted(userId);
    try {
      const existing = await db.query(
        `SELECT id FROM ${this.table} WHERE user_id = $1 AND id = $2`,
        [userId, streamData.id]
      );
      if (existing.rows.length > 0) {
        await db.query(
          `UPDATE ${this.table} SET deleted = $2, name = NULL, parent_id = NULL WHERE user_id = $1 AND id = $3`,
          [userId, streamData.deleted, streamData.id]
        );
      } else {
        await db.query(
          `INSERT INTO ${this.table} (user_id, id, name, path, deleted)
           VALUES ($1, $2, $3, $4, $5)`,
          [userId, streamData.id, streamData.name || null, streamData.id + '/', streamData.deleted]
        );
      }
    } finally {
      // Bust after the write, like every other write of the streams table:
      // marking a live stream deleted removes it from the cached tree.
      _internals.cache.unsetUserData(userId);
      writeOver();
    }
  },

  async create (this: Store, userId: string, streamData: StoredStream): Promise<StoredStream> {
    const deletedStreams = await this.getDeletions(userId, { deletedSince: Number.MIN_SAFE_INTEGER });
    const deletedStream = deletedStreams.filter((s: StoredStream) => s.id === streamData.id);
    if (deletedStream.length > 0) {
      await fromCallback((cb: NodeCallback) =>
        this.userStreamsStorage.removeOne({ id: userId }, { id: deletedStream[0].id }, cb));
    }
    return (await fromCallback((cb: NodeCallback<unknown>) =>
      this.userStreamsStorage.insertOne({ id: userId }, streamData, cb))) as StoredStream;
  },

  async update (this: Store, userId: string, streamData: StoredStream): Promise<StoredStream> {
    return (await fromCallback((cb: NodeCallback<unknown>) =>
      this.userStreamsStorage.updateOne({ id: userId }, { id: streamData.id }, streamData, cb))) as StoredStream;
  },

  async delete (this: Store, userId: string, streamId: string): Promise<unknown> {
    return await fromCallback((cb: NodeCallback) =>
      this.userStreamsStorage.delete({ id: userId }, { id: streamId }, cb));
  },

  async deleteAll (this: Store, userId: string): Promise<void> {
    const writeOver = _internals.cache.streamsWriteStarted(userId);
    try {
      await fromCallback((cb: NodeCallback) =>
        this.userStreamsStorage.removeAll({ id: userId }, cb));
    } finally {
      _internals.cache.unsetUserData(userId);
      writeOver();
    }
  },

  async _deleteUser (this: Store, userId: string): Promise<unknown> {
    return await fromCallback((cb: NodeCallback) =>
      this.userStreamsStorage.removeMany(userId, {}, cb));
  },

  async _getStorageInfos (this: Store, userId: string): Promise<{ count: number }> {
    const count = await fromCallback((cb: NodeCallback<number>) =>
      this.userStreamsStorage.countAll(userId, cb));
    return { count: count as number };
  }
};

const userStreams = ds.createUserStreams(Object.assign({}, USER_STREAMS_IMPL));

/**
 * A streams implementation of its own over another streams table of the same
 * shape (`init()` takes a StreamsPG bound to that table). With `cacheStoreId`
 * null the tree is read from storage on every call.
 */
function createUserStreamsPG (opts: { table: string, cacheStoreId: string | null }) {
  return ds.createUserStreams(Object.assign({}, USER_STREAMS_IMPL, { table: opts.table, cacheStoreId: opts.cacheStoreId }));
}

export { userStreams, createUserStreamsPG };

function cloneStream (stream: StoredStream, childrenDepth: number): StoredStream {
  if (childrenDepth === -1) {
    return structuredClone(stream);
  } else {
    const StreamPropsWithoutChildren = STREAM_PROPERTIES.filter((p) => p !== 'children');
    const copy = pick(stream as unknown as Record<string, unknown>, StreamPropsWithoutChildren) as StoredStream;
    if (childrenDepth === 0) {
      copy.childrenHidden = true;
      copy.children = [];
    } else if (stream.children) {
      copy.children = stream.children.map((s) => cloneStream(s, childrenDepth - 1));
    }
    return copy;
  }
}
