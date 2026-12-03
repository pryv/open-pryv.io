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
const { treeUtils } = require('utils');
const { UserBaseStorageDb } = require('../userBaseStorage/UserBaseStorageDb.ts');
const concurrentSafeWrite = require('../concurrentSafeWrite.ts');
const { _internals } = require('../_internals.ts');
/** Datastore-level stream — the canonical stored shape. */
type StreamGetOptions = { includeTrashed?: boolean; childrenDepth?: number };
type DeletionsQuery = { deletedSince: number };
type DeletionsOptions = Record<string, unknown> | null;
type NodeCallback<T = unknown> = (err: Error | null | undefined, value?: T) => void;
type StreamsDb = { db: { prepare: (sql: string) => { get: (...a: unknown[]) => unknown, run: (...a: unknown[]) => unknown } }, ensureTable: (name: string, opts: { withDeleted: boolean, withHeadId: boolean }) => Promise<void> };
type Store = {
  /** The per-user streams tree cache key, or null to read storage every time. */
  cacheStoreId: string | null;
  /** The user's database holding the `streams` table (written directly by createDeleted). */
  openDb: (userId: string) => Promise<StreamsDb>;
  userStreamsStorage: UserStorage;
  // own helper methods of the store literal, so `this.<helper>()` typechecks
  _getAllFromAccountAndCache (userId: string): Promise<StoredStream[]>;
  getDeletions (userId: string, query: DeletionsQuery, options?: DeletionsOptions): Promise<StoredStream[]>;
};

const STREAM_PROPERTIES = [
  'id', 'name', 'parentId', 'clientData', 'children',
  'trashed', 'created', 'createdBy', 'modified', 'modifiedBy'
];

function pick<T extends Record<string, unknown>> (obj: T, keys: string[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) if (k in obj) out[k as keyof T] = obj[k as keyof T];
  return out;
}

function cloneStream (stream: StoredStream, childrenDepth: number): StoredStream {
  if (childrenDepth === -1) return structuredClone(stream);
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

/**
 * SQLite data store: streams implementation. Mirrors localUserStreamsPG,
 * including the per-user streams cache (the `cache` internal, see the
 * manifest); without that internal (standalone engine tests) every read goes
 * to storage.
 */
const USER_STREAMS_IMPL = {
  cacheStoreId: 'local' as string | null,
  openDb: (userId: string): Promise<StreamsDb> => UserBaseStorageDb.forUser(userId),
  userStreamsStorage: null,

  init (this: Store, userStreamsStorage: UserStorage): void {
    this.userStreamsStorage = userStreamsStorage;
  },

  async _getAllFromAccountAndCache (this: Store, userId: string): Promise<StoredStream[]> {
    let cacheEpoch: number | undefined;
    const useCache = _internals.cache != null && this.cacheStoreId != null;
    if (useCache) {
      const cached = _internals.cache.getStreams(userId, this.cacheStoreId);
      if (cached != null) return cached;
      // Capture the cache epoch before the storage read so a concurrent invalidation
      // landing during the await does not get a stale tree re-inserted.
      cacheEpoch = _internals.cache.getStreamsEpoch(userId, this.cacheStoreId);
    }
    const all = await fromCallback((cb: NodeCallback<unknown[]>) =>
      this.userStreamsStorage.find({ id: userId }, {}, null, cb));
    if (useCache) _internals.cache.setStreams(userId, this.cacheStoreId, all, cacheEpoch);
    return all as StoredStream[];
  },

  async get (this: Store, userId: string, query: StreamGetOptions): Promise<StoredStream[]> {
    const all = await this._getAllFromAccountAndCache(userId);
    if (query.includeTrashed) return structuredClone(all);
    return treeUtils.filterTree(all, false, (s: StoredStream) => !s.trashed);
  },

  async getOne (this: Store, userId: string, streamId: string, query: StreamGetOptions): Promise<StoredStream | null> {
    assert.ok(streamId !== '*' && streamId != null);

    const all = await this._getAllFromAccountAndCache(userId);
    const found = treeUtils.findById(all, streamId);
    if (found == null) return null;

    const childrenDepth = Object.hasOwnProperty.call(query, 'childrenDepth') ? query.childrenDepth! : -1;
    const stream = cloneStream(found, childrenDepth);

    if (!query.includeTrashed) {
      if (stream.trashed) return null;
      stream.children = treeUtils.filterTree(stream.children, false, (s: StoredStream) => !s.trashed);
    }
    return stream;
  },

  async getDeletions (this: Store, userId: string, query: DeletionsQuery, options?: DeletionsOptions): Promise<StoredStream[]> {
    return await fromCallback((cb: NodeCallback<unknown[]>) =>
      this.userStreamsStorage.findDeletions({ id: userId }, query.deletedSince, options ?? null, cb)) as StoredStream[];
  },

  async createDeleted (this: Store, userId: string, streamData: StoredStream): Promise<void> {
    const udb = await this.openDb(userId);
    await udb.ensureTable('streams', { withDeleted: true, withHeadId: false });

    const dataJson = JSON.stringify({
      name: null,
      parentId: null,
      path: streamData.id + '/'
    });
    // The connection has no busy timeout: another process writing the same
    // user file makes a bare write fail with SQLITE_BUSY ("database is locked").
    const writeOver = _internals.cache?.streamsWriteStarted(userId);
    try {
      await concurrentSafeWrite.execute(() => {
        const existing = udb.db.prepare('SELECT id FROM streams WHERE id = ?').get(streamData.id);
        if (existing) {
          udb.db.prepare('UPDATE streams SET deleted = ?, data = ? WHERE id = ?')
            .run(streamData.deleted, dataJson, streamData.id);
        } else {
          udb.db.prepare('INSERT INTO streams (id, deleted, data) VALUES (?, ?, ?)')
            .run(streamData.id, streamData.deleted, dataJson);
        }
      });
    } finally {
      // Bust after the write, like every other write of the streams table:
      // marking a live stream deleted removes it from the cached tree.
      if (_internals.cache) _internals.cache.unsetUserData(userId);
      writeOver?.();
    }
  },

  async create (this: Store, userId: string, streamData: StoredStream): Promise<StoredStream> {
    const deleted = await this.getDeletions(userId, { deletedSince: Number.MIN_SAFE_INTEGER });
    const match = deleted.filter((s: StoredStream) => s.id === streamData.id);
    if (match.length > 0) {
      await fromCallback((cb: NodeCallback) =>
        this.userStreamsStorage.removeOne({ id: userId }, { id: match[0].id }, cb));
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
    const writeOver = _internals.cache?.streamsWriteStarted(userId);
    try {
      await fromCallback((cb: NodeCallback) =>
        this.userStreamsStorage.removeAll({ id: userId }, cb));
    } finally {
      if (_internals.cache) _internals.cache.unsetUserData(userId);
      writeOver?.();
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
 * A streams implementation of its own over another per-user file holding a
 * `streams` table of the same shape: `openDb` opens that file, `init()` takes
 * a StreamsSQLite opening it too. With `cacheStoreId` null the tree is read
 * from storage on every call.
 */
function createUserStreamsSQLite (opts: { cacheStoreId: string | null, openDb: (userId: string) => Promise<StreamsDb> }) {
  return ds.createUserStreams(Object.assign({}, USER_STREAMS_IMPL, { cacheStoreId: opts.cacheStoreId, openDb: opts.openDb }));
}

export { userStreams, createUserStreamsSQLite };
