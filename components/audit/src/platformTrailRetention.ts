/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { randomUUID } from 'node:crypto';
import AuditFilter, { ADMIN_ACTS } from './AuditFilter.ts';
import { AuditCheckpointer } from './auditCheckpoints.ts';
import { verifyChainRange, chainRowProblem, unverifiedOf, anchorHolds } from 'storages/interfaces/auditStorage/auditChainVerify.ts';
import type { UnverifiedAnchor, GenesisValues } from 'storages/interfaces/auditStorage/auditChainVerify.ts';
import { countAuditChainPruneRefused } from 'storages/interfaces/auditStorage/auditChain.ts';
import type { AuditChainCut, AuditCheckpoint, AuditChainHead, AuditChainRow } from 'storages/interfaces/auditStorage/auditChain.ts';

const PLATFORM_TRAIL = 'platform-trail';

/**
 * Retention of the platform trail of a core (`audit.platformTrail.retentionDays`,
 * per core, in the configuration files only): the setting, its boot check,
 * and the pass that removes the records older than it.
 *
 * The pass removes an oldest prefix of the trail only (the engine methods
 * `pruneRange` / `pruneThrough`, order `time, id`), and writes the record of
 * the removal (`admin.platformTrail.pruned`) in the trail BEFORE anything
 * goes: no record, no removal. A pass that dies between the two leaves a
 * record of a removal that the next pass does (a second record): a record
 * that overstates a removal is harmless, a removal without one is what this
 * order prevents. The removed records go nowhere: an operator who must keep
 * them exports them first (`bin/admin.js audit export`), and with
 * `audit.platformTrail.pruneOnlyExported` no removal goes past what the
 * recorded exports cover.
 *
 * The same removal is run by hand with `bin/admin.js audit prune --before`
 * (`trigger: 'cli'`), never past what the retention allows (or, with no
 * retention, the floor of RETENTION_MIN_DAYS), and never at the same time as
 * the daily pass of the core (a window of the run in the platform's expiring
 * state, taken by both).
 */

/** The record of a removal, written by the pass before it. */
export const PRUNED_METHOD_ID = 'admin.platformTrail.pruned';
/** The record of an export by `bin/admin.js audit export`. */
export const EXPORTED_METHOD_ID = 'admin.cli.trail.exported';

/** Bounds of `audit.platformTrail.retentionDays` (null: kept). Below the floor a typo would empty the trail. */
export const RETENTION_MIN_DAYS = 30;
export const RETENTION_MAX_DAYS = 36500;
/** Below this the boot and bin/check-config.js warn (shorter than a year). */
export const RETENTION_ADVISORY_DAYS = 365;

/** Records removed per statement, statements per pass: what is left goes at the next pass. */
export const PRUNE_BATCH = 1000;
export const PRUNE_MAX_BATCHES = 50;
/**
 * One pass per core in this window (the platform's expiring state), released
 * when a pass fails, cannot write its record, finds a removal by hand
 * running, or stops at its cap.
 */
export const PRUNE_WINDOW_MS = 23 * 60 * 60 * 1000;
export const PRUNE_STATE_PREFIX = 'trail-prune/';
/**
 * The window of a removal running on a core (the daily pass or
 * `bin/admin.js audit prune`): taken by both, released when the run ends, so
 * that the two never run at once. It expires on its own after a run that died.
 */
export const PRUNE_RUN_WINDOW_MS = 60 * 60 * 1000;
export const PRUNE_RUN_STATE_PREFIX = 'trail-prune-run/';

const DAY_SECONDS = 86400;
const PATH = ['audit', 'platformTrail', 'retentionDays'];
const KEY = PATH.join(':');
const WATERMARK_PATH = ['audit', 'platformTrail', 'pruneOnlyExported'];
const WATERMARK_KEY = WATERMARK_PATH.join(':');

type ConfigReader = { get: (key: string) => unknown };
type FilterParam = { methods: { include: string[]; exclude: string[] } };
type Problem = { message: string; path: string[] };

/** Whether `value` is a retention the boot accepts (null aside). */
export function isRetentionDays (value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= RETENTION_MIN_DAYS && (value as number) <= RETENTION_MAX_DAYS;
}

/** The retention in days, or null (kept). A value the boot refuses reads as null: never a removal on a doubt. */
export function platformTrailRetentionDays (config: ConfigReader): number | null {
  let value: unknown;
  try {
    value = config.get(KEY);
  } catch {
    return null;
  }
  return isRetentionDays(value) ? value : null;
}

/**
 * `audit.platformTrail.pruneOnlyExported`: whether a removal stops where the
 * recorded exports stop. Absent, null and false read as off; any other value
 * (the boot refuses anything but a boolean) reads as on: never a removal on a
 * doubt.
 */
export function platformTrailPruneOnlyExported (config: ConfigReader): boolean {
  let value: unknown;
  try {
    value = config.get(WATERMARK_KEY);
  } catch {
    return true;
  }
  return value != null && value !== false;
}

/**
 * The latest cut a removal may use (seconds since the epoch: records strictly
 * older go): the retention's, or with no retention (`bin/admin.js audit
 * prune` only) the floor of RETENTION_MIN_DAYS.
 */
export function latestCutAllowed (retentionDays: number | null, nowMs: number): number {
  return nowMs / 1000 - (retentionDays ?? RETENTION_MIN_DAYS) * DAY_SECONDS;
}

/**
 * Boot-time check (also run by bin/check-config.js):
 *  - `problems`: the boot is refused (`retentionDays` anything but null or a
 *    whole number from RETENTION_MIN_DAYS to RETENTION_MAX_DAYS, 0 too, which
 *    other retention keys read as "off": here null is the only spelling of
 *    "keep"; `pruneOnlyExported` anything but a boolean);
 *  - `warnings`: a retention under a year; public calls kept with no
 *    retention; a retention, or the export watermark, that cannot apply.
 */
export function describePlatformTrailRetention (config: ConfigReader): { problems: Problem[]; warnings: string[] } {
  const problems: Problem[] = [];
  const warnings: string[] = [];
  let value: unknown;
  try {
    value = config.get(KEY);
  } catch {
    value = undefined;
  }
  let watermark: unknown;
  try {
    watermark = config.get(WATERMARK_KEY);
  } catch {
    watermark = undefined;
  }
  if (watermark != null && typeof watermark !== 'boolean') {
    problems.push({
      message: `audit.platformTrail.pruneOnlyExported must be true or false. Got: ${JSON.stringify(watermark)}.`,
      path: WATERMARK_PATH
    });
  }
  if (value != null && !isRetentionDays(value)) {
    problems.push({
      message: `audit.platformTrail.retentionDays must be null (the trail is kept) or a whole number of days from ${RETENTION_MIN_DAYS} to ${RETENTION_MAX_DAYS}. Got: ${JSON.stringify(value)}.`,
      path: PATH
    });
  }
  if (problems.length > 0) return { problems, warnings };
  if (watermark === true) {
    if (value == null) {
      warnings.push('audit.platformTrail.pruneOnlyExported is true and audit.platformTrail.retentionDays is null: the daily pass removes nothing; ' +
        'the setting applies to bin/admin.js audit prune only.');
    }
    let recorded = true;
    try {
      recorded = platformTrailKeeps(config, EXPORTED_METHOD_ID);
    } catch {
      recorded = true; // an invalid filter is a problem of its own check
    }
    if (!recorded) {
      warnings.push('audit.platformTrail.pruneOnlyExported is true but nothing will be removed: audit is off, or the audit filters ' +
        `(audit.storage.filter, audit.platformTrail.filter) do not keep ${EXPORTED_METHOD_ID}, the record of an export that a removal looks for. ` +
        'Keep that record in the trail, or set pruneOnlyExported to false.');
    }
  }
  if (value != null && (value as number) < RETENTION_ADVISORY_DAYS) {
    warnings.push(`audit.platformTrail.retentionDays is ${value as number}: shorter than a year. Check the retention your security policy and ` +
      'regulators ask of the records of administration acts (ISO 27001 A.8.15; HIPAA keeps the documentation of the Security Rule six years), ' +
      'and export the trail before its records go (bin/admin.js audit export).');
  }
  if (value == null && keepsPublicCalls(config)) {
    warnings.push('audit.platformTrail.filter keeps calls besides the administration acts (public calls, with the caller\'s IP address) ' +
      'and audit.platformTrail.retentionDays is null: they are kept with no limit. Set a retention, or keep that traffic in syslog only.');
  }
  if (value != null) {
    let keeps = true;
    try {
      keeps = platformTrailKeeps(config, PRUNED_METHOD_ID);
    } catch {
      keeps = true; // an invalid filter is a problem of its own check
    }
    if (!keeps) {
      warnings.push(`audit.platformTrail.retentionDays is ${value as number} but nothing will be removed: audit is off, or the audit filters ` +
        `(audit.storage.filter, audit.platformTrail.filter) do not keep ${PRUNED_METHOD_ID}, the record a removal writes first. ` +
        'Keep that record in the trail, or set the retention to null.');
    }
  }
  return { problems, warnings };
}

/**
 * Whether the platform trail filter selects anything besides the
 * administration acts: an id or group other than `admin-acts` in `include`,
 * or an exclude-only filter (`include: []`, which selects every call without
 * an account but the excluded ones).
 */
function keepsPublicCalls (config: ConfigReader): boolean {
  let filter: unknown;
  try {
    filter = config.get('audit:platformTrail:filter');
  } catch {
    return false;
  }
  const methods = (filter as FilterParam | null)?.methods;
  const include = methods?.include;
  if (Array.isArray(include) && include.some((m) => m !== ADMIN_ACTS)) return true;
  const exclude = methods?.exclude;
  return Array.isArray(include) && include.length === 0 && Array.isArray(exclude) && exclude.length > 0;
}

const ALL_FILTER: FilterParam = { methods: { include: ['all'], exclude: [] } };

/**
 * Whether a record of `methodId` written now would be kept in the platform
 * trail: audit on, and the audit filters (storage and platform trail) select
 * it. The pass removes nothing when its record would not be kept. A key the
 * configuration does not give reads as its shipped default (bin/check-config.js
 * reads a file without the defaults under it).
 */
export function platformTrailKeeps (config: ConfigReader, methodId: string): boolean {
  const active = config.get('audit:active');
  if (active != null && active !== true) return false;
  const filter = new AuditFilter({
    syslogFilter: (config.get('audit:syslog:filter') as FilterParam | undefined) ?? ALL_FILTER,
    storageFilter: (config.get('audit:storage:filter') as FilterParam | undefined) ?? ALL_FILTER,
    platformTrailFilter: (config.get('audit:platformTrail:filter') as FilterParam | undefined) ?? null
  });
  const channels = filter.isAudited(methodId);
  return channels !== false && channels != null && channels.platformTrail === true && channels.platformTrailAdminOnly !== true;
}

// ------------------------------------------------------------------ the pass

export type TrailBoundary = { time: number; id: string };
type TrailEvent = { id?: string; time?: number; type?: string; streamIds?: string[]; content?: { record?: { result?: Record<string, unknown> } } };
type TrailQuery = { query: unknown[]; options?: { sort?: Record<string, number>; limit?: number } };
export type PrunableTrail = {
  /** With `ceiling`: only the records a prune may remove (outside the chain, or chained at most that seq). */
  pruneRange: (beforeTime: number, maxCount: number, ceiling?: number | null) => Promise<{ count: number; first: TrailBoundary | null; last: TrailBoundary | null }>;
  pruneThrough: (boundary: TrailBoundary, limit: number, ceiling?: number | null) => Promise<{ removed: number }>;
  /** The trail's ordinary read: the record of a removal is read back, the exports looked up. */
  getEvents: (params: TrailQuery) => TrailEvent[] | null | Promise<TrailEvent[] | null>;
  /** The audit chain of the trail (an engine that chains): the cut of a prune, the checkpoints, the walk over a range. */
  chainCutThrough?: (boundary: TrailBoundary, count: number, afterSeq?: number) => Promise<AuditChainCut | null>;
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

/** Records read at most when looking for a removal record or a covering export. */
const READ_BACK_LIMIT = 20;
const EXPORT_LOOKUP_LIMIT = 100;

/** The newest records of a method id in the trail, newest first. */
async function newestOf (trail: PrunableTrail, methodId: string, limit: number): Promise<TrailEvent[]> {
  return (await trail.getEvents({
    query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + methodId] }]] }],
    options: { sort: { time: -1 }, limit }
  })) ?? [];
}

/** Chain rows read at most (in pages of READ_BACK_PAGE) after the head read before a write, to find the record it wrote. */
const READ_BACK_PAGE = 1000;
const READ_BACK_PAGES = 10;

/**
 * The record of a removal among the chain rows written after seq `afterSeq`
 * (null: the trail had no chain), whose record is a record of a removal and
 * `matches`: found by its place in the chain, not by its time (whoever writes
 * the store chooses the times). Null when none is.
 */
async function chainedSince (trail: PrunableTrail, afterSeq: number | null, matches: (e: TrailEvent) => boolean): Promise<{ event: TrailEvent } | null> {
  if (typeof trail.auditChainRows !== 'function') return null;
  let cursor = afterSeq;
  for (let i = 0; i < READ_BACK_PAGES; i++) {
    const page = await trail.auditChainRows(cursor, READ_BACK_PAGE);
    for (const row of page) {
      const e = row.event as TrailEvent | null | undefined;
      if (e != null && Array.isArray(e.streamIds) && e.streamIds.includes('action-' + PRUNED_METHOD_ID) && matches(e)) return { event: e };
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
 * check. `reason`: the class of the first failure, or `chain-unreadable`;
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
 * Throws `PruneRefused` at the first failure.
 */
async function checkRowsAtOrBelow (trail: PrunableTrail, anchorSeq: number): Promise<void> {
  if (typeof trail.auditChainRows !== 'function') {
    throw new PruneRefused('chain-unreadable', null, 'the audit storage cannot read the chain of the trail: the records left at or below the previous prune anchor cannot be checked');
  }
  let cursor = 0;
  for (;;) {
    const page = await trail.auditChainRows(cursor, BELOW_ANCHOR_PAGE);
    for (const row of page) {
      if (!(row.seq <= anchorSeq)) return;
      if (row.event == null) continue;
      const problem = chainRowProblem(row);
      if (problem != null) {
        throw new PruneRefused(problem.class, row.seq, `a record left at or below the previous prune anchor (seq ${anchorSeq}), which this removal would take, ` +
          `fails its check: seq ${row.seq}: ${problem.class}: ${problem.message}`);
      }
    }
    if (page.length < BELOW_ANCHOR_PAGE) return;
    const last = page[page.length - 1].seq;
    if (!(last > cursor)) return;
    cursor = last;
  }
}

const FROMS = new Set(['genesis', 'prune-anchor', 'gap']);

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
async function previousAnchorRecord (trail: PrunableTrail, cp: AuditCheckpoint, checkpoints: AuditCheckpoint[], checkpointer: Pick<AuditCheckpointer, 'verifies' | 'signing'>, head: AuditChainHead | null, logger: LoggerLike): Promise<{ from: PruneAnchor['from'], unverified: UnverifiedAnchor[] } | null> {
  if (typeof trail.auditChainRowsOf !== 'function' || typeof trail.auditChainRows !== 'function') return null;
  const limit = anchorLookupLimit;
  const read = await newestOf(trail, PRUNED_METHOD_ID, limit);
  if (read.length >= limit) {
    logger.error(`platform trail retention: more than ${limit - 1} records of removals in the trail: the record of the prune anchored at seq ${cp.seq} ` +
      'cannot be told among them (their times are not evidence): the next anchor vouches for nothing below it (from: gap)');
    return null;
  }
  const holders = read.filter((e) => anchorHolds(e.content?.record?.result?.anchor, cp));
  if (holders.length === 0) return null;
  const rows = (await trail.auditChainRowsOf(holders.map((e) => String(e.id)))).filter((r) => r.seq > cp.seq);
  if (rows.length === 0) return null;
  const row = rows.reduce((a, r) => r.seq < a.seq ? r : a);
  const covering = checkpointer.signing
    ? checkpoints.filter((c) => c.seq >= row.seq && checkpointer.verifies(PLATFORM_TRAIL, c)).reduce<AuditCheckpoint | null>((a, c) => a == null || c.seq < a.seq ? c : a, null)
    : null;
  const upTo = covering?.seq ?? (checkpointer.signing ? Math.max(head?.seq ?? row.seq, row.seq) : row.seq);
  const readRows = trail.auditChainRows.bind(trail) as (afterSeq: number, limit: number) => Promise<AuditChainRow[]>;
  const check = await verifyChainRange(readRows, PLATFORM_TRAIL, {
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

type AnchorPlan = {
  /** The anchor in the record (null: no chained record of the prefix, or a trail that does not chain). */
  anchor: PruneAnchor | null;
  /** The anchor is the previous one, stored already (nothing chained above it goes). */
  stored: boolean;
  /** The highest chain seq that may go; null: the trail does not chain (the whole prefix goes). */
  ceiling: number | null;
};

/**
 * The anchor of a removal of the `count` oldest records up to `last`, and the
 * seq ceiling of the removal (`chainCutThrough`): no chained record is kept
 * at or below the cut. Before anything is signed the range from the previous
 * anchor up to the cut is verified as the verifier would (`verifyChainRange`),
 * and each record left at or below the previous anchor has its own hash
 * checked (`checkRowsAtOrBelow`): a failure other than missing seqs throws
 * `PruneRefused`. When the ceiling
 * is not above the previous anchor, that anchor stands as it is (`stored`).
 */
async function pruneAnchor (trail: PrunableTrail, last: TrailBoundary, count: number, checkpointer: Pick<AuditCheckpointer, 'build' | 'verifies' | 'signing'>, nowMs: number, logger: LoggerLike): Promise<AnchorPlan> {
  if (typeof trail.chainCutThrough !== 'function') return { anchor: null, stored: false, ceiling: null };
  const checkpoints = typeof trail.auditCheckpoints === 'function' ? await trail.auditCheckpoints() : [];
  const previous = checkpoints.filter((c) => c.reason === 'prune').reduce<AuditCheckpoint | null>((a, c) => a == null || c.seq > a.seq ? c : a, null);
  const afterSeq = previous?.seq ?? 0;
  // What a removal takes at or below the previous anchor has no range check of its own: each record's own hash first.
  if (previous != null) await checkRowsAtOrBelow(trail, afterSeq);
  const cut = await trail.chainCutThrough(last, count, afterSeq);
  if (cut == null) return { anchor: null, stored: false, ceiling: afterSeq };
  const head = typeof trail.auditChainHead === 'function' ? await trail.auditChainHead() : null;
  const record = previous == null ? null : await previousAnchorRecord(trail, previous, checkpoints, checkpointer, head, logger);
  const inherited = record?.unverified ?? [];
  if (cut.rowHash == null || cut.seq <= afterSeq) {
    if (previous == null) return { anchor: null, stored: false, ceiling: afterSeq };
    return { anchor: { ...previous, from: record?.from ?? 'gap', ...(inherited.length > 0 ? { unverified: inherited } : {}) }, stored: true, ceiling: afterSeq };
  }
  if (typeof trail.auditChainRows !== 'function') throw new PruneRefused('chain-unreadable', null, 'the audit storage cannot read the chain of the trail: the range of the cut cannot be verified');
  // The server signs only what it verified: the range from the previous anchor (or genesis) up to the cut.
  const genesis: GenesisValues | null = previous == null && head?.preChainCount != null && head.startedMs != null
    ? { preChainCount: head.preChainCount, startedMs: head.startedMs }
    : null;
  const readRows = trail.auditChainRows.bind(trail) as (afterSeq: number, limit: number) => Promise<AuditChainRow[]>;
  const check = await verifyChainRange(readRows, PLATFORM_TRAIL, { afterSeq, afterHash: previous?.rowHash ?? null, genesis, upTo: cut.seq, checkpoints });
  const failure = check.failures[0];
  if (failure != null) {
    throw new PruneRefused(failure.class, failure.seq, `the audit chain below the cut at seq ${cut.seq} fails its check (${check.failureCount} failure(s)); the first: seq ${failure.seq}: ` +
      `${failure.class}: ${failure.message}`);
  }
  // Whole since the previous anchor (or seq 1, its genesis checked), no restart, and that anchor vouched in turn: else nothing vouches below.
  const whole = cut.continuous && check.missing === 0 && check.restarts === 0 && !check.genesisUnverifiable;
  let from: PruneAnchor['from'] = 'gap';
  if (whole && previous == null) from = 'genesis';
  else if (whole && (record?.from === 'genesis' || record?.from === 'prune-anchor')) from = 'prune-anchor';
  // The previous anchor counts only when this process's key signed it; else it is listed, for a verifier with keys to check.
  let unverified = [...inherited];
  if (checkpointer.signing && previous != null && !checkpointer.verifies(PLATFORM_TRAIL, previous)) unverified.push({ seq: previous.seq, keyId: previous.keyId });
  if (unverified.length > UNVERIFIED_ANCHORS_MAX) {
    from = 'gap';
    unverified = unverified.slice(-UNVERIFIED_ANCHORS_MAX);
  }
  const anchor: PruneAnchor = { ...checkpointer.build(PLATFORM_TRAIL, cut.seq, cut.rowHash, 'prune', nowMs), from, ...(unverified.length > 0 ? { unverified } : {}) };
  return { anchor, stored: false, ceiling: cut.seq };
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
type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string, err?: unknown) => void };
/** What started a removal: the daily pass of the core, or `bin/admin.js audit prune`. */
export type PruneTrigger = 'pass' | 'cli';
type PruneRangeResult = { count: number; first: TrailBoundary | null; last: TrailBoundary | null };

/** What the record of a removal holds (`content.record`, besides its subject). */
export type PrunedRecord = {
  target: { trail: string };
  /**
   * What the cut came from: the retention (null: none, a removal by hand),
   * the cut asked by hand (`before`, seconds), `pruneOnlyExported` when on.
   */
  diff: { retentionDays: number | null; before?: number; pruneOnlyExported?: true };
  result: {
    cutoffTime: number;
    removed: number;
    first: TrailBoundary | null;
    last: TrailBoundary | null;
    capped: boolean;
    /** The newest recorded export whose range covers the removed records, null when none does (they went nowhere the trail knows of). */
    exportRef: ExportRef | null;
    /** `pruneOnlyExported` on: where the recorded exports stop without a gap (the cut is never later). */
    exportedUntil?: number | null;
    trigger: PruneTrigger;
    /** The anchor at the cut when the removed records are chained (see `PruneAnchor`), else null. */
    anchor: PruneAnchor | null;
  };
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

export type PruneDeps = {
  /** The retention in days; null (no retention) only for a removal by hand, with `before`. */
  retentionDays: number | null;
  /**
   * A removal by hand (`bin/admin.js audit prune --before`): the cut asked,
   * seconds since the epoch. Refused when later than `latestCutAllowed`.
   * Absent: the retention's cut.
   */
  before?: number;
  /** `audit.platformTrail.pruneOnlyExported`: never past what the recorded exports cover. */
  pruneOnlyExported?: boolean;
  /** Default `pass`: the daily pass, which also holds the core's window of a day. */
  trigger?: PruneTrigger;
  trail: PrunableTrail;
  /** The platform's expiring state; null: no window across processes (one process only). */
  state: ExpiringState | null;
  coreId: string;
  /** Writes the record; resolves false when it was not written. Never throws (a throw counts as false). */
  record: (record: PrunedRecord) => Promise<boolean>;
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
 * One removal: at most `batchSize * maxBatches` of the records older than the
 * cut (the retention's, or `before`), oldest first, after the record of the
 * removal is written. Never removes more records than the record states,
 * never past `latestCutAllowed`, nor, with `pruneOnlyExported`, past what the
 * recorded exports cover, nor a record chained above the audit chain's cut
 * (it waits for a later pass). Never throws.
 */
export async function prunePlatformTrail (deps: PruneDeps): Promise<PruneOutcome> {
  const now = (deps.now ?? Date.now)();
  const batch = deps.batchSize ?? PRUNE_BATCH;
  const cap = batch * (deps.maxBatches ?? PRUNE_MAX_BATCHES);
  const logger = deps.logger;
  const trigger: PruneTrigger = deps.trigger ?? 'pass';
  const watermark = deps.pruneOnlyExported === true;
  const dayKey = PRUNE_STATE_PREFIX + deps.coreId;
  const runKey = PRUNE_RUN_STATE_PREFIX + deps.coreId;
  let heldDay = false;
  let heldRun = false;
  let removed = 0;
  const free = async (key: string): Promise<void> => {
    try {
      await deps.state?.deleteAccessState(key);
    } catch (err) {
      logger.error(`platform trail retention: the window ${key} was not released (it expires on its own)`, err);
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
    logger.error(`platform trail retention: a removal up to ${Number.isFinite(allowedCutoff) ? isoOf(allowedCutoff) : String(allowedCutoff)} refused: ` +
      `the latest cut allowed is ${isoOf(allowed)} (${deps.retentionDays != null ? 'audit.platformTrail.retentionDays ' + deps.retentionDays : 'no retention: ' + RETENTION_MIN_DAYS + ' days'})`);
    return { status: 'refused', removed: 0, capped: false };
  }
  try {
    if (deps.state != null) {
      if (trigger === 'pass') {
        heldDay = await deps.state.setAccessStateIfAbsent(dayKey, { at: now }, now + PRUNE_WINDOW_MS);
        if (!heldDay) return { status: 'busy', removed: 0, capped: false };
      }
      heldRun = await deps.state.setAccessStateIfAbsent(runKey, { at: now, trigger, token: runToken }, now + PRUNE_RUN_WINDOW_MS);
      if (!heldRun) {
        await release();
        return { status: 'busy', removed: 0, capped: false };
      }
    }
    const plan = await planPrune(deps.trail, { allowedCutoff, pruneOnlyExported: watermark, cap });
    const { range, cutoffTime } = plan;
    const held = watermark ? { heldBack: plan.heldBack } : {};
    if (plan.heldBack > 0) {
      logger.warn(`platform trail retention: ${plan.heldBack} record(s) older than ${isoOf(allowedCutoff)} not removed: no recorded export covers them ` +
        '(audit.platformTrail.pruneOnlyExported); export them first (bin/admin.js audit export)');
    }
    if (range.count === 0 || range.last == null) return { status: plan.heldBack > 0 ? 'unexported' : 'nothing', removed: 0, capped: false, ...held };
    // The cut (a seq ceiling: no chained record is kept below it) and its
    // anchor, signed only over a range verified first. A range that fails its
    // check removes nothing: no record, no anchor.
    const checkpointer = deps.checkpointer ?? new AuditCheckpointer();
    let anchorPlan: AnchorPlan;
    try {
      anchorPlan = await pruneAnchor(deps.trail, range.last, range.count, checkpointer, now, logger);
    } catch (err) {
      if (!(err instanceof PruneRefused)) throw err;
      const refused = countAuditChainPruneRefused(err.reason);
      logger.error(`platform trail retention: ${range.count} record(s) older than ${isoOf(cutoffTime)} NOT removed: ${err.message}. ` +
        'Nothing written, nothing removed: verify the trail (bin/audit-chain.js verify --user platform-trail) and deal with the finding first ' +
        `(prune refused: ${err.reason}; ${refused} refused since start)`);
      await release();
      return { status: 'chain-failed', removed: 0, capped: false, ...held, chainFailure: { reason: err.reason, seq: err.seq } };
    }
    const { anchor, stored: anchorStored, ceiling } = anchorPlan;
    // What really goes: the prefix's records outside the chain or chained at most at the ceiling.
    const goes = ceiling == null ? range : await deps.trail.pruneRange(cutoffTime, cap, ceiling);
    let wait: PruneOutcome['waiting'];
    if (goes.count < range.count) {
      // The chain row the cut stops at: a record not old enough yet (it waits), or a row whose record is gone (it stops the cut for good).
      const stop = ceiling != null && typeof deps.trail.auditChainRows === 'function' ? (await deps.trail.auditChainRows(ceiling, 1))[0] : undefined;
      const gone = stop != null && stop.event == null;
      wait = { count: range.count - goes.count, stopSeq: stop?.seq ?? null, gone };
      const waiting = `${range.count - goes.count} record(s) older than ${isoOf(cutoffTime)} wait: chained above the cut (seq ${String(ceiling)})`;
      if (gone) {
        logger.warn(`platform trail retention: ${waiting}: the chain row at seq ${stop.seq} has no record (gone): no cut passes it; verify the trail ` +
          '(bin/audit-chain.js verify)');
      } else {
        const t = stop?.event?.time;
        logger.info(`platform trail retention: ${waiting}, after the record at seq ${stop?.seq ?? '?'}` +
          (typeof t === 'number' ? ` dated ${isoOf(t)}` : '') + ', not old enough yet');
      }
    }
    const waited = wait != null ? { waiting: wait } : {};
    if (goes.count === 0 || goes.last == null) return { status: 'nothing', removed: 0, capped: false, ...held, ...waited };
    const capped = plan.capped && goes.count === range.count;
    let exportRef: ExportRef | null = null;
    try {
      if (goes.first != null) exportRef = await coveringExport(deps.trail, goes.first, goes.last);
    } catch (err) {
      logger.warn('platform trail retention: the recorded exports could not be read (exportRef left null): ' + (err instanceof Error ? err.message : String(err)));
    }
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
      recorded = await deps.record({
        target: { trail: 'platform-trail' },
        diff: {
          retentionDays: deps.retentionDays,
          ...(deps.before != null ? { before: deps.before } : {}),
          ...(watermark ? { pruneOnlyExported: true as const } : {})
        },
        result: {
          cutoffTime,
          removed: goes.count,
          first: goes.first,
          last: goes.last,
          capped,
          exportRef,
          ...(watermark ? { exportedUntil: plan.exportedUntil ?? null } : {}),
          trigger,
          anchor
        }
      });
      if (recorded) {
        const last = goes.last;
        const isOurs = (e: TrailEvent | null | undefined): boolean => {
          const r = e?.content?.record?.result;
          return r != null && r.cutoffTime === cutoffTime && r.removed === goes.count && r.trigger === trigger && sameBoundary(r.last, last) &&
            sameAnchor(r.anchor, anchor);
        };
        // Among the chain rows written since the head read before the write (records dated in the future cannot hide it).
        const chained = headBefore !== undefined ? await chainedSince(deps.trail, headBefore?.seq ?? null, isOurs) : null;
        let written: TrailEvent | null | undefined = chained?.event;
        if (written == null) {
          // Not chained (a trail that does not chain, or chain trouble): the newest records of removals.
          written = (await newestOf(deps.trail, PRUNED_METHOD_ID, READ_BACK_LIMIT)).find(isOurs);
          // The record of an anchored removal must be in the audit chain: written outside it (chain trouble), the
          // verifier could never find the record of that anchor, and nothing would vouch below it for good.
          if (written != null && anchor != null && typeof deps.trail.auditChainRowsOf === 'function' &&
            (await deps.trail.auditChainRowsOf([String(written.id)])).length === 0) {
            logger.error('platform trail retention: the record of the removal was written outside the audit chain: the next pass writes it again');
            written = null;
          } else if (written == null) {
            logger.error('platform trail retention: the record of the removal was reported written but is not in the trail');
          }
        }
        recorded = written != null;
      }
    } catch (err) {
      logger.error('platform trail retention: the record of the removal was not written', err);
      recorded = false;
    }
    if (!recorded) {
      logger.error(`platform trail retention: ${goes.count} record(s) older than ${isoOf(cutoffTime)} NOT removed: ` +
        `the record of their removal (${PRUNED_METHOD_ID}) could not be written in the trail (audit storage, or audit filters that do not keep it)`);
      await release();
      return { status: 'unrecorded', removed: 0, capped: false, ...held };
    }
    if (anchor != null && !anchorStored) {
      try {
        await checkpointer.store(deps.trail, PLATFORM_TRAIL, anchor);
      } catch (err) {
        logger.error(`platform trail retention: ${goes.count} record(s) older than ${isoOf(cutoffTime)} NOT removed: the anchor at the cut ` +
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
        await checkpointer.store(deps.trail, PLATFORM_TRAIL, checkpointer.build(PLATFORM_TRAIL, head.seq, head.rowHash, 'periodic', now));
      } catch (err) {
        logger.error(`platform trail retention: ${goes.count} record(s) older than ${isoOf(cutoffTime)} NOT removed: the head of the trail could not be ` +
          `signed after the record of the removal: ${err instanceof Error ? err.message : String(err)}`);
        await release();
        return { status: 'unanchored', removed: 0, capped: false, ...held };
      }
    }
    while (removed < goes.count) {
      const n = (await deps.trail.pruneThrough(goes.last, Math.min(batch, goes.count - removed), ceiling)).removed;
      if (n === 0) break;
      removed += n;
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (removed < goes.count) {
      logger.warn(`platform trail retention: ${removed} of the ${goes.count} record(s) recorded as removed went (the others were gone already)`);
    }
    logger.info(`platform trail retention (${trigger}): ${removed} record(s) older than ${isoOf(cutoffTime)} removed` +
      (capped ? ' (more are due: the next run goes on)' : ''));
    // Stopped at its cap: the next sweep interval goes on instead of the next day.
    if (capped) await release();
    return { status: 'pruned', removed, capped, ...held, ...waited };
  } catch (err) {
    logger.error(`platform trail retention (${trigger}) failed (${removed} record(s) removed before the failure)`, err);
    await release();
    return { status: 'failed', removed, capped: false };
  } finally {
    if (heldRun) await freeRun();
  }
}
