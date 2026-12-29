/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Local Data Store.
 */
import { createRequire } from 'node:module';
import type { EventCountQuery, EventSizeCaps, EventSizes, LocalUsage, UsageBounds } from '../../../../interfaces/_shared/types.ts';
const require = createRequire(import.meta.url);

const ds = require('@pryv/datastore');
const { CONTENT_QUERY_SUPPORT } = require('../../../../shared/contentQueryConditions.ts');
const { _internals } = require('../_internals.ts');
const { userStreams } = require('./localUserStreamsSQLite.ts');
const { userEvents } = require('./localUserEventsSQLite.ts');
const { getStorage } = require('../userSQLite/index.ts');

type IntegritySetter = (...args: unknown[]) => unknown;
type DataStoreInitParams = {
  settings: unknown;
  integrity: { setOnEvent: IntegritySetter };
  systemStreams: unknown;
};
interface DataStoreInstance { settings: unknown }
type StorageInfos = { streams: { count: number }, events: { count: number }, files: { sizeKb: number } };

/**
 * Pass-through transaction. Each write of a per-user file is atomic on its
 * own (a busy file is retried by concurrentSafeWrite); the per-call
 * transaction primitive PG uses (LocalTransactionPG) doesn't translate cleanly
 * to per-user-file SQLite. The writes a caller chains in `exec(callback)` run
 * one after the other with no rollback: a failure midway leaves the earlier
 * ones written. The callback must still run, or its side-effects never happen.
 */
class NoopTransactionSQLite {
  transactionSession: unknown = null;
  async init () { /* noop */ }
  async commit () { /* noop */ }
  async rollback () { /* noop */ }
  async exec (callback?: () => Promise<unknown>): Promise<unknown> {
    if (typeof callback === 'function') return await callback();
  }
}

const dataStore = ds.createDataStore({

  async init (this: DataStoreInstance, params: DataStoreInitParams): Promise<DataStoreInstance> {
    this.settings = params.settings;

    const eventFilesStorage = await _internals.getEventFiles();
    const userStorage = await getStorage('local');
    userEvents.init(userStorage, eventFilesStorage, this.settings, params.integrity.setOnEvent, params.systemStreams);
    eventFilesStorage.attachToEventStore(userEvents, params.integrity.setOnEvent);

    const userStreamsStorage = _internals.storageLayer.streams;
    userStreams.init(userStreamsStorage);

    return this;
  },

  streams: userStreams,

  events: userEvents,

  supports () { return CONTENT_QUERY_SUPPORT; },

  async newTransaction (): Promise<NoopTransactionSQLite> {
    return new NoopTransactionSQLite();
  },

  async deleteUser (uid: string): Promise<void> {
    await userStreams._deleteUser(uid);
    await userEvents._deleteUser(uid);
  },

  async getUserStorageInfos (uid: string): Promise<StorageInfos> {
    const streams = await userStreams._getStorageInfos(uid);
    const events = await userEvents._getStorageInfos(uid);
    const files = await userEvents._getFilesStorageInfos(uid);
    return { streams, events, files };
  },

  async getLocalUsage (uid: string, bounds: UsageBounds): Promise<LocalUsage> {
    return await userEvents._getUsage(uid, bounds);
  },

  async countLocalEvents (uid: string, query: EventCountQuery, max: number): Promise<number> {
    return await userEvents._countLive(uid, query, max);
  },

  async getLocalSizes (uid: string, caps: EventSizeCaps): Promise<EventSizes> {
    return await userEvents._getSizes(uid, caps);
  },

  async listUsersWithLapsedEvents (userIds: string[], type: string, now: number): Promise<string[]> {
    return await userEvents._usersWithLapsed(userIds, type, now);
  },

  async listUsersWithDeletionsBefore (userIds: string[], before: number): Promise<string[]> {
    return await userEvents._usersWithDeletionsBefore(userIds, before);
  },

  async removeDeletionsBefore (userId: string, before: number, limit: number): Promise<{ records: number; versions: number }> {
    return await userEvents._removeDeletionsBefore(userId, before, limit);
  }
});

export { dataStore };
