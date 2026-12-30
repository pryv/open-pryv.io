/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { EventCountQuery, EventSizeCaps, EventSizes } from '../../../../interfaces/_shared/types.ts';
import type { Logger } from '@pryv/boiler';
import type { Readable as NodeReadable } from 'node:stream';
import type { NormalizedCondition, ScalarValue } from '../../../../shared/contentQueryConditions.ts';

// ---- Types ----

import type { StoredEvent } from '../../../../interfaces/_shared/domain.ts';
import type { SummarizeParams, SummaryGroup } from '../../../../interfaces/auditStorage/UserAuditDatabase.ts';
import type { AuditChainSwitch, AuditChainPosition, AuditChainHead, AuditChainRow, AuditCheckpoint, ChainOrigin, CheckpointReason, AuditImportResult } from '../../../../interfaces/auditStorage/auditChain.ts';

// EventRow equals the canonical SqliteStmt's default row shape, so the
// shared statement type applies unparameterized.
import type { SqliteDb, SqliteStmt } from '../types.ts';
import type { SqlPart } from './streamQueryUtils.ts';
const require = createRequire(import.meta.url);

const SQLite3 = require('better-sqlite3');
const { Readable } = require('stream');

const concurrentSafeWrite = require('../concurrentSafeWrite.ts');
const eventsSchema = require('./schema/events.ts');
const fullTextSearch = require('./fullTextSearch.ts');
const { toSQLiteStreamFilter } = require('./streamQueryUtils.ts');
const { summaryBudgetError, summaryInterruptedError, summaryAccessFilter, SUMMARY_ERROR_TYPE } = require('../../../../interfaces/auditStorage/UserAuditDatabase.ts');
const { CHAIN_VERSION, canonicalAuditRecord, rowHash, genesisHash, restartHash, reportAuditChainTrouble, auditChainImport, withImportResult } = require('../../../../interfaces/auditStorage/auditChain.ts');
const { isPlatformTrail, platformTrailImportError } = require('../../../../interfaces/auditStorage/AuditStorage.ts');

/** A raw events-table row: arbitrary columns per eventsSchema. */
type EventRow = Record<string, unknown>;
/** The fromDB-converted event: stored-event fields where present, plus the
 *  open tail the eventsSchema converters read/write dynamically. */
type DomainEvent = Partial<StoredEvent> & Record<string, unknown>;

type ColumnDef = { type: string, index?: boolean };
type TableSchema = Record<string, ColumnDef>;

type EventQueries = {
  getAll: SqliteStmt,
  getTerms: SqliteStmt,
  addTerm: SqliteStmt,
  getById: SqliteStmt,
  getDeletedSince: SqliteStmt,
  getHistory: SqliteStmt,
  create: SqliteStmt,
  /** Prepared on first use (imports only). */
  createIfAbsent?: SqliteStmt,
  /** Prepared on first use (removals only, see `termHeld`). */
  termProbe?: SqliteStmt,
  deleteByHeadId: SqliteStmt,
  deleteById: SqliteStmt
};

type LoggerFactory = { getLogger: (name: string) => Logger };

/** One query clause as built by the callers (the events store, the audit
 *  storage). `content` shape depends on `type` (see `converters`), so it is
 *  opaque at this level. */
type QueryItem = { type: string, content: unknown };
type GetParams = {
  query: QueryItem[],
  options?: { sort?: Record<string, number>, limit?: number, skip?: number },
  streams?: unknown
};

interface UserDatabaseInstance {
  db: SqliteDb;
  logger: Logger;
  eventQueries: EventQueries;
  /** Audit databases only: the trail's id (genesis and restart hashes are bound to it). */
  userId?: string;
  /** Audit databases only: shared with the storage, whether records are chained. */
  chain?: AuditChainSwitch;
}

const DB_OPTIONS = {};
/** A read-only opening (the offline verifier): never creates the file, never writes it. */
const READ_ONLY_DB_OPTIONS = { readonly: true, fileMustExist: true };
/** An opening that never creates the file (it throws when the file is not there). */
const EXISTING_DB_OPTIONS = { fileMustExist: true };

const tableSchemas: Record<string, TableSchema> = {
  events: eventsSchema.dbSchema
};

/**
 * Per-user SQLite database wrapper. With `readOnly`, the file is opened
 * read-only and must exist; `init` must then not be called (it writes). With
 * `mustExist`, the file is opened for writing and must exist.
 */
function UserDatabase (this: UserDatabaseInstance, logger: LoggerFactory, params: { dbPath: string, readOnly?: boolean, mustExist?: boolean }): void {
  this.logger = logger.getLogger('user-database');
  this.db = new SQLite3(params.dbPath, params.readOnly === true ? READ_ONLY_DB_OPTIONS : params.mustExist === true ? EXISTING_DB_OPTIONS : DB_OPTIONS);
}

UserDatabase.prototype.init = async function (this: UserDatabaseInstance): Promise<void> {
  await concurrentSafeWrite.initWALAndConcurrentSafeWriteCapabilities(this.db);
  // here we might want to skip DB initialization if version is not null

  // Populated incrementally below before any read; the cast names the shape.
  this.eventQueries = {} as EventQueries;

  // create all tables
  for (const tableName of Object.keys(tableSchemas)) {
    const columnNames = Object.keys(tableSchemas[tableName]);
    const columnTypes: string[] = [];
    const indexes: string[] = [];
    columnNames.forEach((columnName) => {
      const column = tableSchemas[tableName][columnName];
      columnTypes.push(`${columnName} ${column.type}`);
      if (column.index) { indexes.push(columnName); }
    });

    await concurrentSafeWrite.execute(() => {
      this.db.prepare(`CREATE TABLE IF NOT EXISTS ${tableName} (${columnTypes.join(', ')});`).run();
    });

    for (const columnName of indexes) {
      await concurrentSafeWrite.execute(() => {
        this.db.prepare(`CREATE INDEX IF NOT EXISTS ${tableName}_${columnName} ON ${tableName}(${columnName})`).run();
      });
    }
  }

  // setup events queries

  this.eventQueries.getAll = prepareGetAllQuery(this.db, 'events');

  // Every statement is IF NOT EXISTS: re-running the whole setup after SQLITE_BUSY is safe.
  await concurrentSafeWrite.execute(() => {
    fullTextSearch.setupForTable(this.db, 'events', tableSchemas.events, ['streamIds']);
  });
  // The access / action stream ids, listed by the audit store as streams (and
  // expanded by every events.get that names their parents). Read from the
  // full-text vocabulary, a listing decoded every posting of those terms: two
  // per audit row, ~50-130 ms per call on 2M rows. Kept here instead, filled
  // on insert, and from the vocabulary when the table is new. Exact for rows
  // inserted and deleted (an audit log); not maintained on updates. Terms keep
  // the stored case (stream ids are case-sensitive). `events_terms` is the
  // lower-cased table of earlier releases: when present (first open after the
  // upgrade, or after a rollback wrote to it again) it is dropped and this
  // table rebuilt. Created and filled in one transaction: a stop in between
  // must not leave it existing and empty for good.
  const t0 = Date.now();
  let filled = false;
  await concurrentSafeWrite.execute(() => {
    this.db.transaction(() => {
      const hasTable = (name: string): boolean => this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
      if (!hasTable('events_terms') && hasTable(TERMS_TABLE)) return;
      this.db.prepare('DROP TABLE IF EXISTS events_terms').run();
      this.db.prepare(`CREATE TABLE IF NOT EXISTS ${TERMS_TABLE} (term TEXT PRIMARY KEY) WITHOUT ROWID`).run();
      this.db.prepare(`DELETE FROM ${TERMS_TABLE}`).run();
      fillTerms(this);
      filled = true;
    }).immediate();
  });
  const elapsed = Date.now() - t0;
  if (filled && elapsed > 1000) this.logger.info(`listed the access / action terms in ${elapsed} ms (once per database)`);
  this.eventQueries.getTerms = this.db.prepare(`SELECT term FROM ${TERMS_TABLE} WHERE term >= ? AND term < ? ORDER BY term`);
  this.eventQueries.addTerm = this.db.prepare(`INSERT OR IGNORE INTO ${TERMS_TABLE} (term) VALUES (?)`);

  // Head events only: a history version is a row of its own (headId set), never
  // addressed by its own id (same as the PostgreSQL events store's
  // `head_id IS NULL`; its audit engine does not filter).
  this.eventQueries.getById = this.db.prepare('SELECT * FROM events WHERE eventid = ? AND headId IS NULL');
  this.eventQueries.getDeletedSince = this.db.prepare('SELECT * from events WHERE headId IS NULL AND deleted > ? ORDER BY deleted DESC, rowid DESC');
  this.eventQueries.getHistory = this.db.prepare('SELECT * from events WHERE headId = ? ORDER BY modified ASC');

  this.eventQueries.create = prepareCreateQuery(this.db, 'events', Object.keys(tableSchemas.events));

  this.eventQueries.deleteByHeadId = this.db.prepare('DELETE FROM events WHERE headId = ?');
  this.eventQueries.deleteById = this.db.prepare('DELETE FROM events WHERE eventid = ?');
};

const TERMS_TABLE = 'events_stream_terms';
// `[from, to)` ranges of the kept terms; '.' follows '-'.
const TERM_RANGES: Array<[string, string]> = [['access-', 'access.'], ['action-', 'action.']];

/**
 * The kept terms of a row's stream ids (an array, or the stored
 * space-separated string), in stored case.
 */
function termsOf (streamIds: unknown): string[] {
  const ids = Array.isArray(streamIds) ? streamIds : (typeof streamIds === 'string' ? streamIds.split(' ') : []);
  return ids.filter((id): id is string => typeof id === 'string' && TERM_RANGES.some(([from, to]) => id >= from && id < to));
}

/**
 * Fill the terms table from the full-text vocabulary, which is lower-cased:
 * for each vocabulary term, the rows holding it are read (through the
 * full-text table, streamed) until one holds a stored id equal to it once
 * lower-cased, and every in-range stored id of the rows read is kept. A term
 * no stored id equals (`foo/access-x` tokenises to `access-x`) lists nothing.
 * Known limit: of several stored ids differing only by ASCII case, the first
 * found is listed (inserts list each); audit ids have one spelling (method
 * ids, lower-case access ids), and the user events store never reads this
 * table. Cost: about one row per term; a stream id that folds into a range
 * without being in it (`Action-items`) has all its rows read at each fill.
 */
function fillTerms (udb: UserDatabaseInstance): void {
  const vocabulary = udb.db.prepare('SELECT term FROM events_fts_v WHERE term >= ? AND term < ?');
  const rowsWith = udb.db.prepare('SELECT streamIds FROM events_fts WHERE streamIds MATCH ?');
  const add = udb.db.prepare(`INSERT OR IGNORE INTO ${TERMS_TABLE} (term) VALUES (?)`);
  for (const [from, to] of TERM_RANGES) {
    for (const { term } of vocabulary.all(from, to) as Array<{ term: string }>) {
      const found = new Set<string>();
      for (const row of rowsWith.iterate('"' + term.replace(/"/g, '""') + '"') as Iterable<{ streamIds: string | null }>) {
        const ids = termsOf(row.streamIds);
        for (const id of ids) found.add(id);
        if (ids.some((id) => id.toLowerCase() === term)) break;
      }
      for (const id of found) add.run(id);
    }
  }
}

/** Refill the terms table (terms with no row left drop out). */
async function rebuildTerms (udb: UserDatabaseInstance): Promise<void> {
  await concurrentSafeWrite.execute(() => {
    udb.db.transaction(() => {
      udb.db.prepare(`DELETE FROM ${TERMS_TABLE}`).run();
      fillTerms(udb);
    })();
  });
}

function prepareGetAllQuery (db: SqliteDb, tableName: string): SqliteStmt {
  return db.prepare(`SELECT * FROM ${tableName}`);
}

function prepareCreateQuery (db: SqliteDb, tableName: string, columnNames: string[], onConflict: string = ''): SqliteStmt {
  return db.prepare(`INSERT INTO ${tableName} (${columnNames.join(', ')}) VALUES (@${columnNames.join(', @')})${onConflict !== '' ? ' ' + onConflict : ''}`);
}

UserDatabase.prototype.close = function (this: UserDatabaseInstance): void {
  this.db.close();
};

UserDatabase.prototype.getEvents = function (this: UserDatabaseInstance, params: GetParams): DomainEvent[] | null {
  params.query.push({ type: 'equal', content: { field: 'deleted', value: null } });
  params.query.push({ type: 'equal', content: { field: 'headId', value: null } });
  const query = prepareEventsGetQuery(this.db, params);
  const page = boundedWalkPage(this, query);
  if (page != null) return page.map(eventsSchema.fromDB);
  const plan = query.bounded?.fallback ?? query;
  this.logger.debug(`GET events: ${plan.sql}`);
  const res = this.db.prepare(plan.sql).all(...plan.params);
  if (res != null) {
    return res.map(eventsSchema.fromDB);
  }
  return null;
};

UserDatabase.prototype.getEventsStreamed = function (this: UserDatabaseInstance, params: GetParams): NodeReadable {
  params.query.push({ type: 'equal', content: { field: 'deleted', value: null } });
  params.query.push({ type: 'equal', content: { field: 'headId', value: null } });
  const query = prepareEventsGetQuery(this.db, params);
  const page = boundedWalkPage(this, query);
  if (page != null) return readableEventsStreamForIterator(page[Symbol.iterator]());
  const plan = query.bounded?.fallback ?? query;
  this.logger.debug(`GET events streamed: ${plan.sql}`);
  return readableEventsStreamForIterator(this.db.prepare(plan.sql).iterate(...plan.params));
};

/**
 * Runs the bounded walk of `query` (see `walksTimeIndex`): its rows when the
 * page is full, which makes it the exact answer; null when there is no
 * bounded walk, or when it fell short (the caller then runs the fallback).
 * The page holds at most `limit` rows, read at once (for the streamed getter
 * too: the read happens when it is called, not as the stream is consumed).
 */
function boundedWalkPage (udb: UserDatabaseInstance, query: EventsGetQuery): EventRow[] | null {
  if (query.bounded == null) return null;
  udb.logger.debug(`GET events (bounded walk): ${query.sql}`);
  const rows = udb.db.prepare(query.sql).all(...query.params);
  return rows.length >= query.bounded.limit ? rows : null;
}

/**
 * Reads the base table, where the column indexes apply. Reading `events_fts`
 * directly could use no index at all: every matching row was loaded and sorted
 * before `LIMIT`, synchronously, which blocked the worker for minutes on a
 * multi-GB audit file.
 *
 * - No stream filter: the planner walks the `time` index and stops at `LIMIT`.
 * - Stream filter: a rowid set from the full-text index (see `streamsQuery`),
 *   and `NOT INDEXED` so the rows are always read from that set (cost follows
 *   the matches). When the planner walks the `time` index instead, a stream
 *   holding few events costs a scan of the whole index (measured 128 ms vs
 *   0.1 ms on 500k rows); `NOT INDEXED` rules that plan out. Except for a
 *   small page of a filter many rows meet: see `walksTimeIndex`.
 * - `modifiedSince` with no stream filter: see `modifiedSincePlan`.
 *
 * `bounded`: the statement is a walk limited to a window of rows (the newest,
 * or the oldest when ascending); it answers only when it fills the page
 * (`limit` rows), else `fallback` (the rowid set) is run.
 */
function prepareEventsGetQuery (db: SqliteDb, params: GetParams): EventsGetQuery {
  let tail = prepareQuery(params);
  let fallback: SqlPart | null = null;
  if (tail.usesFullText) {
    const set = { ...tail, sql: 'SELECT * FROM events NOT INDEXED ' + tail.sql };
    const walk = walksTimeIndex(db, params);
    if (walk === false) return set;
    const query = params.query.map((q) => q.type === 'streamsQuery' ? { type: 'streamsQueryExact', content: q.content } : q);
    if (walk.from != null) {
      query.push({ type: 'greaterOrEqual', content: { field: 'time', value: walk.from } });
      fallback = set;
    }
    if (walk.to != null) {
      query.push({ type: 'lowerOrEqual', content: { field: 'time', value: walk.to } });
      fallback = set;
    }
    params = { ...params, query };
    tail = prepareQuery(params);
  }
  const plan = modifiedSincePlan(db, params);
  const planned = plan.params === params ? tail : prepareQuery(plan.params);
  // A bounded walk stays on the `time` index (not, say, a `type` index read
  // whole and sorted), unless the few rows modified since a bound are read.
  const indexedBy = fallback != null && plan.indexedBy === '' ? 'INDEXED BY events_time ' : plan.indexedBy;
  const statement = { ...planned, sql: 'SELECT * FROM events ' + indexedBy + planned.sql };
  if (fallback == null) return statement;
  return { ...statement, bounded: { fallback, limit: params.options?.limit as number } };
}

type EventsGetQuery = SqlPart & { usesFullText: boolean, bounded?: { fallback: SqlPart, limit: number } };

// Full-text candidates counted at most, to choose the plan of a stream filter.
let candidateProbeCap = 20_000;

/**
 * The rowid set reads every row the full-text index selects before `LIMIT`. A
 * filter most rows meet (an expanded `:_audit:accesses` on an audit log of
 * millions of rows) then reads them all for a page of 20: seconds, while the
 * worker waits (better-sqlite3 is synchronous). Walking the `time` index with
 * the exact condition reads about `page * rows / candidates` rows before it
 * stops when the matches are spread over time, but every newer row when they
 * are all old. Same rows either way (the full-text set only narrows the exact
 * condition). So, for a page sorted by time, count the candidates (capped):
 *
 * - At the cap the rowid set reads at least the cap: the walk is taken, whole
 *   (`from` null), when its estimate is not above the cap. Otherwise the
 *   capped count understates the density of a stream most rows hold, and a
 *   deeper page may still be cheaper to walk: see `deepPageWalk`.
 * - Under the cap (newest first only), the rowid set reads `candidates` rows,
 *   growing with the stream (measured 4 ms at 2 400 candidates, 30 ms at
 *   18 000, against 0.3 ms for the walk when the matches are recent or spread).
 *   When the estimate is at most half the candidates, the walk is taken over
 *   the newest `budget` rows only (`from`: the time of the last of them, read
 *   on the `time` index alone); the caller falls back to the rowid set when
 *   that walk does not fill the page. A stream holding only old rows then
 *   costs the rowid set plus that bounded walk, not a scan of every newer row.
 *   (`time >= from` keeps whole tie groups: a very large group of equal times
 *   at the bound is read whole. Cost only, the rows stay exact.)
 *
 * @returns false for the rowid set, else the walk and its time bound (`from`
 *   the lower one, `to` the upper one of an ascending walk)
 */
function walksTimeIndex (db: SqliteDb, params: GetParams): false | TimeWalk {
  const options = params.options ?? {};
  const limit = options.limit;
  if (!Number.isInteger(limit) || (limit as number) < 0) return false;
  const sort = Object.keys(options.sort ?? {});
  if (sort.length !== 1 || sort[0] !== 'time') return false;
  const items = params.query.filter((q) => q.type === 'streamsQuery');
  if (items.length !== 1) return false;
  const filter = toSQLiteStreamFilter(items[0].content as Parameters<typeof toSQLiteStreamFilter>[0]);
  if (filter?.fts == null) return false;
  const candidates = (db.prepare('SELECT count(*) AS n FROM (SELECT 1 FROM events_fts WHERE streamIds MATCH ? LIMIT ?)')
    .get(filter.fts, candidateProbeCap) as { n: number }).n;
  const rows = (db.prepare('SELECT max(rowid) AS n FROM events').get() as { n: number | null }).n ?? 0;
  const skip = Number.isInteger(options.skip) && (options.skip as number) > 0 ? options.skip as number : 0;
  const page = (limit as number) + skip;
  if (candidates >= candidateProbeCap) {
    if (page * rows <= candidates * candidateProbeCap) return { from: null };
    return deepPageWalk(db, params, filter.fts, page, rows);
  }
  if (!boundedWalk || candidates === 0 || (options.sort as Record<string, number>).time >= 0) return false;
  const estimate = Math.ceil(page * rows / candidates);
  const budget = Math.min(Math.floor(candidates / 2), 4 * estimate);
  if (budget < 1 || estimate > budget) return false;
  const from = newestBound(db, params, budget);
  return from === false ? false : { from };
}

type TimeWalk = { from: number | null, to?: number };

/** The `toTime` of the query (a `lowerOrEqual` on `time`), bound, or null. */
function toTimeOf (params: GetParams): unknown {
  const item = params.query.find((q) => q.type === 'lowerOrEqual' && (q.content as { field?: string })?.field === 'time');
  return item == null ? null : bindValue('time', (item.content as { value: unknown }).value);
}

/** The time of the `budget`-th newest row at or before `toTime`, any state (the `time` index only); false when there is none. */
function newestBound (db: SqliteDb, params: GetParams, budget: number): number | false {
  const toTime = toTimeOf(params);
  const bound = toTime == null
    ? db.prepare('SELECT time FROM events ORDER BY time DESC LIMIT 1 OFFSET ?').get(budget - 1)
    : db.prepare('SELECT time FROM events WHERE time <= ? ORDER BY time DESC LIMIT 1 OFFSET ?').get(toTime, budget - 1);
  const from = (bound as { time: number | null } | undefined)?.time;
  return typeof from === 'number' ? from : false;
}

/**
 * A page at the cap that the whole walk refuses. The capped count gives no
 * density, so a probe on the full-text index (by rowid, the index only)
 * finds the page-th candidate from the end the walk starts at: `reach`, the
 * rows between them. Rows are inserted in time order in an audit log, so the
 * walk would read about `reach` rows; it is taken over `budget` (twice that)
 * rows of the `time` index when that is not above half the candidates the
 * rowid set would read (`page / reach` is the density the probe saw) or not
 * above the probe cap, with
 * the rowid set as fallback when it does not fill the page. A file whose
 * rowids do not follow time (a restore, an import) only makes the estimate
 * wrong: the walk falls short and the rowid set answers. Ascending, a row
 * without a time sorts first and the window would drop it: no walk then.
 * Measured on 1M rows, a stream on 60 % of them, skip 5000: the probe 0.1 ms,
 * the walk about 9 000 rows instead of 600 000 through the rowid set.
 */
function deepPageWalk (db: SqliteDb, params: GetParams, fts: string, page: number, rows: number): false | TimeWalk {
  if (!boundedWalk || page < 1) return false;
  const desc = (params.options?.sort as Record<string, number>).time < 0;
  let reach: number;
  if (desc) {
    // A `rowid <=` bound does not shorten the probe backward (the full-text
    // index then reads every posting above it), so a walk from `toTime` has
    // no reach to go by.
    if (toTimeOf(params) != null) return false;
    const probe = db.prepare('SELECT rowid AS r FROM events_fts WHERE streamIds MATCH ? ORDER BY rowid DESC LIMIT 1 OFFSET ?')
      .get(fts, page - 1) as { r: number } | undefined;
    if (probe == null) return false;
    reach = rows - probe.r + 1;
  } else {
    const probe = db.prepare('SELECT rowid AS r FROM events_fts WHERE streamIds MATCH ? ORDER BY rowid ASC LIMIT 1 OFFSET ?')
      .get(fts, page - 1) as { r: number } | undefined;
    if (probe == null) return false;
    const first = (db.prepare('SELECT min(rowid) AS m FROM events').get() as { m: number | null }).m ?? 0;
    reach = probe.r - first + 1;
  }
  if (reach < 1) return false;
  const budget = Math.min(2 * reach, rows);
  if (budget > Math.max(candidateProbeCap, Math.floor(page * rows / reach / 2))) return false;
  if (budget >= rows) return { from: null };
  if (desc) {
    const from = newestBound(db, params, budget);
    return from === false ? false : { from };
  }
  if (db.prepare('SELECT 1 FROM events WHERE time IS NULL LIMIT 1').get() != null) return false;
  const bound = db.prepare('SELECT time FROM events ORDER BY time ASC LIMIT 1 OFFSET ?').get(budget - 1) as { time: number | null } | undefined;
  return typeof bound?.time === 'number' ? { from: null, to: bound.time } : false;
}

function _setCandidateProbeCap (cap: number): number {
  const previous = candidateProbeCap;
  candidateProbeCap = cap;
  return previous;
}

// Test hook: false keeps the rowid set under the cap (no bounded walk).
let boundedWalk = true;

function _setBoundedWalk (enabled: boolean): boolean {
  const previous = boundedWalk;
  boundedWalk = enabled;
  return previous;
}

// Above this many rows modified since the bound, the time index is walked.
let modifiedProbeCap = 20_000;

/**
 * Walking the `time` index stops at `LIMIT` only when the rows it meets pass
 * the filters. With `modified > X` where few rows are that recent (an
 * incremental export, its cursor below them), the walk read the whole index
 * and found nothing: 5 s on 1M rows from a cold file, once per page.
 *
 * So count the rows modified since the bound on the `modified` index (covering,
 * capped at `modifiedProbeCap` entries): under the cap they are read through
 * that index and sorted, which costs at most the cap; otherwise the condition
 * gets a unary `+` and the time index is walked as without `modifiedSince`.
 * Past the cap a page whose cursor lies below every recent row still walks the
 * index (the plan before this one); the cap bounds the sort of the other plan.
 * The caller's query is not changed.
 */
function modifiedSincePlan (db: SqliteDb, params: GetParams): { indexedBy: string, params: GetParams } {
  const item = (params.query || []).find((q) =>
    q.type === 'greater' && (q.content as { field?: string })?.field === 'modified');
  if (item == null) return { indexedBy: '', params };
  const content = item.content as { field: string, value: unknown };
  const row = db.prepare('SELECT count(*) AS n FROM (SELECT 1 FROM events WHERE modified > ? LIMIT ?)')
    .get(bindValue('modified', content.value), modifiedProbeCap) as { n: number };
  if (row.n < modifiedProbeCap) return { indexedBy: 'INDEXED BY events_modified ', params };
  const query = params.query.map((q) => q === item ? { type: 'greater', content: { ...content, noIndex: true } } : q);
  return { indexedBy: '', params: { ...params, query } };
}

function _setModifiedProbeCap (cap: number): number {
  const previous = modifiedProbeCap;
  modifiedProbeCap = cap;
  return previous;
}

UserDatabase.prototype.getEventDeletionsStreamed = function (this: UserDatabaseInstance, deletedSince: number, options?: DeletionsOptions | null): NodeReadable {
  this.logger.debug(`GET events deletions since: ${deletedSince}`);
  if (options?.sortAscending !== true && options?.limit == null && options?.skip == null) {
    return readableEventsStreamForIterator(this.eventQueries.getDeletedSince.iterate(deletedSince));
  }
  // Same bound (strict), order, limit and skip as the PostgreSQL events store; head
  // events only (history versions are never deletion records). Equal deletion
  // times are ordered by rowid (the PostgreSQL engine: by id), which the index
  // on `deleted` holds after the key: stable pages, no sort.
  const direction = options?.sortAscending === true ? 'ASC' : 'DESC';
  let sql = `SELECT * from events WHERE headId IS NULL AND deleted > ? ORDER BY deleted ${direction}, rowid ${direction}`;
  const params: number[] = [deletedSince];
  if (options?.limit != null || options?.skip != null) { sql += ' LIMIT ?'; params.push(options?.limit ?? -1); }
  if (options?.skip != null) { sql += ' OFFSET ?'; params.push(options.skip); }
  return readableEventsStreamForIterator(this.db.prepare(sql).iterate(...params));
};

type DeletionsOptions = { sortAscending?: boolean; limit?: number | null; skip?: number | null };

// also see: https://nodejs.org/api/stream.html#stream_stream_readable_from_iterable_options
function readableEventsStreamForIterator (iterateSource: Iterator<EventRow>): NodeReadable {
  const iterateTransform: IterableIterator<DomainEvent> = {
    next: function (): IteratorResult<DomainEvent> {
      const res = iterateSource.next();
      if (res && res.value) {
        res.value = eventsSchema.fromDB(res.value);
      }
      return res;
    },
    /**
     * ⚑ Without this, destroying the readable never closes the underlying
     * statement iterator: `Readable.from` closes its iterator through
     * `return()` when one exists and does nothing otherwise, so an aborted read
     * left the iterator open forever.
     *
     * What that cost is worth being precise about. Writes were NOT blocked:
     * better-sqlite3 refuses them while an iterator is open, but user databases
     * run in `unsafeMode` (see `concurrentSafeWrite.ts`), which disables that
     * guard. `close()` however keeps the check whatever the mode, so a leaked
     * iterator made this user's handle unclosable, which is what account
     * deletion and the handle cache's eviction both need. The un-reset
     * statement also pins the WAL read mark, holding back checkpointing.
     */
    return: function (): IteratorResult<DomainEvent> {
      if (typeof iterateSource.return === 'function') iterateSource.return();
      return { value: undefined, done: true };
    },
    [Symbol.iterator]: function (): IterableIterator<DomainEvent> {
      return iterateTransform;
    }
  };

  return Readable.from(iterateTransform);
}

/**
 * The database of a user's audit trail: adds what only the audit lists, the
 * actions and accesses its records name. The user's own events use
 * `UserDatabase`, without them.
 */
function AuditUserDatabase (this: UserDatabaseInstance, logger: LoggerFactory, params: { dbPath: string, userId?: string, chain?: AuditChainSwitch, readOnly?: boolean, mustExist?: boolean }): void {
  UserDatabase.call(this, logger, params);
  this.userId = params.userId;
  this.chain = params.chain ?? { on: false };
}
AuditUserDatabase.prototype = Object.create(UserDatabase.prototype);
AuditUserDatabase.prototype.constructor = AuditUserDatabase;

// -- Audit chain (see interfaces/auditStorage/auditChain.ts) --
//
// Three tables beside `events`, created at every open (the events schema is
// shared with the users' own events, so no column is added there):
// `audit_chain`, one row per chained record; `audit_chain_head`, one row (the
// position of the trail); `audit_checkpoints`, the signed heads.
const AUDIT_CHAIN_DDL = [
  'CREATE TABLE IF NOT EXISTS audit_chain (seq INTEGER PRIMARY KEY, eventid TEXT NOT NULL UNIQUE, origin TEXT NOT NULL, ' +
    'prev_hash TEXT NOT NULL, row_hash TEXT NOT NULL, chain_version INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS audit_chain_head (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, row_hash TEXT NOT NULL, ' +
    'pre_chain_count INTEGER, started_ms INTEGER, last_checkpoint_seq INTEGER, last_checkpoint_ms INTEGER, updated_ms INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS audit_checkpoints (seq INTEGER NOT NULL, row_hash TEXT NOT NULL, time_ms INTEGER NOT NULL, reason TEXT NOT NULL, ' +
    'key_id TEXT, signature TEXT, UNIQUE (seq, reason))'
];

AuditUserDatabase.prototype.init = async function (this: UserDatabaseInstance): Promise<void> {
  await UserDatabase.prototype.init.call(this);
  await concurrentSafeWrite.execute(() => {
    this.db.transaction(() => { for (const sql of AUDIT_CHAIN_DDL) this.db.prepare(sql).run(); }).immediate();
  });
};

type HeadRow = { seq: number, row_hash: string, pre_chain_count: number | null, started_ms: number | null, last_checkpoint_seq: number | null, last_checkpoint_ms: number | null, updated_ms: number };

/** The failure of the record's own insert: never chain trouble, thrown as it is. */
class RowInsertFailure extends Error {
  failure: unknown;
  constructor (failure: unknown) {
    super('audit record insert failed');
    this.failure = failure;
  }
}

function isBusy (err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return typeof code === 'string' && code.startsWith('SQLITE_BUSY');
}

/**
 * The chained write, synchronous, inside one immediate transaction: the head
 * is read after the write lock is taken (never cached: other processes write
 * this file), the record inserted and read back, its hash computed from what
 * was stored, then the chain row and the head written. Anything that throws
 * rolls all of it back.
 */
function linkedInsert (udb: UserDatabaseInstance, row: EventRow, streamIds: unknown): { position: AuditChainPosition, restartReason: string | null } {
  const userId = udb.userId as string;
  const head = udb.db.prepare<HeadRow>('SELECT * FROM audit_chain_head WHERE id = 1').get();
  const maxSeq = (udb.db.prepare<{ m: number | null }>('SELECT max(seq) AS m FROM audit_chain').get()?.m) ?? null;
  const now = Date.now();
  let seq: number;
  let origin: ChainOrigin = 'live';
  let prevHash: string;
  let preChainCount: number | null = head?.pre_chain_count ?? null;
  let startedMs: number | null = head?.started_ms ?? null;
  let restartReason: string | null = null;
  if (head == null && maxSeq == null) {
    seq = 1;
    preChainCount = Number(udb.db.prepare<{ n: number }>('SELECT count(*) AS n FROM events').get()?.n ?? 0);
    startedMs = now;
    prevHash = genesisHash(userId, preChainCount, startedMs);
  } else if (head == null || (maxSeq != null && maxSeq > head.seq)) {
    seq = (maxSeq as number) + 1;
    origin = 'restart';
    prevHash = restartHash(userId, seq);
    restartReason = head == null ? 'the head is missing while chain rows exist' : 'the next seq is already taken';
  } else {
    seq = head.seq + 1;
    prevHash = head.row_hash;
  }
  let rowId: number | bigint;
  try {
    rowId = udb.eventQueries.create.run(row).lastInsertRowid;
    for (const term of termsOf(streamIds)) udb.eventQueries.addTerm.run(term);
  } catch (err) {
    if (isBusy(err)) throw err;
    throw new RowInsertFailure(err);
  }
  const stored = udb.db.prepare('SELECT * FROM events WHERE rowid = ?').get(rowId) as EventRow;
  const hash = rowHash(seq, origin, prevHash, canonicalAuditRecord(eventsSchema.fromDB(stored)));
  udb.db.prepare('INSERT INTO audit_chain (seq, eventid, origin, prev_hash, row_hash, chain_version) VALUES (?, ?, ?, ?, ?, ?)')
    .run(seq, row.eventid, origin, prevHash, hash, CHAIN_VERSION);
  udb.db.prepare('INSERT INTO audit_chain_head (id, seq, row_hash, pre_chain_count, started_ms, last_checkpoint_seq, last_checkpoint_ms, updated_ms) ' +
    'VALUES (1, @seq, @rowHash, @preChainCount, @startedMs, NULL, NULL, @now) ' +
    'ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, row_hash = excluded.row_hash, updated_ms = excluded.updated_ms')
    .run({ seq, rowHash: hash, preChainCount, startedMs, now });
  return { position: { seq, rowHash: hash, lastCheckpointSeq: head?.last_checkpoint_seq ?? null, lastCheckpointMs: head?.last_checkpoint_ms ?? null, startedMs }, restartReason };
}

/**
 * With the audit chain on, the record is linked in the same transaction (see
 * `linkedInsert`) and the position of the trail is returned. A failure of the
 * record's own insert (duplicate id, unstorable stream id) behaves as without
 * the chain. Any other failure never loses the record: it is written once
 * outside the chain, logged as an error and counted. Such failures are a
 * chain table damaged or missing, and the write lock not obtained in time
 * (the busy retries of `concurrentSafeWrite` spent, about 9 s, the twin of
 * PostgreSQL's lock timeout: the record then gets a second round of retries
 * outside the chain).
 */
AuditUserDatabase.prototype.createEvent = async function (this: UserDatabaseInstance, event: DomainEvent): Promise<AuditChainPosition | void> {
  if (this.chain?.on !== true) return await UserDatabase.prototype.createEvent.call(this, event);
  const dbEvent = eventsSchema.toDB(event);
  let result: { position: AuditChainPosition, restartReason: string | null } | null = null;
  try {
    const run = this.db.transaction(() => linkedInsert(this, dbEvent, event.streamIds));
    await concurrentSafeWrite.execute(() => { result = run.immediate(); });
  } catch (err) {
    if (err instanceof RowInsertFailure) throw err.failure;
    reportAuditChainTrouble(this.logger, 'unchained', this.userId as string, (err as Error)?.message ?? String(err));
    await concurrentSafeWrite.execute(() => { insertRow(this, dbEvent, event.streamIds); });
    return;
  }
  const done = result as unknown as { position: AuditChainPosition, restartReason: string | null };
  // Counted once committed: a restart rolled back is no restart.
  if (done.restartReason != null) reportAuditChainTrouble(this.logger, 'restart', this.userId as string, done.restartReason + ', at seq ' + done.position.seq);
  return done.position;
};

// -- Audit chain: the read surface of the verifier --

AuditUserDatabase.prototype.auditChainHead = async function (this: UserDatabaseInstance): Promise<AuditChainHead | null> {
  const h = this.db.prepare<HeadRow>('SELECT * FROM audit_chain_head WHERE id = 1').get();
  if (h == null) return null;
  return {
    seq: h.seq,
    rowHash: h.row_hash,
    preChainCount: h.pre_chain_count,
    startedMs: h.started_ms,
    lastCheckpointSeq: h.last_checkpoint_seq,
    lastCheckpointMs: h.last_checkpoint_ms,
    updatedMs: h.updated_ms
  };
};

type ChainJoinRow = { c_seq: number, c_eventid: string, c_origin: ChainOrigin, c_prev_hash: string, c_row_hash: string, c_chain_version: number } & EventRow;

/**
 * Chain rows with `seq > afterSeq` (every row, whatever its seq, when
 * `afterSeq` is null), in seq order, each with its record as read back
 * (hidden rows included), or null when the record is gone. Two statements:
 * one condition `(? IS NULL OR c.seq > ?)` is not a range on the key, and
 * SQLite would read the chain from seq 1 whatever `afterSeq`.
 */
AuditUserDatabase.prototype.auditChainRows = async function (this: UserDatabaseInstance, afterSeq: number | null, limit: number): Promise<AuditChainRow[]> {
  const rows = afterSeq == null
    ? this.db.prepare<ChainJoinRow>(CHAIN_ROWS_SELECT + 'ORDER BY c.seq ASC LIMIT ?').all(limit)
    : this.db.prepare<ChainJoinRow>(CHAIN_ROWS_SELECT + 'WHERE c.seq > ? ORDER BY c.seq ASC LIMIT ?').all(afterSeq, limit);
  return rows.map(chainRowOf);
};

/** The chain rows of these records (each with its record as read back), in seq order. */
AuditUserDatabase.prototype.auditChainRowsOf = async function (this: UserDatabaseInstance, eventIds: string[]): Promise<AuditChainRow[]> {
  if (eventIds.length === 0) return [];
  return this.db.prepare<ChainJoinRow>(CHAIN_ROWS_SELECT + 'WHERE c.eventid IN (SELECT value FROM json_each(?)) ORDER BY c.seq ASC')
    .all(JSON.stringify(eventIds)).map(chainRowOf);
};

const CHAIN_ROWS_SELECT = 'SELECT c.seq AS c_seq, c.eventid AS c_eventid, c.origin AS c_origin, c.prev_hash AS c_prev_hash, ' +
  'c.row_hash AS c_row_hash, c.chain_version AS c_chain_version, e.* FROM audit_chain c LEFT JOIN events e ON e.eventid = c.eventid ';

function chainRowOf (r: ChainJoinRow): AuditChainRow {
  const { c_seq: seq, c_eventid: eventId, c_origin: origin, c_prev_hash: prevHash, c_row_hash: hash, c_chain_version: chainVersion, ...rest } = r;
  return { seq, eventId, origin, prevHash, rowHash: hash, chainVersion, event: rest.eventid == null ? null : eventsSchema.fromDB(rest) };
}

/** Records with no chain row whose id sorts after `afterId`, in id order (hidden rows included). */
AuditUserDatabase.prototype.auditUnchainedRows = async function (this: UserDatabaseInstance, afterId: string | null, limit: number): Promise<DomainEvent[]> {
  return this.db.prepare('SELECT * FROM events e WHERE e.eventid > ? AND NOT EXISTS (SELECT 1 FROM audit_chain c WHERE c.eventid = e.eventid) ' +
    'ORDER BY e.eventid ASC LIMIT ?').all(afterId ?? '', limit).map(eventsSchema.fromDB);
};

type CheckpointRow = { seq: number, row_hash: string, time_ms: number, reason: CheckpointReason, key_id: string | null, signature: string | null };

/** The stored checkpoints, in seq order. */
AuditUserDatabase.prototype.auditCheckpoints = async function (this: UserDatabaseInstance): Promise<AuditCheckpoint[]> {
  return this.db.prepare<CheckpointRow>('SELECT * FROM audit_checkpoints ORDER BY seq ASC, reason ASC').all()
    .map((c) => ({ seq: c.seq, rowHash: c.row_hash, timeMs: c.time_ms, reason: c.reason, keyId: c.key_id, signature: c.signature }));
};

/**
 * Stores a checkpoint and moves the head's last checkpoint forward when it
 * stored it, in one write transaction of its own: never the one of a chained
 * write. An existing unsigned row at `(seq, reason)` is replaced by a signed
 * one; any other existing row is kept and returned. Refused when `(seq,
 * rowHash)` is not a chain row of this trail.
 */
AuditUserDatabase.prototype.writeCheckpoint = async function (this: UserDatabaseInstance, cp: AuditCheckpoint): Promise<{ stored: boolean, existing: AuditCheckpoint | null }> {
  let stored = false;
  let existing: AuditCheckpoint | null = null;
  const run = this.db.transaction(() => {
    const row = this.db.prepare<{ row_hash: string }>('SELECT row_hash FROM audit_chain WHERE seq = ?').get(cp.seq);
    if (row == null || row.row_hash !== cp.rowHash) throw new Error(`the checkpoint at seq ${cp.seq} does not match the audit chain of the trail: not stored`);
    const prior = this.db.prepare<CheckpointRow>('SELECT * FROM audit_checkpoints WHERE seq = ? AND reason = ?').get(cp.seq, cp.reason);
    existing = prior == null ? null : { seq: prior.seq, rowHash: prior.row_hash, timeMs: prior.time_ms, reason: prior.reason, keyId: prior.key_id, signature: prior.signature };
    if (prior == null) {
      this.db.prepare('INSERT INTO audit_checkpoints (seq, row_hash, time_ms, reason, key_id, signature) VALUES (?, ?, ?, ?, ?, ?)')
        .run(cp.seq, cp.rowHash, cp.timeMs, cp.reason, cp.keyId, cp.signature);
      stored = true;
    } else if (prior.signature == null && cp.signature != null) {
      this.db.prepare('UPDATE audit_checkpoints SET row_hash = ?, time_ms = ?, key_id = ?, signature = ? WHERE seq = ? AND reason = ?')
        .run(cp.rowHash, cp.timeMs, cp.keyId, cp.signature, cp.seq, cp.reason);
      stored = true;
    }
    if (stored) {
      this.db.prepare('UPDATE audit_chain_head SET last_checkpoint_seq = ?, last_checkpoint_ms = ? WHERE id = 1 AND (last_checkpoint_seq IS NULL OR last_checkpoint_seq < ?)')
        .run(cp.seq, cp.timeMs, cp.seq);
    }
  });
  await concurrentSafeWrite.execute(() => { run.immediate(); });
  return { stored, existing };
};

AuditUserDatabase.prototype.getAllActions = function (this: UserDatabaseInstance): EventRow[] {
  return this.eventQueries.getTerms.all('action-', 'action.'); // '.' follows '-'
};

AuditUserDatabase.prototype.getAllAccesses = function (this: UserDatabaseInstance): EventRow[] {
  return this.eventQueries.getTerms.all('access-', 'access.');
};

UserDatabase.prototype.getOneEvent = function (this: UserDatabaseInstance, eventId: string): DomainEvent | null {
  this.logger.debug(`GET one event: ${eventId}`);
  const event = this.eventQueries.getById.get(eventId);
  if (event == null) return null;
  return eventsSchema.fromDB(event);
};

UserDatabase.prototype.countEvents = function (this: UserDatabaseInstance): number {
  const res = this.db.prepare('SELECT count(*) as count FROM events').get();
  return (res?.count as number) || 0;
};

/** Live events (no history version, no deletion record), counted up to `limit`. */
UserDatabase.prototype.countHeldEvents = function (this: UserDatabaseInstance, limit: number): number {
  const res = this.db.prepare('SELECT count(*) AS count FROM (SELECT 1 FROM events WHERE headId IS NULL AND deleted IS NULL LIMIT ?)').get(limit);
  return (res?.count as number) || 0;
};

/** Total size of the files attached to the live events. */
UserDatabase.prototype.sumAttachmentBytes = function (this: UserDatabaseInstance): number {
  const res = this.db.prepare(
    "SELECT COALESCE(SUM(json_extract(a.value, '$.size')), 0) AS bytes FROM events e, json_each(e.attachments) a " +
    'WHERE e.headId IS NULL AND e.deleted IS NULL AND e.attachments IS NOT NULL').get();
  return (res?.bytes as number) || 0;
};

/** Live events matching `query`, counted up to `max` + 1. */
UserDatabase.prototype.countLiveEvents = function (this: UserDatabaseInstance, query: EventCountQuery, max: number): number {
  const conditions = ['type = ?', 'headId IS NULL', 'deleted IS NULL'];
  const params: Array<string | number> = [query.type];
  if (query.createdBy != null) {
    conditions.push("(createdBy = ? OR substr(createdBy, 1, length(?) + 1) = ? || ' ')");
    params.push(query.createdBy, query.createdBy, query.createdBy);
  }
  if (query.content != null) {
    conditions.push('json_extract(content, ?) = ?');
    params.push(`$."${query.content.key}"`, query.content.value);
  }
  if (query.streamPrefix != null) {
    // stored as ids joined by a space
    conditions.push("instr(' ' || streamIds, ' ' || ?) > 0");
    params.push(query.streamPrefix);
  }
  const res = this.db.prepare(`SELECT count(*) AS count FROM (SELECT 1 FROM events WHERE ${conditions.join(' AND ')} LIMIT ?)`).get(...params, max + 1);
  return (res?.count as number) || 0;
};

/** Whether a live event of `type` has no positive duration or ended by `now` (see the PostgreSQL engine's `_usersWithLapsed`). */
UserDatabase.prototype.hasLapsedEvents = function (this: UserDatabaseInstance, type: string, now: number): boolean {
  const row = this.db.prepare('SELECT 1 AS one FROM events WHERE type = ? AND headId IS NULL AND deleted IS NULL AND (trashed IS NULL OR trashed = 0) ' +
    'AND (endTime IS NULL OR endTime <= time OR endTime <= ?) LIMIT 1').get(type, now);
  return row != null;
};

/** Whether a deletion record was deleted before `before` (pryv seconds), on the index of `deleted`. */
UserDatabase.prototype.hasDeletionsBefore = function (this: UserDatabaseInstance, before: number): boolean {
  const row = this.db.prepare('SELECT 1 AS one FROM events WHERE headId IS NULL AND deleted IS NOT NULL AND deleted < ? LIMIT 1').get(before);
  return row != null;
};

/**
 * The oldest deletion records deleted before `before`, at most `limit`: their
 * id, and whether files may still be attached (a stored value that is not
 * JSON counts as attached: its files are removed, an idempotent removal).
 */
UserDatabase.prototype.getDeletionsBefore = function (this: UserDatabaseInstance, before: number, limit: number): Array<{ id: string, hasAttachments: boolean }> {
  const rows = this.db.prepare('SELECT eventid, CASE WHEN attachments IS NULL THEN 0 WHEN json_valid(attachments) THEN json_array_length(attachments) ELSE 1 END AS files ' +
    'FROM events WHERE headId IS NULL AND deleted IS NOT NULL AND deleted < ? ORDER BY deleted ASC, rowid ASC LIMIT ?').all(before, limit) as Array<{ eventid: string, files: number }>;
  return rows.map((row) => ({ id: row.eventid, hasAttachments: row.files > 0 }));
};

/** Whether `id` is (still) a deletion record deleted before `before`. */
UserDatabase.prototype.isDeletionBefore = function (this: UserDatabaseInstance, id: string, before: number): boolean {
  return this.db.prepare('SELECT 1 AS one FROM events WHERE eventid = ? AND headId IS NULL AND deleted IS NOT NULL AND deleted < ?').get(id, before) != null;
};

/**
 * Removes the deletion records of `ids` still deleted before `before`, and
 * the version rows of those, in one write transaction. The access / action
 * terms table is left as it is: the user events store never reads it.
 * `headId` has no index: the version delete reads the file's rows (measured
 * in memory: about 2.6 ms per call for 200,000 rows, 13 ms for 1,000,000; a
 * probe for any version row first saved about 15%, not kept).
 */
UserDatabase.prototype.removeDeletions = async function (this: UserDatabaseInstance, ids: string[], before: number): Promise<{ records: number, versions: number }> {
  let removed = { records: 0, versions: 0 };
  const run = this.db.transaction(() => {
    const inIds = `(${ids.map(() => '?').join(', ')})`;
    const gone = (this.db.prepare(`SELECT eventid FROM events WHERE eventid IN ${inIds} AND headId IS NULL AND deleted IS NOT NULL AND deleted < ?`)
      .all(...ids, before) as Array<{ eventid: string }>).map((row) => row.eventid);
    if (gone.length === 0) return { records: 0, versions: 0 };
    const inGone = `(${gone.map(() => '?').join(', ')})`;
    const records = this.db.prepare(`DELETE FROM events WHERE headId IS NULL AND eventid IN ${inGone}`).run(...gone).changes;
    const versions = this.db.prepare(`DELETE FROM events WHERE headId IN ${inGone}`).run(...gone).changes;
    return { records, versions };
  });
  await concurrentSafeWrite.execute(() => { removed = run.immediate(); });
  return removed;
};

/** Field sizes of the live events, against `caps` (bytes of the stored text; attachments counted). */
UserDatabase.prototype.eventSizes = function (this: UserDatabaseInstance, caps: EventSizeCaps): EventSizes {
  const measures = {
    content: 'length(CAST(content AS BLOB))',
    clientData: 'length(CAST(clientData AS BLOB))',
    description: 'length(CAST(description AS BLOB))',
    attachments: 'CASE WHEN attachments IS NULL THEN 0 ELSE json_array_length(attachments) END'
  };
  const names = Object.keys(measures) as Array<keyof EventSizeCaps>;
  const row = this.db.prepare(
    'SELECT ' + names.map((name) => `COALESCE(SUM(${name}_size > ?), 0) AS ${name}_over, COALESCE(MAX(${name}_size), 0) AS ${name}_max`).join(', ') +
    ' FROM (SELECT ' + names.map((name) => `${measures[name]} AS ${name}_size`).join(', ') +
    ' FROM events WHERE headId IS NULL AND deleted IS NULL)').get(...names.map((name) => caps[name])) as Record<string, number>;
  return Object.fromEntries(names.map((name) => [name, { over: row[`${name}_over`], max: row[`${name}_max`] }])) as EventSizes;
};

UserDatabase.prototype.createEvent = async function (this: UserDatabaseInstance, event: DomainEvent): Promise<void> {
  const dbEvent = eventsSchema.toDB(event);
  this.logger.debug(`(async) CREATE event: ${JSON.stringify(dbEvent)}`);
  await concurrentSafeWrite.execute(() => {
    insertRow(this, dbEvent, event.streamIds);
  });
};

// The row and its kept terms in one transaction: a retry after SQLITE_BUSY
// cannot insert the row twice.
function insertRow (udb: UserDatabaseInstance, row: EventRow, streamIds: unknown): void {
  const terms = termsOf(streamIds);
  if (terms.length === 0) {
    udb.eventQueries.create.run(row);
    return;
  }
  udb.db.transaction(() => {
    udb.eventQueries.create.run(row);
    for (const term of terms) udb.eventQueries.addTerm.run(term);
  })();
}

/** `insertRow`, except that a row whose id is already stored is skipped (only that conflict: any other constraint still throws). */
function insertRowIfAbsent (udb: UserDatabaseInstance, row: EventRow, streamIds: unknown): boolean {
  const terms = termsOf(streamIds);
  const create = udb.eventQueries.createIfAbsent ??= prepareCreateQuery(udb.db, 'events', Object.keys(tableSchemas.events), 'ON CONFLICT (eventid) DO NOTHING');
  return udb.db.transaction((): boolean => {
    if (create.run(row).changes === 0) return false;
    for (const term of terms) udb.eventQueries.addTerm.run(term);
    return true;
  })();
}

/**
 * Use only in tests or migration: not safe within a multi-process
 * environment (no retry on SQLITE_BUSY).
 */
UserDatabase.prototype.createEventSync = function (this: UserDatabaseInstance, event: DomainEvent): void {
  const dbEvent = eventsSchema.toDB(event);
  this.logger.debug(`(sync) CREATE event: ${JSON.stringify(dbEvent)}`);
  insertRow(this, dbEvent, event.streamIds);
};

/**
 * @param onlyIfNotTrashed compare-and-set: apply only while the event is still
 *   untrashed, so exactly one of N concurrent callers can flip it. Returns null
 *   for the losers.
 */
UserDatabase.prototype.updateEvent = async function (this: UserDatabaseInstance, eventId: string, eventData: DomainEvent, onlyIfNotTrashed?: boolean): Promise<DomainEvent | null> {
  const dbEvent = eventsSchema.toDB(eventData);
  if (dbEvent.streamIds == null) { dbEvent.streamIds = eventsSchema.ALL_EVENTS_TAG; }

  delete dbEvent.eventid;
  const casClause = onlyIfNotTrashed ? ' AND (trashed IS NULL OR trashed = 0)' : '';
  const queryString = `UPDATE events SET ${Object.keys(dbEvent).map(field => `${field} = @${field}`).join(', ')} WHERE eventid = @eventid${casClause}`;
  dbEvent.eventid = eventId;
  const update = this.db.prepare(queryString);

  let updated = false;
  await concurrentSafeWrite.execute(() => {
    const res = update.run(dbEvent);
    this.logger.debug(`UPDATE events changes: ${res.changes} eventId: ${eventId} event: ${JSON.stringify(dbEvent)}`);
    updated = res.changes === 1;
  });

  // No row changed gives null, never a throw: the PostgreSQL events store's
  // `update` likewise answers false on 0 rows, so cleanup paths that chain
  // update-after-delete don't get spurious "Event not found" 500s.
  if (!updated) return null;
  return eventsSchema.fromDB(dbEvent);
};

/**
 * Read-merge-write in one immediate transaction: `fn` receives the event as
 * stored now and returns the event to write (plus an optional history item),
 * or null to write nothing. The body never yields, so no other writer of this
 * file, in this process or another, can land between the read and the write.
 * @returns the written event, null when `fn` returned null, false when the
 *   event does not exist
 */
UserDatabase.prototype.updateEventAtomic = async function (this: UserDatabaseInstance, eventId: string, fn: (stored: DomainEvent) => { next: DomainEvent, versionItem?: DomainEvent } | null): Promise<DomainEvent | null | false> {
  let out: DomainEvent | null | false = null;
  const run = this.db.transaction(() => {
    const row = this.eventQueries.getById.get(eventId);
    if (row == null) { out = false; return; }
    const res = fn(eventsSchema.fromDB(row));
    if (res == null) { out = null; return; }
    if (res.versionItem != null) this.eventQueries.create.run(eventsSchema.toDB(res.versionItem));
    const dbEvent = eventsSchema.toDB(res.next);
    if (dbEvent.streamIds == null) { dbEvent.streamIds = eventsSchema.ALL_EVENTS_TAG; }
    delete dbEvent.eventid;
    const queryString = `UPDATE events SET ${Object.keys(dbEvent).map(field => `${field} = @${field}`).join(', ')} WHERE eventid = @eventid`;
    dbEvent.eventid = eventId;
    this.db.prepare(queryString).run(dbEvent);
    out = eventsSchema.fromDB(dbEvent);
  });
  // A retry after SQLITE_BUSY re-runs the whole (rolled back) transaction.
  await concurrentSafeWrite.execute(() => { run.immediate(); });
  return out;
};

UserDatabase.prototype.getEventHistory = function (this: UserDatabaseInstance, eventId: string): DomainEvent[] {
  this.logger.debug(`GET event history for: ${eventId}`);
  return this.eventQueries.getHistory.all(eventId).map(eventsSchema.fromDBHistory);
};

/**
 * Up to `limit` event rows in any state (trashed and deleted included, version
 * rows excluded) whose id sorts after `afterId`, in id order (keyset paging).
 * Read with `.all()`, so no statement stays open between pages.
 */
UserDatabase.prototype.getAllStatesPage = function (this: UserDatabaseInstance, afterId: string | null, limit: number): DomainEvent[] {
  return this.db.prepare('SELECT * FROM events WHERE headId IS NULL AND eventid > ? ORDER BY eventid ASC LIMIT ?')
    .all(afterId ?? '', limit)
    .map(eventsSchema.fromDB);
};

const UNSTAMPED = '(created IS NULL OR createdBy IS NULL OR modified IS NULL OR modifiedBy IS NULL)';

/**
 * Up to `limit` event rows missing any tracking property, whose id sorts after
 * `afterId`, in id order (keyset paging). Deleted rows are excluded (the
 * deletion modes clear these columns on purpose), and so are version rows
 * (counted only, see `countUnstampedVersionRows`).
 */
UserDatabase.prototype.getUnstampedPage = function (this: UserDatabaseInstance, afterId: string | null, limit: number): DomainEvent[] {
  return this.db.prepare(`SELECT * FROM events WHERE headId IS NULL AND deleted IS NULL AND ${UNSTAMPED} AND eventid > ? ORDER BY eventid ASC LIMIT ?`)
    .all(afterId ?? '', limit)
    .map(eventsSchema.fromDB);
};

/** Number of version rows (history) missing any tracking property. */
UserDatabase.prototype.countUnstampedVersionRows = function (this: UserDatabaseInstance): number {
  const row = this.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE headId IS NOT NULL AND ${UNSTAMPED}`).get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
};

/**
 * Up to `limit` event rows of `types` whose id sorts after `afterId`, in id
 * order (keyset paging): heads in any state and version rows (with their own
 * id and `headId`). A row that does not read throws, naming it (`rowId`).
 */
UserDatabase.prototype.getRowsOfTypesPage = function (this: UserDatabaseInstance, types: string[], afterId: string | null, limit: number): DomainEvent[] {
  return this.db.prepare(`SELECT * FROM events WHERE type IN (${types.map(() => '?').join(', ')}) AND eventid > ? ORDER BY eventid ASC LIMIT ?`)
    .all(...types, afterId ?? '', limit)
    .map((row) => {
      const rowId = row.eventid;
      try {
        return eventsSchema.fromDB(row);
      } catch (_e) {
        // The parse error quotes the stored text: only the row is named.
        throw Object.assign(new Error('event row not readable'), { name: 'UnreadableRowError', rowId });
      }
    });
};

/**
 * Replace the content and the integrity of one row (head or version row, by
 * its own id) in one immediate transaction; see the store's `_rewriteRowContent`.
 */
UserDatabase.prototype.rewriteRowContent = async function (this: UserDatabaseInstance, rowId: string, rewrite: (row: DomainEvent) => { content: unknown, integrity?: string | null } | null): Promise<boolean> {
  let written = false;
  const run = this.db.transaction(() => {
    written = false;
    const row = this.db.prepare('SELECT * FROM events WHERE eventid = ?').get(rowId);
    if (row == null) return;
    const next = rewrite(eventsSchema.fromDB(row));
    if (next == null) return;
    const res = this.db.prepare('UPDATE events SET content = ?, integrity = ? WHERE eventid = ?')
      .run(next.content == null ? null : JSON.stringify(next.content), next.integrity ?? null, rowId);
    written = res.changes === 1;
  });
  // A retry after SQLITE_BUSY re-runs the whole (rolled back) transaction.
  await concurrentSafeWrite.execute(() => { run.immediate(); });
  return written;
};

UserDatabase.prototype.minimizeEventHistory = async function (this: UserDatabaseInstance, eventId: string, fieldsToRemove: string[]): Promise<void> {
  const minimizeHistoryStatement = `UPDATE events SET ${fieldsToRemove.map(field => `${field} = ${field === 'streamIds' ? '\'' + eventsSchema.ALL_EVENTS_TAG + '\'' : 'NULL'}`).join(', ')} WHERE headId = ?`;
  this.logger.debug(`(async) Minimize event history: ${minimizeHistoryStatement}`);
  await concurrentSafeWrite.execute(() => {
    this.db.prepare(minimizeHistoryStatement).run(eventId);
  });
};

UserDatabase.prototype.deleteEventHistory = async function (this: UserDatabaseInstance, eventId: string): Promise<void> {
  this.logger.debug(`(async) DELETE event history for event id: ${eventId}`);
  await concurrentSafeWrite.execute(() => {
    return this.eventQueries.deleteByHeadId.run(eventId);
  });
};

/**
 * One statement, so all or nothing, a stream query included: its condition
 * reads the full-text index through `rowid IN (SELECT rowid FROM events_fts
 * WHERE streamIds MATCH ?)`, a set SQLite builds before deleting (the delete
 * trigger then updates `events_fts`).
 * @returns how many rows went, `{ changes }`, on every path (as on PostgreSQL)
 */
UserDatabase.prototype.deleteEvents = async function (this: UserDatabaseInstance, params: GetParams): Promise<{ changes: number }> {
  const query = prepareEventsDeleteQuery(params);
  let changes = 0;
  this.logger.debug(`DELETE events: ${query.sql}`);
  await concurrentSafeWrite.execute(() => {
    changes = this.db.prepare(query.sql).run(...query.params).changes;
  });
  if (changes > 0) await rebuildTerms(this);
  return { changes };
};

// -- Retention: removal of an oldest prefix (audit trails) --

/** A prune's condition with a seq ceiling: a record chained above `@ceiling` stays. */
const ABOVE_CEILING_KEPT = ' AND NOT EXISTS (SELECT 1 FROM audit_chain c WHERE c.eventid = events.eventid AND c.seq > @ceiling)';
/** The window's bound (`through`): records after `(@throughTime, @throughId)` in the order `time, eventid` are left out. */
const THROUGH_BOUND = ' AND time <= @throughTime AND (time < @throughTime OR eventid <= @throughId)';
/**
 * With `through` the cutoff is a filter (the unary `+` takes it out of the
 * index choice): the `time` index is then ranged on the window's bound only.
 * With both upper bounds usable SQLite ranged it on the cutoff and filtered
 * the window, so a read that the ceiling kept under its limit walked every
 * index entry older than the cutoff (about 22 ms per million due records and
 * per statement, whatever the window). Same rows.
 */
const prunePrefix = (ceiling: number | null, through: boolean): string =>
  'SELECT rowid, time, eventid FROM events WHERE ' + (through ? '+time < @before' + THROUGH_BOUND : 'time < @before') + (ceiling == null ? '' : ABOVE_CEILING_KEPT) +
  ' ORDER BY time ASC, eventid ASC LIMIT @limit';

/**
 * The oldest prefix of `time < beforeTime` (at most `maxCount` rows, order
 * `time, eventid`; `eventid` compared as bytes): the `time` index, read only.
 * With `ceiling`, the records chained above it are left out, and `unchained`
 * counts the selected records that have no chain row (same selection). With
 * `through` (the last record of a window read before), none after it: the
 * read stops at the window even when the ceiling leaves fewer than
 * `maxCount` records in it.
 */
AuditUserDatabase.prototype.pruneRange = async function (this: UserDatabaseInstance, beforeTime: number, maxCount: number, ceiling: number | null = null, through: { time: number, id: string } | null = null): Promise<{ count: number, first: { time: number, id: string } | null, last: { time: number, id: string } | null, unchained?: number }> {
  const prefix = prunePrefix(ceiling, through != null);
  const extra = { ...(ceiling == null ? {} : { ceiling }), ...(through == null ? {} : { throughTime: through.time, throughId: through.id }) };
  const binds = { before: beforeTime, limit: maxCount, ...extra };
  const counted = ceiling == null
    ? `SELECT count(*) AS n FROM (${prefix})`
    : `SELECT count(*) AS n, coalesce(sum(NOT EXISTS (SELECT 1 FROM audit_chain c WHERE c.eventid = p.eventid)), 0) AS u FROM (${prefix}) p`;
  const row = this.db.prepare(counted).get(binds) as { n: number, u?: number };
  const count = Number(row.n);
  const unchained = ceiling == null ? {} : { unchained: Number(row.u) };
  if (count === 0) return { count: 0, first: null, last: null, ...unchained };
  const first = this.db.prepare(prefix).get({ before: beforeTime, limit: 1, ...extra }) as { time: number, eventid: string };
  const last = this.db.prepare(`SELECT time, eventid FROM (${prefix}) ORDER BY time DESC, eventid DESC LIMIT 1`).get(binds) as { time: number, eventid: string };
  return { count, first: { time: first.time, id: first.eventid }, last: { time: last.time, id: last.eventid }, ...unchained };
};

/**
 * Rows read at most, per term, when looking for a row that still holds it
 * after a removal (`termHeld`): past it the term stays listed.
 */
const TERM_PROBE_MAX_ROWS = 1000;

/**
 * Rows removed by one `pruneThrough` at most, whatever its `limit` (a caller
 * that asks for more calls again): one call is one synchronous block of the
 * event loop, which grows with the batch (the terms of the rows removed).
 * Measured on a trail of 1.74 M records, 965 000 of them left after a
 * removal of 775 000: 500 rows block at most 41 ms, 1000 rows up to 63 ms.
 */
const PRUNE_STATEMENT_MAX_ROWS = 500;

/**
 * Rows removed by one `pruneChainedThrough` at most, whatever its `limit`.
 * The block of one call is mostly the pages it dirties: removed by seq, the
 * records of a restore chained in a scattered time order lie apart in the
 * time and full-text indexes, about ten pages per record (measured on such a
 * trail of 1 M records: 500 rows 65 to 177 ms, 100 rows 21 to 31 ms; on a
 * trail chained in time order 2 to 5 ms per 100 rows).
 */
const PRUNE_CHAINED_STATEMENT_MAX_ROWS = 100;

/**
 * Whether a row of the trail still holds the access / action id `term`, in
 * its stored case: the rows holding its lower-cased token are read through
 * the full-text index, newest first (a removal takes the oldest), until one
 * holds the id. Reaching TERM_PROBE_MAX_ROWS without an answer reads as held:
 * a listed id with no row is harmless, a missing one is not.
 */
function termHeld (udb: UserDatabaseInstance, term: string): boolean {
  const probe = udb.eventQueries.termProbe ??= udb.db.prepare('SELECT streamIds FROM events_fts WHERE streamIds MATCH ? ORDER BY rowid DESC LIMIT ?');
  let read = 0;
  for (const row of probe.iterate('"' + term.toLowerCase().replace(/"/g, '""') + '"', TERM_PROBE_MAX_ROWS) as Iterable<{ streamIds: string | null }>) {
    if (termsOf(row.streamIds).includes(term)) return true;
    read++;
  }
  return read >= TERM_PROBE_MAX_ROWS;
}

/**
 * Removes the oldest rows through `boundary` (order `time, eventid`), at most
 * `limit` (and at most PRUNE_STATEMENT_MAX_ROWS), and their audit chain rows,
 * in one write transaction (safe against the other processes writing this
 * file). The full-text index follows by its trigger. The access / action terms table follows in the same transaction,
 * for the ids of the removed rows only: an id no row holds any more is
 * dropped (`termHeld`). The work is bounded by the batch, not by the trail
 * (a refill of the whole table, `rebuildTerms`, blocked for 0.1 s and more
 * per statement on a large trail).
 */
AuditUserDatabase.prototype.pruneThrough = async function (this: UserDatabaseInstance, boundary: { time: number, id: string }, limit: number, ceiling: number | null = null): Promise<{ removed: number }> {
  let removed = 0;
  // The audit chain rows of the removed records go with them, in the same
  // transaction (the head and the checkpoints are kept); with a ceiling, a
  // record chained above it stays.
  const prefix = 'SELECT rowid FROM events WHERE time <= @time AND (time < @time OR eventid <= @id)' + (ceiling == null ? '' : ABOVE_CEILING_KEPT) +
    ' ORDER BY time ASC, eventid ASC LIMIT @limit';
  const binds = { time: boundary.time, id: boundary.id, limit: Math.min(limit, PRUNE_STATEMENT_MAX_ROWS), ...(ceiling == null ? {} : { ceiling }) };
  const run = this.db.transaction(() => {
    const candidates = new Set<string>();
    for (const row of this.db.prepare(`SELECT streamIds FROM events WHERE rowid IN (${prefix})`).iterate(binds) as Iterable<{ streamIds: string | null }>) {
      for (const term of termsOf(row.streamIds)) candidates.add(term);
    }
    this.db.prepare(`DELETE FROM audit_chain WHERE eventid IN (SELECT eventid FROM events WHERE rowid IN (${prefix}))`).run(binds);
    const changes = this.db.prepare(`DELETE FROM events WHERE rowid IN (${prefix})`).run(binds).changes;
    if (changes > 0) {
      const drop = this.db.prepare(`DELETE FROM ${TERMS_TABLE} WHERE term = ?`);
      for (const term of candidates) if (!termHeld(this, term)) drop.run(term);
    }
    return changes;
  });
  await concurrentSafeWrite.execute(() => { removed = run.immediate(); });
  return { removed };
};

/**
 * Removes the chained records whose chain row is at most `seq` and whose
 * `time` is under `beforeTime`, lowest seq first, at most `limit` (and at
 * most PRUNE_CHAINED_STATEMENT_MAX_ROWS), with their chain rows, in one write
 * transaction; the access / action terms follow as in `pruneThrough`. The
 * chain is read first, in seq order, each record looked up by its unique id
 * (`CROSS JOIN` keeps that order). A chain row whose record is gone, a record
 * not older than `beforeTime`, a record outside the chain, the head and the
 * checkpoints stay. Nothing goes unless a checkpoint of reason `prune` is
 * stored at exactly `seq` (tested in the transaction).
 */
AuditUserDatabase.prototype.pruneChainedThrough = async function (this: UserDatabaseInstance, seq: number, beforeTime: number, limit: number): Promise<{ removed: number }> {
  let removed = 0;
  const binds = { seq, before: beforeTime, limit: Math.min(limit, PRUNE_CHAINED_STATEMENT_MAX_ROWS) };
  const cut = this.db.prepare<{ one: number }>("SELECT 1 AS one FROM audit_checkpoints WHERE seq = ? AND reason = 'prune'");
  const pick = this.db.prepare<{ seq: number, rid: number, streamIds: string | null }>('SELECT c.seq AS seq, e.rowid AS rid, e.streamIds AS streamIds ' +
    'FROM audit_chain c CROSS JOIN events e ON e.eventid = c.eventid WHERE c.seq <= @seq AND e.time < @before ORDER BY c.seq ASC LIMIT @limit');
  const run = this.db.transaction(() => {
    if (cut.get(seq) == null) return 0;
    const rows = pick.all(binds);
    if (rows.length === 0) return 0;
    const candidates = new Set<string>();
    for (const row of rows) for (const term of termsOf(row.streamIds)) candidates.add(term);
    this.db.prepare('DELETE FROM audit_chain WHERE seq IN (SELECT value FROM json_each(?))').run(JSON.stringify(rows.map((r) => r.seq)));
    const changes = this.db.prepare('DELETE FROM events WHERE rowid IN (SELECT value FROM json_each(?))').run(JSON.stringify(rows.map((r) => r.rid))).changes;
    if (changes > 0) {
      const drop = this.db.prepare(`DELETE FROM ${TERMS_TABLE} WHERE term = ?`);
      for (const term of candidates) if (!termHeld(this, term)) drop.run(term);
    }
    return changes;
  });
  await concurrentSafeWrite.execute(() => { removed = run.immediate(); });
  return { removed };
};

// -- Audit summary --

// At most this many rows of the range are aggregated per synchronous window by `summarize`.
let summaryChunkRows = 10_000;

/** Test hook: sets the window size of `summarize`, returns the previous one. */
function _setSummaryChunkRows (rows: number): number {
  const previous = summaryChunkRows;
  summaryChunkRows = rows;
  return previous;
}

/** Test hook: windows run by `summarize` since the module was loaded. */
const _summaryCounters = { windows: 0 };

// `floor(time / slot)`: CAST truncates toward zero, the comparison corrects
// negative non-integral quotients, so the slots are the PostgreSQL engine's.
const SUMMARY_SLOT = 'CAST(time / @slot AS INTEGER) - (CAST(time / @slot AS INTEGER) * @slot > time)';
const SUMMARY_SELECT = `SELECT ${SUMMARY_SLOT} AS slot, json_extract(content, '$.action') AS action, (type = @errorType) AS error`;
// The window's rows, head and non-deleted; the unary `+` keeps the planner on
// the `time` index.
const SUMMARY_WINDOW = ' FROM events WHERE time >= @start AND time < @end AND +headId IS NULL AND +deleted IS NULL';

type SummaryRow = { slot: number, action: unknown, error: number | null, count: number, terms?: string | null };

/**
 * Grouped counts for the audit summary (see the audit storage contract).
 *
 * Never one statement over the whole range: better-sqlite3 is synchronous, so
 * a statement over millions of rows would block the worker. The rows of the
 * range are aggregated in windows of about `summaryChunkRows` on the `time`
 * index, yielding to the event loop between windows and checking the
 * deadline before each one; the groups of successive windows are merged here.
 * A probe (index only) finds the window end strictly above the cursor, so
 * equal times cannot stall it. The work follows the rows of the range, with or
 * without a stream filter. After each yield the handle is checked: a store
 * closed meanwhile (cache eviction, account deletion, restore) gives the
 * interruption error, never a statement on a closed handle.
 *
 * Stream filter: the full-text index is not read. The aggregate also groups
 * by the row's stored stream ids, and a group is kept when one of its
 * space-separated terms equals a requested id, letter case included. The ids
 * never reach SQLite. This is the exact, case-sensitive match `events.get`
 * applies on this engine (stored ids compared whole; the validator admits
 * printable ASCII ids only, holding a letter or a digit), so the summary
 * counts exactly the rows `events.get` lists for the same ids. A filter
 * that is missing or unreadable answers no groups.
 */
UserDatabase.prototype.summarize = async function (this: UserDatabaseInstance, params: SummarizeParams): Promise<SummaryGroup[]> {
  const filter: string[] | null | false = summaryAccessFilter(params.accessStreamIds);
  if (filter === false) return [];
  const wanted = filter === null ? null : new Set(filter);
  const binds = { slot: params.slotSeconds, errorType: SUMMARY_ERROR_TYPE };
  const groups = new Map<string, SummaryGroup>();
  const merge = (rows: SummaryRow[]): void => {
    for (const row of rows) {
      if (wanted !== null && !(row.terms != null && row.terms.split(' ').some((term) => wanted.has(term)))) continue;
      const action = row.action == null ? null : String(row.action);
      const error = row.error === 1;
      const key = row.slot + '|' + error + '|' + (action === null ? '' : '=' + action);
      const group = groups.get(key);
      if (group != null) group.count += Number(row.count);
      else groups.set(key, { slot: Number(row.slot), action, error, count: Number(row.count) });
    }
  };
  const checkDeadline = (): void => {
    if (params.deadline != null && Date.now() >= params.deadline) throw summaryBudgetError();
  };
  const offset = Math.max(summaryChunkRows - 1, 0);
  const db = this.db;
  // The handle may already be closed when it is handed out (evicted or the
  // account deleted while it was being resolved).
  if (!db.open) throw summaryInterruptedError();

  const probe = db.prepare('SELECT time FROM events WHERE time > @cursor AND time < @to ORDER BY time LIMIT 1 OFFSET @offset');
  const aggregate = db.prepare(wanted === null
    ? SUMMARY_SELECT + ', count(*) AS count' + SUMMARY_WINDOW + ' GROUP BY 1, 2, 3'
    : SUMMARY_SELECT + ', streamIds AS terms, count(*) AS count' + SUMMARY_WINDOW + ' GROUP BY 1, 2, 3, 4');
  let cursor = params.fromTime;
  for (;;) {
    checkDeadline();
    _summaryCounters.windows++;
    const next = probe.get({ cursor, to: params.toTime, offset }) as { time: number } | undefined;
    const end = next == null ? params.toTime : next.time;
    merge(aggregate.all({ ...binds, start: cursor, end }) as SummaryRow[]);
    if (next == null) break;
    cursor = end;
    await new Promise(setImmediate);
    if (!db.open) throw summaryInterruptedError();
  }
  return [...groups.values()];
};

// -- Migration methods --

/**
 * Export all raw event rows from the database.
 */
UserDatabase.prototype.exportAllEvents = function (this: UserDatabaseInstance): EventRow[] {
  return this.eventQueries.getAll.all();
};

/**
 * Stream all raw event rows from the database, one at a time, for backup.
 * Async generator so every export producer presents a uniform AsyncIterable;
 * it wraps better-sqlite3's `.iterate()`, whose read lock is released when the
 * consumer exhausts or breaks out of the iteration (the generator forwards
 * `return()` to the inner iterator). Memory stays O(1) in the row count.
 */
UserDatabase.prototype.exportAllEventsStreamed = async function * (this: UserDatabaseInstance): AsyncGenerator<EventRow> {
  for (const row of this.eventQueries.getAll.iterate()) {
    yield row;
  }
};

/**
 * Import raw event rows into the database, in one write transaction. A row
 * whose id is already there (or repeated) makes the import throw with nothing
 * written: a restore targets an empty account (the restore of the account
 * then fails and is cleaned up).
 */
UserDatabase.prototype.importAllEvents = async function (this: UserDatabaseInstance, events: EventRow[]): Promise<void> {
  if (events.length === 0) return;
  await concurrentSafeWrite.execute(() => {
    this.db.transaction(() => {
      for (const event of events) insertRow(this, event, event.streamIds);
    }).immediate();
  });
};

/**
 * Import raw audit rows. A row whose id is already there is skipped, the
 * stored one kept (as the PostgreSQL engine does): a restore onto a trail
 * kept after an erasure adds the backup's rows it lacks.
 */
AuditUserDatabase.prototype.importAllEvents = async function (this: UserDatabaseInstance, events: EventRow[]): Promise<AuditImportResult> {
  if (isPlatformTrail(this.userId)) throw platformTrailImportError();
  const result: AuditImportResult = { imported: 0, linked: 0, chained: this.chain?.on === true, firstSeq: null, lastSeq: null };
  try {
    if (!result.chained) {
      for (const event of events) {
        await concurrentSafeWrite.execute(() => { if (insertRowIfAbsent(this, event, event.streamIds)) result.imported++; });
      }
      return result;
    }
    // One immediate transaction per batch: live writes of this trail (in this
    // process, or another) go between two batches. A batch also stops once it
    // has held the write lock for `auditChainImport.maxMs`.
    const size = Math.max(1, auditChainImport.batchSize);
    let i = 0;
    while (i < events.length) {
      const batch = events.slice(i, i + size);
      let done: ImportBatch | null = null;
      try {
        const run = this.db.transaction(() => linkedImportBatch(this, batch, auditChainImport.maxMs));
        await concurrentSafeWrite.execute(() => { done = run.immediate(); });
      } catch (err) {
        if (err instanceof RowInsertFailure) throw err.failure;
        // The batch rolled back: inserted once outside the chain, never lost.
        let inserted = 0;
        await concurrentSafeWrite.execute(() => {
          inserted = 0;
          this.db.transaction(() => { for (const event of batch) if (insertRowIfAbsent(this, event, event.streamIds)) inserted++; }).immediate();
        });
        result.imported += inserted;
        if (inserted > 0) reportAuditChainTrouble(this.logger, 'unchained', this.userId as string, `${inserted} imported record(s): ` + ((err as Error)?.message ?? String(err)));
        i += batch.length;
        continue;
      }
      const b = done as unknown as ImportBatch;
      i += b.consumed;
      result.imported += b.imported;
      result.linked += b.linked;
      if (b.firstSeq != null) {
        result.firstSeq ??= b.firstSeq;
        result.lastSeq = b.lastSeq;
      }
      if (b.restartReason != null) reportAuditChainTrouble(this.logger, 'restart', this.userId as string, b.restartReason + ', at seq ' + b.firstSeq + ' (import)');
    }
    return result;
  } catch (err) {
    throw withImportResult(err, result);
  }
};

type ImportBatch = { consumed: number, imported: number, linked: number, firstSeq: number | null, lastSeq: number | null, restartReason: string | null };

/**
 * One batch of an import, linked, synchronous, inside one immediate
 * transaction (see `linkedInsert`): each row whose id is not stored yet is
 * inserted, read back and chained with origin `restore` (the first of the
 * batch with origin `restart` when the chain cannot continue); a skipped row
 * is left as it is. A row whose id already has a chain row (its record was
 * gone) is inserted without a new link: that row binds it. The head is
 * written once, when a row was linked. Stops after the row that passes
 * `maxMs` (at least one row); `consumed` says how many rows it went through.
 */
function linkedImportBatch (udb: UserDatabaseInstance, rows: EventRow[], maxMs: number): ImportBatch {
  const userId = udb.userId as string;
  const head = udb.db.prepare<HeadRow>('SELECT * FROM audit_chain_head WHERE id = 1').get();
  const maxSeq = (udb.db.prepare<{ m: number | null }>('SELECT max(seq) AS m FROM audit_chain').get()?.m) ?? null;
  const now = Date.now();
  let preChainCount: number | null = head?.pre_chain_count ?? null;
  let startedMs: number | null = head?.started_ms ?? null;
  let restartReason: string | null = null;
  let seq: number;
  let origin: ChainOrigin = 'restore';
  let prevHash: string;
  if (head == null && maxSeq == null) {
    seq = 1;
    preChainCount = Number(udb.db.prepare<{ n: number }>('SELECT count(*) AS n FROM events').get()?.n ?? 0);
    startedMs = now;
    prevHash = genesisHash(userId, preChainCount, startedMs);
  } else if (head == null || (maxSeq != null && maxSeq > head.seq)) {
    seq = (maxSeq as number) + 1;
    origin = 'restart';
    prevHash = restartHash(userId, seq);
    restartReason = head == null ? 'the head is missing while chain rows exist' : 'the next seq is already taken';
  } else {
    seq = head.seq + 1;
    prevHash = head.row_hash;
  }
  const create = udb.eventQueries.createIfAbsent ??= prepareCreateQuery(udb.db, 'events', Object.keys(tableSchemas.events), 'ON CONFLICT (eventid) DO NOTHING');
  const link = udb.db.prepare('INSERT INTO audit_chain (seq, eventid, origin, prev_hash, row_hash, chain_version) VALUES (?, ?, ?, ?, ?, ?)');
  const readBack = udb.db.prepare('SELECT * FROM events WHERE rowid = ?');
  const hasLink = udb.db.prepare('SELECT 1 FROM audit_chain WHERE eventid = ?');
  let firstSeq: number | null = null;
  let imported = 0;
  let consumed = 0;
  for (const row of rows) {
    if (consumed > 0 && Date.now() - now >= maxMs) break;
    consumed++;
    let rowId: number | bigint;
    try {
      const res = create.run(row);
      if (res.changes === 0) continue;
      rowId = res.lastInsertRowid;
      for (const term of termsOf(row.streamIds)) udb.eventQueries.addTerm.run(term);
    } catch (err) {
      if (isBusy(err)) throw err;
      throw new RowInsertFailure(err);
    }
    imported++;
    if (hasLink.get(row.eventid) != null) continue;
    const stored = readBack.get(rowId) as EventRow;
    const eventId = stored.eventid; // read before `fromDB`, which renames it in place
    const hash = rowHash(seq, origin, prevHash, canonicalAuditRecord(eventsSchema.fromDB(stored)));
    link.run(seq, eventId, origin, prevHash, hash, CHAIN_VERSION);
    firstSeq ??= seq;
    prevHash = hash;
    seq++;
    origin = 'restore';
  }
  if (firstSeq == null) return { consumed, imported, linked: 0, firstSeq: null, lastSeq: null, restartReason: null };
  udb.db.prepare('INSERT INTO audit_chain_head (id, seq, row_hash, pre_chain_count, started_ms, last_checkpoint_seq, last_checkpoint_ms, updated_ms) ' +
    'VALUES (1, @seq, @rowHash, @preChainCount, @startedMs, NULL, NULL, @now) ' +
    'ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, row_hash = excluded.row_hash, updated_ms = excluded.updated_ms')
    .run({ seq: seq - 1, rowHash: prevHash, preChainCount, startedMs, now });
  return { consumed, imported, linked: seq - firstSeq, firstSeq, lastSeq: seq - 1, restartReason };
}

function prepareEventsDeleteQuery (params: GetParams): SqlPart & { usesFullText: boolean } {
  if (params.streams) { throw new Error(`Events DELETE with stream query not supported yet: ${JSON.stringify(params)}`); }
  const tail = prepareQuery(params, true);
  return { ...tail, sql: 'DELETE FROM events ' + tail.sql };
}

/**
 * A column of the events table, for the SQL text: never a value. Anything
 * else is refused (column names cannot be bound).
 */
function column (field: string): string {
  if (!Object.hasOwn(eventsSchema.dbSchema, field)) throw new Error(`Unknown events column: ${JSON.stringify(field)}`);
  return field;
}

/** The value bound for `field`: text, a number, or 0 / 1. */
function bindValue (field: string, value: unknown): unknown {
  switch (eventsSchema.dbSchema[column(field)].coerce) {
    case 'num': {
      const n = typeof value === 'number' ? value : parseFloat(value as string);
      if (Number.isNaN(n)) throw new Error(`Not a number for events column ${field}: ${JSON.stringify(value)}`);
      return n;
    }
    case 'bool': return value ? 1 : 0;
    default: return String(value);
  }
}

// Every value is a bound parameter (`?`); the SQL text holds column names
// (checked by `column`), operators and constants only.
// `usesFullText`: the condition selects its rows through the full-text index
// (the statement then reads the rows of that set, see `prepareEventsGetQuery`).
const converters: Record<string, (content: unknown) => (SqlPart & { usesFullText?: boolean }) | null> = {
  equal: (content: unknown) => {
    const c = content as { field: string, value: unknown };
    const realField = column((c.field === 'id') ? 'eventid' : c.field);
    // Unary `+` keeps the planner off an index for conditions nearly every row
    // meets (not deleted, head version, not trashed). Without statistics it
    // picked those indexes, then scanned and sorted the whole table before
    // `LIMIT`, instead of walking the `time` index and stopping at the limit.
    // `trashed = 1` keeps its index: few rows are trashed, so it is selective.
    const nonSelective = (c.value === null && (realField === 'deleted' || realField === 'headId')) ||
      (realField === 'trashed' && c.value === false);
    const col = nonSelective ? '+' + realField : realField;
    if (c.value === null) return { sql: `${col} IS NULL`, params: [] };
    return { sql: `${col} = ?`, params: [bindValue(realField, c.value)] };
  },
  greater: (content: unknown) => {
    const c = content as { field: string, value: unknown, noIndex?: boolean };
    return { sql: `${c.noIndex === true ? '+' : ''}${column(c.field)} > ?`, params: [bindValue(c.field, c.value)] };
  },
  greaterOrEqual: (content: unknown) => {
    const c = content as { field: string, value: unknown };
    return { sql: `${column(c.field)} >= ?`, params: [bindValue(c.field, c.value)] };
  },
  lowerOrEqual: (content: unknown) => {
    const c = content as { field: string, value: unknown };
    return { sql: `${column(c.field)} <= ?`, params: [bindValue(c.field, c.value)] };
  },
  greaterOrEqualOrNull: (content: unknown) => {
    const c = content as { field: string, value: unknown };
    const col = column(c.field);
    return { sql: `(${col} >= ? OR ${col} IS NULL)`, params: [bindValue(c.field, c.value)] };
  },
  typesList: (content: unknown) => {
    const list = content as string[];
    if (list.length === 0) return null;
    const params: unknown[] = [];
    const lt = list.map((type: string) => {
      const text = String(type);
      // unsupported "*" query for types
      const starPos = text.indexOf('/*');
      if (starPos > 0) {
        // Keep the slash: `note/*` matches `note/...`, never `notebook/...`.
        params.push(escapeLike(text.substring(0, starPos + 1)) + '%');
        return "type LIKE ? ESCAPE '!'";
      }
      params.push(text);
      return 'type = ?';
    });
    return { sql: '(' + lt.join(' OR ') + ')', params };
  },
  streamsQuery: (content: unknown) => {
    const filter = toSQLiteStreamFilter(content as Parameters<typeof toSQLiteStreamFilter>[0]);
    if (filter === null) return null;
    if (filter.fts === null) return filter.exact;
    return {
      sql: `rowid IN (SELECT rowid FROM events_fts WHERE streamIds MATCH ?) AND ${filter.exact.sql}`,
      params: [filter.fts, ...filter.exact.params],
      usesFullText: true
    };
  },
  // The same condition without the full-text set (see `walksTimeIndex`).
  streamsQueryExact: (content: unknown) => {
    const filter = toSQLiteStreamFilter(content as Parameters<typeof toSQLiteStreamFilter>[0]);
    return filter === null ? null : filter.exact;
  },
  jsonCondition: (content: unknown) => {
    return jsonConditionToSql(content as NormalizedCondition);
  }
};

/** `%`, `_` and the escape character `!` match themselves in a `LIKE … ESCAPE '!'` pattern. */
function escapeLike (text: string): string {
  return text.replace(/[!%_]/g, (m) => '!' + m);
}

/**
 * Translate a normalized content/clientData condition to SQL.
 * Matching is strict on JSON types (semantics defined by the reference
 * matcher `matchesConditions`, in utils `eventMatchQuery`, re-exported by
 * storages/shared/contentQueryConditions.ts): `json_type()`
 * guards keep JSON `true` from matching `1` (json_extract maps both to 1)
 * and keep array/object values out of scalar comparisons. The JSON path and
 * every value are bound parameters.
 */
function jsonConditionToSql (condition: NormalizedCondition): SqlPart {
  const col = condition.field === 'clientData' ? 'clientData' : 'content';
  // Segments are grammar-validated ([a-zA-Z0-9_:-]); quoted in the path so
  // ':' and '-' never need json-path escaping rules.
  const jsonPath = condition.path === null
    ? '$'
    : '$' + condition.path.map((segment) => `."${segment}"`).join('');
  const params: unknown[] = [];
  // Each call writes one placeholder and binds its value, in text order.
  const jx = (): string => { params.push(jsonPath); return `json_extract(${col}, ?)`; };
  const jt = (): string => { params.push(jsonPath); return `json_type(${col}, ?)`; };
  const bind = (value: unknown): string => { params.push(value); return '?'; };
  const list = (values: unknown[]): string => values.map(bind).join(', ');

  const eqSql = (value: ScalarValue): string => {
    if (typeof value === 'boolean') return `${jt()} = '${value ? 'true' : 'false'}'`;
    if (typeof value === 'number') return `(${jt()} IN ('integer', 'real') AND ${jx()} = ${bind(value)})`;
    return `(${jt()} = 'text' AND ${jx()} = ${bind(value)})`;
  };

  const sql = ((): string => {
    switch (condition.op) {
      case 'eq':
        return eqSql(condition.value as ScalarValue);
      case 'neq': {
        const present = `${jt()} IS NOT NULL`;
        return `(${present} AND NOT ${eqSql(condition.value as ScalarValue)})`;
      }
      case 'in': {
        const values = condition.value as ScalarValue[];
        const strings = values.filter((v): v is string => typeof v === 'string');
        const numbers = values.filter((v): v is number => typeof v === 'number');
        const booleans = values.filter((v): v is boolean => typeof v === 'boolean');
        const groups: string[] = [];
        if (strings.length > 0) groups.push(`(${jt()} = 'text' AND ${jx()} IN (${list(strings)}))`);
        if (numbers.length > 0) groups.push(`(${jt()} IN ('integer', 'real') AND ${jx()} IN (${list(numbers)}))`);
        if (booleans.includes(true) && booleans.includes(false)) groups.push(`${jt()} IN ('true', 'false')`);
        else if (booleans.length > 0) groups.push(`${jt()} = '${booleans[0] ? 'true' : 'false'}'`);
        return groups.length === 1 ? groups[0] : `(${groups.join(' OR ')})`;
      }
      case 'exists':
        return `${jt()} IS ${condition.value === true ? 'NOT ' : ''}NULL`;
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const sqlOp = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[condition.op];
        return `(${jt()} IN ('integer', 'real') AND ${jx()} ${sqlOp} ${bind(condition.value as number)})`;
      }
      case 'prefix':
        return `(${jt()} = 'text' AND ${jx()} LIKE ${bind(escapeLike(condition.value as string) + '%')} ESCAPE '!')`;
      default:
        throw new Error(`Unsupported JSON condition operator: ${(condition as { op: string }).op}`);
    }
  })();
  return { sql, params };
}

/**
 * The `WHERE` / `ORDER BY` / `LIMIT` / `OFFSET` tail of an events statement
 * and its bound values. `usesFullText`: the condition reads `events_fts`.
 */
function prepareQuery (params: GetParams = { query: [] }, isDelete = false): SqlPart & { usesFullText: boolean } {
  const ands: string[] = [];
  const values: unknown[] = [];
  let usesFullText = false;
  for (const item of params.query) {
    const newCondition = converters[item.type](item.content);
    if (newCondition != null) {
      ands.push(newCondition.sql);
      values.push(...newCondition.params);
      if (newCondition.usesFullText === true) usesFullText = true;
    }
  }

  let queryString = '';
  if (ands.length > 0) {
    queryString += ' WHERE ' + ands.join(' AND ');
  }

  if (!isDelete) {
    const sort = params.options?.sort;
    if (sort) {
      const sorts: string[] = [];
      const entries = Object.entries(sort);
      for (const [field, order] of entries) {
        const orderStr = order > 0 ? 'ASC' : 'DESC';
        sorts.push(`${column(field)} ${orderStr}`);
      }
      // Equal times: rowid in the same direction, so that every plan (a walk of
      // the `time` index, whose trailing key is the rowid, or a sorted rowid
      // set) returns the same rows, and pages cut through a tie group neither
      // repeat nor miss a row.
      const last = entries[entries.length - 1];
      if (last?.[0] === 'time') sorts.push(`rowid ${last[1] > 0 ? 'ASC' : 'DESC'}`);
      queryString += ' ORDER BY ' + sorts.join(', ');
    }
  }

  const paging = pagingClause(params.options?.limit, params.options?.skip);
  return { sql: queryString + paging.sql, params: [...values, ...paging.params], usesFullText };
}

/**
 * `LIMIT` / `OFFSET` as the PostgreSQL engine applies them: a given limit
 * (0 included) caps the rows, and an offset alone needs `LIMIT -1` (no limit),
 * since SQLite has no `OFFSET` without `LIMIT`. Only non-negative integers
 * are applied, bound.
 */
function pagingClause (limit: unknown, skip: unknown): SqlPart {
  const hasLimit = Number.isInteger(limit) && (limit as number) >= 0;
  const hasSkip = Number.isInteger(skip) && (skip as number) > 0;
  const part: SqlPart = { sql: '', params: [] };
  if (hasLimit || hasSkip) { part.sql += ' LIMIT ?'; part.params.push(hasLimit ? limit : -1); }
  if (hasSkip) { part.sql += ' OFFSET ?'; part.params.push(skip); }
  return part;
}

export { UserDatabase, AuditUserDatabase, jsonConditionToSql, _setModifiedProbeCap, _setCandidateProbeCap, _setBoundedWalk, _setSummaryChunkRows, _summaryCounters };
