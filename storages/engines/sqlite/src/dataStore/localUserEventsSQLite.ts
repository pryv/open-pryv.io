/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { EventCountQuery, EventSizeCaps, EventSizes, LocalUsage, UsageBounds } from '../../../../interfaces/_shared/types.ts';
import type { Readable as ReadableType } from 'node:stream';

import type { StoredEvent } from '../../../../interfaces/_shared/domain.ts';
const require = createRequire(import.meta.url);

/**
 * Options for a single event update (see the PostgreSQL engine for the
 * rationale); both engines accept the same shape.
 */
type UpdateOpts = { onlyIfNotTrashed?: boolean; skipVersioning?: boolean };

const { createId: cuid } = require('@paralleldrive/cuid2');
const ds = require('@pryv/datastore');
const errors = ds.errors;
const timestamp = require('unix-timestamp');
const { deletionSettingsOf, keepsHistory } = require('../../../../shared/DeletionModesFields.ts');
const { localStoreEventQueries } = require('../../../../shared/localStoreEventQueries.ts');
const { UnstorableStreamIdError } = require('../userSQLite/schema/events.ts');

/**
 * A 4xx for an event filed in a stream whose id this engine cannot store
 * (one created before such ids were refused), else null. In the server the
 * data-store errors carry the API factory's methods; alone, the engine falls
 * back on its own 400.
 */
function unstorableStreamIdError (err: unknown): Error | null {
  if (!(err instanceof UnstorableStreamIdError)) return null;
  const streamId = (err as { streamId?: unknown }).streamId;
  const make = errors.invalidParametersFormat ?? errors.invalidRequestStructure;
  return make(`Events cannot be stored in stream ${JSON.stringify(streamId)} on this platform: its id holds a space or NUL`, { streamId }, err);
}
/** Datastore-level event: the canonical stored shape plus the open tail the
 *  deletion-mode field scrubbing indexes dynamically. */
type EventLike = StoredEvent & { [k: string]: unknown };
type Settings = { versioning?: { deletionMode?: string; forceKeepHistory?: boolean } };
type SystemStreams = { accountStreamIds?: string[] };
type StoreQuery = unknown;
type StoreOptions = unknown;
// Per-user SQLite DB handle (userSQLite/UserDatabase): the methods used here.
// getEvents is modelled as EventLike[]: better-sqlite3 `.all()` always yields an
// array, so UserDatabase's `| null` branch is unreachable.
type UserDbLike = {
  getOneEvent: (eventId: string) => EventLike | null;
  getEvents: (params: { query: unknown[]; options: unknown }) => EventLike[];
  getEventsStreamed: (params: { query: unknown[]; options: unknown }) => ReadableType;
  getEventDeletionsStreamed: (deletedSince: number, options?: DeletionsOptions | null) => ReadableType;
  getEventHistory: (eventId: string) => EventLike[];
  getAllStatesPage: (afterId: string | null, limit: number) => EventLike[];
  getUnstampedPage: (afterId: string | null, limit: number) => EventLike[];
  countUnstampedVersionRows: () => number;
  getRowsOfTypesPage: (types: string[], afterId: string | null, limit: number) => EventLike[];
  rewriteRowContent: (rowId: string, rewrite: (row: EventLike) => { content: unknown, integrity?: string | null } | null) => Promise<boolean>;
  createEvent: (event: EventLike) => Promise<void>;
  updateEvent: (eventId: string, eventData: EventLike, onlyIfNotTrashed?: boolean) => Promise<EventLike | null>;
  updateEventAtomic: (eventId: string, fn: (stored: EventLike) => { next: EventLike, versionItem?: EventLike } | null) => Promise<EventLike | null | false>;
  minimizeEventHistory: (eventId: string, fieldsToRemove: string[]) => Promise<void>;
  deleteEventHistory: (eventId: string) => Promise<void>;
  deleteEvents: (params: { query: unknown[]; options?: unknown }) => Promise<{ changes: number } | null>;
  countEvents: () => number | Promise<number>;
  countHeldEvents: (limit: number) => number;
  sumAttachmentBytes: () => number;
  eventSizes: (caps: EventSizeCaps) => EventSizes;
  countLiveEvents: (query: EventCountQuery, max: number) => number;
  hasLapsedEvents: (type: string, now: number) => boolean;
  hasDeletionsBefore: (before: number) => boolean;
  getDeletionsBefore: (before: number, limit: number) => Array<{ id: string; hasAttachments: boolean }>;
  isDeletionBefore: (id: string, before: number) => boolean;
  removeDeletions: (ids: string[], before: number) => Promise<{ records: number; versions: number }>;
};
type DeletionsOptions = { sortAscending?: boolean; limit?: number | null; skip?: number | null };
type StorageFactory = {
  forUser: (userId: string) => Promise<UserDbLike>;
  /** Null when the account has no events file (none is created). */
  forUserIfPresent: (userId: string) => Promise<UserDbLike | null>;
  existingPathForUser: (userId: string) => string;
};
type EventsFileStorageLike = {
  removeAllForEvent: (userId: string, eventId: string) => Promise<void>;
  removeAllForUser: (userId: string) => Promise<void>;
  getFileStorageInfos: (userId: string) => Promise<number>;
};

type Store = {
  storage: StorageFactory;
  eventsFileStorage: EventsFileStorageLike;
  settings: Settings;
  setIntegrityOnEvent: (event: EventLike) => void;
  accountStreamIds: string[];
  // own helper method of the store literal, so `this.<helper>()` typechecks
  _generateVersionIfNeeded (db: UserDbLike, eventId: string, originalEvent?: EventLike | null, transaction?: unknown): Promise<void>;
};

/**
 * Local data store: events implementation. The per-user files come from the
 * storage handed to `init()`; `createUserEventsSQLite` makes another instance
 * for another storage (the managed store's).
 */
const USER_EVENTS_IMPL = {
  storage: null,
  eventsFileStorage: null,
  setIntegrityOnEvent: null,

  // `settings.versioning` is read at each update and deletion (the mall hands
  // an object that reads the configuration at each access).
  init (this: Store, storage: StorageFactory, eventsFileStorage: EventsFileStorageLike, settings: Settings, setIntegrityOnEventFn: (event: EventLike) => void, systemStreams: SystemStreams): void {
    this.storage = storage;
    this.eventsFileStorage = eventsFileStorage;
    this.settings = settings;
    this.setIntegrityOnEvent = setIntegrityOnEventFn;
    this.accountStreamIds = systemStreams?.accountStreamIds || [];
  },

  async getOne (this: Store, userId: string, eventId: string): Promise<EventLike | null> {
    const db = await this.storage.forUser(userId);
    return db.getOneEvent(eventId);
  },

  async get (this: Store, userId: string, storeQuery: StoreQuery, storeOptions: StoreOptions): Promise<EventLike[]> {
    const db = await this.storage.forUser(userId);
    const query = localStoreEventQueries.localStorePrepareQuery(storeQuery);
    const options = localStoreEventQueries.localStorePrepareOptions(storeOptions);
    return db.getEvents({ query, options });
  },

  async getStreamed (this: Store, userId: string, storeQuery: StoreQuery, storeOptions: StoreOptions): Promise<ReadableType> {
    const db = await this.storage.forUser(userId);
    const query = localStoreEventQueries.localStorePrepareQuery(storeQuery);
    const options = localStoreEventQueries.localStorePrepareOptions(storeOptions);
    return db.getEventsStreamed({ query, options });
  },

  async getDeletionsStreamed (this: Store, userId: string, query: { deletedSince: number }, options: DeletionsOptions | null): Promise<ReadableType> {
    const db = await this.storage.forUser(userId);
    return db.getEventDeletionsStreamed(query.deletedSince, options);
  },

  async getHistory (this: Store, userId: string, eventId: string): Promise<EventLike[]> {
    const db = await this.storage.forUser(userId);
    return db.getEventHistory(eventId);
  },

  /**
   * One page of the user's event rows in any state (trashed and deleted
   * included, version rows excluded), in id order, after `afterId` (keyset):
   * lets a maintenance tool visit every row with bounded memory. Rewriting a
   * returned row does not move it, since its id does not change.
   */
  async _getAllStatesPage (this: Store, userId: string, afterId: string | null, limit: number): Promise<EventLike[]> {
    const db = await this.storage.forUser(userId);
    return db.getAllStatesPage(afterId, limit);
  },

  /**
   * One page (keyset on the id, like `_getAllStatesPage`) of the user's event
   * rows missing any of `created` / `createdBy` / `modified` / `modifiedBy`.
   * Deleted rows are excluded: the deletion modes clear these columns on
   * purpose. Version rows are excluded, they are counted only
   * (see `_countUnstampedVersionRows`). Trashed rows are included.
   */
  async _getUnstampedPage (this: Store, userId: string, afterId: string | null, limit: number): Promise<EventLike[]> {
    const db = await this.storage.forUser(userId);
    return db.getUnstampedPage(afterId, limit);
  },

  /** Number of the user's version rows (history) missing any of the four tracking columns. */
  async _countUnstampedVersionRows (this: Store, userId: string): Promise<number> {
    const db = await this.storage.forUser(userId);
    return db.countUnstampedVersionRows();
  },

  /**
   * One page (keyset on the row id) of the user's event rows of `types`:
   * heads in any state (trashed and deleted included) and version rows, each
   * with its own id and, for a version row, its `headId`.
   */
  async _getRowsOfTypesPage (this: Store, userId: string, types: string[], afterId: string | null, limit: number): Promise<EventLike[]> {
    const db = await this.storage.forUser(userId);
    return db.getRowsOfTypesPage(types, afterId, limit);
  },

  /**
   * Replace the content and the integrity of one row, a head or a version row
   * (`rowId` is the row's own id): `rewrite` receives the row as stored now,
   * in an immediate transaction, and returns the two values, or null to write
   * nothing. No version row is added and no other column changes. For
   * maintenance tools removing something from stored rows; `rewrite` must be
   * synchronous.
   * @returns whether the row was written
   */
  async _rewriteRowContent (this: Store, userId: string, rowId: string, rewrite: (row: EventLike) => { content: unknown, integrity?: string | null } | null): Promise<boolean> {
    const db = await this.storage.forUser(userId);
    return await db.rewriteRowContent(rowId, rewrite);
  },

  async create (this: Store, userId: string, event: EventLike, _transaction: unknown): Promise<EventLike> {
    const db = await this.storage.forUser(userId);
    try {
      await db.createEvent(event);
      return event;
    } catch (err: unknown) {
      const e = err as { code?: string, message?: string };
      // Match on the stable SQLite extended result-code, not the exact driver
      // message (which could change); scope to the id constraint via substring.
      if (e.code === 'SQLITE_CONSTRAINT_UNIQUE' && e.message?.includes('events.eventid') === true) {
        throw errors.itemAlreadyExists('event', { id: event.id }, err);
      }
      throw unstorableStreamIdError(err) ?? errors.unexpectedError(err);
    }
  },

  /**
   * @param opts.onlyIfNotTrashed compare-and-set, see UserDatabase.updateEvent.
   * @returns true when the event was updated, false when no row matched (a
   *   compare-and-set miss, or the event is gone), as the `@pryv/datastore`
   *   contract and the PostgreSQL engine answer.
   */
  async update (this: Store, userId: string, eventData: EventLike, transaction: unknown, opts?: UpdateOpts): Promise<boolean> {
    const db = await this.storage.forUser(userId);
    const casWithHistory = opts?.onlyIfNotTrashed && keepsHistory(this.settings?.versioning) && !opts?.skipVersioning;
    if (!opts?.skipVersioning && !casWithHistory) await this._generateVersionIfNeeded(db, eventData.id, null, transaction);
    try {
      if (casWithHistory) {
        // Compare-and-set with history: a version row only for an update that
        // applies, so the check, the version and the update run in one
        // immediate transaction.
        const written = await db.updateEventAtomic(eventData.id, (stored) => {
          if (stored.trashed) return null;
          const versionItem = structuredClone(stored);
          versionItem.headId = eventData.id;
          versionItem.id = cuid();
          return { next: eventData, versionItem };
        });
        return written != null && written !== false;
      }
      // await so a rejected update (e.g. a duplicate-id violation) is caught
      // below rather than escaping this try/catch.
      return (await db.updateEvent(eventData.id, eventData, opts?.onlyIfNotTrashed)) != null;
    } catch (err: unknown) {
      const e = err as { code?: string, message?: string };
      if (e.code === 'SQLITE_CONSTRAINT_UNIQUE' && e.message?.includes('events.eventid') === true) {
        throw errors.itemAlreadyExists('event', { id: eventData.id }, err);
      }
      throw unstorableStreamIdError(err) ?? errors.unexpectedError(err);
    }
  },

  /**
   * Read-merge-write in one immediate transaction: `merge` receives the event
   * as stored now and returns the full event to write, or null to write
   * nothing. See UserDatabase.updateEventAtomic.
   * @returns the written event, null when `merge` returned null, false when
   *   the event does not exist
   */
  async updateWithMerge (this: Store, userId: string, eventId: string, merge: (stored: EventLike) => EventLike | null, _transaction: unknown, opts?: UpdateOpts): Promise<EventLike | null | false> {
    const db = await this.storage.forUser(userId);
    const keepVersion = keepsHistory(this.settings?.versioning) && !opts?.skipVersioning;
    try {
      return await db.updateEventAtomic(eventId, (stored) => {
        const next = merge(structuredClone(stored));
        if (next == null) return null;
        let versionItem: EventLike | undefined;
        if (keepVersion) {
          versionItem = structuredClone(stored);
          versionItem.headId = eventId;
          versionItem.id = cuid();
        }
        return { next: { ...next, id: eventId }, versionItem };
      });
    } catch (err: unknown) {
      throw unstorableStreamIdError(err) ?? errors.unexpectedError(err);
    }
  },

  async delete (this: Store, userId: string, originalEvent: EventLike, transaction: unknown): Promise<unknown> {
    const db = await this.storage.forUser(userId);
    await this._generateVersionIfNeeded(db, originalEvent.id, originalEvent, transaction);
    const deletedEventContent: EventLike = structuredClone(originalEvent);
    const eventId = deletedEventContent.id;
    const deletion = deletionSettingsOf(this.settings?.versioning);

    // if attachments are to be deleted
    if (deletion.removeAttachments && deletedEventContent.attachments != null && deletedEventContent.attachments.length > 0) {
      await this.eventsFileStorage.removeAllForEvent(userId, eventId);
    }
    // eventually delete or update history
    if (deletion.mode === 'keep-nothing') await db.deleteEventHistory(eventId);
    if (deletion.mode === 'keep-authors') {
      await db.minimizeEventHistory(eventId, deletion.fields);
    }

    // prepare event content for DB
    deletedEventContent.deleted = timestamp.now();
    for (const field of deletion.fields) {
      delete deletedEventContent[field];
    }
    this.setIntegrityOnEvent(deletedEventContent);
    delete (deletedEventContent as Partial<EventLike>).id;
    return await db.updateEvent(eventId, deletedEventContent);
  },

  async _generateVersionIfNeeded (this: Store, db: UserDbLike, eventId: string, originalEvent: EventLike | null = null, _transaction: unknown = null): Promise<void> {
    if (!keepsHistory(this.settings?.versioning)) return;
    let versionItem: EventLike;
    if (originalEvent != null) {
      versionItem = structuredClone(originalEvent);
    } else {
      // An event gone meanwhile has nothing to keep (its update then answers
      // null), as on PostgreSQL.
      const current = await db.getOneEvent(eventId);
      if (current == null) return;
      versionItem = current;
    }
    versionItem.headId = eventId;
    versionItem.id = cuid();
    await db.createEvent(versionItem);
  },

  async _deleteUser (this: Store, userId: string): Promise<unknown> {
    const db = await this.storage.forUser(userId);
    await this.eventsFileStorage.removeAllForUser(userId);
    return await db.deleteEvents({ query: [] });
  },

  async _getStorageInfos (this: Store, userId: string): Promise<{ count: number }> {
    const db = await this.storage.forUser(userId);
    const count = await db.countEvents();
    return { count };
  },

  /** See the PostgreSQL engine's `_getUsage`: the same figures. */
  async _getUsage (this: Store, userId: string, bounds: UsageBounds): Promise<LocalUsage> {
    const db = await this.storage.forUser(userId);
    const usage: LocalUsage = {};
    if (bounds.maxEvents != null) usage.events = db.countHeldEvents(bounds.maxEvents + 1);
    if (bounds.attachmentBytes === true) usage.attachmentBytes = db.sumAttachmentBytes();
    return usage;
  },

  /** See the PostgreSQL engine's `_countLive`: the same count. */
  async _countLive (this: Store, userId: string, query: EventCountQuery, max: number): Promise<number> {
    const db = await this.storage.forUser(userId);
    return db.countLiveEvents(query, max);
  },

  /**
   * See the PostgreSQL engine's `_usersWithLapsed`. Each account has its own
   * file: one read per account, and none for an account without an events
   * file (it holds no event; no file is created for it, also when the
   * account is erased while it is read).
   */
  async _usersWithLapsed (this: Store, userIds: string[], type: string, now: number): Promise<string[]> {
    const out: string[] = [];
    for (const userId of userIds) {
      const db = await this.storage.forUserIfPresent(userId);
      if (db?.hasLapsedEvents(type, now) === true) out.push(userId);
    }
    return out;
  },

  /**
   * See the PostgreSQL engine's `_usersWithDeletionsBefore`: one read per
   * account, none for an account without an events file (none is created).
   */
  async _usersWithDeletionsBefore (this: Store, userIds: string[], before: number): Promise<string[]> {
    const out: string[] = [];
    for (const userId of userIds) {
      const db = await this.storage.forUserIfPresent(userId);
      if (db?.hasDeletionsBefore(before) === true) out.push(userId);
    }
    return out;
  },

  /**
   * See the PostgreSQL engine's `_removeDeletionsBefore`: the same removal.
   * An account without an events file holds nothing (none is created for it:
   * an account erased since it was listed, or while it is visited, stays
   * without one).
   */
  async _removeDeletionsBefore (this: Store, userId: string, before: number, limit: number): Promise<{ records: number; versions: number }> {
    const db = await this.storage.forUserIfPresent(userId);
    if (db == null) return { records: 0, versions: 0 };
    const due = db.getDeletionsBefore(before, limit);
    if (due.length === 0) return { records: 0, versions: 0 };
    for (const record of due) {
      // Read again right before: a row that turned live meanwhile (a restore
      // replacing the account's events) keeps its files.
      if (record.hasAttachments && db.isDeletionBefore(record.id, before)) await this.eventsFileStorage.removeAllForEvent(userId, record.id);
    }
    return await db.removeDeletions(due.map((record) => record.id), before);
  },

  /** See the PostgreSQL engine's `_getSizes`: the same figures, on the stored JSON text. */
  async _getSizes (this: Store, userId: string, caps: EventSizeCaps): Promise<EventSizes> {
    const db = await this.storage.forUser(userId);
    return db.eventSizes(caps);
  },

  async _getFilesStorageInfos (this: Store, userId: string): Promise<{ sizeKb: number }> {
    const sizeKb = await this.eventsFileStorage.getFileStorageInfos(userId);
    return { sizeKb };
  },

  /**
    * Local stores only - as long as SystemStreams are embedded
    */
  async removeAllNonAccountEventsForUser (this: Store, userId: string): Promise<unknown> {
    const db = await this.storage.forUser(userId);
    const allAccountStreamIds = this.accountStreamIds;
    const query = [{ type: 'streamsQuery', content: [[{ any: ['*'] }, { not: allAccountStreamIds }]] }];
    const res = await db.deleteEvents({ query, options: {} });
    await this.eventsFileStorage.removeAllForUser(userId);
    return res;
  }
};

const userEvents = ds.createUserEvents(Object.assign({}, USER_EVENTS_IMPL));

function createUserEventsSQLite () {
  return ds.createUserEvents(Object.assign({}, USER_EVENTS_IMPL));
}

export { userEvents, createUserEventsSQLite };
