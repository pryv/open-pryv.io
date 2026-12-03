/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import AuditFilter, { ADMIN_ACTS } from './AuditFilter.ts';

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
 * them exports them first (`bin/admin.js audit export`).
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
/** One pass per core in this window (the platform's expiring state), released when a pass fails or stops at its cap. */
export const PRUNE_WINDOW_MS = 23 * 60 * 60 * 1000;
export const PRUNE_STATE_PREFIX = 'trail-prune/';

const DAY_SECONDS = 86400;
const PATH = ['audit', 'platformTrail', 'retentionDays'];
const KEY = PATH.join(':');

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
 * Boot-time check (also run by bin/check-config.js):
 *  - `problems`: the boot is refused (anything but null or a whole number
 *    from RETENTION_MIN_DAYS to RETENTION_MAX_DAYS; 0 too, which other
 *    retention keys read as "off": here null is the only spelling of "keep");
 *  - `warnings`: a retention under a year; public calls kept with no retention.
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
  if (value != null && !isRetentionDays(value)) {
    problems.push({
      message: `audit.platformTrail.retentionDays must be null (the trail is kept) or a whole number of days from ${RETENTION_MIN_DAYS} to ${RETENTION_MAX_DAYS}. Got: ${JSON.stringify(value)}.`,
      path: PATH
    });
    return { problems, warnings };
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
type TrailEvent = { id?: string; time?: number; type?: string; content?: { record?: { result?: Record<string, unknown> } } };
type TrailQuery = { query: unknown[]; options?: { sort?: Record<string, number>; limit?: number } };
export type PrunableTrail = {
  pruneRange: (beforeTime: number, maxCount: number) => Promise<{ count: number; first: TrailBoundary | null; last: TrailBoundary | null }>;
  pruneThrough: (boundary: TrailBoundary, limit: number) => Promise<{ removed: number }>;
  /** The trail's ordinary read: the record of a removal is read back, the exports looked up. */
  getEvents: (params: TrailQuery) => TrailEvent[] | null | Promise<TrailEvent[] | null>;
};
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

const sameBoundary = (a: unknown, b: TrailBoundary | null): boolean =>
  b != null && a != null && typeof a === 'object' && (a as TrailBoundary).time === b.time && (a as TrailBoundary).id === b.id;

/**
 * The newest export recorded in the trail whose range covers `[first, last]`
 * (`fromTime <= first.time`, or no lower bound, and `last.time < toTime`), a
 * done act only. Null when none does.
 */
export async function coveringExport (trail: PrunableTrail, first: TrailBoundary, last: TrailBoundary): Promise<ExportRef | null> {
  for (const e of await newestOf(trail, EXPORTED_METHOD_ID, EXPORT_LOOKUP_LIMIT)) {
    if (String(e.type ?? '').includes('error')) continue;
    const r = e.content?.record?.result;
    if (r == null || typeof r.sha256 !== 'string' || typeof r.toTime !== 'number' || typeof r.count !== 'number') continue;
    const fromTime = typeof r.fromTime === 'number' ? r.fromTime : null;
    if ((fromTime == null || fromTime <= first.time) && last.time < r.toTime) {
      return { recordId: String(e.id), sha256: r.sha256, fromTime, toTime: r.toTime, count: r.count };
    }
  }
  return null;
}
export type ExpiringState = {
  setAccessStateIfAbsent: (key: string, value: unknown, expiresAt: number) => Promise<boolean>;
  deleteAccessState: (key: string) => Promise<void>;
};
type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string, err?: unknown) => void };
/** What the record of a removal holds (`content.record`, besides its subject). */
export type PrunedRecord = {
  target: { trail: string };
  diff: { retentionDays: number };
  result: {
    cutoffTime: number;
    removed: number;
    first: TrailBoundary | null;
    last: TrailBoundary | null;
    capped: boolean;
    /** The newest recorded export whose range covers the removed records, null when none does (they went nowhere the trail knows of). */
    exportRef: ExportRef | null;
    /** Reserved for a hash chain of the trail: the signed anchor at the cut. */
    anchor: null;
  };
};

export type PruneDeps = {
  retentionDays: number;
  trail: PrunableTrail;
  /** The platform's expiring state; null: no window across processes (one process only). */
  state: ExpiringState | null;
  coreId: string;
  /** Writes the record; resolves false when it was not written. Never throws (a throw counts as false). */
  record: (record: PrunedRecord) => Promise<boolean>;
  logger: LoggerLike;
  /** Milliseconds since the epoch. */
  now?: () => number;
  batchSize?: number;
  maxBatches?: number;
};

export type PruneOutcome = {
  /** `busy`: another pass of this core holds the window; `unrecorded`: the record could not be written, nothing removed. */
  status: 'busy' | 'nothing' | 'pruned' | 'unrecorded' | 'failed';
  removed: number;
  capped: boolean;
};

/**
 * One pass: at most `batchSize * maxBatches` of the records older than
 * `retentionDays`, oldest first, after the record of the removal is written.
 * Never removes more records than the record states. Never throws.
 */
export async function prunePlatformTrail (deps: PruneDeps): Promise<PruneOutcome> {
  const now = (deps.now ?? Date.now)();
  const batch = deps.batchSize ?? PRUNE_BATCH;
  const cap = batch * (deps.maxBatches ?? PRUNE_MAX_BATCHES);
  const logger = deps.logger;
  const key = PRUNE_STATE_PREFIX + deps.coreId;
  let reserved = false;
  let removed = 0;
  const release = async (): Promise<void> => {
    if (!reserved || deps.state == null) return;
    try {
      await deps.state.deleteAccessState(key);
    } catch (err) {
      logger.error('platform trail retention: the window of this core\'s pass was not released (the next pass waits for it to expire)', err);
    }
  };
  try {
    if (deps.state != null) {
      reserved = await deps.state.setAccessStateIfAbsent(key, { at: now }, now + PRUNE_WINDOW_MS);
      if (!reserved) return { status: 'busy', removed: 0, capped: false };
    }
    const cutoffTime = now / 1000 - deps.retentionDays * DAY_SECONDS;
    const range = await deps.trail.pruneRange(cutoffTime, cap);
    if (range.count === 0 || range.last == null) return { status: 'nothing', removed: 0, capped: false };
    const capped = range.count >= cap && (await deps.trail.pruneRange(cutoffTime, cap + 1)).count > cap;
    let exportRef: ExportRef | null = null;
    try {
      if (range.first != null) exportRef = await coveringExport(deps.trail, range.first, range.last);
    } catch (err) {
      logger.warn('platform trail retention: the recorded exports could not be read (exportRef left null): ' + (err instanceof Error ? err.message : String(err)));
    }
    // ⚑ The record first: no record, no removal. Written, then read back from
    // the trail: a writer that reports success without storing is caught here.
    let recorded = false;
    try {
      recorded = await deps.record({
        target: { trail: 'platform-trail' },
        diff: { retentionDays: deps.retentionDays },
        result: { cutoffTime, removed: range.count, first: range.first, last: range.last, capped, exportRef, anchor: null }
      });
      if (recorded) {
        const last = range.last;
        recorded = (await newestOf(deps.trail, PRUNED_METHOD_ID, READ_BACK_LIMIT)).some((e) => {
          const r = e.content?.record?.result;
          return r != null && r.cutoffTime === cutoffTime && r.removed === range.count && sameBoundary(r.last, last);
        });
        if (!recorded) logger.error('platform trail retention: the record of the removal was reported written but is not in the trail');
      }
    } catch (err) {
      logger.error('platform trail retention: the record of the removal was not written', err);
      recorded = false;
    }
    if (!recorded) {
      logger.error(`platform trail retention: ${range.count} record(s) older than ${deps.retentionDays} days NOT removed: ` +
        `the record of their removal (${PRUNED_METHOD_ID}) could not be written in the trail (audit storage, or audit filters that do not keep it)`);
      await release();
      return { status: 'unrecorded', removed: 0, capped: false };
    }
    while (removed < range.count) {
      const n = (await deps.trail.pruneThrough(range.last, Math.min(batch, range.count - removed))).removed;
      if (n === 0) break;
      removed += n;
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (removed < range.count) {
      logger.warn(`platform trail retention: ${removed} of the ${range.count} record(s) recorded as removed went (the others were gone already)`);
    }
    logger.info(`platform trail retention: ${removed} record(s) older than ${deps.retentionDays} days removed` +
      (capped ? ' (more are due: the next pass goes on)' : ''));
    // Stopped at its cap: the next sweep interval goes on instead of the next day.
    if (capped) await release();
    return { status: 'pruned', removed, capped };
  } catch (err) {
    logger.error(`platform trail retention pass failed (${removed} record(s) removed before the failure)`, err);
    await release();
    return { status: 'failed', removed, capped: false };
  }
}
