/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Readable as ReadableType } from 'node:stream';
import type { NormalizedCondition } from '../../../../shared/contentQueryConditions.ts';
import { indexClauseOf, indexServes, valueIndexPredicate, prefixIndexKey, prefixKeyStart, serverLength } from '../contentIndexShape.ts';

import type { StoredEvent } from '../../../../interfaces/_shared/domain.ts';
import type { EventCountQuery, EventSizeCaps, EventSizes, LocalUsage, UsageBounds } from '../../../../interfaces/_shared/types.ts';
const require = createRequire(import.meta.url);

/**
 * Options for a single event update.
 * - onlyIfNotTrashed: compare-and-set; apply only while the event is still
 *   untrashed, so exactly one of N concurrent callers can flip it.
 * - skipVersioning: do not snapshot the pre-update row into history. For an
 *   update whose purpose is to REMOVE something from the row, a version row
 *   would preserve exactly what is being scrubbed.
 */
type UpdateOpts = { onlyIfNotTrashed?: boolean; skipVersioning?: boolean };

const { Readable } = require('stream');
const { createId: cuid } = require('@paralleldrive/cuid2');
const ds = require('@pryv/datastore');
const errors = ds.errors;
const { DatabasePG } = require('../DatabasePG.ts');
const { checkedColumn } = require('../columnNames.ts');
const { _internals } = require('../_internals.ts');
const timestamp = require('unix-timestamp');
const { deletionSettingsOf, keepsHistory } = require('../../../../shared/DeletionModesFields.ts');
const { localStoreEventQueries } = require('../../../../shared/localStoreEventQueries.ts');
/** Datastore-level event: the canonical stored shape plus the open tail the
 *  deletion-mode field scrubbing indexes dynamically. */
type EventLike = StoredEvent & { [k: string]: unknown };
type Settings = { versioning?: { deletionMode?: string; forceKeepHistory?: boolean } };
type SystemStreams = { accountStreamIds?: string[] };
type QueryResult = { rows: Array<Record<string, unknown>>; rowCount?: number };
type QueryFn = (sql: string, params: unknown[]) => Promise<QueryResult>;
type Transaction = { query: QueryFn } | null | undefined;
interface DbLike {
  query: QueryFn;
  /** Rows through a server-side cursor, a batch at a time (DatabasePG). */
  queryIterable (sql: string, params?: unknown[], batchSize?: number): AsyncGenerator<Record<string, unknown>>;
  withTransaction<T> (fn: (client: { query: QueryFn }) => Promise<T>): Promise<T>;
}

/** Rows read per cursor round trip by the streamed reads. */
const STREAM_BATCH_SIZE = 1000;

/**
 * A stream list checked once per event, followed by the array parameter and `)`:
 * `es.stream_id = ANY($n)` puts the list into the index search of
 * `event_streams` (user_id, event_id, stream_id), which prepares the whole list
 * again for every event looked up (seconds per page for a list of a thousand
 * streams). As an expression the list is a filter on the event's few links,
 * hashed by PostgreSQL: microseconds per event, whatever its length.
 */
const STREAM_LIST_FILTER = "(es.stream_id || '') = ANY(";
interface EventsFileStorageLike {
  removeAllForEvent: (userId: string, eventId: string) => Promise<void>;
  removeAllForUser: (userId: string) => Promise<void>;
  getFileStorageInfos: (userId: string) => Promise<number>;
}
/**
 * The tables an events store reads and writes: the local store's, or those of
 * another store keeping its events in tables of the same shape (the managed
 * store). `streams` is read for the materialized paths of `eventStreams`.
 */
type EventTables = { events: string; eventStreams: string; streams: string };
const LOCAL_EVENT_TABLES: EventTables = Object.freeze({ events: 'events', eventStreams: 'event_streams', streams: 'streams' });

type Store = {
  t: EventTables;
  db: DbLike;
  eventsFileStorage: EventsFileStorageLike;
  settings: Settings;
  setIntegrityOnEvent: (event: EventLike) => void;
  accountStreamIds: string[];
  // own helper methods of the store literal, so `this.<helper>()` typechecks
  _generateVersionIfNeeded (userId: string, eventId: string, originalEvent: EventLike | null, queryFn: QueryFn): Promise<void>;
  _syncEventStreams (userId: string, eventId: string, streamIds: string[], queryFn: QueryFn): Promise<void>;
};

interface LocalQueryItem {
  type: string;
  content: unknown;
  [k: string]: unknown;
}
interface LocalOptions {
  sort?: Record<string, number>;
  skip?: number;
  limit?: number;
  [k: string]: unknown;
}
interface StreamFilterItem {
  any?: string[];
  not?: string[];
  [k: string]: unknown;
}

const COL_MAP: Record<string, string> = {
  headId: 'head_id',
  streamIds: 'stream_ids',
  endTime: 'end_time',
  clientData: 'client_data',
  createdBy: 'created_by',
  modifiedBy: 'modified_by'
};

const JSONB_COLS = new Set([
  'stream_ids', 'tags', 'content', 'client_data', 'attachments'
]);

function toCol (prop: string): string {
  return COL_MAP[prop] || prop;
}

function toPGValue (col: string, val: unknown): unknown {
  if (val === undefined) return null;
  if (JSONB_COLS.has(col) && val != null) {
    return JSON.stringify(val);
  }
  return val;
}

/** `SET` clauses for every property of `eventData` but `id`; `$1` / `$2` are the user and event ids. */
function buildSetClauses (userId: string, eventData: EventLike): { setClauses: string[], params: unknown[] } {
  const setClauses: string[] = [];
  const params: unknown[] = [userId, eventData.id];
  let idx = 3;
  for (const [prop, val] of Object.entries(eventData)) {
    if (prop === 'id') continue;
    const col = toCol(prop);
    setClauses.push(`${col} = $${idx}`);
    params.push(toPGValue(col, val));
    idx++;
  }
  return { setClauses, params };
}

function rowToEvent (row: Record<string, unknown> | null | undefined): EventLike | null {
  if (!row) return null;
  const event: Record<string, unknown> = {};
  for (const [col, val] of Object.entries(row)) {
    if (col === 'user_id') continue;
    // Reverse map snake_case → camelCase
    let prop = col;
    for (const [k, v] of Object.entries(COL_MAP)) {
      if (v === col) { prop = k; break; }
    }
    // Preserve end_time null for non-deleted events (running periods need endTime: null → duration: null).
    // For deleted events, null end_time should be stripped like other null fields.
    if (col === 'end_time' && row.deleted == null) {
      if (val !== undefined) event[prop] = val;
      continue;
    }
    if (val !== null && val !== undefined) {
      event[prop] = val;
    }
  }
  // Remove trashed=false: an untrashed event carries no `trashed`
  if (event.trashed === false) delete event.trashed;
  // Remove deleted if null: only a deletion record carries `deleted`
  if (event.deleted == null) delete event.deleted;
  // Remove headId if null
  if (event.headId == null) delete event.headId;
  return event as EventLike;
}

/**
 * PostgreSQL data store: events implementation.
 * Implements the @pryv/datastore UserEvents interface.
 * The methods name their tables through `this.t` (see `createUserEventsPG`).
 */
const USER_EVENTS_IMPL = {
  t: LOCAL_EVENT_TABLES,
  db: null,
  eventsFileStorage: null,
  setIntegrityOnEvent: null,

  // `settings.versioning` is read at each update and deletion (the mall hands
  // an object that reads the configuration at each access).
  init (this: Store, db: DbLike, eventsFileStorage: EventsFileStorageLike, settings: Settings, setIntegrityOnEventFn: (event: EventLike) => void, systemStreams: SystemStreams): void {
    this.db = db;
    this.eventsFileStorage = eventsFileStorage;
    this.settings = settings;
    this.setIntegrityOnEvent = setIntegrityOnEventFn;
    this.accountStreamIds = systemStreams?.accountStreamIds || [];
  },

  async getOne (this: Store, userId: string, eventId: string): Promise<EventLike | null> {
    // Return the event regardless of deletion status (a deletion record too).
    // Only exclude versioned copies (head_id IS NULL = current head).
    const res = await this.db.query(
      `SELECT * FROM ${this.t.events} WHERE user_id = $1 AND id = $2 AND head_id IS NULL`,
      [userId, eventId]
    );
    return res.rows.length > 0 ? rowToEvent(res.rows[0]) : null;
  },

  async get (this: Store, userId: string, query: unknown, options: unknown): Promise<EventLike[]> {
    const localQuery = localStoreEventQueries.localStorePrepareQuery(query);
    const localOptions = localStoreEventQueries.localStorePrepareOptions(options);
    const perEvent = await streamFiltersCheckedPerEvent(this.t, this.db, userId, localQuery, localOptions);
    const { sql, params } = buildEventQuery(this.t, userId, localQuery, localOptions, perEvent);
    const res = await this.db.query(sql, params);
    return res.rows.map(rowToEvent).filter((e): e is EventLike => e !== null);
  },

  // The streamed reads go through a server-side cursor: rows arrive a batch
  // at a time as the consumer reads, so a large result is never held whole
  // in the worker. The readable owns the cursor's pooled client until it ends
  // or is destroyed (an aborted response reaches it through `pipeThrough`).
  async getStreamed (this: Store, userId: string, query: unknown, options: unknown): Promise<ReadableType> {
    const localQuery = localStoreEventQueries.localStorePrepareQuery(query);
    const localOptions = localStoreEventQueries.localStorePrepareOptions(options);
    const perEvent = await streamFiltersCheckedPerEvent(this.t, this.db, userId, localQuery, localOptions);
    const { sql, params } = buildEventQuery(this.t, userId, localQuery, localOptions, perEvent);
    return readableStreamFromCursor(this.db, sql, params);
  },

  async getDeletionsStreamed (this: Store, userId: string, query: { deletedSince: number }, options: { sortAscending?: boolean; limit?: number; skip?: number } | null): Promise<ReadableType> {
    // Head events only: history versions are never deletion records.
    const conditions: string[] = ['user_id = $1', 'head_id IS NULL', 'deleted > $2'];
    const params: unknown[] = [userId, query.deletedSince];
    let idx = 3;
    let sql = `SELECT * FROM ${this.t.events} WHERE ${conditions.join(' AND ')}`;
    // A page ends the order with the id, so that records sharing a deletion
    // time (a stream deleted with its events) come back in one order whatever
    // the plan, and pages read with skip neither repeat nor miss one. The
    // index on (user_id, deleted) still serves the read; an incremental sort
    // orders each tie group within the rows read (measured on 200 000 records:
    // +0.07 ms for the first page of 20, 5.6 to 16.6 ms at skip 10 000). A
    // read without limit or skip is one whole result, any tie order will do,
    // and keeps the plain index order (the sort would cost 2.8 times the read).
    const direction = options?.sortAscending ? 'ASC' : 'DESC';
    const paged = options?.limit != null || options?.skip != null;
    sql += ` ORDER BY deleted ${direction}${paged ? `, id ${direction}` : ''}`;
    if (options?.limit != null) { sql += ` LIMIT $${idx}`; params.push(options.limit); idx++; }
    if (options?.skip != null) { sql += ` OFFSET $${idx}`; params.push(options.skip); }
    return readableStreamFromCursor(this.db, sql, params);
  },

  async getHistory (this: Store, userId: string, eventId: string): Promise<EventLike[]> {
    const res = await this.db.query(
      `SELECT * FROM ${this.t.events} WHERE user_id = $1 AND head_id = $2 ORDER BY modified ASC`,
      [userId, eventId]
    );
    return res.rows.map((row: Record<string, unknown>) => {
      const item = rowToEvent(row)!;
      item.id = item.headId!;
      delete item.headId;
      return item;
    });
  },

  /**
   * One page of the user's event rows in any state (trashed and deleted
   * included, version rows excluded), in id order, after `afterId` (keyset):
   * lets a maintenance tool visit every row with bounded memory. Rewriting a
   * returned row does not move it, since its id does not change.
   */
  async _getAllStatesPage (this: Store, userId: string, afterId: string | null, limit: number): Promise<EventLike[]> {
    const res = await this.db.query(
      `SELECT * FROM ${this.t.events} WHERE user_id = $1 AND head_id IS NULL AND id > $2 ORDER BY id ASC LIMIT $3`,
      [userId, afterId ?? '', limit]
    );
    return res.rows.map(rowToEvent).filter((e): e is EventLike => e !== null);
  },

  /**
   * One page (keyset on the id, like `_getAllStatesPage`) of the user's event
   * rows missing any of `created` / `createdBy` / `modified` / `modifiedBy`.
   * Deleted rows are excluded: the deletion modes clear these columns on
   * purpose. Version rows are excluded, they are counted only
   * (see `_countUnstampedVersionRows`). Trashed rows are included.
   */
  async _getUnstampedPage (this: Store, userId: string, afterId: string | null, limit: number): Promise<EventLike[]> {
    const res = await this.db.query(
      `SELECT * FROM ${this.t.events} WHERE user_id = $1 AND head_id IS NULL AND deleted IS NULL` +
      ' AND (created IS NULL OR created_by IS NULL OR modified IS NULL OR modified_by IS NULL)' +
      ' AND id > $2 ORDER BY id ASC LIMIT $3',
      [userId, afterId ?? '', limit]
    );
    return res.rows.map(rowToEvent).filter((e): e is EventLike => e !== null);
  },

  /** Number of the user's version rows (history) missing any of the four tracking columns. */
  async _countUnstampedVersionRows (this: Store, userId: string): Promise<number> {
    const res = await this.db.query(
      `SELECT COUNT(*)::int AS n FROM ${this.t.events} WHERE user_id = $1 AND head_id IS NOT NULL` +
      ' AND (created IS NULL OR created_by IS NULL OR modified IS NULL OR modified_by IS NULL)',
      [userId]
    );
    return Number(res.rows[0]?.n ?? 0);
  },

  /**
   * One page (keyset on the row id) of the user's event rows of `types`:
   * heads in any state (trashed and deleted included) and version rows, each
   * with its own id and, for a version row, its `headId`.
   */
  async _getRowsOfTypesPage (this: Store, userId: string, types: string[], afterId: string | null, limit: number): Promise<EventLike[]> {
    const res = await this.db.query(
      `SELECT * FROM ${this.t.events} WHERE user_id = $1 AND type = ANY($2::text[]) AND id > $3 ORDER BY id ASC LIMIT $4`,
      [userId, types, afterId ?? '', limit]
    );
    return res.rows.map(rowToEvent).filter((e): e is EventLike => e !== null);
  },

  /**
   * Replace the content and the integrity of one row, a head or a version row
   * (`rowId` is the row's own id): `rewrite` receives the row as stored now,
   * under a row lock, and returns the two values, or null to write nothing.
   * No version row is added and no other column changes. For maintenance
   * tools removing something from stored rows; `rewrite` must be synchronous.
   * @returns whether the row was written
   */
  async _rewriteRowContent (this: Store, userId: string, rowId: string, rewrite: (row: EventLike) => { content: unknown, integrity?: string | null } | null): Promise<boolean> {
    return await this.db.withTransaction(async (client) => {
      const res = await client.query(`SELECT * FROM ${this.t.events} WHERE user_id = $1 AND id = $2 FOR UPDATE`, [userId, rowId]);
      const row = rowToEvent(res.rows[0]);
      if (row == null) return false;
      const next = rewrite(row);
      if (next == null) return false;
      const upd = await client.query(`UPDATE ${this.t.events} SET content = $3, integrity = $4 WHERE user_id = $1 AND id = $2`,
        [userId, rowId, toPGValue('content', next.content), next.integrity ?? null]);
      return upd.rowCount === 1;
    });
  },

  async create (this: Store, userId: string, event: EventLike, transaction: Transaction): Promise<EventLike> {
    try {
      const queryFn: QueryFn = transaction ? transaction.query.bind(transaction) : this.db.query.bind(this.db);
      const cols: string[] = ['user_id'];
      const vals: unknown[] = [userId];
      const placeholders: string[] = ['$1'];
      let idx = 2;

      for (const [prop, val] of Object.entries(event)) {
        const colName = checkedColumn(prop === 'id' ? 'id' : toCol(prop), prop, 'events insert');
        cols.push(colName);
        vals.push(toPGValue(colName, val));
        placeholders.push(`$${idx}`);
        idx++;
      }

      const sql = `INSERT INTO ${this.t.events} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`;
      await queryFn(sql, vals);

      // Populate event_streams junction table
      if (event.streamIds && event.streamIds.length > 0) {
        await this._syncEventStreams(userId, event.id, event.streamIds, queryFn);
      }

      return event;
    } catch (err: unknown) {
      DatabasePG.handleDuplicateError(err);
      const e = err as { isDuplicateIndex?: unknown; isDuplicate?: boolean };
      if (e.isDuplicateIndex != null && e.isDuplicate) {
        throw errors.itemAlreadyExists('event', { id: event.id }, err);
      }
      throw errors.unexpectedError(err);
    }
  },

  /**
   * Replace the event's columns with `eventData` (every property but `id`).
   * @param opts see `UpdateOpts`; with `onlyIfNotTrashed` the losers of a
   *   race get false instead of overwriting each other.
   * @returns true when the event was updated; false when no row matched (a
   *   lost compare-and-set, or the event is gone) or there was nothing to set
   */
  async update (this: Store, userId: string, eventData: EventLike, transaction: Transaction, opts?: UpdateOpts): Promise<boolean> {
    const onlyIfNotTrashed = opts?.onlyIfNotTrashed;
    const queryFn: QueryFn = transaction ? transaction.query.bind(transaction) : this.db.query.bind(this.db);
    const apply = async (q: QueryFn, casClause: string): Promise<boolean> => {
      try {
        const { setClauses, params } = buildSetClauses(userId, eventData);
        if (setClauses.length === 0) return false;

        const sql = `UPDATE ${this.t.events} SET ${setClauses.join(', ')} WHERE user_id = $1 AND id = $2${casClause}`;
        const res = await q(sql, params);
        // No event updated (a CAS miss, or the event or its account is gone):
        // nothing to link in event_streams.
        if (res.rowCount !== 1) return false;

        // Sync event_streams if streamIds changed
        if (eventData.streamIds) {
          await this._syncEventStreams(userId, eventData.id, eventData.streamIds, q);
        }

        return true;
      } catch (err: unknown) {
        throw errors.unexpectedError(err);
      }
    };

    if (onlyIfNotTrashed && keepsHistory(this.settings?.versioning) && !opts?.skipVersioning) {
      // Compare-and-set with history: a version row only for an update that
      // applies, so the check, the version and the update run under the row
      // lock, in one transaction (the caller's, or one of its own).
      const run = async (q: QueryFn): Promise<boolean> => {
        if (Object.keys(eventData).every((k) => k === 'id')) return false; // nothing to set
        const res = await q(
          `SELECT * FROM ${this.t.events} WHERE user_id = $1 AND id = $2 AND (trashed IS NULL OR trashed = FALSE) FOR UPDATE`,
          [userId, eventData.id]
        );
        if (res.rows.length === 0) return false;
        await this._generateVersionIfNeeded(userId, eventData.id, rowToEvent(res.rows[0]), q);
        return await apply(q, '');
      };
      if (transaction) return await run(queryFn);
      return await this.db.withTransaction((client) => run(client.query.bind(client)));
    }

    if (!opts?.skipVersioning) await this._generateVersionIfNeeded(userId, eventData.id, null, queryFn);
    return await apply(queryFn, onlyIfNotTrashed ? ' AND (trashed IS NULL OR trashed = FALSE)' : '');
  },

  /**
   * Read-merge-write under a row lock: `merge` receives the event as stored
   * now and returns the full event to write, or null to write nothing. A
   * concurrent writer of the same event waits for this transaction, so
   * nothing written between a caller's earlier read and this write is lost.
   * @returns the written event, null when `merge` returned null, false when
   *   the event does not exist
   */
  async updateWithMerge (this: Store, userId: string, eventId: string, merge: (stored: EventLike) => EventLike | null, transaction: Transaction, opts?: UpdateOpts): Promise<EventLike | null | false> {
    const run = async (queryFn: QueryFn): Promise<EventLike | null | false> => {
      const res = await queryFn(
        `SELECT * FROM ${this.t.events} WHERE user_id = $1 AND id = $2 AND head_id IS NULL FOR UPDATE`,
        [userId, eventId]
      );
      if (res.rows.length === 0) return false;
      const stored = rowToEvent(res.rows[0])!;
      const next = merge(structuredClone(stored));
      if (next == null) return null;
      if (!opts?.skipVersioning) await this._generateVersionIfNeeded(userId, eventId, stored, queryFn);
      const { setClauses, params } = buildSetClauses(userId, { ...next, id: eventId });
      if (setClauses.length > 0) {
        await queryFn(`UPDATE ${this.t.events} SET ${setClauses.join(', ')} WHERE user_id = $1 AND id = $2`, params);
      }
      if (next.streamIds) await this._syncEventStreams(userId, eventId, next.streamIds, queryFn);
      return { ...next, id: eventId };
    };
    try {
      if (transaction) return await run(transaction.query.bind(transaction));
      return await this.db.withTransaction((client) => run(client.query.bind(client)));
    } catch (err: unknown) {
      throw errors.unexpectedError(err);
    }
  },

  async delete (this: Store, userId: string, originalEvent: EventLike): Promise<void> {
    await this._generateVersionIfNeeded(userId, originalEvent.id, originalEvent, this.db.query.bind(this.db));
    const deletedEventContent: EventLike = structuredClone(originalEvent);
    const eventId = deletedEventContent.id;
    const deletion = deletionSettingsOf(this.settings?.versioning);

    // Remove attachments if configured
    if (deletion.removeAttachments &&
        deletedEventContent.attachments != null &&
        deletedEventContent.attachments.length > 0) {
      await this.eventsFileStorage.removeAllForEvent(userId, eventId);
    }

    // Handle history based on deletion mode
    if (deletion.mode === 'keep-nothing') {
      await this.db.query(
        `DELETE FROM ${this.t.events} WHERE user_id = $1 AND head_id = $2`,
        [userId, eventId]
      );
    }
    if (deletion.mode === 'keep-authors') {
      const unsetCols = deletion.fields
        .map((f: string) => `${toCol(f)} = NULL`)
        .join(', ');
      if (unsetCols) {
        await this.db.query(
          `UPDATE ${this.t.events} SET ${unsetCols} WHERE user_id = $1 AND head_id = $2`,
          [userId, eventId]
        );
      }
    }

    // Prepare deleted event content
    deletedEventContent.deleted = timestamp.now();
    const fieldsToUnset: Set<string> = new Set(deletion.fields);
    for (const field of fieldsToUnset) {
      delete deletedEventContent[field];
    }
    this.setIntegrityOnEvent(deletedEventContent);

    // Build replacement update: set remaining fields AND null out deleted fields.
    const setClauses: string[] = [];
    const params: unknown[] = [userId, eventId];
    let idx = 3;
    const columnsAlreadySet = new Set<string>();

    for (const [prop, val] of Object.entries(deletedEventContent)) {
      if (prop === 'id') continue;
      const col = toCol(prop);
      columnsAlreadySet.add(col);
      setClauses.push(`${col} = $${idx}`);
      params.push(toPGValue(col, val));
      idx++;
    }
    // Explicitly NULL out fields that were deleted (skip any already set above,
    // e.g. integrity which setIntegrityOnEvent may have re-added).
    for (const field of fieldsToUnset) {
      const col = toCol(field);
      if (!columnsAlreadySet.has(col)) {
        setClauses.push(`${col} = NULL`);
      }
    }

    await this.db.query(
      `UPDATE ${this.t.events} SET ${setClauses.join(', ')} WHERE user_id = $1 AND id = $2`,
      params
    );

    // Clean up event_streams junction
    await this.db.query(
      `DELETE FROM ${this.t.eventStreams} WHERE user_id = $1 AND event_id = $2`,
      [userId, eventId]
    );
  },

  async _generateVersionIfNeeded (this: Store, userId: string, eventId: string, originalEvent: EventLike | null, queryFn: QueryFn): Promise<void> {
    if (!keepsHistory(this.settings?.versioning)) return;
    let versionItem: EventLike;
    if (originalEvent != null) {
      versionItem = structuredClone(originalEvent);
    } else {
      const res = await queryFn(
        `SELECT * FROM ${this.t.events} WHERE user_id = $1 AND id = $2`,
        [userId, eventId]
      );
      if (res.rows.length === 0) return;
      versionItem = rowToEvent(res.rows[0])!;
    }
    versionItem.headId = eventId;
    const versionId = cuid();
    delete (versionItem as Partial<EventLike>).id;

    const cols: string[] = ['user_id', 'id'];
    const vals: unknown[] = [userId, versionId];
    const placeholders: string[] = ['$1', '$2'];
    let idx = 3;

    for (const [prop, val] of Object.entries(versionItem)) {
      const col = checkedColumn(toCol(prop), prop, 'events version insert');
      cols.push(col);
      vals.push(toPGValue(col, val));
      placeholders.push(`$${idx}`);
      idx++;
    }

    await queryFn(
      `INSERT INTO ${this.t.events} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
      vals
    );
  },

  /**
   * Sync the event_streams junction table for an event.
   * Replaces all entries for the given event.
   */
  async _syncEventStreams (this: Store, userId: string, eventId: string, streamIds: string[], queryFn: QueryFn): Promise<void> {
    // Delete existing entries
    await queryFn(
      `DELETE FROM ${this.t.eventStreams} WHERE user_id = $1 AND event_id = $2`,
      [userId, eventId]
    );
    // Insert new entries
    if (!streamIds || streamIds.length === 0) return;
    for (const streamId of streamIds) {
      // Only while the event row exists, and holding it: an account erasure
      // deletes `events` before `event_streams` (`_deleteUser`), so its event
      // delete waits for this insert, and its junction delete then sees the
      // row; a link written after the event is gone stores nothing. (Same
      // lock argument as the users-index guard of the events table.)
      await queryFn(
        `INSERT INTO ${this.t.eventStreams} (user_id, event_id, stream_id) ` +
        'SELECT $1::text, $2::text, $3::text ' +
        `WHERE EXISTS (SELECT 1 FROM ${this.t.events} WHERE user_id = $1::text AND id = $2::text FOR KEY SHARE) ` +
        'ON CONFLICT DO NOTHING',
        [userId, eventId, streamId]
      );
    }
  },

  async _deleteUser (this: Store, userId: string): Promise<void> {
    // Events first: a junction insert in flight holds its event row (see
    // _syncEventStreams), so this waits for it and the junction delete below
    // removes what it wrote.
    await this.db.query(`DELETE FROM ${this.t.events} WHERE user_id = $1`, [userId]);
    await this.db.query(`DELETE FROM ${this.t.eventStreams} WHERE user_id = $1`, [userId]);
    await this.eventsFileStorage.removeAllForUser(userId);
  },

  async _getStorageInfos (this: Store, userId: string): Promise<{ count: number }> {
    const res = await this.db.query(
      `SELECT COUNT(*)::int AS cnt FROM ${this.t.events} WHERE user_id = $1`,
      [userId]
    );
    return { count: res.rows[0].cnt as number };
  },

  /**
   * What the account holds against its quotas: live events (history versions
   * and deletion records excluded, trashed ones included), counted up to
   * `maxEvents` + 1, and the total size of the files attached to them. Only
   * the figures asked for are read. The count stops at its bound in matches,
   * not in rows read: deletion records and versions are read past.
   */
  async _getUsage (this: Store, userId: string, bounds: UsageBounds): Promise<LocalUsage> {
    const usage: LocalUsage = {};
    if (bounds.maxEvents != null) {
      const res = await this.db.query(
        `SELECT COUNT(*)::int AS cnt FROM (SELECT 1 FROM ${this.t.events} WHERE user_id = $1 AND head_id IS NULL AND deleted IS NULL LIMIT $2) held`,
        [userId, bounds.maxEvents + 1]
      );
      usage.events = res.rows[0].cnt as number;
    }
    if (bounds.attachmentBytes === true) {
      const res = await this.db.query(
        `SELECT COALESCE(SUM(CASE WHEN jsonb_typeof(a.file->'size') = 'number' THEN (a.file->>'size')::numeric ELSE 0 END), 0)::float8 AS bytes
         FROM ${this.t.events} e
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.attachments) = 'array' THEN e.attachments ELSE '[]'::jsonb END) AS a(file)
         WHERE e.user_id = $1 AND e.head_id IS NULL AND e.deleted IS NULL AND e.attachments IS NOT NULL`,
        [userId]
      );
      usage.attachmentBytes = res.rows[0].bytes as number;
    }
    return usage;
  },

  /** Live events matching `query`, counted up to `max` + 1. */
  async _countLive (this: Store, userId: string, query: EventCountQuery, max: number): Promise<number> {
    const conditions = ['user_id = $1', 'type = $2', 'head_id IS NULL', 'deleted IS NULL'];
    const params: unknown[] = [userId, query.type];
    const param = (value: unknown) => '$' + params.push(value);
    if (query.createdBy != null) {
      const by = param(query.createdBy) + '::text';
      conditions.push(`(created_by = ${by} OR starts_with(created_by, ${by} || ' '))`);
    }
    if (query.content != null) conditions.push(`content->>${param(query.content.key)}::text = ${param(query.content.value)}::text`);
    if (query.streamPrefix != null) {
      conditions.push(`EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(stream_ids) = 'array' THEN stream_ids ELSE '[]'::jsonb END) AS s(id) WHERE starts_with(s.id, ${param(query.streamPrefix)}::text))`);
    }
    const res = await this.db.query(
      `SELECT COUNT(*)::int AS cnt FROM (SELECT 1 FROM ${this.t.events} WHERE ${conditions.join(' AND ')} LIMIT ${param(max + 1)}) live`, params);
    return res.rows[0].cnt as number;
  },

  /**
   * Of `userIds`, those holding a live event (untrashed, head version) of
   * `type` without a positive duration or ended by `now` (at most 1,000
   * accounts per statement, served by the per-account type index).
   */
  async _usersWithLapsed (this: Store, userIds: string[], type: string, now: number): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < userIds.length; i += 1000) {
      const res = await this.db.query(
        `SELECT DISTINCT user_id FROM ${this.t.events} WHERE user_id = ANY($1::text[]) AND type = $2 AND head_id IS NULL AND deleted IS NULL ` +
        'AND trashed IS NOT TRUE AND (end_time IS NULL OR end_time <= time OR end_time <= $3)',
        [userIds.slice(i, i + 1000), type, now]);
      for (const row of res.rows) out.push(row.user_id as string);
    }
    return out;
  },

  /**
   * Of `userIds`, those holding a deletion record deleted before `before`
   * (pryv seconds): at most 1,000 accounts per statement, each answered by
   * its first entry in the partial index on (user_id, deleted).
   */
  async _usersWithDeletionsBefore (this: Store, userIds: string[], before: number): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < userIds.length; i += 1000) {
      const res = await this.db.query(
        `SELECT u.id FROM unnest($1::text[]) AS u(id) WHERE EXISTS (SELECT 1 FROM ${this.t.events} e ` +
        'WHERE e.user_id = u.id AND e.head_id IS NULL AND e.deleted IS NOT NULL AND e.deleted < $2)',
        [userIds.slice(i, i + 1000), before]);
      for (const row of res.rows) out.push(row.id as string);
    }
    return out;
  },

  /**
   * Removes the account's oldest deletion records deleted before `before`
   * (pryv seconds), at most `limit`, with their version rows and the files a
   * record still has attached (`keep-everything` keeps them), in one
   * transaction. The records are locked first (`FOR UPDATE`): a writer of the
   * same rows (a restore replacing the account's events) waits, so no file of
   * a row that turned live again is removed. The files go before the rows: a
   * record whose files could not be removed is left (the call throws, the
   * transaction rolls back), never a file without its record's row gone.
   * @returns the deletion records and version rows removed
   */
  async _removeDeletionsBefore (this: Store, userId: string, before: number, limit: number): Promise<{ records: number; versions: number }> {
    return await this.db.withTransaction(async (client) => {
      const res = await client.query(
        `SELECT id, attachments FROM ${this.t.events} WHERE user_id = $1 AND head_id IS NULL AND deleted IS NOT NULL AND deleted < $2 ` +
        'ORDER BY deleted ASC, id ASC LIMIT $3 FOR UPDATE',
        [userId, before, limit]);
      if (res.rows.length === 0) return { records: 0, versions: 0 };
      const ids: string[] = [];
      for (const row of res.rows) {
        if (Array.isArray(row.attachments) && row.attachments.length > 0) await this.eventsFileStorage.removeAllForEvent(userId, row.id as string);
        ids.push(row.id as string);
      }
      const records = await client.query(
        `DELETE FROM ${this.t.events} WHERE user_id = $1 AND id = ANY($2::text[]) AND head_id IS NULL AND deleted IS NOT NULL AND deleted < $3 RETURNING id`,
        [userId, ids, before]);
      const gone = records.rows.map((row) => row.id as string);
      if (gone.length === 0) return { records: 0, versions: 0 };
      const versions = await client.query(`DELETE FROM ${this.t.events} WHERE user_id = $1 AND head_id = ANY($2::text[])`, [userId, gone]);
      // A deletion removes the record's links already; none is left behind.
      await client.query(`DELETE FROM ${this.t.eventStreams} WHERE user_id = $1 AND event_id = ANY($2::text[])`, [userId, gone]);
      return { records: gone.length, versions: versions.rowCount ?? 0 };
    });
  },

  /** Field sizes of the live events, against `caps` (the `jsonb` text form, attachments counted). */
  async _getSizes (this: Store, userId: string, caps: EventSizeCaps): Promise<EventSizes> {
    const measures = {
      content: 'octet_length(content::text)',
      clientData: 'octet_length(client_data::text)',
      description: 'octet_length(description)',
      attachments: "jsonb_array_length(CASE WHEN jsonb_typeof(attachments) = 'array' THEN attachments ELSE '[]'::jsonb END)"
    };
    const names = Object.keys(measures) as Array<keyof EventSizeCaps>;
    const res = await this.db.query(
      'SELECT ' + names.map((name, i) => `COUNT(*) FILTER (WHERE ${name}_size > $${i + 2})::int AS ${name}_over, COALESCE(MAX(${name}_size), 0)::int AS ${name}_max`).join(', ') +
      ' FROM (SELECT ' + names.map((name) => `${measures[name]} AS ${name}_size`).join(', ') +
      ` FROM ${this.t.events} WHERE user_id = $1 AND head_id IS NULL AND deleted IS NULL) sizes`,
      [userId, ...names.map((name) => caps[name])]
    );
    const row = res.rows[0];
    // unquoted aliases come back in lower case
    return Object.fromEntries(names.map((name) => [name,
      { over: row[`${name}_over`.toLowerCase()] as number, max: row[`${name}_max`.toLowerCase()] as number }])) as EventSizes;
  },

  async _getFilesStorageInfos (this: Store, userId: string): Promise<{ sizeKb: number }> {
    const sizeKb = await this.eventsFileStorage.getFileStorageInfos(userId);
    return { sizeKb };
  },

  async removeAllNonAccountEventsForUser (this: Store, userId: string): Promise<void> {
    const allAccountStreamIds = this.accountStreamIds;
    // Events first, then the junction rows left without their event: a
    // junction insert in flight holds its event row (see _syncEventStreams),
    // so the event delete waits for it and the junction delete removes it.
    // An event created between the two statements keeps its row and its
    // links: only the links of events gone are removed, in both branches.
    if (allAccountStreamIds.length === 0) {
      await this.db.query(`DELETE FROM ${this.t.events} WHERE user_id = $1`, [userId]);
    } else {
      // Delete events that do NOT have any account stream in their streamIds,
      // found through the junction table.
      const placeholders = allAccountStreamIds.map((_, i) => `$${i + 2}`).join(', ');
      await this.db.query(
        `DELETE FROM ${this.t.events} WHERE user_id = $1
         AND id NOT IN (
           SELECT DISTINCT event_id FROM ${this.t.eventStreams}
           WHERE user_id = $1 AND stream_id IN (${placeholders})
         )`,
        [userId, ...allAccountStreamIds]
      );
    }
    await this.db.query(
      `DELETE FROM ${this.t.eventStreams} es WHERE es.user_id = $1
       AND NOT EXISTS (SELECT 1 FROM ${this.t.events} e WHERE e.user_id = $1 AND e.id = es.event_id)`,
      [userId]
    );
    await this.eventsFileStorage.removeAllForUser(userId);
  }
};

const userEvents = ds.createUserEvents(Object.assign({}, USER_EVENTS_IMPL));

/**
 * An events implementation of its own over other tables of the same shape as
 * the local store's (`events`, `event_streams`, `streams`): the same queries,
 * one code path. Initialised with `init()` like the local one.
 */
function createUserEventsPG (tables: EventTables) {
  return ds.createUserEvents(Object.assign({}, USER_EVENTS_IMPL, { t: Object.freeze(Object.assign({}, tables)) }));
}

// rowToEvent is also attached to userEvents; StorageLayer.iterateAllEvents
// (the engine's index.ts) and the managed store import the named export.
const userEventsWithRow = Object.assign(userEvents, { rowToEvent });

export { userEventsWithRow as userEvents, rowToEvent, convertJsonCondition, createUserEventsPG, LOCAL_EVENT_TABLES, STREAM_PLAN_CACHE_TTL_MS };
export type { EventTables };

// ---- Query building helpers ----

const NO_PER_EVENT: ReadonlySet<string[]> = new Set();

/**
 * A stream filter is the condition `EXISTS (... event_streams ...)`. Alone in
 * the query (no `OR` between stream queries), PostgreSQL turns it into a join
 * and picks the plan from its estimates. Two of them fail on large accounts:
 * - the rows of `event_streams` for (user, streams): the planner multiplies
 *   the frequency of the user by that of the streams, so for an account and
 *   streams outside the statistics' most-common values (any account on a core
 *   with many larger ones) it can expect 1 000 rows where there are 440 000;
 * - the share of the account's events in the streams: it is computed against
 *   the distinct event ids of the whole table, so it shrinks with the size of
 *   the core, not of the account.
 * A paged read (`limit`, `skip`) then reads and sorts every event of the
 * streams, or every event of the account, where walking the time index and
 * checking each event's link stops after `skip + limit` matches: measured 3.4 s
 * instead of 8 ms for the first 500 events of a 1 000 000-event account.
 *
 * So a paged read measures before it plans, for its first `any` lists:
 * 1. a count of the list's links, stopped at `max(2 * (skip + limit), 1000)`;
 *    below that, the join reads them all cheaply and is kept;
 * 2. a slice of the account's 1000 rows first in the read's order (on the time
 *    index, bounded by `toTime` only, so it reads at most 1000 rows), and among
 *    them the events matching every condition of the read. A slice that is not
 *    full means the walk reads fewer than 1000 rows: checked per event. No
 *    match in a full slice: the join is kept; so it is when the read has a
 *    `fromTime` (a bound on `end_time`, which cannot stop the walk) and the
 *    slice holds fewer matches than `skip + limit`. Otherwise the walk is
 *    expected to read `(skip + limit) * 1000 / matches` rows;
 * 3. the walk is chosen when it is expected to read fewer rows than the list
 *    has links (a second count, stopped at that number and never above ten
 *    times the first bound); otherwise the join is kept.
 * Neither shape changes the result, only the plan. The probes are advisory:
 * one that fails (a statement time limit, say) leaves the read as it was, and
 * is logged at warn level with its statement text only.
 *
 * Worst case of the walk: the slice measures the density of matches at the
 * head of the read's order only. A list whose matching events all sit there
 * and stop (a page past the last match of a recent burst) makes the walk read
 * every row of the account matching the other conditions, about what a plan
 * reading the whole account cost before; the join would have read the list's
 * links only.
 *
 * A read with a content or clientData condition on a declared path that a
 * valid index of the path serves for the read's types (see `indexServes`) is
 * found by that index first, the stream lists then checked for each event
 * found. Written as a join, the list enters the index search of each lookup,
 * and PostgreSQL prepares the whole list again for every event (0.3 to 2.5 ms
 * each for a list of 236 streams on PostgreSQL 18), or the plan reads every
 * link of the lists. So such a read, with or without a limit, whatever its
 * stream queries, first counts the events matching its other conditions,
 * stopped at `INDEXED_LOOKUP_MAX` and at `INDEXED_LOOKUP_COUNT_MS`: below that
 * number, every `any` list is checked per event (a few microseconds each) and
 * the slice is not measured; otherwise (a count cut by its time limit
 * included) the read is planned as any other.
 */
const INDEXED_LOOKUP_MAX = 1000;
const INDEXED_LOOKUP_COUNT_MS = 100;
const PER_EVENT_MIN_LINKS = 1000;
const PER_EVENT_SLICE = 1000;
// The lists the slice measures; a read on a declared path with few matches
// checks every list per event.
const PER_EVENT_MAX_LISTS = 2;
const PER_EVENT_MAX_COUNT_FACTOR = 10;
const probesLogger = _internals.lazyLogger('events-pg');

/**
 * The probe's decision is kept for a minute per (tables, account, order, page
 * bucket, `any` lists, other conditions), so a caller paging through the same
 * read, polling it, or looking events up by key, pays for one probe a minute
 * instead of one per read. The upper time bound of the key is rounded down to
 * the minute (the API sets `toTime` to now when only `fromTime` is given), content
 * and clientData conditions count by their shape, not their values, and
 * `skip + limit` is rounded up to a power of two (the probe then measures for
 * that page size; not for a read with a lower time bound, measured with its
 * exact page). A read on a declared path keeps the answer of its count under
 * the same key; the key also holds the number of stream queries (OR-ed when
 * more than one). The shape of a `prefix` holds its length rounded up to a
 * power of two (a short prefix matches far more events than a long one);
 * `eq` values share one decision per path, so a path holding few distinct
 * values may be planned for another value's count for a minute. A count cut by
 * its time limit (a cold cache, say) is kept as "not few" for the minute too:
 * that shape reads through the join until the next count. The decision is
 * advisory: a stale one only changes the speed of a read, never its result.
 */
const STREAM_PLAN_CACHE_TTL_MS = 60_000;
const STREAM_PLAN_CACHE_MAX = 1000;
const STREAM_PLAN_TIME_STEP = 60;
type PlanCacheEntry = { expires: number, decision: Promise<number[] | null> };
const planCaches = new WeakMap<DbLike, Map<string, PlanCacheEntry>>();
// Only the upper time bound (`toTime`, a condition on `time`) is rounded: the
// lower bounds (`fromTime` on `end_time`, `modifiedSince` on `modified`) cannot
// stop the walk, so a decision measured for one of them must not serve another.
const ROUNDED_TIME_BOUND = { type: 'lowerOrEqual', field: 'time' };

/**
 * Whether a query item is a content or clientData condition a valid index on a
 * declared path serves, for a read of `readTypes` (null: no type filter).
 */
function isIndexedLookup (item: LocalQueryItem, readTypes: readonly string[] | null): boolean {
  return item.type === 'jsonCondition' && indexServes(item.content as NormalizedCondition, readTypes);
}

async function streamFiltersCheckedPerEvent (t: EventTables, db: DbLike, userId: string, localQuery: LocalQueryItem[], localOptions: LocalOptions): Promise<ReadonlySet<string[]>> {
  const streamsItem = localQuery.find((item) => item.type === 'streamsQuery');
  const groups = ((streamsItem?.content ?? []) as Array<StreamFilterItem[] | null>).filter((g) => g != null);
  const anyLists = groups.flatMap((group) => group.map((item) => item.any)
    .filter((any): any is string[] => any != null && any.length > 0 && !any.includes('*')));
  if (anyLists.length === 0) return NO_PER_EVENT;
  const otherConditions = localQuery.filter((item) => item !== streamsItem);
  // The declared paths' indexes are on the local store's table only.
  const readTypes = (otherConditions.find((item) => item.type === 'typesList')?.content as string[] | undefined) ?? null;
  const indexed = t.events === LOCAL_EVENT_TABLES.events && otherConditions.some((item) => isIndexedLookup(item, readTypes));
  // Several stream queries are OR-ed, never turned into joins; a read without a limit keeps the join.
  const paged = localOptions.limit != null && groups.length === 1;
  if (!indexed && !paged) return NO_PER_EVENT;
  const lists = indexed ? anyLists : anyLists.slice(0, PER_EVENT_MAX_LISTS);
  const direction = localOptions.sort?.time === 1 ? 'ASC' : 'DESC';
  // With a lower time bound the probe compares the slice's matches with the
  // page itself (see measureStreamFilters): measured with the exact page size,
  // a rounded-up one would keep the join for a page the walk serves.
  const page = (localOptions.skip ?? 0) + (localOptions.limit ?? 0);
  const wanted = paged ? (hasFromTime(otherConditions) ? page : pageBucket(page)) : null;
  const probe = () => probeStreamFilters(t, db, userId, otherConditions, direction, wanted, lists, indexed);

  const cache = planCaches.get(db) ?? new Map<string, PlanCacheEntry>();
  planCaches.set(db, cache);
  let key: string;
  try {
    key = planCacheKey(t, userId, direction, wanted, lists, otherConditions, groups.length);
  } catch {
    // Advisory: a key that cannot be built leaves the read uncached.
    const decision = await probe();
    return decision == null || decision.length === 0 ? NO_PER_EVENT : new Set(decision.map((i) => lists[i]));
  }
  const now = Date.now();
  let entry = cache.get(key);
  if (entry != null) cache.delete(key); // re-inserted below: the Map's order is the LRU order
  if (entry == null || entry.expires <= now) {
    const created: PlanCacheEntry = {
      expires: now + STREAM_PLAN_CACHE_TTL_MS,
      decision: probe().catch(() => null).then((decision) => {
        if (decision == null && cache.get(key) === created) cache.delete(key); // a failed probe is not kept
        return decision;
      })
    };
    entry = created;
  }
  cache.set(key, entry);
  while (cache.size > STREAM_PLAN_CACHE_MAX) cache.delete(cache.keys().next().value!);
  const decision = await entry.decision;
  if (decision == null || decision.length === 0) return NO_PER_EVENT;
  return new Set(decision.map((i) => lists[i]));
}

/**
 * The indices in `lists` of the lists to check per event, or null when the probe failed (logged).
 * `wanted` is the page to measure the slice for, null for a read that keeps the join unless `indexed`
 * finds few events.
 */
async function probeStreamFilters (t: EventTables, db: DbLike, userId: string, otherConditions: LocalQueryItem[], direction: string,
  wanted: number | null, lists: string[][], indexed: boolean): Promise<number[] | null> {
  const probe = { sql: '' };
  try {
    // One short transaction with JIT off: the probe's per-row EXISTS is costed
    // above the JIT thresholds once the stream list is long, and the compilation
    // then costs 100+ ms for a few ms of work. The page read is not affected.
    const perEvent = await db.withTransaction(async (client) => {
      await client.query('SET LOCAL jit = off', []);
      const probeDb: DbLike = Object.assign(Object.create(db), {
        query: (sql: string, params: unknown[]) => {
          if (!/^(SAVEPOINT|ROLLBACK TO|SET LOCAL) /.test(sql)) probe.sql = sql; // the statement logged is the measure
          return client.query(sql, params);
        }
      });
      // Few matches: every list per event, those past PER_EVENT_MAX_LISTS too.
      if (indexed && await fewIndexedMatches(t, probeDb, userId, otherConditions)) return new Set(lists);
      if (wanted == null) return NO_PER_EVENT;
      return await measureStreamFilters(t, probeDb, userId, otherConditions, direction, wanted, lists.slice(0, PER_EVENT_MAX_LISTS));
    });
    return lists.flatMap((any, i) => perEvent.has(any) ? [i] : []);
  } catch (err) {
    // Advisory: the read goes on as it was. Logged with the statement text and
    // the error code only (the message and the parameters may hold values).
    probesLogger.warn(`stream filter probe failed (${(err as { code?: string })?.code ?? (err as Error)?.name ?? 'error'}), the read keeps the join: ${probe.sql}`);
    return null;
  }
}

/**
 * Whether fewer than `INDEXED_LOOKUP_MAX` events match the read's conditions
 * but its stream filter: those a read found through the declared path's index
 * checks one by one. Run in the probe's transaction, in a savepoint with a
 * statement time limit of its own (`INDEXED_LOOKUP_COUNT_MS`): a count cut by
 * it (the index not used, the key condition not the selective one) answers
 * "not few", and the transaction goes on as before the savepoint (the limit
 * with it). Any other error is the probe's.
 */
async function fewIndexedMatches (t: EventTables, db: DbLike, userId: string, otherConditions: LocalQueryItem[]): Promise<boolean> {
  const params: unknown[] = [userId];
  const conditions = ['e.user_id = $1', 'e.deleted IS NULL', 'e.head_id IS NULL', ...conditionsOf(t, otherConditions, params)];
  await db.query('SAVEPOINT indexed_lookup_count', []);
  await db.query(`SET LOCAL statement_timeout = ${INDEXED_LOOKUP_COUNT_MS}`, []);
  let n: number;
  try {
    const res = await db.query(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM ${t.events} e WHERE ${conditions.join(' AND ')} LIMIT ${INDEXED_LOOKUP_MAX}) m`, params);
    n = Number(res.rows[0]?.n ?? INDEXED_LOOKUP_MAX);
  } catch (err) {
    await db.query('ROLLBACK TO SAVEPOINT indexed_lookup_count', []);
    if ((err as { code?: string })?.code === '57014') return false;
    throw err;
  }
  await db.query('ROLLBACK TO SAVEPOINT indexed_lookup_count', []); // the time limit ends with the count
  return n < INDEXED_LOOKUP_MAX;
}

/** The smallest power of two at least `n` (and at least 1). */
function pageBucket (n: number): number {
  let bucket = 1;
  while (bucket < n) bucket *= 2;
  return bucket;
}

/**
 * The cache key of a probe's decision: the upper time bound rounded down to the minute,
 * a content or clientData condition by its shape only (field, path, operator,
 * for `in` the number of values rounded up to a power of two, and whether it
 * carries an index clause), so lookups by different keys of the same shape
 * share one decision. `groups` is the number of stream queries (OR-ed when
 * more than one).
 */
function planCacheKey (t: EventTables, userId: string, direction: string, wanted: number | null, lists: string[][], otherConditions: LocalQueryItem[], groups: number): string {
  const conditions = otherConditions.map((item) => {
    if (item.type === 'jsonCondition') {
      const condition = item.content as NormalizedCondition;
      // `exists` keeps its boolean: `IS NULL` and `IS NOT NULL` select opposite rows.
      const values = Array.isArray(condition.value)
        ? pageBucket(condition.value.length)
        : condition.op === 'exists' ? condition.value : null;
      const length = condition.op === 'prefix' ? pageBucket(serverLength(condition.value as string)) : null;
      return { type: item.type, field: condition.field, path: condition.path, op: condition.op, values, length, indexClause: indexClauseOf(condition) };
    }
    const content = item.content as { field?: string, value?: unknown } | null;
    if (content != null && typeof content.value === 'number' && item.type === ROUNDED_TIME_BOUND.type && content.field === ROUNDED_TIME_BOUND.field) {
      return { type: item.type, content: { field: content.field, value: Math.floor(content.value / STREAM_PLAN_TIME_STEP) } };
    }
    return item;
  });
  return createHash('sha256').update(JSON.stringify([t.events, t.eventStreams, userId, direction, wanted, lists, conditions, groups])).digest('base64');
}

/**
 * Whether the read has a lower time bound (`fromTime`): a condition on
 * `end_time`, which the time index cannot stop a walk at (past the window the
 * density is zero).
 */
function hasFromTime (conditions: LocalQueryItem[]): boolean {
  return conditions.some((item) => (item.type === 'greaterOrEqual' || item.type === 'greaterOrEqualOrNull') &&
    (item.content as { field?: string })?.field === 'endTime');
}

async function measureStreamFilters (t: EventTables, db: DbLike, userId: string, otherConditions: LocalQueryItem[], direction: string,
  wanted: number, anyLists: string[][]): Promise<ReadonlySet<string[]>> {
  const fromTime = hasFromTime(otherConditions);
  const fewLinks = Math.max(2 * wanted, PER_EVENT_MIN_LINKS);
  // The slice: the account's first rows in the read's order, on the time index
  // (user, time, id), with the read's upper time bound only.
  const sliceItems = otherConditions.filter((item) => item.type === 'lowerOrEqual' && (item.content as { field?: string })?.field === 'time');
  const params: unknown[] = [userId];
  const sliceConditions = ['e.user_id = $1', ...conditionsOf(t, sliceItems, params)];
  const matchConditions = ['e.deleted IS NULL', 'e.head_id IS NULL', ...conditionsOf(t, otherConditions, params)];
  // The slice reads only the columns the conditions on it use (the texts hold
  // column names and placeholders only), not `content` or `client_data` unless
  // a condition reads them.
  const columns = new Set(['user_id', 'id']);
  for (const match of matchConditions.join(' ').matchAll(/\be\.([a-z_][a-z0-9_]*)/g)) columns.add(match[1]);
  const slice = `SELECT ${[...columns].sort().map((c) => 'e.' + c).join(', ')} FROM ${t.events} e WHERE ${sliceConditions.join(' AND ')} ` +
    `ORDER BY e.time ${direction}, e.id ${direction} LIMIT ${PER_EVENT_SLICE}`;
  const listParam = `$${params.length + 1}`;

  const perEvent = new Set<string[]>();
  for (const any of anyLists) {
    const links = async (atMost: number): Promise<number> => Number((await db.query(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM ${t.eventStreams} WHERE user_id = $1 AND stream_id = ANY($2::text[]) LIMIT $3) l`,
      [userId, any, atMost])).rows[0]?.n ?? 0);
    if (await links(fewLinks) < fewLinks) continue;
    const res = await db.query(
      `SELECT count(*)::int AS sliced, count(*) FILTER (WHERE ${matchConditions.join(' AND ')} AND EXISTS (SELECT 1 FROM ${t.eventStreams} es ` +
      `WHERE es.user_id = e.user_id AND es.event_id = e.id AND ${STREAM_LIST_FILTER}${listParam}::text[])))::int AS hits FROM (${slice}) e`,
      [...params, any]);
    const sliced = Number(res.rows[0]?.sliced ?? 0);
    const hits = Number(res.rows[0]?.hits ?? 0);
    if (sliced < PER_EVENT_SLICE) { perEvent.add(any); continue; } // the walk reads fewer rows than the slice
    if (hits === 0) continue;
    // A `fromTime` window with fewer matches in the slice than the page: the
    // walk may never fill the page and read the whole account. Keep the join.
    if (fromTime && hits < wanted) continue;
    const walkReads = Math.ceil(wanted * PER_EVENT_SLICE / (hits + 0.5));
    if (walkReads <= fewLinks) { perEvent.add(any); continue; }
    if (walkReads > PER_EVENT_MAX_COUNT_FACTOR * fewLinks) continue;
    if (await links(walkReads) >= walkReads) perEvent.add(any);
  }
  return perEvent;
}

/** SQL conditions of query items, their values appended to `params` (numbered from its length). */
function conditionsOf (t: EventTables, items: LocalQueryItem[], params: unknown[]): string[] {
  const conditions: string[] = [];
  let idx = params.length + 1;
  for (const item of items) {
    const result = convertQueryItem(t, item, idx, params, NO_PER_EVENT);
    if (result) {
      conditions.push(result.condition);
      idx = result.nextIdx;
    }
  }
  return conditions;
}

/**
 * @param perEvent the `any` lists of the stream filter to check event by event
 *   (see `streamFiltersCheckedPerEvent`)
 */
function buildEventQuery (t: EventTables, userId: string, localQuery: LocalQueryItem[], localOptions: LocalOptions,
  perEvent: ReadonlySet<string[]> = NO_PER_EVENT): { sql: string, params: unknown[] } {
  const conditions: string[] = ['e.user_id = $1', 'e.deleted IS NULL', 'e.head_id IS NULL'];
  const params: unknown[] = [userId];
  let idx = 2;

  for (const item of localQuery) {
    const result = convertQueryItem(t, item, idx, params, perEvent);
    if (result) {
      conditions.push(result.condition);
      idx = result.nextIdx;
    }
  }

  let sql = `SELECT e.* FROM ${t.events} e WHERE ${conditions.join(' AND ')}`;

  // Sort
  if (localOptions.sort) {
    const sortEntries = Object.entries(localOptions.sort) as Array<[string, number]>;
    const sortParts = sortEntries.map(([k, v]) =>
      `e.${toCol(k)} ${v === 1 ? 'ASC' : 'DESC'}`
    );
    // Events sharing a time: `id` in the same direction makes their order
    // independent of the plan, so pages read with skip neither repeat nor miss
    // one. `idx_event_time_id` (user_id, time, id) serves this order as is.
    const last = sortEntries[sortEntries.length - 1];
    if (last != null && last[0] === 'time') sortParts.push(`e.id ${last[1] === 1 ? 'ASC' : 'DESC'}`);
    sql += ' ORDER BY ' + sortParts.join(', ');
  }

  // Limit / Skip
  if (localOptions.skip != null) {
    sql += ` OFFSET $${idx}`;
    params.push(localOptions.skip);
    idx++;
  }
  if (localOptions.limit != null) {
    sql += ` LIMIT $${idx}`;
    params.push(localOptions.limit);
    idx++;
  }

  return { sql, params };
}

function convertQueryItem (t: EventTables, item: LocalQueryItem, idx: number, params: unknown[], perEvent: ReadonlySet<string[]>): { condition: string, nextIdx: number } | null {
  const content = item.content as { field: string; value: unknown };
  switch (item.type) {
    case 'equal': {
      const col = 'e.' + toCol(content.field);
      if (content.value === null) {
        return { condition: `${col} IS NULL`, nextIdx: idx };
      }
      if (content.value === true) {
        return { condition: `${col} = TRUE`, nextIdx: idx };
      }
      if (content.value === false) {
        // trashed=false means trashed IS NULL or trashed = false
        return { condition: `(${col} IS NULL OR ${col} = FALSE)`, nextIdx: idx };
      }
      params.push(content.value);
      return { condition: `${col} = $${idx}`, nextIdx: idx + 1 };
    }
    case 'greater': {
      const col = 'e.' + toCol(content.field);
      params.push(content.value);
      return { condition: `${col} > $${idx}`, nextIdx: idx + 1 };
    }
    case 'greaterOrEqual': {
      const col = 'e.' + toCol(content.field);
      params.push(content.value);
      return { condition: `${col} >= $${idx}`, nextIdx: idx + 1 };
    }
    case 'lowerOrEqual': {
      const col = 'e.' + toCol(content.field);
      params.push(content.value);
      return { condition: `${col} <= $${idx}`, nextIdx: idx + 1 };
    }
    case 'greaterOrEqualOrNull': {
      const col = 'e.' + toCol(content.field);
      params.push(content.value);
      return {
        condition: `(${col} >= $${idx} OR ${col} IS NULL)`,
        nextIdx: idx + 1
      };
    }
    case 'typesList': {
      const typesContent = item.content as string[];
      if (typesContent.length === 0) return null;
      const typeConditions: string[] = [];
      for (const requestedType of typesContent) {
        const wildcardIndex = requestedType.indexOf('/*');
        if (wildcardIndex > 0) {
          // Wildcard: note/* → type LIKE 'note/%'
          params.push(requestedType.substr(0, wildcardIndex + 1) + '%');
          typeConditions.push(`e.type LIKE $${idx}`);
        } else {
          params.push(requestedType);
          typeConditions.push(`e.type = $${idx}`);
        }
        idx++;
      }
      return {
        condition: `(${typeConditions.join(' OR ')})`,
        nextIdx: idx
      };
    }
    case 'streamsQuery': {
      return convertStreamsQuery(t, item.content as StreamFilterItem[][], idx, params, perEvent);
    }
    case 'jsonCondition': {
      return convertJsonCondition(item.content as NormalizedCondition, idx, params);
    }
    default:
      return null;
  }
}

/**
 * Translate a normalized content/clientData condition to SQL.
 * Matching is strict on JSON types (semantics defined by the reference
 * matcher in storages/shared/contentQueryConditions.ts): comparisons stay
 * in the jsonb domain (`to_jsonb`) so no text→numeric cast can fail and
 * `true` never equals `1` nor `'true'`.
 *
 * The path is a bound parameter; an index on a declared path still matches
 * because reads run on custom plans (the bound path is a constant when the
 * statement is planned), which a named statement on a generic plan would not
 * be. On a declared path the condition also carries the index's predicate or
 * key (`indexClauseOf`, see `contentIndexShape.ts`), which never changes the
 * result.
 */
function convertJsonCondition (condition: NormalizedCondition, idx: number, params: unknown[]): { condition: string, nextIdx: number } {
  const col = condition.field === 'clientData' ? 'e.client_data' : 'e.content';
  let jsonbExpr: string, textExpr: string, typeExpr: string;
  if (condition.path === null) { // root value ($)
    jsonbExpr = col;
    textExpr = `(${col} #>> '{}')`;
    typeExpr = `jsonb_typeof(${col})`;
  } else {
    params.push(condition.path);
    const pathParam = `$${idx++}::text[]`;
    jsonbExpr = `(${col} #> ${pathParam})`;
    textExpr = `(${col} #>> ${pathParam})`;
    typeExpr = `jsonb_typeof(${col} #> ${pathParam})`;
  }

  const eqExpr = (value: string | number | boolean): string => {
    params.push(value);
    const cast = typeof value === 'number' ? 'numeric' : typeof value === 'boolean' ? 'boolean' : 'text';
    return `${jsonbExpr} = to_jsonb($${idx++}::${cast})`;
  };
  const indexClause = indexClauseOf(condition);
  // `eq` / `in` on a declared path: the value index holds every value they can match
  const withValueIndex = (sql: string): string =>
    indexClause === 'value' ? `(${sql} AND ${valueIndexPredicate(jsonbExpr, textExpr)})` : sql;

  switch (condition.op) {
    case 'eq':
      return { condition: withValueIndex(eqExpr(condition.value as string | number | boolean)), nextIdx: idx };
    case 'neq':
      return { condition: `(${typeExpr} IS NOT NULL AND NOT ${eqExpr(condition.value as string | number | boolean)})`, nextIdx: idx };
    case 'in': {
      // `= ANY(jsonb[])` keeps exact jsonb equality (strict types, scalars
      // can never equal arrays/objects) and is B-tree-servable, unlike
      // jsonb containment.
      params.push((condition.value as Array<string | number | boolean>).map((v) => JSON.stringify(v)));
      return {
        condition: withValueIndex(`${jsonbExpr} = ANY($${idx++}::jsonb[])`),
        nextIdx: idx
      };
    }
    case 'exists': {
      const presence = condition.path === null ? col : jsonbExpr;
      return { condition: `${presence} IS ${condition.value === true ? 'NOT ' : ''}NULL`, nextIdx: idx };
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const sqlOp = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[condition.op];
      params.push(condition.value);
      return {
        condition: `(${typeExpr} = 'number' AND ${jsonbExpr} ${sqlOp} to_jsonb($${idx++}::numeric))`,
        nextIdx: idx
      };
    }
    case 'prefix': {
      const likePattern = (prefix: string): string => prefix.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
      params.push(likePattern(condition.value as string));
      const pattern = `$${idx++}`;
      // On a declared path, a prefix no longer than the prefix index key
      // matches the string exactly when it matches its key; a longer one
      // keeps the index through the start of the prefix the key holds.
      let onKey = '';
      if (indexClause === 'prefix') {
        onKey = ` AND ${prefixIndexKey(textExpr)} LIKE ${pattern} ESCAPE '\\'`;
      } else if (indexClause === 'prefixStart') {
        params.push(likePattern(prefixKeyStart(condition.value as string)));
        onKey = ` AND ${prefixIndexKey(textExpr)} LIKE $${idx++} ESCAPE '\\'`;
      }
      return {
        condition: `(${typeExpr} = 'string' AND ${textExpr} LIKE ${pattern} ESCAPE '\\'${onKey})`,
        nextIdx: idx
      };
    }
    default:
      throw new Error(`Unsupported JSON condition operator: ${(condition as { op: string }).op}`);
  }
}

function convertStreamsQuery (t: EventTables, streamQueriesArray: StreamFilterItem[][], idx: number, params: unknown[], perEvent: ReadonlySet<string[]>): { condition: string, nextIdx: number } | null {
  if (!streamQueriesArray || streamQueriesArray.length === 0) return null;

  const orParts: string[] = [];
  const paramsBefore = params.length;

  for (const streamQuery of streamQueriesArray) {
    if (streamQuery == null) continue;

    const andParts: string[] = [];

    for (const item of streamQuery) {
      if (item.any && item.any.length > 0 && !item.any.includes('*')) {
        if (perEvent.has(item.any)) {
          // Checked for each event read (see streamFiltersCheckedPerEvent):
          // `OFFSET 0` keeps the subquery from being turned into a join, and the
          // list is a filter (`STREAM_LIST_FILTER`), not part of the index search.
          params.push(item.any);
          andParts.push(
            `EXISTS (SELECT 1 FROM ${t.eventStreams} es WHERE es.user_id = e.user_id AND es.event_id = e.id AND ${STREAM_LIST_FILTER}$${idx++}::text[]) OFFSET 0)`
          );
        } else {
          const placeholders = item.any.map((sid: string) => {
            params.push(sid);
            return `$${idx++}`;
          });
          andParts.push(
            `EXISTS (SELECT 1 FROM ${t.eventStreams} es WHERE es.user_id = e.user_id AND es.event_id = e.id AND es.stream_id IN (${placeholders.join(', ')}))`
          );
        }
      }
      if (item.not && item.not.length > 0) {
        // Looked up by event: the list is a filter (`STREAM_LIST_FILTER`).
        params.push(item.not);
        andParts.push(
          `NOT EXISTS (SELECT 1 FROM ${t.eventStreams} es WHERE es.user_id = e.user_id AND es.event_id = e.id AND ${STREAM_LIST_FILTER}$${idx++}::text[]))`
        );
      }
    }

    if (andParts.length === 0) {
      // A block with no condition (`*`, or nothing) keeps every event, and so
      // does the whole OR: drop the filter and the parameters already pushed.
      params.length = paramsBefore;
      return null;
    }
    orParts.push('(' + andParts.join(' AND ') + ')');
  }

  if (orParts.length === 0) return null;

  const condition = orParts.length === 1
    ? orParts[0]
    : '(' + orParts.join(' OR ') + ')';

  return { condition, nextIdx: idx };
}

/**
 * Events read through a cursor, as an object-mode readable. Destroying the
 * readable closes the generator, which closes the cursor and gives its client
 * back to the pool.
 */
function readableStreamFromCursor (db: DbLike, sql: string, params: unknown[]): ReadableType {
  async function * events (): AsyncGenerator<EventLike> {
    for await (const row of db.queryIterable(sql, params, STREAM_BATCH_SIZE)) {
      const event = rowToEvent(row);
      if (event != null) yield event;
    }
  }
  return Readable.from(events(), { objectMode: true, highWaterMark: STREAM_BATCH_SIZE });
}
