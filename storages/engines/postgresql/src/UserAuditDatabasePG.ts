/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Readable as ReadableType } from 'node:stream';
import type { DatabasePG } from './DatabasePG.ts';

import type { AuditEvent, SummarizeParams, SummaryGroup, PruneBoundary, PruneRange } from '../../../interfaces/auditStorage/UserAuditDatabase.ts';
import type { AuditChainSwitch, AuditChainPosition, AuditChainHead, AuditChainRow, AuditCheckpoint, ChainOrigin, CheckpointReason, UnchainedReason, AuditImportResult } from '../../../interfaces/auditStorage/auditChain.ts';
const require = createRequire(import.meta.url);

const { Readable } = require('stream');
const { UNINDEXED_USER_ERRCODE } = require('./unindexedWritesGuard.ts');
const { COVERED_PREFIX } = require('./auditStreamIndex.ts');
const { summaryBudgetError, summaryAccessFilter, SUMMARY_ERROR_TYPE } = require('../../../interfaces/auditStorage/UserAuditDatabase.ts');
const { isPlatformTrail, platformTrailImportError } = require('../../../interfaces/auditStorage/AuditStorage.ts');
const { CHAIN_VERSION, canonicalAuditRecord, rowHash, genesisHash, restartHash, reportAuditChainTrouble, auditChainQueue, auditChainImport, withImportResult } = require('../../../interfaces/auditStorage/auditChain.ts');

/**
 * Advisory lock of a trail's audit chain: the two-int form, a class of its
 * own (not the users-index guard's), with `hashtext(user_id)`. A hash
 * collision only serialises two trails.
 */
const AUDIT_CHAIN_LOCK_CLASS = 1886550371;
/**
 * The wait budget of one record for the chain (ms), queue wait included: the
 * time spent in the trail's queue is taken off the wait for the trail's lock,
 * and a record whose turn comes with less than `MIN_LOCK_WAIT_MS` left is
 * written outside the chain at once. A record thus spends at most about this
 * long on the chain, however many are queued before it.
 */
let chainLockTimeoutMs = 5000;
const MIN_LOCK_WAIT_MS = 50;
/** At most this many chained writes queued per trail in this process; a write finding it full is written outside the chain at once. */
let chainQueueCap = 1000;

/** Tests only: set the wait budget of a record (ms); returns the previous one. */
function _setAuditChainLockTimeoutTestOnly (ms: number): number {
  if (!Number.isSafeInteger(ms) || ms < 1) throw new Error('lock timeout: a positive whole number of milliseconds');
  const previous = chainLockTimeoutMs;
  chainLockTimeoutMs = ms;
  return previous;
}

/** Tests only: set the queue cap of a trail; returns the previous one. */
function _setAuditChainQueueCapTestOnly (cap: number): number {
  if (!Number.isSafeInteger(cap) || cap < 1) throw new Error('queue cap: a positive whole number');
  const previous = chainQueueCap;
  chainQueueCap = cap;
  return previous;
}

/** SQLSTATE of a unique violation. */
const PG_UNIQUE_VIOLATION = '23505';
/** SQLSTATE of a lock not obtained within `lock_timeout`. */
const PG_LOCK_NOT_AVAILABLE = '55P03';

/** The failure of the record's own insert: never chain trouble, thrown as it is. */
class RowInsertFailure extends Error {
  failure: unknown;
  constructor (failure: unknown) {
    super('audit record insert failed');
    this.failure = failure;
  }
}

/** A BIGINT column (read as text by the driver), or null. */
function bigint (v: unknown): number | null {
  return v == null ? null : Number(v);
}

// SQLSTATE of a statement cancelled by `statement_timeout`.
const PG_QUERY_CANCELED = '57014';

const ALL_EVENTS_TAG = '..';
const IDS_SEPARATOR = ' ';
// Rows fetched per cursor round-trip by the streamed reads. Bounds memory
// without making a large read chatty; not configurable on purpose.
const STREAM_BATCH_SIZE = 1000;
type AuditRow = Record<string, unknown> & { eventid?: string | null; stream_ids?: string | null };
// Query condition: `content` is polymorphic on `type`.
type StreamsQuery = { any?: string[], not?: string[], all?: string[] };
type ComparisonContent = { field?: string; value?: unknown };
type QueryItem =
  | { type: 'equal' | 'greater' | 'greaterOrEqual' | 'lowerOrEqual' | 'greaterOrEqualOrNull'; content: ComparisonContent }
  | { type: 'typesList'; content: string[] }
  // The NORMALISED shape every store receives: an OR of AND-blocks.
  | { type: 'streamsQuery'; content: StreamsQuery[][] };
type Params = { query: QueryItem[]; options?: { sort?: Record<string, number>; limit?: number | string; skip?: number | string }; streams?: unknown };

type LoggerLike = { getLogger (name: string): unknown };

type DbLike = DatabasePG;

type UnindexedUserGuard = { on: boolean };
/** The head row as `row_to_json` gives it (BIGINT columns as JSON numbers). */
type HeadJson = { seq: number, row_hash: string, pre_chain_count: number | null, started_ms: number | null, last_checkpoint_seq: number | null, last_checkpoint_ms: number | null };
type ErrorLogger = { error: (msg: string) => void };
/** node-postgres clients escape a literal for the simple protocol. */
type EscapingClient = { escapeLiteral: (s: string) => string };
/** Whether `audit_event_streams` may be used (see auditStreamIndex.ts). */
type StreamIndexView = { isComplete: () => boolean };
const NO_STREAM_INDEX: StreamIndexView = { isComplete: () => false };

/**
 * The account's id as the reads of the chain compare `user_id` to it: an
 * uncorrelated scalar subquery, planned as a value unknown at plan time. Given
 * the bare parameter, the planner looks the account up in the most common
 * values of `user_id`; an account loaded since the last `ANALYZE` of these
 * shared tables is not there and, when the known accounts fill that list, is
 * estimated at one row: every index starting with `user_id` then costs the
 * same, and a lookup "by the unique key" reads the account's whole chain by
 * `user_id` alone and filters the rest. With this form the planner counts an
 * average account and the two-column index wins in every state.
 */
const ACCOUNT_ID = '(SELECT $1::text)';

/** The trail's head and its highest chained seq, read under the trail's lock before a chained write or an import batch. */
const CHAIN_STATE_OF_TRAIL = `SELECT (SELECT row_to_json(h) FROM audit_chain_head h WHERE h.user_id = ${ACCOUNT_ID}) AS head, ` +
  `(SELECT max(seq) FROM audit_chain WHERE user_id = ${ACCOUNT_ID}) AS max_seq`;

/**
 * The insert of one record. The second form writes nothing for a user id the
 * users index does not hold, and keeps the index entry it found until the
 * insert commits: an account erasure, which removes the entry, waits for it
 * and then removes the record too (see unindexedWritesGuard.ts, which does the
 * same for the other tables with a trigger).
 */
const INSERT_INTO = 'INSERT INTO audit_events (user_id, eventid, head_id, stream_ids, time, deleted, end_time, type, content, description, client_data, integrity, attachments, trashed, created, created_by, modified, modified_by)';
const INSERT_EVENT = INSERT_INTO + `
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`;
const INSERT_EVENT_OF_INDEXED_USER = INSERT_INTO + `
       SELECT $1::text, $2::text, $3::text, $4::text, $5::float8, $6::float8, $7::float8, $8::text, $9::jsonb, $10::text,
              $11::jsonb, $12::text, $13::jsonb, $14::boolean, $15::float8, $16::text, $17::float8, $18::text
       FROM (SELECT 1 FROM users_index WHERE user_id = $1::text FOR KEY SHARE) AS indexed`;

/**
 * Distinct access ids of a user: one descent of the primary key of
 * audit_event_streams each, plus the ids of the records without a time
 * (not indexed there; none is written so by the core, and finding them is a
 * range of `idx_audit_time_id`).
 */
const DISTINCT_ACCESS_TERMS = `
  WITH RECURSIVE terms(term) AS (
    (SELECT stream_id FROM audit_event_streams WHERE user_id = $1 ORDER BY stream_id LIMIT 1)
    UNION ALL
    SELECT (SELECT s.stream_id FROM audit_event_streams s WHERE s.user_id = $1 AND s.stream_id > terms.term ORDER BY s.stream_id LIMIT 1)
    FROM terms WHERE terms.term IS NOT NULL
  )
  SELECT term FROM terms WHERE term IS NOT NULL
  UNION
  SELECT t FROM audit_events a, unnest(string_to_array(a.stream_ids, ' ')) AS t
  WHERE a.user_id = $1 AND a.time IS NULL AND left(t, ${COVERED_PREFIX.length}) = '${COVERED_PREFIX}'`;

class UserAuditDatabasePG {
  /** The write pool: the writes, and every read that returns at once. */
  db: DbLike;
  /**
   * The STREAMED-read pool, for every read that holds a connection for longer
   * than a query: `_streamRows` (the audit read path),
   * `exportAllEventsStreamed` (backup), and the grouped counts of `summarize`
   * (one statement that may scan a long range). Everything else here returns in
   * milliseconds and belongs on the write pool with the writes. See the note in
   * the engine's `createAuditStorage` for why the two are kept apart.
   */
  readDb: DbLike;
  userId: string;
  logger: unknown;
  /** Shared with the storage: whether a record of an unindexed user id is refused. */
  guard: UnindexedUserGuard;
  /** Shared with the storage: whether the index of records by access is complete. */
  streamIndex: StreamIndexView;
  /** Shared with the storage: whether records are chained. */
  chain: AuditChainSwitch;
  /**
   * The chained writes of this trail in this process, one after the other: a
   * busy trail then holds at most one client of the write pool here (the
   * others wait in memory, not on the trail's lock). A failed write does not
   * stop the ones after it.
   */
  chainQueue: Promise<unknown> = Promise.resolve();
  /** Chained writes of this trail queued or running here, and the most seen. */
  chainQueueDepth: number = 0;
  chainQueueDepthMax: number = 0;

  constructor (db: DbLike, userId: string, logger: LoggerLike, readDb?: DbLike, guard: UnindexedUserGuard = { on: false }, streamIndex: StreamIndexView = NO_STREAM_INDEX, chain: AuditChainSwitch = { on: false }) {
    this.db = db;
    this.readDb = readDb ?? db;
    this.userId = userId;
    this.guard = guard;
    this.streamIndex = streamIndex;
    this.chain = chain;
    this.logger = logger.getLogger('audit-user-pg');
  }

  async init (): Promise<void> {
    // No-op: the schema is created by DatabasePG at its first connection.
  }

  close (): void {
    // No-op: connection pool is shared
  }

  async getEvents (params: Params): Promise<AuditEvent[]> {
    params.query.push({ type: 'equal', content: { field: 'deleted', value: null } });
    params.query.push({ type: 'equal', content: { field: 'head_id', value: null } });
    const { sql, values } = buildSelectQuery(this.userId, params, this.streamIndex.isComplete());
    const res = await this.db.query(sql, values);
    return res.rows.map(fromDB);
  }

  getEventsStreamed (params: Params): ReadableType {
    params.query.push({ type: 'equal', content: { field: 'deleted', value: null } });
    params.query.push({ type: 'equal', content: { field: 'head_id', value: null } });
    const { sql, values } = buildSelectQuery(this.userId, params, this.streamIndex.isComplete());
    return this._streamRows(sql, values);
  }

  /**
   * Rows of a query as a real stream: a batch in memory at a time rather than
   * the whole matching set.
   *
   * ⚑ The returned stream OWNS a pooled client until it ends or is destroyed,
   * so whatever consumes it must propagate destroy. On the `events.get` path
   * that is what the `pipeThrough` plumbing guarantees; abandon this stream and
   * the client never comes back, and the audit pool is small.
   */
  _streamRows (sql: string, values: unknown[]): ReadableType {
    const db = this.readDb;
    async function * rows (): AsyncGenerator<AuditEvent> {
      for await (const row of db.queryIterable(sql, values, STREAM_BATCH_SIZE)) {
        yield fromDB(row as AuditRow);
      }
    }
    return Readable.from(rows(), { objectMode: true });
  }

  /** The head row of that id only, never a history version (as on SQLite). */
  async getOneEvent (eventId: string): Promise<AuditEvent | null> {
    const res = await this.db.query(
      'SELECT * FROM audit_events WHERE user_id = $1 AND eventid = $2 AND head_id IS NULL',
      [this.userId, eventId]
    );
    if (res.rows.length === 0) return null;
    return fromDB(res.rows[0]);
  }

  /** Every row of the trail, history versions and deleted rows included (as on SQLite). */
  async countEvents (): Promise<number> {
    const res = await this.db.query(
      'SELECT count(*)::int AS count FROM audit_events WHERE user_id = $1',
      [this.userId]
    );
    return res.rows[0].count as number;
  }

  async getAllActions (): Promise<Array<{ term: string }>> {
    return this._getTermsByPrefix('action-');
  }

  /**
   * The access ids named by the user's records. Once `audit_event_streams` is
   * complete, read from it by one index lookup per distinct id (a skip scan
   * written as a recursive query) instead of reading every record of the
   * user. Same set: the table holds every `access-` term of every record
   * with a time (history and deleted rows included, as below), and the
   * records without one are read directly.
   */
  async getAllAccesses (): Promise<Array<{ term: string }>> {
    if (!this.streamIndex.isComplete()) return this._getTermsByPrefix(COVERED_PREFIX);
    const res = await this.db.query(DISTINCT_ACCESS_TERMS, [this.userId]);
    return res.rows.map((r) => ({ term: String(r.term) }));
  }

  async _getTermsByPrefix (prefix: string): Promise<Array<{ term: string }>> {
    const res = await this.db.query(
      'SELECT DISTINCT unnest(string_to_array(stream_ids, $2)) AS term FROM audit_events WHERE user_id = $1',
      [this.userId, IDS_SEPARATOR]
    );
    return res.rows
      .filter((r): r is { term: string } => typeof r.term === 'string' && r.term.startsWith(prefix))
      .map((r) => ({ term: r.term }));
  }

  /**
   * With the audit chain on, the record is linked in one transaction under
   * the trail's advisory lock (see `_createChained`) and the position of the
   * trail is returned. A failure of the record's own insert (the users-index
   * refusal, a duplicate id, a statement timeout) behaves as without the
   * chain. Any other failure (the lock not obtained in time, a chain table
   * missing) never loses the record: it is written once outside the chain,
   * logged as an error and counted.
   */
  async createEvent (event: AuditEvent): Promise<AuditChainPosition | void> {
    if (this.chain.on !== true) return await this._insertUnchained(event);
    // A full queue: written at once outside the chain, outside the queue.
    if (this.chainQueueDepth >= chainQueueCap) {
      return await this._fallBackUnchained(event, 'the queue of the trail is full (' + chainQueueCap + ' writes)', 'queue-full');
    }
    const queuedAt = Date.now();
    this.chainQueueDepth++;
    if (this.chainQueueDepth > this.chainQueueDepthMax) this.chainQueueDepthMax = this.chainQueueDepth;
    auditChainQueue.depth++;
    if (auditChainQueue.depth > auditChainQueue.maxDepth) auditChainQueue.maxDepth = auditChainQueue.depth;
    const run = this.chainQueue.then(() => this._createChained(event, queuedAt));
    this.chainQueue = run.then(() => {}, () => {});
    try {
      return await run;
    } finally {
      this.chainQueueDepth--;
      auditChainQueue.depth--;
    }
  }

  /** The record of the user id, guarded when the users index is checked. */
  _insertStatement (row: AuditRow): { sql: string, values: unknown[], guarded: boolean } {
    // The platform trail is not an account: never in the users index, and
    // exempted by its exact id only (AuditStorage.ts).
    const guarded = this.guard.on && !isPlatformTrail(this.userId);
    return {
      sql: guarded ? INSERT_EVENT_OF_INDEXED_USER : INSERT_EVENT,
      values: [this.userId, row.eventid, row.head_id, row.stream_ids, row.time, row.deleted, row.end_time, row.type, row.content, row.description, row.client_data, row.integrity, row.attachments, row.trashed, row.created, row.created_by, row.modified, row.modified_by],
      guarded
    };
  }

  _refusal (): Error {
    return Object.assign(new Error(`user id "${this.userId}" is not in the users index: audit record refused`),
      { code: UNINDEXED_USER_ERRCODE, table: 'audit_events' });
  }

  async _insertUnchained (event: AuditEvent): Promise<void> {
    const { sql, values, guarded } = this._insertStatement(toDB(event));
    const res = await this.db.query(sql, values);
    if (guarded && res.rowCount === 0) throw this._refusal();
  }

  async _createChained (event: AuditEvent, queuedAt: number): Promise<AuditChainPosition | void> {
    // The record's budget, its time in the queue taken off.
    const waitMs = Math.floor(chainLockTimeoutMs - (Date.now() - queuedAt));
    if (waitMs < MIN_LOCK_WAIT_MS) {
      return await this._fallBackUnchained(event, 'its wait budget for the chain was spent in the queue of the trail', 'queue-wait');
    }
    const insert = this._insertStatement(toDB(event));
    const userId = this.userId;
    let restartReason: string | null = null;
    let position: AuditChainPosition;
    try {
      position = await this.db.withTransaction(async (client) => {
        // The lock timeout bounds the wait for the trail's lock ONLY: it is
        // back to the default before the record's own insert, whose locks (the
        // users index row, the triggers' advisory locks) wait as they do
        // without the chain. One round trip (simple protocol, the id as an
        // escaped literal).
        await client.query(`SET LOCAL lock_timeout = '${waitMs}ms'; ` +
          `SELECT pg_advisory_xact_lock(${AUDIT_CHAIN_LOCK_CLASS}, hashtext(${(client as unknown as EscapingClient).escapeLiteral(userId)})); ` +
          'SET LOCAL lock_timeout TO DEFAULT');
        // A statement of its own, after the lock: its snapshot sees every write committed before.
        const state = (await client.query(
          CHAIN_STATE_OF_TRAIL, [userId])).rows[0];
        const head = state.head as HeadJson | null;
        const maxSeq = bigint(state.max_seq);
        const now = Date.now();
        let seq: number;
        let origin: ChainOrigin = 'live';
        let prevHash: string;
        let preChainCount: number | null = head?.pre_chain_count ?? null;
        let startedMs: number | null = head?.started_ms ?? null;
        restartReason = null;
        if (head == null && maxSeq == null) {
          seq = 1;
          preChainCount = Number((await client.query('SELECT count(*) AS n FROM audit_events WHERE user_id = $1', [userId])).rows[0].n);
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
        let stored: AuditRow;
        try {
          const res = await client.query(insert.sql + ' RETURNING *', insert.values);
          if (insert.guarded && res.rowCount === 0) throw this._refusal();
          stored = res.rows[0];
        } catch (err) {
          throw new RowInsertFailure(err);
        }
        // Hashed as stored (the row the insert returns), as the verifier reads it.
        const hash = rowHash(seq, origin, prevHash, canonicalAuditRecord(fromDB(stored)));
        await client.query(
          'WITH link AS (INSERT INTO audit_chain (user_id, seq, eventid, origin, prev_hash, row_hash, chain_version) VALUES ($1, $2, $3, $4, $5, $6, $7)) ' +
          'INSERT INTO audit_chain_head (user_id, seq, row_hash, pre_chain_count, started_ms, last_checkpoint_seq, last_checkpoint_ms, updated_ms) ' +
          'VALUES ($1, $2, $6, $8, $9, NULL, NULL, $10) ' +
          'ON CONFLICT (user_id) DO UPDATE SET seq = EXCLUDED.seq, row_hash = EXCLUDED.row_hash, updated_ms = EXCLUDED.updated_ms',
          [userId, seq, stored.eventid, origin, prevHash, hash, CHAIN_VERSION, preChainCount, startedMs, now]);
        return { seq, rowHash: hash, lastCheckpointSeq: head?.last_checkpoint_seq ?? null, lastCheckpointMs: head?.last_checkpoint_ms ?? null, startedMs };
      });
    } catch (err) {
      if (err instanceof RowInsertFailure) throw err.failure;
      const code = (err as { code?: string })?.code;
      await this._fallBackUnchained(event, (err as Error)?.message ?? String(err), code === PG_LOCK_NOT_AVAILABLE ? 'lock-timeout' : 'chain-error');
      return;
    }
    // Counted once committed: a restart rolled back is no restart.
    if (restartReason != null) reportAuditChainTrouble(this.logger as ErrorLogger, 'restart', userId, restartReason + ', at seq ' + position.seq);
    return position;
  }

  /**
   * The record written once outside the chain, counted as such only once it
   * is stored. A failure of that insert is the record's own (the users-index
   * refusal, a duplicate id): thrown as without the chain, nothing counted.
   * One exception, after a failed chained transaction only (`chain-error`):
   * it may have committed with its answer lost (the connection dropped after
   * the commit), so a conflicting id with the record found stored is not
   * reported as failed. On the other paths (`queue-full`, `queue-wait`,
   * `lock-timeout`) nothing was inserted before: a conflict there is a
   * genuine duplicate id.
   */
  async _fallBackUnchained (event: AuditEvent, cause: string, reason: UnchainedReason): Promise<void> {
    try {
      await this._insertUnchained(event);
    } catch (err) {
      const stored = reason === 'chain-error' && (err as { code?: string })?.code === PG_UNIQUE_VIOLATION && event.id != null &&
        (await this.db.query('SELECT 1 FROM audit_events WHERE user_id = $1 AND eventid = $2', [this.userId, event.id])).rows.length > 0;
      if (!stored) throw err;
      reportAuditChainTrouble(this.logger as ErrorLogger, 'unchained', this.userId, cause + '; the record was found stored (the outcome of its chained write is unknown)', reason);
      return;
    }
    reportAuditChainTrouble(this.logger as ErrorLogger, 'unchained', this.userId, cause, reason);
  }

  // -- Audit chain: the read surface of the verifier (on the long-read pool) --

  async auditChainHead (): Promise<AuditChainHead | null> {
    const res = await this.readDb.query('SELECT * FROM audit_chain_head WHERE user_id = $1', [this.userId]);
    const h = res.rows[0];
    if (h == null) return null;
    return {
      seq: Number(h.seq),
      rowHash: String(h.row_hash),
      preChainCount: bigint(h.pre_chain_count),
      startedMs: bigint(h.started_ms),
      lastCheckpointSeq: bigint(h.last_checkpoint_seq),
      lastCheckpointMs: bigint(h.last_checkpoint_ms),
      updatedMs: Number(h.updated_ms)
    };
  }

  /**
   * Chain rows with `seq > afterSeq` (every row, whatever its seq, when
   * `afterSeq` is null), in seq order, each with its record as read back
   * (hidden rows included), or null when the record is gone.
   */
  async auditChainRows (afterSeq: number | null, limit: number): Promise<AuditChainRow[]> {
    const res = await this.readDb.query(CHAIN_ROWS_SELECT + `WHERE c.user_id = ${ACCOUNT_ID} AND ($2::bigint IS NULL OR c.seq > $2::bigint) ORDER BY c.seq ASC LIMIT $3`,
      [this.userId, afterSeq, limit]);
    return res.rows.map(chainRowOf);
  }

  /** The chain rows of these records (each with its record as read back), in seq order. */
  async auditChainRowsOf (eventIds: string[]): Promise<AuditChainRow[]> {
    if (eventIds.length === 0) return [];
    const res = await this.readDb.query(CHAIN_ROWS_OF_SELECT + `WHERE c.user_id = ${ACCOUNT_ID} AND c.eventid = ANY($2::text[]) ORDER BY c.seq ASC`, [this.userId, eventIds]);
    return res.rows.map(chainRowOf);
  }

  /** Records without a chain row whose id sorts after `afterId`, in id order (hidden rows included). */
  async auditUnchainedRows (afterId: string | null, limit: number): Promise<AuditEvent[]> {
    const res = await this.readDb.query(
      `SELECT a.* FROM audit_events a WHERE a.user_id = ${ACCOUNT_ID} AND a.eventid > $2 ` +
      `AND NOT EXISTS (SELECT 1 FROM audit_chain c WHERE c.user_id = ${ACCOUNT_ID} AND c.eventid = a.eventid) ORDER BY a.eventid ASC LIMIT $3`,
      [this.userId, afterId ?? '', limit]);
    return res.rows.map((r) => fromDB(r as AuditRow));
  }

  /** The stored checkpoints, in seq order. */
  async auditCheckpoints (): Promise<AuditCheckpoint[]> {
    const res = await this.readDb.query('SELECT * FROM audit_checkpoints WHERE user_id = $1 ORDER BY seq ASC, reason ASC', [this.userId]);
    return res.rows.map((c) => ({
      seq: Number(c.seq),
      rowHash: String(c.row_hash),
      timeMs: Number(c.time_ms),
      reason: c.reason as CheckpointReason,
      keyId: c.key_id == null ? null : String(c.key_id),
      signature: c.signature == null ? null : String(c.signature)
    }));
  }

  /**
   * Stores a checkpoint and moves the head's last checkpoint forward when it
   * stored it: one statement on the write pool, outside the trail's lock. An
   * existing unsigned row at `(seq, reason)` is replaced by a signed one; any
   * other existing row is kept and returned. Refused when `(seq, rowHash)` is
   * not a chain row of this trail.
   */
  async writeCheckpoint (cp: AuditCheckpoint): Promise<{ stored: boolean, existing: AuditCheckpoint | null }> {
    const res = await this.db.query(
      'WITH ok AS (SELECT 1 FROM audit_chain WHERE user_id = $1 AND seq = $2 AND row_hash = $3), ' +
      'prior AS (SELECT row_hash, time_ms, key_id, signature FROM audit_checkpoints WHERE user_id = $1 AND seq = $2 AND reason = $5), ' +
      'ins AS (INSERT INTO audit_checkpoints (user_id, seq, row_hash, time_ms, reason, key_id, signature) SELECT $1, $2, $3, $4, $5, $6, $7 FROM ok ' +
      'ON CONFLICT (user_id, seq, reason) DO UPDATE SET row_hash = EXCLUDED.row_hash, time_ms = EXCLUDED.time_ms, key_id = EXCLUDED.key_id, ' +
      'signature = EXCLUDED.signature WHERE audit_checkpoints.signature IS NULL AND EXCLUDED.signature IS NOT NULL RETURNING 1), ' +
      'upd AS (UPDATE audit_chain_head SET last_checkpoint_seq = $2, last_checkpoint_ms = $4 WHERE user_id = $1 AND EXISTS (SELECT 1 FROM ins) ' +
      'AND (last_checkpoint_seq IS NULL OR last_checkpoint_seq < $2) RETURNING 1) ' +
      'SELECT (SELECT count(*) FROM ok)::int AS ok, (SELECT count(*) FROM ins)::int AS stored, ' +
      'p.row_hash AS p_row_hash, p.time_ms AS p_time_ms, p.key_id AS p_key_id, p.signature AS p_signature FROM (SELECT 1) one LEFT JOIN prior p ON true',
      [this.userId, cp.seq, cp.rowHash, cp.timeMs, cp.reason, cp.keyId, cp.signature]);
    const r = res.rows[0];
    if (Number(r.ok) === 0) throw new Error(`the checkpoint at seq ${cp.seq} does not match the audit chain of the trail: not stored`);
    const existing: AuditCheckpoint | null = r.p_row_hash == null
      ? null
      : { seq: cp.seq, rowHash: String(r.p_row_hash), timeMs: Number(r.p_time_ms), reason: cp.reason, keyId: r.p_key_id == null ? null : String(r.p_key_id), signature: r.p_signature == null ? null : String(r.p_signature) };
    return { stored: Number(r.stored) > 0, existing };
  }

  /** Migration copy only (as on SQLite): never chained. */
  async createEventSync (event: AuditEvent): Promise<void> {
    return await this._insertUnchained(event);
  }

  async updateEvent (eventId: string, eventData: AuditEvent): Promise<AuditEvent | null> {
    const row = toDB(eventData);
    delete row.eventid;
    if (row.stream_ids == null) row.stream_ids = ALL_EVENTS_TAG;

    const fields = Object.keys(row).filter(k => row[k] !== undefined);
    if (fields.length === 0) return null;

    let idx = 3;
    const setClauses: string[] = [];
    const values: unknown[] = [this.userId, eventId];
    for (const field of fields) {
      setClauses.push(`${field} = $${idx}`);
      values.push(row[field]);
      idx++;
    }

    const res = await this.db.query(
      `UPDATE audit_events SET ${setClauses.join(', ')} WHERE user_id = $1 AND eventid = $2`,
      values
    );
    // No row of that id: null, as on SQLite.
    if ((res as { rowCount?: number | null }).rowCount === 0) return null;

    return fromDB(Object.assign({}, row, { eventid: eventId }));
  }

  async getEventHistory (eventId: string): Promise<AuditEvent[]> {
    const res = await this.db.query(
      'SELECT * FROM audit_events WHERE user_id = $1 AND head_id = $2 ORDER BY modified ASC',
      [this.userId, eventId]
    );
    return res.rows.map(fromDBHistory);
  }

  async minimizeEventHistory (eventId: string, fieldsToRemove: string[]): Promise<void> {
    const setClauses = fieldsToRemove.map((field: string) => {
      const dbField = toDBFieldName(field);
      return dbField === 'stream_ids' ? `${dbField} = '${ALL_EVENTS_TAG}'` : `${dbField} = NULL`;
    });
    if (setClauses.length === 0) return;
    await this.db.query(
      `UPDATE audit_events SET ${setClauses.join(', ')} WHERE user_id = $1 AND head_id = $2`,
      [this.userId, eventId]
    );
  }

  async deleteEventHistory (eventId: string): Promise<void> {
    await this.db.query(
      'DELETE FROM audit_events WHERE user_id = $1 AND head_id = $2',
      [this.userId, eventId]
    );
  }

  async deleteEvents (params: Params): Promise<{ changes: number }> {
    if (params.streams) {
      throw new Error('Events DELETE with stream query not supported yet');
    }
    const { sql, values } = buildDeleteQuery(this.userId, params);
    const res = await this.db.query(sql, values);
    // pg always reports rowCount for DELETE statements.
    return { changes: res.rowCount as number };
  }

  /**
   * Grouped counts for the audit summary, in one statement on the long-read
   * pool (never the write pool, so a summary cannot delay an audit write).
   *
   * ⚑ The stream filter is built by `convertCondition`, the authorization
   * builder `getEvents` uses, never by a matcher of its own. A filter that is
   * missing, unreadable or degrades to "no filter" answers no groups.
   */
  async summarize (params: SummarizeParams): Promise<SummaryGroup[]> {
    const filter = summaryAccessFilter(params.accessStreamIds);
    if (filter === false) return [];
    const values: unknown[] = [this.userId, params.fromTime, params.toTime, params.slotSeconds, SUMMARY_ERROR_TYPE];
    const conditions = ['user_id = $1', 'time >= $2', 'time < $3', 'deleted IS NULL', 'head_id IS NULL'];
    if (filter !== null) {
      const res = convertCondition({ type: 'streamsQuery', content: [[{ any: filter }]] }, values.length + 1, values);
      // null would mean "every row" and FALSE "no row": neither is a filter here.
      if (res == null || res.condition === 'FALSE') return [];
      conditions.push(res.condition);
    }
    const sql = 'SELECT floor(time / $4)::bigint AS slot, content->>\'action\' AS action, (type = $5) AS error, count(*)::int AS count ' +
      'FROM audit_events WHERE ' + conditions.join(' AND ') + ' GROUP BY 1, 2, 3';
    const rows = await this._summaryQuery(sql, values, params.deadline);
    return rows.map((row) => ({
      slot: Number(row.slot),
      action: row.action == null ? null : String(row.action),
      error: row.error === true,
      count: Number(row.count)
    }));
  }

  /**
   * Runs the summary statement with a `statement_timeout` equal to the time
   * left before `deadline`, set with `set_config(..., true)` (the bindable
   * form of `SET LOCAL`) inside a transaction so it never outlives the
   * statement on the pooled connection. A cancelled statement becomes the
   * budget error. The time left is computed once the client is acquired, so
   * a wait for a pool client is deducted; none left, no statement runs.
   */
  async _summaryQuery (sql: string, values: unknown[], deadline?: number): Promise<Array<Record<string, unknown>>> {
    if (deadline == null) return (await this.readDb.query(sql, values)).rows;
    if (deadline - Date.now() < 1) throw summaryBudgetError();
    try {
      return await this.readDb.withTransaction(async (client) => {
        const remaining = Math.floor(deadline - Date.now());
        if (remaining <= 0) throw summaryBudgetError();
        await client.query('SELECT set_config(\'statement_timeout\', $1, true)', [String(remaining)]);
        return (await client.query(sql, values)).rows;
      });
    } catch (err) {
      if ((err as { code?: string }).code === PG_QUERY_CANCELED) throw summaryBudgetError();
      throw err;
    }
  }

  async exportAllEvents (): Promise<AuditRow[]> {
    const res = await this.db.query(
      'SELECT * FROM audit_events WHERE user_id = $1',
      [this.userId]
    );
    return res.rows;
  }

  /**
   * Streaming counterpart of exportAllEvents for bounded-memory backup: yields
   * the same raw rows (converters bypassed), one at a time. Same SELECT, and
   * like it no ORDER BY, so the order is whatever the scan gives.
   *
   * ⚑ On `readDb`, the streamed-read pool, not `db`. Exporting one user's audit
   * set holds a cursor open for the whole collection, which is exactly the
   * long-hold shape the pool split exists for. `bin/backup` is the only caller
   * today and runs as its own process, so nothing can be starved right now;
   * putting it here costs one identifier and keeps "the write pool never holds
   * a long-lived client" true by construction, so an in-process trigger added
   * later cannot regress it.
   */
  async * exportAllEventsStreamed (): AsyncGenerator<AuditRow> {
    yield * this.readDb.queryIterable(
      'SELECT * FROM audit_events WHERE user_id = $1',
      [this.userId],
      STREAM_BATCH_SIZE
    ) as AsyncIterable<AuditRow>;
  }

  /**
   * The oldest prefix of `time < beforeTime` (at most `maxCount` rows, order
   * `time, eventid`): ranges of `idx_audit_time_id`, on the write pool (each
   * statement returns at once). With `ceiling`, `unchained` counts the
   * selected records that have no chain row (same selection). With
   * `through` (the last record of a window read before), none after it in
   * the order `time, eventid`. The account's id is bound as `ACCOUNT_ID`.
   */
  async pruneRange (beforeTime: number, maxCount: number, ceiling: number | null = null, through: PruneBoundary | null = null): Promise<PruneRange> {
    const extra: unknown[] = ceiling == null ? [] : [ceiling];
    const ceilingParam = '$4';
    let bound = '';
    if (through != null) {
      bound = ` AND (time, eventid) <= ($${4 + extra.length}::float8, $${5 + extra.length}::text)`;
      extra.push(through.time, through.id);
    }
    const prefix = `SELECT time, eventid FROM audit_events WHERE user_id = ${ACCOUNT_ID} AND time < $2` + bound + (ceiling == null ? '' : ABOVE_CEILING_KEPT(ceilingParam)) +
      ' ORDER BY time ASC, eventid ASC LIMIT $3';
    const values = [this.userId, beforeTime, maxCount, ...extra];
    const counted = ceiling == null
      ? `SELECT count(*)::int AS count FROM (${prefix}) p`
      : `SELECT count(*)::int AS count, (count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM audit_chain c WHERE c.user_id = ${ACCOUNT_ID} AND c.eventid = p.eventid)))::int AS unchained FROM (${prefix}) p`;
    const row = (await this.db.query(counted, values)).rows[0];
    const count = Number(row.count);
    const unchained = ceiling == null ? {} : { unchained: Number(row.unchained) };
    if (count === 0) return { count: 0, first: null, last: null, ...unchained };
    const first = (await this.db.query(prefix, [this.userId, beforeTime, 1, ...extra])).rows[0];
    const last = (await this.db.query(`SELECT time, eventid FROM (${prefix}) p ORDER BY time DESC, eventid DESC LIMIT 1`, values)).rows[0];
    return { count, first: boundaryOf(first), last: boundaryOf(last), ...unchained };
  }

  /**
   * Removes the oldest rows through `boundary` (order `time, eventid`), at
   * most `limit`, and their audit chain rows, in one statement on the write
   * pool; with `ceiling`, never a row chained above it. The trigger on
   * `audit_events` removes their rows of `audit_event_streams`. The account's
   * id is bound as `ACCOUNT_ID`.
   */
  async pruneThrough (boundary: PruneBoundary, limit: number, ceiling: number | null = null): Promise<{ removed: number }> {
    const res = await this.db.query(
      `WITH gone AS (DELETE FROM audit_events WHERE user_id = ${ACCOUNT_ID} AND eventid IN (` +
      `SELECT eventid FROM audit_events WHERE user_id = ${ACCOUNT_ID} AND (time, eventid) <= ($2::float8, $3::text)` + (ceiling == null ? '' : ABOVE_CEILING_KEPT('$5')) +
      ' ORDER BY time ASC, eventid ASC LIMIT $4) ' +
      `RETURNING eventid), unlinked AS (DELETE FROM audit_chain c USING gone WHERE c.user_id = ${ACCOUNT_ID} AND c.eventid = gone.eventid) ` +
      'SELECT count(*)::int AS removed FROM gone',
      [this.userId, boundary.time, boundary.id, limit, ...(ceiling == null ? [] : [ceiling])]
    );
    return { removed: Number(res.rows[0].removed) };
  }

  /**
   * Removes the chained records whose chain row is at most `seq` and whose
   * `time` is under `beforeTime`, lowest seq first, at most `limit`, with
   * their chain rows, in one statement on the write pool. The chain is read
   * in seq order by its primary key, each record's time by a scalar lookup
   * on the unique key `(user_id, eventid)`; the records go by that key and
   * their chain rows by their seqs (`= ANY` of the picked ones: index probes,
   * where a join with the removed records was planned, with no statistics,
   * as a hash over every chain row of the account). The account's id is
   * bound as `ACCOUNT_ID`: compared to the bare parameter, an account the
   * tables' statistics do not know yet was estimated at one row and each
   * lookup read its whole chain. A chain row whose record is gone (its time
   * reads null), a record not older than `beforeTime`, a record outside the
   * chain, the head and the checkpoints stay. Each call reads again the rows
   * at or below `seq` that do not go (a record gone, or not old enough):
   * bounded by what is left below a cut. Nothing goes unless a checkpoint of
   * reason `prune` is stored at exactly `seq` (tested in the statement).
   */
  async pruneChainedThrough (seq: number, beforeTime: number, limit: number): Promise<{ removed: number }> {
    const res = await this.db.query(
      `WITH pick AS (SELECT c.seq, c.eventid FROM audit_chain c WHERE c.user_id = ${ACCOUNT_ID} AND c.seq <= $2::bigint ` +
      `AND EXISTS (SELECT 1 FROM audit_checkpoints k WHERE k.user_id = ${ACCOUNT_ID} AND k.seq = $2::bigint AND k.reason = 'prune') ` +
      `AND (SELECT a.time FROM audit_events a WHERE a.user_id = ${ACCOUNT_ID} AND a.eventid = c.eventid) < $3::float8 ORDER BY c.seq ASC LIMIT $4), ` +
      `gone AS (DELETE FROM audit_events a WHERE a.user_id = ${ACCOUNT_ID} AND a.eventid = ANY (ARRAY(SELECT eventid FROM pick)) RETURNING a.eventid), ` +
      `unlinked AS (DELETE FROM audit_chain c WHERE c.user_id = ${ACCOUNT_ID} AND c.seq = ANY (ARRAY(SELECT p.seq FROM pick p WHERE p.eventid IN (SELECT eventid FROM gone)))) ` +
      'SELECT count(*)::int AS removed FROM gone',
      [this.userId, seq, beforeTime, limit]
    );
    return { removed: Number(res.rows[0].removed) };
  }

  /**
   * Import raw rows into THIS account's trail, whatever `user_id` a row
   * carries: an exported row keeps the id of the account it was read from,
   * and a crafted backup could name another account or the platform trail.
   * Refused on the platform trail itself.
   */
  async importAllEvents (events: AuditRow[]): Promise<AuditImportResult> {
    if (isPlatformTrail(this.userId)) throw platformTrailImportError();
    const result: AuditImportResult = { imported: 0, linked: 0, chained: this.chain.on === true, firstSeq: null, lastSeq: null };
    try {
      if (!result.chained) {
        for (const event of events) result.imported += await this._importRow(this.db, event) ? 1 : 0;
        return result;
      }
      // One transaction per batch, in the trail's queue: live writes of this
      // trail go between two batches (in this process through the queue, from
      // others through the trail's lock). A batch also stops once it has held
      // the lock for `auditChainImport.maxMs`.
      const size = Math.max(1, auditChainImport.batchSize);
      let i = 0;
      while (i < events.length) {
        const batch = events.slice(i, i + size);
        const run = this.chainQueue.then(() => this._importChainedBatch(batch, result));
        this.chainQueue = run.then(() => {}, () => {});
        i += await run;
      }
      return result;
    } catch (err) {
      throw withImportResult(err, result);
    }
  }

  /** One row imported (`ON CONFLICT DO NOTHING`) through `q`; the row as stored, or null when its id was already there. */
  async _importRow (q: { query: DbLike['query'] }, event: AuditRow): Promise<AuditRow | null> {
    const res = await q.query(INSERT_INTO + `
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
         ON CONFLICT (user_id, eventid) DO NOTHING RETURNING *`,
    [this.userId, event.eventid, event.head_id, event.stream_ids, event.time, event.deleted, event.end_time, event.type, event.content, event.description, event.client_data, event.integrity, event.attachments, event.trashed, event.created, event.created_by, event.modified, event.modified_by]);
    return res.rows[0] ?? null;
  }

  /**
   * One batch of an import, linked in one transaction under the trail's
   * advisory lock (as `_createChained`, waiting at most the lock budget):
   * each row whose id is not stored yet is inserted and chained with origin
   * `restore` (the first of the batch with origin `restart` when the chain
   * cannot continue), the chain rows and the head written once at the end. A
   * row whose id already has a chain row (its record was gone) is inserted
   * without a new link: that row binds it. Stops after the row that passes
   * `auditChainImport.maxMs` (at least one row). A failure of the row's own
   * insert is thrown as without the chain; any other failure rolls the batch
   * back and inserts it outside the chain (logged, counted). Adds what it did
   * to `result`; resolves how many rows it went through.
   */
  async _importChainedBatch (rows: AuditRow[], result: AuditImportResult): Promise<number> {
    const userId = this.userId;
    const maxMs = auditChainImport.maxMs;
    let restartReason: string | null = null;
    let done: { consumed: number, imported: number, linked: number, firstSeq: number | null, lastSeq: number | null };
    try {
      done = await this.db.withTransaction(async (client) => {
        await client.query(`SET LOCAL lock_timeout = '${chainLockTimeoutMs}ms'; ` +
          `SELECT pg_advisory_xact_lock(${AUDIT_CHAIN_LOCK_CLASS}, hashtext(${(client as unknown as EscapingClient).escapeLiteral(userId)})); ` +
          'SET LOCAL lock_timeout TO DEFAULT');
        const state = (await client.query(
          CHAIN_STATE_OF_TRAIL, [userId])).rows[0];
        const head = state.head as HeadJson | null;
        const maxSeq = bigint(state.max_seq);
        const now = Date.now();
        let seq: number;
        let origin: ChainOrigin = 'restore';
        let prevHash: string;
        let preChainCount: number | null = head?.pre_chain_count ?? null;
        let startedMs: number | null = head?.started_ms ?? null;
        restartReason = null;
        if (head == null && maxSeq == null) {
          seq = 1;
          preChainCount = Number((await client.query('SELECT count(*) AS n FROM audit_events WHERE user_id = $1', [userId])).rows[0].n);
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
        // The ids of the batch that already have a chain row: one statement,
        // one probe of the unique key (user_id, eventid) per id of the batch.
        // It runs inside the batch's `maxMs`: a read of the account's chain
        // here grew with the account until each batch imported one row. The
        // account as ACCOUNT_ID (statistics that do not know it); the ids
        // driving a scalar lookup each (no statistics at all: `eventid =
        // ANY(...)` with the account then still read its chain by `user_id`).
        const bound = new Set((await client.query('SELECT t.id FROM unnest($2::text[]) AS t(id) ' +
          `WHERE (SELECT 1 FROM audit_chain c WHERE c.user_id = ${ACCOUNT_ID} AND c.eventid = t.id) IS NOT NULL`,
        [userId, rows.map((r) => r.eventid).filter((id) => id != null)])).rows.map((r) => String(r.id)));
        const links: { seq: number[], eventid: string[], origin: string[], prevHash: string[], rowHash: string[] } = { seq: [], eventid: [], origin: [], prevHash: [], rowHash: [] };
        let consumed = 0;
        let imported = 0;
        for (const row of rows) {
          if (consumed > 0 && Date.now() - now >= maxMs) break;
          consumed++;
          let stored: AuditRow | null;
          try {
            stored = await this._importRow(client as unknown as { query: DbLike['query'] }, row);
          } catch (err) {
            throw new RowInsertFailure(err);
          }
          if (stored == null) continue;
          imported++;
          if (bound.has(String(stored.eventid))) continue;
          const hash = rowHash(seq, origin, prevHash, canonicalAuditRecord(fromDB(stored)));
          links.seq.push(seq);
          links.eventid.push(stored.eventid as string);
          links.origin.push(origin);
          links.prevHash.push(prevHash);
          links.rowHash.push(hash);
          prevHash = hash;
          seq++;
          origin = 'restore';
        }
        if (links.seq.length === 0) {
          restartReason = null;
          return { consumed, imported, linked: 0, firstSeq: null, lastSeq: null };
        }
        await client.query(
          'WITH link AS (INSERT INTO audit_chain (user_id, seq, eventid, origin, prev_hash, row_hash, chain_version) ' +
          'SELECT $1, s, e, o, p, r, $7 FROM unnest($2::bigint[], $3::text[], $4::text[], $5::text[], $6::text[]) AS t(s, e, o, p, r)) ' +
          'INSERT INTO audit_chain_head (user_id, seq, row_hash, pre_chain_count, started_ms, last_checkpoint_seq, last_checkpoint_ms, updated_ms) ' +
          'VALUES ($1, $8, $9, $10, $11, NULL, NULL, $12) ' +
          'ON CONFLICT (user_id) DO UPDATE SET seq = EXCLUDED.seq, row_hash = EXCLUDED.row_hash, updated_ms = EXCLUDED.updated_ms',
          [userId, links.seq, links.eventid, links.origin, links.prevHash, links.rowHash, CHAIN_VERSION, seq - 1, prevHash, preChainCount, startedMs, now]);
        return { consumed, imported, linked: links.seq.length, firstSeq: links.seq[0], lastSeq: seq - 1 };
      });
    } catch (err) {
      if (err instanceof RowInsertFailure) throw err.failure;
      const code = (err as { code?: string })?.code;
      const reason: UnchainedReason = code === PG_LOCK_NOT_AVAILABLE ? 'lock-timeout' : 'chain-error';
      const cause = (err as Error)?.message ?? String(err);
      // The batch rolled back (or its commit's answer was lost: a row already
      // there is skipped): inserted outside the chain, never lost. A row
      // failing here fails the import; those inserted before it are counted.
      let inserted = 0;
      try {
        for (const row of rows) inserted += await this._importRow(this.db, row) ? 1 : 0;
      } finally {
        result.imported += inserted;
        if (inserted > 0) reportAuditChainTrouble(this.logger as ErrorLogger, 'unchained', userId, `${inserted} imported record(s): ` + cause, reason);
      }
      return rows.length;
    }
    result.imported += done.imported;
    result.linked += done.linked;
    if (done.firstSeq != null) {
      result.firstSeq ??= done.firstSeq;
      result.lastSeq = done.lastSeq;
    }
    if (restartReason != null) reportAuditChainTrouble(this.logger as ErrorLogger, 'restart', userId, restartReason + ', at seq ' + done.firstSeq + ' (import)');
    return done.consumed;
  }
}

// -- Schema conversion --

function nullIfUndefined<T> (value: T | undefined): T | null {
  return (typeof value !== 'undefined') ? value : null;
}

function toDB (event: AuditEvent): AuditRow {
  const row: AuditRow = {};
  row.eventid = event.id || null;
  // An empty list is stored like no list (the tag alone), as on SQLite:
  // joined, it would read back as [''].
  if (event.streamIds == null || (Array.isArray(event.streamIds) && event.streamIds.length === 0)) {
    row.stream_ids = ALL_EVENTS_TAG;
  } else {
    if (!Array.isArray(event.streamIds)) throw new Error('streamIds must be an Array');
    row.stream_ids = event.streamIds.join(IDS_SEPARATOR) + IDS_SEPARATOR + ALL_EVENTS_TAG;
  }
  row.time = nullIfUndefined(event.time);
  row.end_time = nullIfUndefined(event.endTime);
  row.deleted = nullIfUndefined(event.deleted);
  row.head_id = nullIfUndefined(event.headId);
  row.type = nullIfUndefined(event.type);
  row.content = event.content != null ? JSON.stringify(event.content) : null;
  row.description = nullIfUndefined(event.description);
  row.client_data = event.clientData != null ? JSON.stringify(event.clientData) : null;
  row.integrity = nullIfUndefined(event.integrity);
  row.attachments = event.attachments != null ? JSON.stringify(event.attachments) : null;
  row.trashed = !!event.trashed;
  row.created = nullIfUndefined(event.created);
  row.created_by = nullIfUndefined(event.createdBy);
  row.modified = nullIfUndefined(event.modified);
  row.modified_by = nullIfUndefined(event.modifiedBy);
  return row;
}

function fromDB (row: AuditRow): AuditEvent {
  const event: AuditEvent = {};
  event.id = row.eventid as string;
  if (row.stream_ids != null) {
    const parts = (row.stream_ids as string).split(IDS_SEPARATOR);
    parts.pop(); // remove trailing ALL_EVENTS_TAG
    if (parts.length > 0) event.streamIds = parts;
  }
  if (row.time != null) event.time = row.time as number;
  if (row.end_time !== undefined) event.endTime = row.end_time as number | null;
  if (row.deleted != null) event.deleted = row.deleted as number;
  if (row.head_id != null) event.headId = row.head_id as string;
  if (row.type != null) event.type = row.type as string;
  if (row.content != null) {
    event.content = typeof row.content === 'string' ? JSON.parse(row.content) : row.content;
  }
  if (row.description != null) event.description = row.description as string;
  if (row.client_data != null) {
    event.clientData = typeof row.client_data === 'string' ? JSON.parse(row.client_data as string) : row.client_data;
  }
  if (row.integrity != null) event.integrity = row.integrity as string;
  if (row.attachments != null) {
    event.attachments = typeof row.attachments === 'string' ? JSON.parse(row.attachments) : row.attachments;
  }
  if (row.trashed === true) event.trashed = true;
  if (row.created != null) event.created = row.created as number;
  if (row.created_by != null) event.createdBy = row.created_by as string;
  if (row.modified != null) event.modified = row.modified as number;
  if (row.modified_by != null) event.modifiedBy = row.modified_by as string;
  return event;
}

/** A chain row joined with its record (null when the record is gone): the select list, then `WHERE ...`. */
const CHAIN_ROWS_SELECT = 'SELECT c.seq AS c_seq, c.eventid AS c_eventid, c.origin AS c_origin, c.prev_hash AS c_prev_hash, c.row_hash AS c_row_hash, ' +
  'c.chain_version AS c_chain_version, a.* FROM audit_chain c LEFT JOIN audit_events a ON a.user_id = c.user_id AND a.eventid = c.eventid ';
/**
 * The same for given records (`auditChainRowsOf`): the record looked up per
 * chain row by the unique key (`OFFSET 0` keeps the lookup a lookup). On
 * tables never analysed the join above was planned as a hash over every
 * record of the account (0.3 to 0.5 s for 20 ids on a trail of 1 to 1.7 M
 * records); a page of `auditChainRows` is a nested loop already.
 */
const CHAIN_ROWS_OF_SELECT = 'SELECT c.seq AS c_seq, c.eventid AS c_eventid, c.origin AS c_origin, c.prev_hash AS c_prev_hash, c.row_hash AS c_row_hash, ' +
  'c.chain_version AS c_chain_version, a.* FROM audit_chain c LEFT JOIN LATERAL (SELECT * FROM audit_events a WHERE a.user_id = c.user_id AND a.eventid = c.eventid OFFSET 0) a ON true ';

function chainRowOf (r: Record<string, unknown>): AuditChainRow {
  return {
    seq: Number(r.c_seq),
    eventId: String(r.c_eventid),
    origin: r.c_origin as ChainOrigin,
    prevHash: String(r.c_prev_hash),
    rowHash: String(r.c_row_hash),
    chainVersion: Number(r.c_chain_version),
    event: r.eventid == null ? null : fromDB(r as AuditRow) as Record<string, unknown>
  };
}

/**
 * A prune's condition with a seq ceiling: a record of `audit_events` chained
 * above it stays (`param`: the ceiling's placeholder). A scalar lookup of the
 * record's chain row by the unique key `(user_id, eventid)` (a record outside
 * the chain reads 0 and goes; a ceiling of 0 keeps every chained record): its
 * plan is one index probe per candidate (the account's id bound as
 * `ACCOUNT_ID`, see there), where a `NOT EXISTS (... seq > ceiling)` could
 * be planned as an anti-join over every chain row above the ceiling.
 */
const ABOVE_CEILING_KEPT = (param: string): string =>
  ` AND COALESCE((SELECT c.seq FROM audit_chain c WHERE c.user_id = ${ACCOUNT_ID} AND c.eventid = audit_events.eventid), 0) <= ${param}::bigint`;

function boundaryOf (row: Record<string, unknown>): PruneBoundary {
  return { time: Number(row.time), id: String(row.eventid) };
}

function fromDBHistory (row: AuditRow): AuditEvent {
  const event = fromDB(row);
  event.id = event.headId!;
  delete event.headId;
  return event;
}

// Map API field names to DB column names
const FIELD_MAP: Record<string, string> = {
  id: 'eventid',
  headId: 'head_id',
  streamIds: 'stream_ids',
  endTime: 'end_time',
  clientData: 'client_data',
  createdBy: 'created_by',
  modifiedBy: 'modified_by'
};

function toDBFieldName (field: string): string {
  return FIELD_MAP[field] || field;
}

// -- Query builders --

/** Comparisons on `time` that are repeated on audit_event_streams.time to bound its range. */
const TIME_BOUND_OPERATORS: Record<string, string> = { equal: '=', greater: '>', greaterOrEqual: '>=', lowerOrEqual: '<=' };

/**
 * The most access ids one read takes from audit_event_streams (one branch of
 * the merge each); above it, the plain statement. Planning grows faster than
 * the branch count (measured on PostgreSQL 16: 80 ids 10 ms, 500 ids 77 ms,
 * 1 000 ids 215 ms), so the cap bounds the planning of one read to about
 * 0.1 s, where the plain statement costs one LIKE per id per record of the
 * trail (500 ids matching nothing on 200 000 records: 34 s).
 */
const MULTI_MAX_IDS = 500;

/** A stream id that is one stored term of the access prefix. */
function isCoveredId (id: unknown): id is string {
  // A space is the stored separator: an id holding one is never a single
  // stored term (the LIKE would match two adjacent terms instead).
  return typeof id === 'string' && id !== '*' && id.startsWith(COVERED_PREFIX) && !id.includes(IDS_SEPARATOR);
}

/**
 * The access stream ids whose rows of audit_event_streams can serve this
 * query in order, or null (then the statement is the plain one). Eligible:
 * exactly one stream query, of exactly one block, a sort on `time` alone, no
 * type filter, and no condition on `time` that a record without a time could
 * meet (those records are not indexed). Then, in this order:
 * - an item of the block naming ONE covered id (a plain id or `{ any: [id] }`):
 *   that id;
 * - else the `{ any: [...] }` item of the block whose ids are all covered,
 *   with 2 to `MULTI_MAX_IDS` distinct ids (the one with the fewest): those
 *   ids. A record the filter accepts names at least one of them, since the
 *   item is one AND member of the only block.
 * The block's other items stay in the filter.
 */
function streamIndexTerms (params: Params): string[] | null {
  const sort = params.options?.sort;
  if (sort == null) return null;
  const sortEntries = Object.entries(sort);
  if (sortEntries.length !== 1 || sortEntries[0][0] !== 'time' || (sortEntries[0][1] !== 1 && sortEntries[0][1] !== -1)) return null;
  const streamItems = params.query.filter((item) => item.type === 'streamsQuery');
  if (streamItems.length !== 1) return null;
  for (const item of params.query) {
    if (item.type === 'streamsQuery') continue;
    // A type filter is served by idx_audit_type: with one, the plain statement
    // reads the records of those types, which can be far fewer than the
    // access's (measured: 7 ms plain, 39 ms through the table, on an access
    // holding 2 % of an account's 200 000 records).
    if (item.type === 'typesList') return null;
    if (item.content?.field !== 'time') continue;
    if (TIME_BOUND_OPERATORS[item.type] == null || item.content.value == null) return null;
  }
  const blocks = streamItems[0].content as unknown;
  if (!Array.isArray(blocks) || blocks.length !== 1 || !Array.isArray(blocks[0])) return null;
  let several: string[] | null = null;
  for (const entry of blocks[0] as unknown[]) {
    let id: unknown = null;
    let any: unknown = null;
    if (typeof entry === 'string') id = entry;
    else if (entry != null && typeof entry === 'object') {
      any = (entry as StreamsQuery).any;
      if (Array.isArray(any) && any.length === 1) id = any[0];
    }
    if (isCoveredId(id)) return [id];
    if (!Array.isArray(any) || any.length < 2 || !any.every(isCoveredId)) continue;
    const ids = [...new Set(any as string[])];
    if (ids.length < 2 || ids.length > MULTI_MAX_IDS) continue;
    if (several == null || ids.length < several.length) several = ids;
  }
  return several;
}

/**
 * `(A) UNION ALL (B)` as a balanced tree of parenthesised pairs, so that the
 * parser's and planner's recursion stays shallow (depth log2 of the branch
 * count) where a left-deep chain would nest once per branch. The planner
 * flattens it into one append of every branch.
 */
function unionAllTree (branches: string[]): string {
  if (branches.length === 1) return '(' + branches[0] + ')';
  const mid = Math.ceil(branches.length / 2);
  return '(' + unionAllTree(branches.slice(0, mid)) + ' UNION ALL ' + unionAllTree(branches.slice(mid)) + ')';
}

/**
 * The SELECT of `getEvents` / `getEventsStreamed`.
 *
 * With `indexComplete` and an eligible query (see `streamIndexTerms`), the
 * candidates come from audit_event_streams, in the primary key's order (for
 * several ids, an ordered merge of their ranges, deduplicated), and
 * each is looked up in audit_events with EVERY condition of the plain
 * statement, the stream filter included: the authorization filter is the
 * same text with the same values, the table only orders and narrows the
 * rows it is applied to. The join on `time` as well as `eventid` drops a
 * stale row of the table (a record whose time changed), and makes the order
 * `time, eventid` of the plain statement.
 *
 * `OFFSET 0` keeps the lateral lookup a subquery run once per candidate.
 * Without it the planner flattens the join and, misled by the LIKE (it
 * estimates a LIKE on an expression as matching almost nothing), may scan
 * audit_events first and look each row up in the table: the walk of the
 * whole trail this table exists to avoid.
 */
function buildSelectQuery (userId: string, params: Params, indexComplete: boolean = false): { sql: string, values: unknown[] } {
  const values: unknown[] = [userId];
  let idx = 2;
  const conditions: string[] = ['user_id = $1'];

  let denied = false;
  for (const item of params.query) {
    const result = convertCondition(item, idx, values);
    if (result) {
      conditions.push(result.condition);
      idx = result.nextIdx;
      if (item.type === 'streamsQuery' && result.condition === 'FALSE') denied = true;
    }
  }

  // A stream filter that denies returns nothing: the plain statement says so
  // without reading any candidate.
  const terms = indexComplete && !denied ? streamIndexTerms(params) : null;
  if (terms != null) {
    // The conditions on `time`, repeated on audit_event_streams.time to bound
    // its range (bound once, after the ids).
    const timeBounds = (): string[] => {
      const bounds: string[] = [];
      for (const item of params.query) {
        const operator = TIME_BOUND_OPERATORS[item.type];
        if (operator == null || (item.content as ComparisonContent)?.field !== 'time') continue;
        values.push((item.content as ComparisonContent).value);
        bounds.push(`time ${operator} $${idx++}`);
      }
      return bounds;
    };
    const direction = (params.options?.sort?.time ?? -1) > 0 ? 'ASC' : 'DESC';
    let sql: string;
    if (terms.length === 1) {
      values.push(terms[0]);
      const candidates = ['user_id = $1', `stream_id = $${idx++}`, ...timeBounds()];
      sql = 'SELECT a.* FROM (SELECT eventid AS s_eventid, time AS s_time FROM audit_event_streams WHERE ' +
        candidates.join(' AND ') + ') s CROSS JOIN LATERAL (SELECT * FROM audit_events WHERE ' + conditions.join(' AND ') +
        ' AND eventid = s.s_eventid AND time = s.s_time OFFSET 0) a' +
        ` ORDER BY s.s_time ${direction}, s.s_eventid ${direction}`;
    } else {
      // Several ids: the key ranges of each, merged in order (each branch is
      // read in the primary key's order, `time, eventid`), a record named by
      // two of them kept once, then looked up exactly as above. No limit in a
      // branch: a key whose record the filter refuses would use a slot.
      //
      // The `ORDER BY` of each branch is what makes the plan a merge. Without
      // it the planner appended every key of every id and sorted them, even
      // on a vacuumed table (measured: 240 ms for a page of 20 next to a
      // dense id); with it each branch is an ordered scan of the primary key
      // and the merge reads about a page of keys. The plan still follows the
      // statistics: on a table not vacuumed yet the planner may sort a dense
      // id's keys, a cost bounded by those keys (never a walk of the trail).
      const idPlaceholders = terms.map((term) => { values.push(term); return `$${idx++}`; });
      const bounds = timeBounds().map((b) => ' AND ' + b).join('');
      const branches = idPlaceholders.map((p) =>
        `SELECT time AS s_time, eventid AS s_eventid FROM audit_event_streams WHERE user_id = $1 AND stream_id = ${p}${bounds}` +
        ` ORDER BY time ${direction}, eventid ${direction}`);
      sql = 'SELECT a.* FROM (SELECT DISTINCT ON (u.s_time, u.s_eventid) u.s_time, u.s_eventid FROM ' + unionAllTree(branches) +
        ` u ORDER BY u.s_time ${direction}, u.s_eventid ${direction}) k CROSS JOIN LATERAL (SELECT * FROM audit_events WHERE ` +
        conditions.join(' AND ') + ' AND eventid = k.s_eventid AND time = k.s_time OFFSET 0) a' +
        ` ORDER BY k.s_time ${direction}, k.s_eventid ${direction}`;
    }
    if (params.options?.limit) sql += ' LIMIT ' + parseInt(String(params.options.limit));
    if (params.options?.skip) sql += ' OFFSET ' + parseInt(String(params.options.skip));
    return { sql, values };
  }

  let sql = 'SELECT * FROM audit_events WHERE ' + conditions.join(' AND ');

  if (params.options?.sort) {
    const sorts: string[] = [];
    const entries = Object.entries(params.options.sort) as Array<[string, number]>;
    for (const [field, order] of entries) {
      sorts.push(`${toDBFieldName(field)} ${order > 0 ? 'ASC' : 'DESC'}`);
    }
    // Records sharing a time: `eventid` in the same direction makes their order
    // independent of the plan (pages read with skip neither repeat nor miss
    // one); `idx_audit_time_id` (user_id, time, eventid) serves it as is.
    const last = entries[entries.length - 1];
    if (last != null && last[0] === 'time') sorts.push(`eventid ${last[1] > 0 ? 'ASC' : 'DESC'}`);
    sql += ' ORDER BY ' + sorts.join(', ');
  }
  if (params.options?.limit) sql += ' LIMIT ' + parseInt(String(params.options.limit));
  if (params.options?.skip) sql += ' OFFSET ' + parseInt(String(params.options.skip));

  return { sql, values };
}

function buildDeleteQuery (userId: string, params: Params): { sql: string, values: unknown[] } {
  const values: unknown[] = [userId];
  let idx = 2;
  const conditions: string[] = ['user_id = $1'];

  for (const item of params.query) {
    const result = convertCondition(item, idx, values);
    if (result) {
      conditions.push(result.condition);
      idx = result.nextIdx;
    }
  }

  return { sql: 'DELETE FROM audit_events WHERE ' + conditions.join(' AND '), values };
}

function convertCondition (item: QueryItem, idx: number, values: unknown[]): { condition: string, nextIdx: number } | null {
  // `field` only exists on comparison items; array-content items resolve to ''.
  const field = toDBFieldName((item.content as ComparisonContent)?.field || '');
  switch (item.type) {
    case 'equal':
      if (item.content.value === null) {
        return { condition: `${field} IS NULL`, nextIdx: idx };
      }
      values.push(item.content.value);
      return { condition: `${field} = $${idx}`, nextIdx: idx + 1 };
    case 'greater':
      values.push(item.content.value);
      return { condition: `${field} > $${idx}`, nextIdx: idx + 1 };
    case 'greaterOrEqual':
      values.push(item.content.value);
      return { condition: `${field} >= $${idx}`, nextIdx: idx + 1 };
    case 'lowerOrEqual':
      values.push(item.content.value);
      return { condition: `${field} <= $${idx}`, nextIdx: idx + 1 };
    case 'greaterOrEqualOrNull':
      values.push(item.content.value);
      return { condition: `(${field} >= $${idx} OR ${field} IS NULL)`, nextIdx: idx + 1 };
    case 'typesList': {
      if (!item.content || item.content.length === 0) return null;
      const parts = item.content.map((type: string) => {
        const starPos = type.indexOf('/*');
        if (starPos > 0) {
          values.push(type.substring(0, starPos + 1) + '%');
          return `type LIKE $${idx++}`;
        }
        values.push(type);
        return `type = $${idx++}`;
      });
      return { condition: `(${parts.join(' OR ')})`, nextIdx: idx };
    }
    case 'streamsQuery': {
      // ⚑ This is an AUTHORIZATION boundary: it is what keeps one access from
      // reading another access's audit trail. Two rules follow from that.
      //
      // 1. The shape is the NORMALISED one every store receives: an OR of
      //    AND-blocks, `[[{any:[…]},{not:[…]}], …]`, not a flat `{any,not}[]`.
      //    Reading it as flat made `any` undefined, produced no conditions, and
      //    returned null, which here means NO FILTER: the caller got every
      //    audit row of the user.
      // 2. Anything not understood must DENY, never fall through to "no
      //    filter". A filter that degrades to "return everything" is the wrong
      //    failure mode for this code.
      // Denying part-way through has to undo the placeholders bound so far:
      // parameters are positional, so a value left in the array with no $n
      // referencing it would shift every later condition onto the wrong value.
      const valuesAtEntry = values.length;
      const idxAtEntry = idx;
      const deny = (): { condition: string, nextIdx: number } => {
        values.length = valuesAtEntry;
        return { condition: 'FALSE', nextIdx: idxAtEntry };
      };

      const blocks = item.content as unknown;
      if (!Array.isArray(blocks) || blocks.length === 0) return deny();

      // Terms are stored space-separated (`a b ..`), so both sides are padded
      // before matching: that anchors each id between separators and stops
      // `access-1` from matching a row holding `other-access-1`, and it matches
      // the first and last terms, which have no separator on one side.
      const likeTerm = (sid: string, negated: boolean): string => {
        // `%` and `_` inside a stream id are LIKE wildcards. Unescaped, asking
        // for `access-%` matches every access: the same disclosure by another
        // route. Escaped the way the events store does it.
        values.push('% ' + sid.replace(/[\\%_]/g, (m) => '\\' + m) + ' %');
        return `(' ' || stream_ids || ' ') ${negated ? 'NOT LIKE' : 'LIKE'} $${idx++} ESCAPE '\\'`;
      };

      const orParts: string[] = [];
      for (const block of blocks) {
        // A bare object (the pre-normalisation shape) is treated as a
        // single-item block rather than rejected.
        const andItems = Array.isArray(block) ? block : [block];
        const andParts: string[] = [];

        for (const entry of andItems) {
          if (typeof entry === 'string') { // a plain stream id
            andParts.push(likeTerm(entry, false));
            continue;
          }
          if (entry == null || typeof entry !== 'object') return deny();

          const any = (entry as StreamsQuery).any;
          const not = (entry as StreamsQuery).not;
          const hasAny = Array.isArray(any) && any.length > 0;
          const hasNot = Array.isArray(not) && not.length > 0;

          // An item holds `any` or `not`, never both: reading one of the two
          // would widen the result. Refused with an error, as on SQLite.
          if (hasAny && hasNot) {
            values.length = valuesAtEntry;
            throw new Error('Stream query item needs exactly one non-empty any or not');
          }
          if (hasAny) {
            // '*' means every stream: no constraint from this item.
            if (!any.includes('*')) {
              andParts.push('(' + any.map((sid) => likeTerm(sid, false)).join(' OR ') + ')');
            }
          } else if (hasNot) {
            for (const sid of not) andParts.push(likeTerm(sid, true));
          } else {
            return deny(); // an item shape we do not understand
          }
        }

        // A block with NO items at all is not "match everything", it is input
        // we cannot read: deny, per the rule above.
        if (andItems.length === 0) return deny();

        // A block whose items are all unconstrained (e.g. `any: ['*']`) does
        // mean everything, so the whole OR means everything and no filter is
        // needed. Rewind first: earlier blocks may already have bound values,
        // and returning null leaves them in the array with no $n referencing
        // them, which shifts every later condition onto the wrong value.
        if (andParts.length === 0) {
          values.length = valuesAtEntry;
          return null;
        }
        orParts.push(andParts.join(' AND '));
      }

      if (orParts.length === 0) return deny();
      // ⚑ The WHOLE disjunction must be parenthesised, not just its members.
      // The caller AND-joins this with `user_id = $1`, and AND binds tighter
      // than OR: `user_id = $1 AND (X) OR (Y)` parses as
      // `(user_id = $1 AND X) OR (Y)`, so the second branch matches rows of
      // EVERY user. That is a cross-user disclosure, worse than the
      // cross-access one this function exists to prevent.
      const disjunction = orParts.map((part) => '(' + part + ')').join(' OR ');
      return { condition: '(' + disjunction + ')', nextIdx: idx };
    }
    default:
      return null;
  }
}

export { UserAuditDatabasePG, fromDB, buildSelectQuery, streamIndexTerms, MULTI_MAX_IDS, AUDIT_CHAIN_LOCK_CLASS, _setAuditChainLockTimeoutTestOnly, _setAuditChainQueueCapTestOnly };
