/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * UserAuditDatabase interface: contract for a single per-user audit database.
 * Covers event CRUD, history, streaming, and audit queries.
 *
 * Use {@link validateUserAuditDatabase} to verify prototype-based instances.
 */

import type { Readable } from 'stream';
import type { StoredEvent } from '../_shared/domain.ts';
import type { AuditChainPosition, AuditChainHead, AuditChainRow, AuditCheckpoint, AuditChainCut, AuditImportResult } from './auditChain.ts';

type QueryClause = { type: string; content: unknown };
type StreamFilter = unknown;

/** Audit events share the stored-event field set; `id` may be absent on
 *  create (engines key audit rows by `eventid`). */
export type AuditEvent = Omit<StoredEvent, 'id'> & { id?: string };

/** Migration payload: raw engine rows; converters are bypassed, so the
 *  shape is engine-specific (snake_case columns on PG). */
export type AuditExportRow = Record<string, unknown>;

interface QueryParams {
  query: QueryClause[];
  options?: { sort?: Record<string, number>, limit?: number, skip?: number };
  streams?: StreamFilter;
}

interface DeleteParams {
  query: QueryClause[];
  streams?: StreamFilter;
  options?: { limit?: number };
}

/** Parameters of {@link UserAuditDatabase.summarize}. */
export interface SummarizeParams {
  /** Inclusive lower bound of `time` (Unix seconds). */
  fromTime: number;
  /** Exclusive upper bound of `time` (Unix seconds). */
  toTime: number;
  /** Width of a slot in seconds, a positive integer: a row falls in slot `floor(time / slotSeconds)`. */
  slotSeconds: number;
  /**
   * Audit stream ids (`access-<id>`) a row must carry at least one of.
   * `undefined` means no stream filter. Any other value must be a non-empty
   * array of strings made only of printable ASCII without space, each holding
   * at least one letter or digit; anything else (empty array, `null`, `*`, a
   * non-string item, a space or a non-ASCII character) DENIES and the result
   * is empty, never "no filter".
   */
  accessStreamIds?: string[];
  /** `Date.now()` value after which the engine gives up with a {@link SUMMARY_BUDGET_ERROR_CODE} error. */
  deadline?: number;
}

/** One group of {@link UserAuditDatabase.summarize}: rows of a slot, method id and outcome. */
export interface SummaryGroup {
  slot: number;
  /** `content.action` of the rows (the method id), or null when absent. */
  action: string | null;
  /** True for rows of type `audit-log/pryv-api-error`. */
  error: boolean;
  count: number;
}

/** `code` of the error `summarize` throws when its deadline is reached. */
export const SUMMARY_BUDGET_ERROR_CODE = 'SUMMARY_BUDGET';

/** The error an engine throws when `summarize` runs past its deadline (match on `code`). */
export function summaryBudgetError (): Error & { code: string } {
  const err = new Error('Audit summary work budget exhausted') as Error & { code: string };
  err.code = SUMMARY_BUDGET_ERROR_CODE;
  return err;
}

/** `code` of the error `summarize` throws when its store was closed while it ran (the caller may retry once). */
export const SUMMARY_INTERRUPTED_ERROR_CODE = 'SUMMARY_INTERRUPTED';

/** The error an engine throws when its store was closed during `summarize` (match on `code`). */
export function summaryInterruptedError (): Error & { code: string } {
  const err = new Error('Audit summary interrupted: the store was closed') as Error & { code: string };
  err.code = SUMMARY_INTERRUPTED_ERROR_CODE;
  return err;
}

/** A position in the order `(time ASC, id ASC)` of a trail: the bound of a prune. */
export interface PruneBoundary {
  time: number;
  id: string;
}

/** What {@link UserAuditDatabase.pruneRange} finds before anything is removed. */
export interface PruneRange {
  /** Records of the prefix, at most the `maxCount` asked for. */
  count: number;
  /** The oldest record of the prefix, null when it is empty. */
  first: PruneBoundary | null;
  /** The newest record of the prefix (the boundary to hand to `pruneThrough`), null when it is empty. */
  last: PruneBoundary | null;
  /**
   * Asked with a `ceiling`: how many records of the prefix have no chain row
   * (outside the audit chain), counted within the same selection. Optional:
   * an engine that does not count them leaves it out (the caller records
   * null); absent without a ceiling.
   */
  unchained?: number;
}

/** Row type counted as an error by `summarize`. */
export const SUMMARY_ERROR_TYPE = 'audit-log/pryv-api-error';

// Printable ASCII without space (0x21..0x7E), with at least one letter or digit.
const SUMMARY_ID_CHARS = /^[\x21-\x7E]+$/;
const SUMMARY_ID_WORD = /[A-Za-z0-9]/;

/**
 * Validates `accessStreamIds` for `summarize`: `undefined` gives `null` (no
 * filter), a usable list is returned as is, and anything else gives `false`
 * (deny: the caller must answer with no groups). An item is usable when it is
 * made only of printable ASCII without space, holds at least one letter or
 * digit, and is not `*`; one unusable item denies the whole call.
 */
export function summaryAccessFilter (accessStreamIds: unknown): string[] | null | false {
  if (accessStreamIds === undefined) return null;
  if (!Array.isArray(accessStreamIds) || accessStreamIds.length === 0) return false;
  for (const id of accessStreamIds) {
    if (typeof id !== 'string' || id === '*' || !SUMMARY_ID_CHARS.test(id) || !SUMMARY_ID_WORD.test(id)) return false;
  }
  return accessStreamIds as string[];
}

// Several methods are sync in the SQLite engine and async in the PG engine:
// the unions below model both; consumers must await.
//
// The answers below are the same on every engine (conformance `[AUDP]`). A
// stream query item (`streams`, or a `streamsQuery` clause) holds exactly one
// non-empty `any` or `not`: an item holding both is refused with an error,
// never read as one of the two.
export interface UserAuditDatabase {
  init (): Promise<void>;
  close (): void;

  getEvents (params: QueryParams): AuditEvent[] | null | Promise<AuditEvent[] | null>;
  getEventsStreamed (params: QueryParams): Readable;
  /** The head row of that id, null when there is none: a history version is never answered. */
  getOneEvent (eventId: string): AuditEvent | null | Promise<AuditEvent | null>;
  /** Every row of the trail: history versions and deleted rows included. */
  countEvents (): number | Promise<number>;

  getAllActions (): Array<{ term: string }> | Promise<Array<{ term: string }>>;
  getAllAccesses (): Array<{ term: string }> | Promise<Array<{ term: string }>>;

  /**
   * Stores one record. With the audit chain on (`AuditStorage.useAuditChain`),
   * the record is linked to the trail in the same transaction (one trail is
   * written by one write at a time, across processes) and the position of the
   * trail is returned; a failure of the record's own insert rolls the link
   * back and throws as without the chain; any other failure of the chain
   * writes the record once outside the chain (never lost) and returns void.
   */
  createEvent (event: AuditEvent): Promise<AuditChainPosition | void>;
  /** Migration copy only: never chained. */
  createEventSync (event: AuditEvent): void;
  /** The event as written; null when no row has that id (nothing written). */
  updateEvent (eventId: string, eventData: AuditEvent): Promise<AuditEvent | null>;

  getEventHistory (eventId: string): AuditEvent[] | Promise<AuditEvent[]>;
  minimizeEventHistory (eventId: string, fieldsToRemove: string[]): Promise<void>;
  deleteEventHistory (eventId: string): Promise<void>;
  /** How many rows went. */
  deleteEvents (params: DeleteParams): Promise<{ changes: number }>;

  /**
   * Counts of head, non-deleted rows with `fromTime <= time < toTime`, grouped
   * by slot, `content.action` and outcome (error type or not). Raw groups only:
   * classes and calendar buckets are computed by the caller, once for every
   * engine. Throws a {@link SUMMARY_BUDGET_ERROR_CODE} error past `deadline`,
   * and a {@link SUMMARY_INTERRUPTED_ERROR_CODE} error when its store is closed
   * while it runs (an engine that reads in several steps). The groups never
   * count a row the engine's `getEvents` would not return for the stream query
   * `[[{ any: accessStreamIds }]]`.
   */
  summarize (params: SummarizeParams): Promise<SummaryGroup[]>;

  // Migration methods: raw rows, converters bypassed
  exportAllEvents (): AuditExportRow[] | Promise<AuditExportRow[]>;
  /**
   * Optional streaming counterpart of exportAllEvents (bounded memory for
   * backup). When present, yields the same raw rows as exportAllEvents. Order
   * is NOT guaranteed: neither runs an ORDER BY, so consumers that care must
   * sort (the conformance check compares as sets). Not in REQUIRED_METHODS: engines may implement only the
   * array form, and consumers feature-detect this method.
   */
  exportAllEventsStreamed? (): AsyncIterable<AuditExportRow>;
  /**
   * Rows whose id is already stored are skipped (the stored row is kept); the
   * others are inserted. Refused (throws, nothing written) on the platform
   * trail: an imported record carries an old time with a new position, which
   * the prune of that trail must never meet.
   *
   * With the audit chain on, every row inserted is linked with origin
   * `restore`, in the order given, under the trail's serialisation, one
   * transaction per batch (`auditChainImport.batchSize`): on a trail with a
   * chain it continues, else it starts there. A failure of the chain step
   * never fails the import: that batch is inserted outside the chain (logged,
   * counted), as a record written live would be. Resolves with what was done
   * (`AuditImportResult`); an engine written before it may resolve void.
   */
  importAllEvents (events: AuditExportRow[]): Promise<AuditImportResult | void>;

  // Retention: removal of an oldest prefix. Optional (feature-detected, not in
  // REQUIRED_METHODS); an engine implements both or neither.
  //
  // ⚑ The only way records of a trail are removed by age. The order is
  // `(time ASC, id ASC)` over every row of the trail (history and deleted rows
  // included; rows without a time are never part of a prefix), and what goes
  // is always a contiguous oldest prefix of it, up to a boundary the caller
  // read beforehand with `pruneRange`: never a selection, but for the seq
  // ceiling of the audit chain (`chainCutThrough`): a record of the prefix
  // chained above the cut stays until a later cut reaches it, so that no
  // chained record is ever kept below a cut. The audit chain of the records
  // stays verifiable after such a cut from the anchor stored at it beforehand
  // (a checkpoint, reason `prune`, over the ceiling, signed only after the
  // range below it was verified); a selective delete would break it. Never add a selective delete for a
  // retention. Only the platform trail is pruned: the trail of an account is
  // never pruned (it goes whole, with its account). A record written between the two calls with a time older than
  // the prefix's first (no writer of a trail backdates: every record takes the
  // time of its write) would be part of the prefix removed.

  /**
   * The oldest records with `time < beforeTime`, at most `maxCount` of them,
   * in the order `(time ASC, id ASC)`: how many, the first and the last. Reads
   * only. With `ceiling` (the cut of `chainCutThrough`), only the records a
   * prune may remove: those outside the audit chain, and those whose chain
   * seq is at most `ceiling` (a record chained above the cut stays), and
   * `unchained`, how many of them have no chain row. With `through` (the
   * last record of a window read before, meaningful with a ceiling), none
   * after it in that order: the read stops at the window even when the
   * ceiling leaves fewer than `maxCount` records in it (an engine that
   * ignores it reads on, through every record older than `beforeTime`, and
   * records beyond the window may then fill the selection up to `maxCount`).
   */
  pruneRange? (beforeTime: number, maxCount: number, ceiling?: number | null, through?: PruneBoundary | null): Promise<PruneRange>;
  /**
   * Removes the oldest records up to and including `boundary` in the order
   * `(time ASC, id ASC)`, at most `limit` of them (the oldest first), in one
   * statement. An engine may remove fewer per call, a bound of its own (one
   * call is one block of a synchronous engine): the caller calls again. The
   * indexes kept beside the records (access and action ids) no longer list a
   * removed record. With `ceiling`, a record whose chain seq is above it is
   * never removed (as `pruneRange`). Returns how many went.
   */
  pruneThrough? (boundary: PruneBoundary, limit: number, ceiling?: number | null): Promise<{ removed: number }>;
  /**
   * Removes the chained records whose chain row is at most `seq` (the cut of
   * a prune, a seq ceiling) AND whose `time` is under `beforeTime`, lowest seq
   * first, at most `limit` of them, with their chain rows, in one statement
   * (an engine may remove fewer per call, as `pruneThrough`: the caller calls
   * again). The time condition is a second lock, not the selection: a record
   * at or below `seq` that is not older than `beforeTime` stays. A chain row
   * whose record is gone, a record outside the chain, the head and the
   * checkpoints are never touched; the indexes kept beside the records follow
   * as in `pruneThrough`. Optional (feature-detected): an engine that chains
   * and prunes has it. Returns how many went.
   */
  pruneChainedThrough? (seq: number, beforeTime: number, limit: number): Promise<{ removed: number }>;

  // Audit chain, read surface of the verifier: all or none (see
  // `AUDIT_CHAIN_READ_METHODS` in AuditStorage.ts). `pruneThrough` also
  // removes the chain rows of the records it removes; the head and the
  // checkpoints are never pruned.

  /** The head of the trail, null when it has none. */
  auditChainHead? (): Promise<AuditChainHead | null>;
  /**
   * Chain rows with `seq > afterSeq` (all of them, whatever their seq, when
   * `afterSeq` is null), in seq order, each with its record as read back
   * (hidden rows included), or null when the record is gone.
   */
  auditChainRows? (afterSeq: number | null, limit: number): Promise<AuditChainRow[]>;
  /** Records without a chain row whose id sorts after `afterId`, in id order (hidden rows included). */
  auditUnchainedRows? (afterId: string | null, limit: number): Promise<AuditEvent[]>;
  /** The stored checkpoints, in seq order. */
  auditCheckpoints? (): Promise<AuditCheckpoint[]>;
  /**
   * Stores a checkpoint of the trail, one per `(seq, reason)`: an existing
   * unsigned one is replaced by a signed one, any other existing one is kept
   * (and returned as `existing`, for the caller to compare). Moves the head's
   * `last_checkpoint_*` forward, when its seq is higher, only when this call
   * stored it. Refuses (throws) a checkpoint whose `(seq, rowHash)` is not a
   * chain row of the trail. Never under the trail's write lock: a chained
   * write is not delayed by it. Returns whether it was stored, and the row
   * found at `(seq, reason)` before it, if any.
   */
  writeCheckpoint? (checkpoint: AuditCheckpoint): Promise<{ stored: boolean, existing?: AuditCheckpoint | null }>;
  /**
   * The cut of a prune, read before anything is removed, as a seq ceiling
   * (see `AuditChainCut`): the prefix is the oldest records up to `boundary`
   * in the order `(time ASC, id ASC)`, at most `count` of them; the ceiling
   * is the chain row just below the lowest seq above `afterSeq` whose record
   * is not in the prefix (the highest chain row above `afterSeq` when all of
   * them are in it), or `afterSeq` when there is none. Null when no record of
   * the prefix is chained.
   */
  chainCutThrough? (boundary: PruneBoundary, count: number, afterSeq?: number): Promise<AuditChainCut | null>;
  /** The chain rows of these records (with each record as read back), in seq order; a record outside the chain is absent. */
  auditChainRowsOf? (eventIds: string[]): Promise<AuditChainRow[]>;
}

const REQUIRED_METHODS: string[] = [
  'init',
  'close',
  'getEvents',
  'getEventsStreamed',
  'getOneEvent',
  'countEvents',
  'getAllActions',
  'getAllAccesses',
  'createEvent',
  'createEventSync',
  'updateEvent',
  'getEventHistory',
  'minimizeEventHistory',
  'deleteEventHistory',
  'deleteEvents',
  'summarize',
  // Migration methods
  'exportAllEvents',
  'importAllEvents'
];

function validateUserAuditDatabase (instance: unknown): UserAuditDatabase {
  for (const method of REQUIRED_METHODS) {
    if (typeof (instance as Record<string, unknown>)[method] !== 'function') {
      throw new Error(`UserAuditDatabase implementation missing method: ${method}`);
    }
  }
  return instance as UserAuditDatabase;
}

export { validateUserAuditDatabase, REQUIRED_METHODS };
