/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import AuditFilter, { ADMIN_ACTS } from './AuditFilter.ts';
import { pruneTrail, isRetentionDays, EXPORTED_METHOD_ID, RETENTION_MIN_DAYS, RETENTION_MAX_DAYS, RETENTION_ADVISORY_DAYS } from './trailRetention.ts';
import type { TrailKind, TrailPruneDeps, PruneOutcome, PruneTrigger, TrailBoundary, PruneAnchor, ExportRef } from './trailRetention.ts';

export {
  RETENTION_MIN_DAYS, RETENTION_MAX_DAYS, RETENTION_ADVISORY_DAYS, PRUNE_BATCH, EXPORTED_METHOD_ID, UNVERIFIED_ANCHORS_MAX,
  isRetentionDays, latestCutAllowed, planPrune, coveringExport, exportedUntil, _setAnchorLookupLimitTestOnly
} from './trailRetention.ts';
export type { TrailBoundary, PrunableTrail, PruneAnchor, ExportRef, ExpiringState, PruneTrigger, PrunePlan, PruneOutcome } from './trailRetention.ts';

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
 *
 * The removal itself is the code every trail shares (trailRetention.ts),
 * with the platform trail's kind: its id, its record, the recorded exports,
 * and a range with chained records missing cut with its anchor `from: gap`.
 */

/** The record of a removal, written by the pass before it. */
export const PRUNED_METHOD_ID = 'admin.platformTrail.pruned';

/** Statements per pass (of PRUNE_BATCH records): what is left goes at the next pass. */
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

const PATH = ['audit', 'platformTrail', 'retentionDays'];
const KEY = PATH.join(':');
const WATERMARK_PATH = ['audit', 'platformTrail', 'pruneOnlyExported'];
const WATERMARK_KEY = WATERMARK_PATH.join(':');

type ConfigReader = { get: (key: string) => unknown };
type FilterParam = { methods: { include: string[]; exclude: string[] } };
type Problem = { message: string; path: string[] };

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

/**
 * The platform trail's kind (see trailRetention.ts): its id, its record
 * (`admin.platformTrail.pruned`, with the recorded export that holds the
 * removed records), the windows of the core, and a range with chained
 * records missing cut with its anchor `from: gap` (a finding for good).
 */
// No `prunedRecordType` here: the record of a removal carries the trail's common
// type (`audit-log/pryv-api`), so a typed lookup would read nearly the whole
// trail anyway, and a new type would hide the records already written from the
// lowest-seq choice of the previous anchor's record. The lookup's whole read on
// PostgreSQL (and the exports' read) is a known, stated cost (docs/audit-chain.md).
export const PLATFORM_TRAIL_KIND: TrailKind<PrunedRecord> = Object.freeze({
  trailId: PLATFORM_TRAIL,
  prunedMethodId: PRUNED_METHOD_ID,
  label: 'platform trail retention',
  retentionKey: 'audit.platformTrail.retentionDays',
  exports: true,
  countsUnchained: false,
  refuseGaps: false,
  windows: { day: { prefix: PRUNE_STATE_PREFIX, ms: PRUNE_WINDOW_MS }, run: { prefix: PRUNE_RUN_STATE_PREFIX, ms: PRUNE_RUN_WINDOW_MS } },
  maxBatches: PRUNE_MAX_BATCHES,
  recordOf: (f) => ({
    target: { trail: PLATFORM_TRAIL },
    diff: {
      retentionDays: f.retentionDays,
      ...(f.before != null ? { before: f.before } : {}),
      ...(f.watermark ? { pruneOnlyExported: true as const } : {})
    },
    result: {
      cutoffTime: f.cutoffTime,
      removed: f.removed,
      first: f.first,
      last: f.last,
      capped: f.capped,
      exportRef: f.exportRef,
      ...(f.watermark ? { exportedUntil: f.exportedUntil ?? null } : {}),
      trigger: f.trigger,
      anchor: f.anchor
    }
  })
});

export type PruneDeps = TrailPruneDeps<PrunedRecord>;

/**
 * One removal from the platform trail: at most `batchSize * maxBatches` of
 * the records older than the cut (the retention's, or `before`), oldest
 * first, after the record of the removal is written. Never removes more
 * records than the record states, never past `latestCutAllowed`, nor, with
 * `pruneOnlyExported`, past what the recorded exports cover, nor a record
 * chained above the audit chain's cut (it waits for a later pass). Never
 * throws.
 */
export async function prunePlatformTrail (deps: PruneDeps): Promise<PruneOutcome> {
  return await pruneTrail(PLATFORM_TRAIL_KIND, deps);
}
