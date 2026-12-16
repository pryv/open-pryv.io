/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { randomUUID } from 'node:crypto';
import { AuditCheckpointer } from './auditCheckpoints.ts';
import { verifyChainRange, chainRowProblem, unverifiedOf, anchorHolds } from 'storages/interfaces/auditStorage/auditChainVerify.ts';
import type { UnverifiedAnchor, GenesisValues } from 'storages/interfaces/auditStorage/auditChainVerify.ts';
import { countAuditChainPruneRefused } from 'storages/interfaces/auditStorage/auditChain.ts';
import { isPlatformTrail } from 'storages/interfaces/auditStorage/AuditStorage.ts';
import type { AuditCheckpoint, AuditChainHead, AuditChainRow } from 'storages/interfaces/auditStorage/auditChain.ts';

/**
 * The removal of the oldest records of an audit trail, the same code for
 * every kind of trail (the platform trail, an account's trail): what differs
 * is a `TrailKind` (the trail's id, bound into every signature and range
 * check; the method id of the record of a removal; the log label; whether
 * the recorded exports apply; whether a range with chained records missing
 * is cut or refused; the windows of the core).
 *
 * A removal takes an oldest prefix of the trail only (the engine methods
 * `pruneRange` / `pruneThrough`, order `time, id`), and writes the record of
 * the removal in the trail BEFORE anything goes: no record, no removal. A
 * removal that dies between the two leaves a record of a removal that the
 * next one does (a second record): a record that overstates a removal is
 * harmless, a removal without one is what this order prevents. The removed
 * records go nowhere.
 *
 * On a trail that chains, the cut is a seq ceiling (no chained record is
 * kept at or below it), and its anchor (a checkpoint, reason `prune`) is
 * signed only after the range below it was verified as the verifier would.
 * The cut is chosen by seq order, the same code for every kind: from the
 * previous anchor, the chain rows are walked while their records are older
 * than the cutoff; a chained record leaves once every record chained before
 * it, back to the previous cut, is old enough. The chained records go by seq
 * (`pruneChainedThrough`), the records outside the chain by time
 * (`pruneThrough` with the ceiling 0).
 */

/** Bounds of a retention in days (null: kept). Below the floor a typo would empty the trail. */
export const RETENTION_MIN_DAYS = 30;
export const RETENTION_MAX_DAYS = 36500;
/** Below this the boot and bin/check-config.js warn (shorter than a year). */
export const RETENTION_ADVISORY_DAYS = 365;

/** Records removed per statement. */
export const PRUNE_BATCH = 1000;

/** The record of an export by `bin/admin.js audit export` (platform trail). */
export const EXPORTED_METHOD_ID = 'admin.cli.trail.exported';

const DAY_SECONDS = 86400;

/** Whether `value` is a retention the boot accepts (null aside). */
export function isRetentionDays (value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= RETENTION_MIN_DAYS && (value as number) <= RETENTION_MAX_DAYS;
}

/**
 * The latest cut a removal may use (seconds since the epoch: records strictly
 * older go): the retention's, or with no retention (a removal by hand only)
 * the floor of RETENTION_MIN_DAYS.
 */
export function latestCutAllowed (retentionDays: number | null, nowMs: number): number {
  return nowMs / 1000 - (retentionDays ?? RETENTION_MIN_DAYS) * DAY_SECONDS;
}

export type TrailBoundary = { time: number; id: string };
type TrailEvent = { id?: string; time?: number; type?: string; streamIds?: string[]; content?: { record?: { result?: Record<string, unknown> } } };
type TrailQuery = { query: unknown[]; options?: { sort?: Record<string, number>; limit?: number } };
export type PrunableTrail = {
  /**
   * With `ceiling`: only the records a prune may remove (outside the chain, or chained at most that seq), and
   * `unchained`, how many of them are outside the chain (an engine that does not count them leaves it out).
   */
  pruneRange: (beforeTime: number, maxCount: number, ceiling?: number | null, through?: TrailBoundary | null) => Promise<{ count: number; first: TrailBoundary | null; last: TrailBoundary | null; unchained?: number }>;
  pruneThrough: (boundary: TrailBoundary, limit: number, ceiling?: number | null) => Promise<{ removed: number }>;
  /** The trail's ordinary read: the record of a removal is read back, the exports looked up. */
  getEvents: (params: TrailQuery) => TrailEvent[] | null | Promise<TrailEvent[] | null>;
  /** The removal of chained records by seq (an engine that chains): at most `seq`, older than `beforeTime`, lowest seq first. */
  pruneChainedThrough?: (seq: number, beforeTime: number, limit: number) => Promise<{ removed: number }>;
  /** The audit chain of the trail (an engine that chains): the checkpoints, the walk over a range. */
  auditCheckpoints?: () => Promise<AuditCheckpoint[]>;
  writeCheckpoint?: (cp: AuditCheckpoint) => Promise<{ stored: boolean, existing?: AuditCheckpoint | null }>;
  auditChainHead?: () => Promise<AuditChainHead | null>;
  auditChainRows?: (afterSeq: number | null, limit: number) => Promise<AuditChainRow[]>;
  auditChainRowsOf?: (eventIds: string[]) => Promise<AuditChainRow[]>;
};

/**
 * The prune anchor (`result.anchor` of the record of a removal): a
 * checkpoint, reason `prune`, over the cut (a seq ceiling: no chained record
 * is kept at or below it), signed when a key is configured, after the range
 * from the previous anchor up to it was verified (each record's own hash,
 * each link, each stored checkpoint of the range); and what it vouches for
 * below it: `genesis` (the chain was whole from seq 1), `prune-anchor` (it
 * was whole from the previous prune anchor, which vouched in turn), `gap`
 * (records were removed before without an anchor, seqs are missing, a
 * restart broke the chain, or its start values are lost: nothing vouches
 * for them, and no later anchor does either). `unverified`: the earlier prune
 * anchors a signing process could not verify with its own key (unsigned, or
 * signed by another key), inherited from one record to the next; a verifier
 * with keys requires each to be signed by a key it was given.
 */
export type PruneAnchor = AuditCheckpoint & { from: 'genesis' | 'prune-anchor' | 'gap'; unverified?: UnverifiedAnchor[] };
/** At most this many entries in `anchor.unverified`; beyond, the anchor says `from: gap`. */
export const UNVERIFIED_ANCHORS_MAX = 16;
/** The recorded export that holds a removed range (`admin.cli.trail.exported`). */
export type ExportRef = { recordId: string; sha256: string; fromTime: number | null; toTime: number; count: number };

/** What started a removal: the daily pass of the core, or a command run by hand. */
export type PruneTrigger = 'pass' | 'cli';
type PruneRangeResult = { count: number; first: TrailBoundary | null; last: TrailBoundary | null; unchained?: number };

/** What a removal states, from which a kind of trail builds the record of it (`TrailKind.recordOf`). */
export type PruneFacts = {
  retentionDays: number | null;
  /** The cut asked by hand (seconds), when one was. */
  before?: number;
  /** `pruneOnlyExported` on (kinds with exports only). */
  watermark: boolean;
  cutoffTime: number;
  removed: number;
  /** How many of the removed records are outside the audit chain (kinds that count them; null otherwise). */
  unchained: number | null;
  /**
   * The oldest and the newest (`time, id`) of everything the removal states: the records of the window, the chained
   * records taken by seq and the records left at or below the previous anchor (leftovers) included.
   */
  first: TrailBoundary | null;
  last: TrailBoundary | null;
  capped: boolean;
  /** Kinds with exports: the newest recorded export covering the removed records. */
  exportRef: ExportRef | null;
  /** Kinds with exports, `pruneOnlyExported` on: where the recorded exports stop. */
  exportedUntil?: number | null;
  trigger: PruneTrigger;
  anchor: PruneAnchor | null;
};

/** A window of the platform's expiring state, named per core: `prefix + coreId`, held for `ms`. */
export type PruneWindow = { prefix: string; ms: number };

/** What makes a trail's removal its own (see the head of this file). */
export type TrailKind<R> = {
  /** The trail's id: bound into every signature and every range check. */
  trailId: string;
  /** The method id of the record of a removal (written in the trail itself). */
  prunedMethodId: string;
  /**
   * The type of the record of a removal, when the kind has one: the lookup of
   * that record then reads the records of that type only (on PostgreSQL by
   * account and type, not across the whole trail). The type narrows what is
   * read, never what is believed: the record still counts only when it
   * matches the stored checkpoint and its row verifies.
   */
  prunedRecordType?: string;
  /** The words of the log lines (`platform trail retention`). */
  label: string;
  /** The configuration key of the retention, for the log of a refused cut. */
  retentionKey: string;
  /** The recorded exports apply (`exportRef`, `pruneOnlyExported`). */
  exports: boolean;
  /** The record counts the removed records that are outside the audit chain (`unchained`). */
  countsUnchained: boolean;
  /**
   * A range with chained records missing between the previous anchor (or seq
   * 1) and the cut: refused (nothing written, nothing removed, class
   * `seq-gap`), or cut with its anchor `from: gap` (a finding for good).
   */
  refuseGaps: boolean;
  /** The day window (a trigger `pass` only) and the run window, taken per core; null: none taken here (the caller holds its own). */
  windows: { day: PruneWindow; run: PruneWindow } | null;
  /** Statements per removal, at most. */
  maxBatches: number;
  /** The record of the removal, from what it states. */
  recordOf: (facts: PruneFacts) => R;
};

/**
 * A turn of the event loop. On an engine that answers synchronously (SQLite)
 * the steps of a removal are joined by microtasks only: without it, the reads
 * before the first removal would run as one block. Awaited after each page of
 * chain rows the removal reads and between its steps; nothing a check relies
 * on is held across it (the cut is a seq ceiling fixed before the range is
 * verified, the record is found by its place in the chain, the run window
 * keeps a second run out).
 */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The trail's chain rows after `afterSeq`, the loop given back after each page. */
function yieldingRows (trail: PrunableTrail): (afterSeq: number, limit: number) => Promise<AuditChainRow[]> {
  const read = trail.auditChainRows!.bind(trail) as (afterSeq: number, limit: number) => Promise<AuditChainRow[]>;
  return async (afterSeq, limit) => {
    const rows = await read(afterSeq, limit);
    await turn();
    return rows;
  };
}

/** Records read at most when looking for a removal record or a covering export. */
const READ_BACK_LIMIT = 20;
const EXPORT_LOOKUP_LIMIT = 100;

/** The newest records of a method id in the trail (of that type only, when one is given), newest first. */
async function newestOf (trail: PrunableTrail, methodId: string, limit: number, type?: string): Promise<TrailEvent[]> {
  const query: unknown[] = [{ type: 'streamsQuery', content: [[{ any: ['action-' + methodId] }]] }];
  if (type != null) query.push({ type: 'typesList', content: [type] });
  return (await trail.getEvents({ query, options: { sort: { time: -1 }, limit } })) ?? [];
}

/** Chain rows read at most (in pages of READ_BACK_PAGE) after the head read before a write, to find the record it wrote. */
const READ_BACK_PAGE = 1000;
const READ_BACK_PAGES = 10;

/**
 * The record of a removal (method id `methodId`) among the chain rows
 * written after seq `afterSeq` (null: the trail had no chain), whose record
 * `matches`: found by its place in the chain, not by its time (whoever
 * writes the store chooses the times). Null when none is.
 */
async function chainedSince (trail: PrunableTrail, methodId: string, afterSeq: number | null, matches: (e: TrailEvent) => boolean): Promise<{ event: TrailEvent } | null> {
  if (typeof trail.auditChainRows !== 'function') return null;
  let cursor = afterSeq;
  for (let i = 0; i < READ_BACK_PAGES; i++) {
    const page = await trail.auditChainRows(cursor, READ_BACK_PAGE);
    await turn();
    for (const row of page) {
      const e = row.event as TrailEvent | null | undefined;
      if (e != null && Array.isArray(e.streamIds) && e.streamIds.includes('action-' + methodId) && matches(e)) return { event: e };
    }
    if (page.length < READ_BACK_PAGE) return null;
    const last = page[page.length - 1].seq;
    if (cursor != null && !(last > cursor)) return null;
    cursor = last;
  }
  return null;
}

const sameBoundary = (a: unknown, b: TrailBoundary | null): boolean =>
  b != null && a != null && typeof a === 'object' && (a as TrailBoundary).time === b.time && (a as TrailBoundary).id === b.id;

/** Whether the anchor read back is the one written (both null, or the same checkpoint, `from` and `unverified`). */
function sameAnchor (a: unknown, b: PruneAnchor | null): boolean {
  if (b == null) return a == null;
  const x = a as Partial<PruneAnchor> | null;
  return x != null && typeof x === 'object' && x.seq === b.seq && x.rowHash === b.rowHash && x.signature === b.signature && x.from === b.from &&
    JSON.stringify(x.unverified ?? []) === JSON.stringify(b.unverified ?? []);
}

/**
 * Prune records read at most when looking for the one that holds the previous
 * anchor (one per pass: decades of daily passes). The read is ordered by
 * time, which whoever writes the store chooses: a full window concludes
 * nothing (the record is then unknown, `from: gap`).
 */
const ANCHOR_LOOKUP_LIMIT = 10000;
let anchorLookupLimit = ANCHOR_LOOKUP_LIMIT;

/** Tests only: the lookup window of the previous anchor's record; returns the previous one. */
export function _setAnchorLookupLimitTestOnly (limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('anchor lookup limit: a positive whole number');
  const previous = anchorLookupLimit;
  anchorLookupLimit = limit;
  return previous;
}

/**
 * A prune's anchor cannot be signed: the range below it, a record left at or
 * below the previous anchor, or the record of the previous anchor, fails its
 * check, or (a kind that refuses gaps) chained records are missing from the
 * range. `reason`: the class of the first failure, or `chain-unreadable`;
 * `seq`: the seq of the first failure (null: none read).
 */
class PruneRefused extends Error {
  reason: string;
  seq: number | null;
  constructor (reason: string, seq: number | null, message: string) {
    super(message);
    this.reason = reason;
    this.seq = seq;
  }
}

/** Chain rows read per page when checking the rows left at or below the previous anchor. */
const BELOW_ANCHOR_PAGE = 1000;

/**
 * The chain rows left at or below the previous prune anchor `anchorSeq` (the
 * rest of a removal that stopped before its end, or rows whoever writes the
 * store put there): a removal takes their records without a cut of their own,
 * so each one's own hash is checked first (its version, its record as stored).
 * A row whose record is gone has nothing to remove: the verifier reports it.
 * Throws `PruneRefused` at the first failure. Returns how many of them have
 * a record older than `cutoffTime` (they go with this removal), and the
 * oldest and newest of those in the order `time, id`.
 */
async function checkRowsAtOrBelow (trail: PrunableTrail, anchorSeq: number, cutoffTime: number): Promise<{ count: number, span: Span }> {
  if (typeof trail.auditChainRows !== 'function') {
    throw new PruneRefused('chain-unreadable', null, 'the audit storage cannot read the chain of the trail: the records left at or below the previous prune anchor cannot be checked');
  }
  const due = { count: 0, span: null as Span };
  let cursor = 0;
  for (;;) {
    const page = await trail.auditChainRows(cursor, BELOW_ANCHOR_PAGE);
    await turn();
    for (const row of page) {
      if (!(row.seq <= anchorSeq)) return due;
      if (row.event == null) continue;
      const problem = chainRowProblem(row);
      if (problem != null) {
        throw new PruneRefused(problem.class, row.seq, `a record left at or below the previous prune anchor (seq ${anchorSeq}), which this removal would take, ` +
          `fails its check: seq ${row.seq}: ${problem.class}: ${problem.message}`);
      }
      const time = timeOf(row);
      if (time != null && time < cutoffTime) {
        due.count++;
        due.span = widen(due.span, { time, id: row.eventId });
      }
    }
    if (page.length < BELOW_ANCHOR_PAGE) return due;
    const last = page[page.length - 1].seq;
    if (!(last > cursor)) return due;
    cursor = last;
  }
}

/** The oldest and the newest of some records, in the order `time, id`; null: none. */
type Span = { first: TrailBoundary, last: TrailBoundary } | null;
const precedes = (a: TrailBoundary, b: TrailBoundary): boolean => a.time < b.time || (a.time === b.time && a.id < b.id);
function widen (span: Span, b: TrailBoundary | null): Span {
  if (b == null) return span;
  if (span == null) return { first: b, last: b };
  return { first: precedes(b, span.first) ? b : span.first, last: precedes(span.last, b) ? b : span.last };
}

/** The time of a chain row's record: null when the record is gone or has no finite time. */
function timeOf (row: AuditChainRow): number | null {
  const t = (row.event as { time?: unknown } | null | undefined)?.time;
  return typeof t === 'number' && Number.isFinite(t) ? t : null;
}

/** Chain rows read per page by the walk of a cut. */
const WALK_PAGE = 1000;

/** The walk of a cut by seq order (`walkChain`). */
type Walk = {
  /** The cut: the last row taken, or the previous anchor's seq (0: none) when none was. */
  seq: number;
  /** The hash of that row; null when no row was taken. */
  rowHash: string | null;
  /** The rows taken (each with a record older than the cutoff). */
  taken: number;
  /** Every seq from the previous anchor up to the cut is in the chain. */
  continuous: boolean;
  /** The oldest and the newest of the records taken. */
  span: Span;
  /** The row the walk stopped at: its record gone, or not older than the cutoff (or with no finite time); null: it stopped on its bound or at the head. */
  stop: { seq: number, time: number | null, gone: boolean } | null;
};

/**
 * The choice of a cut by seq order: the chain rows after `afterSeq` (the
 * previous anchor, or 0), page by page with a turn of the loop after each, at
 * most `bound` of them, taken while each one's record is older than
 * `cutoffTime`. Stops at the first row whose record is gone, has no finite
 * time, or is not old enough (`stop`), at the bound, or at the head. A row
 * that does not follow the one before it (seqs missing) is tested for the
 * stop first; when it is old enough the hole is inside the range: a kind
 * that refuses gaps throws `PruneRefused` (`seq-gap`, the first missing seq),
 * the other goes on, not `continuous`. The times only propose the cut: the
 * range check of the anchor recomputes every row hash, the time included.
 */
async function walkChain (kind: TrailKind<unknown>, trail: PrunableTrail, afterSeq: number, cutoffTime: number, bound: number): Promise<Walk> {
  const walk: Walk = { seq: afterSeq, rowHash: null, taken: 0, continuous: true, span: null, stop: null };
  if (!(bound > 0)) return walk;
  const read = yieldingRows(trail);
  let cursor = afterSeq;
  for (;;) {
    const want = Math.min(WALK_PAGE, bound - walk.taken);
    const page = await read(cursor, want);
    for (const row of page) {
      const time = timeOf(row);
      if (time == null || !(time < cutoffTime)) {
        walk.stop = { seq: row.seq, time, gone: row.event == null };
        return walk;
      }
      if (row.seq !== walk.seq + 1) {
        if (kind.refuseGaps) {
          const seq = walk.seq + 1;
          throw new PruneRefused('seq-gap', seq, `chained records are missing from the audit chain from seq ${seq} up to seq ${row.seq - 1}, inside the range of the cut: ` +
            'they were removed without a prune anchor (by hand, or by a script); a trail with chained records missing is not cut by the retention');
        }
        walk.continuous = false;
      }
      walk.seq = row.seq;
      walk.rowHash = row.rowHash;
      walk.taken++;
      walk.span = widen(walk.span, { time, id: row.eventId });
    }
    if (walk.taken >= bound || page.length < want) return walk;
    cursor = page[page.length - 1].seq;
  }
}

/**
 * A kind that refuses gaps: the first chain row above the previous anchor
 * `afterSeq` (or above 0) must be at `afterSeq + 1`; when it is higher, or
 * when there is none while the head is above `afterSeq`, chained records were
 * removed there without a prune anchor: throws `PruneRefused` (`seq-gap`).
 * Only the bottom of the range, checked at every visit: a hole higher up is
 * met by the walk of the cut that reaches it (`walkChain`), and again by its
 * range check. A trail with no chain row and no head has no chain.
 */
async function refuseGapAbove (trail: PrunableTrail, afterSeq: number): Promise<void> {
  if (typeof trail.auditChainRows !== 'function') {
    throw new PruneRefused('chain-unreadable', null, 'the audit storage cannot read the chain of the trail: the start of the range cannot be checked');
  }
  const [first] = await trail.auditChainRows(afterSeq, 1);
  if (first != null && first.seq === afterSeq + 1) return;
  let found = first != null ? `the first chain row above it is at seq ${first.seq}` : '';
  if (first == null) {
    const head = typeof trail.auditChainHead === 'function' ? await trail.auditChainHead() : null;
    if (head == null || !(head.seq > afterSeq)) return;
    found = `no chain row is left above it, the head is at seq ${head.seq}`;
  }
  const seq = afterSeq + 1;
  throw new PruneRefused('seq-gap', seq, `chained records are missing from the audit chain from seq ${seq} (${found}): ` +
    'they were removed without a prune anchor (by hand, or by a script); a trail with chained records missing is not cut by the retention');
}

const FROMS = new Set(['genesis', 'prune-anchor', 'gap']);

type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string, err?: unknown) => void };
type Signer = Pick<AuditCheckpointer, 'build' | 'verifies' | 'signing'>;

/**
 * What the record of the previous anchor `cp` says (`from`, `unverified`),
 * read from a VERIFIED row, never from an unchecked one: among the records
 * holding that anchor (carrying the stored checkpoint in full, signature
 * included, `anchorHolds`), the chained one of lowest seq above it (the one
 * the pass wrote; a copy can only be appended after it, the signature being
 * unknown before), its own hash checked, and when this process signs, every
 * row from it up to the first checkpoint its own key signed at or above it
 * (the head, signed right after the record was written), the links and that
 * checkpoint's row checked. Null when no such record is found, or when the
 * time-ordered read of the prune records is full (it concludes nothing:
 * ERROR logged): nothing vouches. Throws `PruneRefused` when that record, or a
 * row after it, fails its check.
 */
async function previousAnchorRecord (kind: TrailKind<unknown>, trail: PrunableTrail, cp: AuditCheckpoint, checkpoints: AuditCheckpoint[], checkpointer: Pick<AuditCheckpointer, 'verifies' | 'signing'>, head: AuditChainHead | null, logger: LoggerLike): Promise<{ from: PruneAnchor['from'], unverified: UnverifiedAnchor[] } | null> {
  if (typeof trail.auditChainRowsOf !== 'function' || typeof trail.auditChainRows !== 'function') return null;
  const limit = anchorLookupLimit;
  const read = await newestOf(trail, kind.prunedMethodId, limit, kind.prunedRecordType);
  if (read.length >= limit) {
    logger.error(`${kind.label}: more than ${limit - 1} records of removals in the trail: the record of the prune anchored at seq ${cp.seq} ` +
      'cannot be told among them (their times are not evidence): the next anchor vouches for nothing below it (from: gap)');
    return null;
  }
  const holders = read.filter((e) => anchorHolds(e.content?.record?.result?.anchor, cp));
  if (holders.length === 0) return null;
  const rows = (await trail.auditChainRowsOf(holders.map((e) => String(e.id)))).filter((r) => r.seq > cp.seq);
  if (rows.length === 0) return null;
  const row = rows.reduce((a, r) => r.seq < a.seq ? r : a);
  const covering = checkpointer.signing
    ? checkpoints.filter((c) => c.seq >= row.seq && checkpointer.verifies(kind.trailId, c)).reduce<AuditCheckpoint | null>((a, c) => a == null || c.seq < a.seq ? c : a, null)
    : null;
  const upTo = covering?.seq ?? (checkpointer.signing ? Math.max(head?.seq ?? row.seq, row.seq) : row.seq);
  const check = await verifyChainRange(yieldingRows(trail), kind.trailId, {
    afterSeq: row.seq - 1, afterHash: row.prevHash, genesis: null, upTo, checkpoints: covering != null ? [covering] : []
  });
  const failure = check.failures[0];
  if (failure != null) {
    throw new PruneRefused(failure.class, failure.seq, `the record of the prune anchored at seq ${cp.seq} (chained at seq ${row.seq}) fails its check: seq ${failure.seq}: ${failure.class}: ${failure.message}`);
  }
  if (check.missing > 0) return null;
  const content = row.event?.content as { record?: { result?: { anchor?: { from?: unknown, unverified?: unknown } } } } | undefined;
  const a = content?.record?.result?.anchor;
  const unverified = unverifiedOf(a);
  if (a == null || typeof a.from !== 'string' || !FROMS.has(a.from) || unverified == null) return null;
  return { from: a.from as PruneAnchor['from'], unverified };
}

type CutPlan = {
  /** The anchor in the record (null: no chained record goes nor is due in the window, or a trail that does not chain). */
  anchor: PruneAnchor | null;
  /** The anchor is the previous one, stored already (nothing chained above it goes). */
  stored: boolean;
  /** The cut, the highest chain seq that may go; null: the trail does not chain (the whole prefix goes by time). */
  ceiling: number | null;
  /** The records left at or below the previous anchor that are older than the cutoff (they go by seq). */
  leftovers: { count: number, span: Span };
  /** The walk of the cut (null: the trail does not chain). */
  walk: Walk | null;
  /** The records of the window outside the chain (they go by time; null: the trail does not chain). */
  outside: PruneRangeResult | null;
};

/**
 * The cut of a visit and its anchor (one code for every kind), given the
 * window by time `range` (the oldest `cap` records older than
 * `cutoffTime`): the records left at or below the previous anchor
 * have their own hash checked and the old ones counted
 * (`checkRowsAtOrBelow`); a kind that refuses gaps checks that the chain
 * resumes right above the previous anchor; the records of the window outside
 * the chain are counted; the chain is walked by seq for the rest of the cap
 * (`walkChain`). Before anything is signed the range from the previous
 * anchor up to the cut is verified as the verifier would
 * (`verifyChainRange`): a failure other than missing seqs throws
 * `PruneRefused`; missing seqs too for a kind that refuses gaps. When the
 * cut is not above the previous anchor, that anchor stands as it is
 * (`stored`). A storage that chains (`auditChainRows`) but cannot remove by
 * seq (`pruneChainedThrough`) is refused (`chain-unreadable`).
 */
async function chooseCut (kind: TrailKind<unknown>, trail: PrunableTrail, range: PruneRangeResult, cutoffTime: number, cap: number, checkpointer: Signer, nowMs: number, logger: LoggerLike): Promise<CutPlan> {
  if (typeof trail.auditChainRows !== 'function') return { anchor: null, stored: false, ceiling: null, leftovers: { count: 0, span: null }, walk: null, outside: null };
  if (typeof trail.pruneChainedThrough !== 'function') {
    throw new PruneRefused('chain-unreadable', null, 'the audit storage chains the trail but cannot remove its chained records by seq (pruneChainedThrough): nothing is cut');
  }
  const checkpoints = typeof trail.auditCheckpoints === 'function' ? await trail.auditCheckpoints() : [];
  const previous = checkpoints.filter((c) => c.reason === 'prune').reduce<AuditCheckpoint | null>((a, c) => a == null || c.seq > a.seq ? c : a, null);
  const afterSeq = previous?.seq ?? 0;
  // What a removal takes at or below the previous anchor has no range check of its own: each record's own hash first.
  const leftovers = previous != null ? await checkRowsAtOrBelow(trail, afterSeq, cutoffTime) : { count: 0, span: null };
  // A kind that refuses gaps: the chain must resume right above the previous anchor, at every visit, else nothing
  // goes (the records outside the chain included) from a trail it refuses.
  if (kind.refuseGaps) await refuseGapAbove(trail, afterSeq);
  // The visit's cap is shared: the leftovers first, then the records of the window outside the chain, the rest by seq.
  const outside = await trail.pruneRange(cutoffTime, cap, 0, range.last);
  await turn();
  const walk = await walkChain(kind, trail, afterSeq, cutoffTime, cap - outside.count - leftovers.count);
  const base = { leftovers, walk, outside };
  // No chained record goes, and the window holds none: no anchor in the record.
  if (leftovers.count + walk.taken === 0 && range.count === outside.count) return { anchor: null, stored: false, ceiling: afterSeq, ...base };
  const head = typeof trail.auditChainHead === 'function' ? await trail.auditChainHead() : null;
  const record = previous == null ? null : await previousAnchorRecord(kind, trail, previous, checkpoints, checkpointer, head, logger);
  const inherited = record?.unverified ?? [];
  // Nothing new is cut: the previous anchor restated (not stored again), or none when the trail has none.
  if (walk.taken === 0 || walk.rowHash == null) {
    if (previous == null) return { anchor: null, stored: false, ceiling: afterSeq, ...base };
    return { anchor: { ...previous, from: record?.from ?? 'gap', ...(inherited.length > 0 ? { unverified: inherited } : {}) }, stored: true, ceiling: afterSeq, ...base };
  }
  // The server signs only what it verified: the range from the previous anchor (or genesis) up to the cut.
  const genesis: GenesisValues | null = previous == null && head?.preChainCount != null && head.startedMs != null
    ? { preChainCount: head.preChainCount, startedMs: head.startedMs }
    : null;
  const check = await verifyChainRange(yieldingRows(trail), kind.trailId, { afterSeq, afterHash: previous?.rowHash ?? null, genesis, upTo: walk.seq, checkpoints });
  const failure = check.failures[0];
  if (failure != null) {
    throw new PruneRefused(failure.class, failure.seq, `the audit chain below the cut at seq ${walk.seq} fails its check (${check.failureCount} failure(s)); the first: seq ${failure.seq}: ` +
      `${failure.class}: ${failure.message}`);
  }
  // Chained records missing from the range (removed without a prune anchor: by hand, or by a script): a kind that
  // refuses gaps writes nothing over a range nobody vouches for; the trail keeps its finding and is not cut.
  if (kind.refuseGaps && (check.missing > 0 || !walk.continuous)) {
    const seq = check.firstMissing ?? afterSeq + 1;
    throw new PruneRefused('seq-gap', seq, `chained records are missing from the audit chain below the cut at seq ${walk.seq} (${check.missing} seq(s), the first at seq ${seq}): ` +
      'they were removed without a prune anchor (by hand, or by a script); a trail with chained records missing is not cut by the retention');
  }
  const cut = { seq: walk.seq, rowHash: walk.rowHash, continuous: walk.continuous };
  // Whole since the previous anchor (or seq 1, its genesis checked), no restart, and that anchor vouched in turn: else nothing vouches below.
  const whole = cut.continuous && check.missing === 0 && check.restarts === 0 && !check.genesisUnverifiable;
  let from: PruneAnchor['from'] = 'gap';
  if (whole && previous == null) from = 'genesis';
  else if (whole && (record?.from === 'genesis' || record?.from === 'prune-anchor')) from = 'prune-anchor';
  // The previous anchor counts only when this process's key signed it; else it is listed, for a verifier with keys to check.
  let unverified = [...inherited];
  if (checkpointer.signing && previous != null && !checkpointer.verifies(kind.trailId, previous)) unverified.push({ seq: previous.seq, keyId: previous.keyId });
  if (unverified.length > UNVERIFIED_ANCHORS_MAX) {
    from = 'gap';
    unverified = unverified.slice(-UNVERIFIED_ANCHORS_MAX);
  }
  const anchor: PruneAnchor = { ...checkpointer.build(kind.trailId, cut.seq, cut.rowHash, 'prune', nowMs), from, ...(unverified.length > 0 ? { unverified } : {}) };
  return { anchor, stored: false, ceiling: cut.seq, ...base };
}

/**
 * The newest export recorded in the trail whose range covers `[first, last]`
 * (`fromTime <= first.time`, or no lower bound, and `last.time < toTime`), a
 * done act only. Null when none does.
 */
export async function coveringExport (trail: PrunableTrail, first: TrailBoundary, last: TrailBoundary): Promise<ExportRef | null> {
  for (const ref of await recordedExports(trail, EXPORT_LOOKUP_LIMIT)) {
    if ((ref.fromTime == null || ref.fromTime <= first.time) && last.time < ref.toTime) return ref;
  }
  return null;
}

/** The exports recorded in the trail (done acts, a well-formed result), newest first. */
async function recordedExports (trail: PrunableTrail, limit: number): Promise<ExportRef[]> {
  const refs: ExportRef[] = [];
  for (const e of await newestOf(trail, EXPORTED_METHOD_ID, limit)) {
    if (String(e.type ?? '').includes('error')) continue;
    const r = e.content?.record?.result;
    if (r == null || typeof r.sha256 !== 'string' || !Number.isFinite(r.toTime) || typeof r.count !== 'number') continue;
    // A `fromTime` that is not a number is "from the start" only when absent or null; anything else is malformed.
    if (r.fromTime != null && !Number.isFinite(r.fromTime)) continue;
    const fromTime = typeof r.fromTime === 'number' ? r.fromTime : null;
    refs.push({ recordId: String(e.id), sha256: r.sha256, fromTime, toTime: r.toTime as number, count: r.count });
  }
  return refs;
}

/** Export records read at most for the watermark (one per export run: years of daily exports). */
const EXPORT_COVERAGE_LIMIT = 10000;

/**
 * `audit.platformTrail.pruneOnlyExported`: the end (seconds, excluded) of
 * the range that the recorded exports cover without a gap from `fromTime`
 * (the oldest record of the trail); null when no recorded export covers it.
 * An export holds `[fromTime, toTime)` (no `fromTime`: from the start), so
 * consecutive exports join; a missing one is a gap the removal stops at.
 */
export async function exportedUntil (trail: PrunableTrail, fromTime: number): Promise<number | null> {
  const ranges = (await recordedExports(trail, EXPORT_COVERAGE_LIMIT))
    .sort((a, b) => (a.fromTime ?? -Infinity) - (b.fromTime ?? -Infinity));
  let reach = fromTime;
  let covered = false;
  for (const r of ranges) {
    if (r.fromTime != null && r.fromTime > reach) break;
    if (r.toTime > reach) {
      reach = r.toTime;
      covered = true;
    }
  }
  return covered ? reach : null;
}

export type ExpiringState = {
  setAccessStateIfAbsent: (key: string, value: unknown, expiresAt: number) => Promise<boolean>;
  deleteAccessState: (key: string) => Promise<void>;
  /** When present, the run window is released only while it is still this run's. */
  getAccessState?: (key: string) => Promise<{ value: unknown } | null>;
};

/** What a removal would take (`planPrune`), nothing written. */
export type PrunePlan = {
  /** The cut: the records strictly older go (seconds since the epoch). */
  cutoffTime: number;
  /** The cut the retention (or the one asked by hand) allows, the watermark aside. */
  allowedCutoff: number;
  /** `pruneOnlyExported` on: where the recorded exports stop (null: none covers the oldest record). Absent when off. */
  exportedUntil?: number | null;
  range: PruneRangeResult;
  /** More records than the cap are due: the next run goes on. */
  capped: boolean;
  /** Records older than `allowedCutoff` that no recorded export covers (counted up to the cap). */
  heldBack: number;
};

/**
 * What a removal would take, nothing written: the oldest prefix older than
 * `allowedCutoff`, at most `cap` records, and with `pruneOnlyExported` no
 * further than the recorded exports cover from the oldest record. A failed
 * read of the exports throws: the watermark never reads as covered on a doubt.
 */
export async function planPrune (trail: PrunableTrail, options: { allowedCutoff: number; pruneOnlyExported: boolean; cap: number }): Promise<PrunePlan> {
  const { allowedCutoff, cap } = options;
  const allowed = await trail.pruneRange(allowedCutoff, cap);
  let cutoffTime = allowedCutoff;
  let range: PruneRangeResult = allowed;
  let covered: number | null = null;
  if (options.pruneOnlyExported && allowed.count > 0 && allowed.first != null) {
    covered = await exportedUntil(trail, allowed.first.time);
    if (covered == null) {
      range = { count: 0, first: null, last: null };
    } else if (covered < allowedCutoff) {
      cutoffTime = covered;
      range = await trail.pruneRange(cutoffTime, cap);
    }
  }
  const capped = range.count > 0 && range.count >= cap && (await trail.pruneRange(cutoffTime, cap + 1)).count > cap;
  return {
    cutoffTime,
    allowedCutoff,
    ...(options.pruneOnlyExported ? { exportedUntil: covered } : {}),
    range,
    capped,
    heldBack: allowed.count - range.count
  };
}

export type TrailPruneDeps<R> = {
  /** The retention in days; null (no retention) only for a removal by hand, with `before`. */
  retentionDays: number | null;
  /**
   * A removal by hand: the cut asked, seconds since the epoch. Refused when
   * later than `latestCutAllowed`. Absent: the retention's cut.
   */
  before?: number;
  /** Kinds with exports (`audit.platformTrail.pruneOnlyExported`): never past what the recorded exports cover. */
  pruneOnlyExported?: boolean;
  /** Default `pass`: the daily pass, which also holds the core's window of a day (kinds with windows). */
  trigger?: PruneTrigger;
  trail: PrunableTrail;
  /** The platform's expiring state; null: no window across processes (one process only). */
  state: ExpiringState | null;
  coreId: string;
  /** Writes the record; resolves false when it was not written. Never throws (a throw counts as false). */
  record: (record: R) => Promise<boolean>;
  /** Builds, signs (with a key) and stores the prune anchor and the head checkpoint after the record; default: unsigned (hash-only). */
  checkpointer?: Pick<AuditCheckpointer, 'build' | 'store' | 'verifies' | 'signing'>;
  logger: LoggerLike;
  /** Milliseconds since the epoch. */
  now?: () => number;
  batchSize?: number;
  maxBatches?: number;
};

export type PruneOutcome = {
  /**
   * `busy`: another removal on this core holds the window; `unrecorded`: the
   * record could not be written, nothing removed; `chain-failed`: the audit
   * chain of the trail failed the check a removal makes first (see
   * `chainFailure`): nothing written, nothing removed; `unanchored`: the
   * anchor at the cut, or the signed head after the record, could not be
   * stored, or the checkpointer could not be built: nothing removed;
   * `unexported`: records are due but no recorded export covers them
   * (`pruneOnlyExported`), nothing removed; `refused`: a cut later than the
   * retention allows, nothing done.
   */
  status: 'busy' | 'nothing' | 'pruned' | 'unrecorded' | 'chain-failed' | 'unanchored' | 'unexported' | 'refused' | 'failed';
  removed: number;
  capped: boolean;
  /** `pruneOnlyExported` on: the records left because no recorded export covers them (counted up to the cap). */
  heldBack?: number;
  /** `chain-failed`: the first failure, its class (or `chain-unreadable`) and its seq (null: none read). */
  chainFailure?: { reason: string; seq: number | null };
  /**
   * Records older than the cut left because they are chained above the audit
   * chain's cut (counted up to the cap): `stopSeq`, the chain row the cut
   * stops at; `gone`, its record is gone (no cut passes it).
   */
  waiting?: { count: number; stopSeq: number | null; gone: boolean };
};

const isoOf = (seconds: number): string => new Date(seconds * 1000).toISOString();

/**
 * One removal from the trail of `kind`: at most `batchSize * maxBatches` of
 * the records older than the cut (the retention's, or `before`), oldest
 * first, after the record of the removal is written. Never removes more
 * records than the record states, never past `latestCutAllowed`, nor, with
 * `pruneOnlyExported`, past what the recorded exports cover, nor a record
 * chained above the audit chain's cut (it waits for a later pass). Never
 * throws.
 */
export async function pruneTrail<R> (kind: TrailKind<R>, deps: TrailPruneDeps<R>): Promise<PruneOutcome> {
  const now = (deps.now ?? Date.now)();
  const batch = deps.batchSize ?? PRUNE_BATCH;
  const cap = batch * (deps.maxBatches ?? kind.maxBatches);
  const logger = deps.logger;
  const label = kind.label;
  const trigger: PruneTrigger = deps.trigger ?? 'pass';
  const watermark = kind.exports && deps.pruneOnlyExported === true;
  const windows = deps.state != null ? kind.windows : null;
  const dayKey = windows != null ? windows.day.prefix + deps.coreId : '';
  const runKey = windows != null ? windows.run.prefix + deps.coreId : '';
  let heldDay = false;
  let heldRun = false;
  let removed = 0;
  const free = async (key: string): Promise<void> => {
    try {
      await deps.state?.deleteAccessState(key);
    } catch (err) {
      logger.error(`${label}: the window ${key} was not released (it expires on its own)`, err);
    }
  };
  // The day's window, released when the run did not finish its work.
  const release = async (): Promise<void> => {
    if (!heldDay) return;
    heldDay = false;
    await free(dayKey);
  };
  // The run window carries a token: a run that outlived its window does not
  // release the window of the run that took it over. (Read then delete is not
  // atomic; a lost window only lets two removals overlap, each within its own
  // recorded prefix.)
  const runToken = randomUUID();
  const freeRun = async (): Promise<void> => {
    try {
      const current = await deps.state?.getAccessState?.(runKey);
      if (current != null && (current.value as { token?: unknown } | null)?.token !== runToken) return;
    } catch {
      // unreadable: released as before
    }
    await free(runKey);
  };
  const allowed = latestCutAllowed(deps.retentionDays, now);
  const allowedCutoff = deps.before ?? allowed;
  if (!Number.isFinite(allowedCutoff) || (deps.before == null && deps.retentionDays == null) || allowedCutoff > allowed) {
    logger.error(`${label}: a removal up to ${Number.isFinite(allowedCutoff) ? isoOf(allowedCutoff) : String(allowedCutoff)} refused: ` +
      `the latest cut allowed is ${isoOf(allowed)} (${deps.retentionDays != null ? kind.retentionKey + ' ' + deps.retentionDays : 'no retention: ' + RETENTION_MIN_DAYS + ' days'})`);
    return { status: 'refused', removed: 0, capped: false };
  }
  try {
    if (deps.state != null && windows != null) {
      if (trigger === 'pass') {
        heldDay = await deps.state.setAccessStateIfAbsent(dayKey, { at: now }, now + windows.day.ms);
        if (!heldDay) return { status: 'busy', removed: 0, capped: false };
      }
      heldRun = await deps.state.setAccessStateIfAbsent(runKey, { at: now, trigger, token: runToken }, now + windows.run.ms);
      if (!heldRun) {
        await release();
        return { status: 'busy', removed: 0, capped: false };
      }
    }
    const plan = await planPrune(deps.trail, { allowedCutoff, pruneOnlyExported: watermark, cap });
    await turn();
    const { range, cutoffTime } = plan;
    const held = watermark ? { heldBack: plan.heldBack } : {};
    if (plan.heldBack > 0) {
      logger.warn(`${label}: ${plan.heldBack} record(s) older than ${isoOf(allowedCutoff)} not removed: no recorded export covers them ` +
        '(audit.platformTrail.pruneOnlyExported); export them first (bin/admin.js audit export)');
    }
    if (range.count === 0 || range.last == null) return { status: plan.heldBack > 0 ? 'unexported' : 'nothing', removed: 0, capped: false, ...held };
    // The cut (a seq ceiling: no chained record is kept below it) and its
    // anchor, signed only over a range verified first. A range that fails its
    // check removes nothing: no record, no anchor.
    const checkpointer = deps.checkpointer ?? new AuditCheckpointer();
    let cut: CutPlan;
    try {
      cut = await chooseCut(kind as TrailKind<unknown>, deps.trail, range, cutoffTime, cap, checkpointer, now, logger);
    } catch (err) {
      if (!(err instanceof PruneRefused)) throw err;
      const refused = countAuditChainPruneRefused(err.reason);
      logger.error(`${label}: ${range.count} record(s) older than ${isoOf(cutoffTime)} NOT removed: ${err.message}. ` +
        `Nothing written, nothing removed: verify the trail (bin/audit-chain.js verify --user ${kind.trailId}) and deal with the finding first ` +
        `(prune refused: ${err.reason}; ${refused} refused since start)`);
      await release();
      return { status: 'chain-failed', removed: 0, capped: false, ...held, chainFailure: { reason: err.reason, seq: err.seq } };
    }
    await turn();
    const { anchor, stored: anchorStored, ceiling } = cut;
    // What goes: on a trail that does not chain, the window; else the chained records at most at the cut that are
    // older than the cutoff (the leftovers and the walk), by seq, and the records of the window outside the chain.
    let chained = 0;
    let unchainedCount = range.count;
    let total = range.count;
    let first: TrailBoundary | null = range.first;
    let last: TrailBoundary | null = range.last;
    let wait: PruneOutcome['waiting'];
    if (ceiling != null) {
      const walk = cut.walk!;
      chained = cut.leftovers.count + walk.taken;
      unchainedCount = cut.outside!.count;
      total = chained + unchainedCount;
      // The records of the window that go (outside the chain, or chained at most at the cut), read inside the planned
      // window (through its last record): a cut that holds records back never sends the read through every due record.
      const goes = await deps.trail.pruneRange(cutoffTime, cap, ceiling, range.last);
      await turn();
      if (goes.count === total) {
        // Everything that goes lies in the window: its order decides, as the removal's.
        first = goes.first;
        last = goes.last;
      } else {
        let span = widen(widen(widen(cut.leftovers.span, cut.outside!.first), cut.outside!.last), walk.span?.first ?? null);
        span = widen(widen(widen(span, walk.span?.last ?? null), goes.first), goes.last);
        first = span?.first ?? null;
        last = span?.last ?? null;
      }
      // The walk stopped at a record not old enough yet (it waits), or at a row whose record is gone (no cut passes it):
      // the records of the window that do not go wait for a later visit. A walk stopped on its bound: the next visit goes on.
      const stop = walk.stop;
      if (stop != null && range.count - goes.count > 0) {
        wait = { count: range.count - goes.count, stopSeq: stop.seq, gone: stop.gone };
        const waiting = `${wait.count} record(s) older than ${isoOf(cutoffTime)} wait: chained above the cut (seq ${String(ceiling)})`;
        if (stop.gone) {
          logger.warn(`${label}: ${waiting}: the chain row at seq ${stop.seq} has no record (gone): no cut passes it; verify the trail ` +
            '(bin/audit-chain.js verify)');
        } else {
          logger.info(`${label}: ${waiting}, after the record at seq ${stop.seq}` +
            (stop.time != null ? ` dated ${isoOf(stop.time)}` : ' with no time') + ', not old enough yet');
        }
      }
    }
    const waited = wait != null ? { waiting: wait } : {};
    if (total === 0 || last == null) return { status: 'nothing', removed: 0, capped: false, ...held, ...waited };
    const capped = plan.capped && wait == null;
    let exportRef: ExportRef | null = null;
    if (kind.exports) {
      try {
        if (first != null) exportRef = await coveringExport(deps.trail, first, last);
      } catch (err) {
        logger.warn(`${label}: the recorded exports could not be read (exportRef left null): ` + (err instanceof Error ? err.message : String(err)));
      }
    }
    const unchained = !kind.countsUnchained ? null : unchainedCount;
    // ⚑ The record first: no record, no removal. Written, then read back from
    // the trail: a writer that reports success without storing is caught here.
    let recorded = false;
    try {
      // The head before the write: the record written is looked for among the chain rows after it, never in an order by time.
      let headBefore: AuditChainHead | null | undefined;
      if (typeof deps.trail.auditChainHead === 'function' && typeof deps.trail.auditChainRows === 'function') {
        try {
          headBefore = await deps.trail.auditChainHead();
        } catch {
          headBefore = undefined;
        }
      }
      recorded = await deps.record(kind.recordOf({
        retentionDays: deps.retentionDays,
        ...(deps.before != null ? { before: deps.before } : {}),
        watermark,
        cutoffTime,
        removed: total,
        unchained,
        first,
        last,
        capped,
        exportRef,
        ...(watermark ? { exportedUntil: plan.exportedUntil ?? null } : {}),
        trigger,
        anchor
      }));
      await turn();
      if (recorded) {
        const isOurs = (e: TrailEvent | null | undefined): boolean => {
          const r = e?.content?.record?.result;
          return r != null && r.cutoffTime === cutoffTime && r.removed === total && r.trigger === trigger && sameBoundary(r.last, last) &&
            sameAnchor(r.anchor, anchor);
        };
        // Among the chain rows written since the head read before the write (records dated in the future cannot hide it).
        const chained = headBefore !== undefined ? await chainedSince(deps.trail, kind.prunedMethodId, headBefore?.seq ?? null, isOurs) : null;
        let written: TrailEvent | null | undefined = chained?.event;
        if (written == null) {
          // Not chained (a trail that does not chain, or chain trouble): the newest records of removals.
          written = (await newestOf(deps.trail, kind.prunedMethodId, READ_BACK_LIMIT, kind.prunedRecordType)).find(isOurs);
          // The record of an anchored removal must be in the audit chain: written outside it (chain trouble), the
          // verifier could never find the record of that anchor, and nothing would vouch below it for good.
          if (written != null && anchor != null && typeof deps.trail.auditChainRowsOf === 'function' &&
            (await deps.trail.auditChainRowsOf([String(written.id)])).length === 0) {
            logger.error(`${label}: the record of the removal was written outside the audit chain: the next pass writes it again`);
            written = null;
          } else if (written == null) {
            logger.error(`${label}: the record of the removal was reported written but is not in the trail`);
          }
        }
        recorded = written != null;
      }
    } catch (err) {
      logger.error(`${label}: the record of the removal was not written`, err);
      recorded = false;
    }
    if (!recorded) {
      logger.error(`${label}: ${total} record(s) older than ${isoOf(cutoffTime)} NOT removed: ` +
        `the record of their removal (${kind.prunedMethodId}) could not be written in the trail (audit storage, or audit filters that do not keep it)`);
      await release();
      return { status: 'unrecorded', removed: 0, capped: false, ...held };
    }
    if (anchor != null && !anchorStored) {
      try {
        await checkpointer.store(deps.trail, kind.trailId, anchor);
      } catch (err) {
        logger.error(`${label}: ${total} record(s) older than ${isoOf(cutoffTime)} NOT removed: the anchor at the cut ` +
          `(seq ${anchor.seq}) could not be stored in the trail: ${err instanceof Error ? err.message : String(err)}`);
        await release();
        return { status: 'unanchored', removed: 0, capped: false, ...held };
      }
    }
    // Signing, an anchored removal: the head is signed at once, so the record
    // just written (its anchor's `from` and `unverified`) does not sit in an
    // unsigned tail. Not stored (or no head to sign), nothing removed (the
    // next pass reuses the anchor).
    if (checkpointer.signing && anchor != null) {
      try {
        if (typeof deps.trail.auditChainHead !== 'function') throw new Error('the audit storage cannot read the head of the trail');
        const head = await deps.trail.auditChainHead();
        if (head == null) throw new Error('the trail has no head');
        await checkpointer.store(deps.trail, kind.trailId, checkpointer.build(kind.trailId, head.seq, head.rowHash, 'periodic', now));
      } catch (err) {
        logger.error(`${label}: ${total} record(s) older than ${isoOf(cutoffTime)} NOT removed: the head of the trail could not be ` +
          `signed after the record of the removal: ${err instanceof Error ? err.message : String(err)}`);
        await release();
        return { status: 'unanchored', removed: 0, capped: false, ...held };
      }
    }
    if (ceiling == null) {
      // A trail that does not chain: the window, by time.
      while (removed < total) {
        const n = (await deps.trail.pruneThrough(last, Math.min(batch, total - removed))).removed;
        if (n === 0) break;
        removed += n;
        await turn();
      }
    } else {
      // The chained records first, by seq, lowest first; the time condition of each statement is a second lock (a record
      // not older than the cutoff when it runs stays: a leftover below the cut, checked at the next visit).
      let gone = 0;
      while (gone < chained) {
        const n = (await deps.trail.pruneChainedThrough!(ceiling, cutoffTime, Math.min(batch, chained - gone))).removed;
        if (n === 0) break;
        gone += n;
        removed += n;
        await turn();
      }
      // Then the records of the window outside the chain, by time (ceiling 0: never a chained record).
      const outsideLast = cut.outside!.last;
      let out = 0;
      if (outsideLast != null) {
        while (out < unchainedCount) {
          const n = (await deps.trail.pruneThrough(outsideLast, Math.min(batch, unchainedCount - out), 0)).removed;
          if (n === 0) break;
          out += n;
          removed += n;
          await turn();
        }
      }
    }
    if (removed < total) {
      logger.warn(`${label}: ${removed} of the ${total} record(s) recorded as removed went (the others were gone already)`);
    }
    logger.info(`${label} (${trigger}): ${removed} record(s) older than ${isoOf(cutoffTime)} removed` +
      (capped ? ' (more are due: the next run goes on)' : ''));
    // Stopped at its cap: the next sweep interval goes on instead of the next day.
    if (capped) await release();
    return { status: 'pruned', removed, capped, ...held, ...waited };
  } catch (err) {
    logger.error(`${label} (${trigger}) failed (${removed} record(s) removed before the failure)`, err);
    await release();
    return { status: 'failed', removed, capped: false };
  } finally {
    if (heldRun) await freeRun();
  }
}

// ------------------------------------------------------------------ account trails

/** The record of a removal from an account's own trail, written in that trail before the removal. */
export const ACCOUNT_PRUNED_METHOD_ID = 'account.auditPruned';
/** The type of the records the server writes in an account's own trail (`account.restored`, the record of a removal). */
export const ACCOUNT_RECORD_TYPE = 'audit-log/account';
/** The record, in the platform trail, of a pass (or a run by hand) over the account trails of a core. */
export const ACCOUNT_TRAILS_PRUNED_METHOD_ID = 'admin.accountTrails.pruned';
/**
 * Statements per removal from one account's trail (one visit), at most: the
 * next visit goes on. A visit's reads cost about its cap (the window, the
 * records outside the chain, what goes), one synchronous block on SQLite:
 * the cap is sized for that block to stay under 50 ms.
 */
export const PRUNE_ACCOUNT_MAX_BATCHES = 5;
/** Visits of one account's trail per pass, at most (a visit ended `capped` is followed by the next): then the next trail. */
export const PRUNE_ACCOUNT_VISITS = 4;

/** What the record of a removal from an account's trail holds (`content.record`). */
export type AccountPrunedRecord = {
  /** What the cut came from: the retention (null: none, a removal by hand), the cut asked by hand (`before`, seconds). */
  diff: { retentionDays: number | null; before?: number };
  result: {
    cutoffTime: number;
    removed: number;
    /** How many of the removed records were outside the audit chain (information); null: the audit storage does not count them. */
    unchained: number | null;
    first: TrailBoundary | null;
    last: TrailBoundary | null;
    capped: boolean;
    trigger: PruneTrigger;
    /** The anchor at the cut when the removed records are chained (see `PruneAnchor`), else null. */
    anchor: PruneAnchor | null;
  };
};

/**
 * The kind of an account's trail: its id in every signature and range
 * check, the record `account.auditPruned` in the trail itself, no export,
 * and a range with chained records missing refused (a trail cut by hand is
 * never cut by the retention). No window here: the pass over the account
 * trails of a core holds its own.
 */
export function accountTrailKind (userId: string): TrailKind<AccountPrunedRecord> {
  // The platform trail has its own kind (its record, its exports, its windows): never an account's.
  if (isPlatformTrail(userId)) throw new Error(`the trail "${userId}" is the platform trail, not an account's trail: its retention is its own`);
  return {
    trailId: userId,
    prunedMethodId: ACCOUNT_PRUNED_METHOD_ID,
    prunedRecordType: ACCOUNT_RECORD_TYPE,
    label: `account trail retention (${userId})`,
    retentionKey: 'audit.accountTrails.retentionDays',
    exports: false,
    countsUnchained: true,
    refuseGaps: true,
    windows: null,
    maxBatches: PRUNE_ACCOUNT_MAX_BATCHES,
    recordOf: (f) => ({
      diff: { retentionDays: f.retentionDays, ...(f.before != null ? { before: f.before } : {}) },
      result: { cutoffTime: f.cutoffTime, removed: f.removed, unchained: f.unchained, first: f.first, last: f.last, capped: f.capped, trigger: f.trigger, anchor: f.anchor }
    })
  };
}
