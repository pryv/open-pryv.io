/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import AuditFilter from './AuditFilter.ts';
import {
  isRetentionDays, latestCutAllowed, pruneTrail, accountTrailKind,
  RETENTION_MIN_DAYS, RETENTION_MAX_DAYS, RETENTION_ADVISORY_DAYS, ACCOUNT_PRUNED_METHOD_ID, PRUNE_ACCOUNT_VISITS
} from './trailRetention.ts';
import type { AccountPrunedRecord, PrunableTrail, ExpiringState, PruneOutcome, PruneTrigger, TrailPruneDeps } from './trailRetention.ts';
import { isPlatformTrail } from 'storages/interfaces/auditStorage/AuditStorage.ts';
import type { DueTrails } from 'storages/interfaces/auditStorage/AuditStorage.ts';

/**
 * Retention of the accounts' audit trails of a core
 * (`audit.accountTrails.retentionDays`, per core, in the configuration files
 * only): the setting and its boot check. Null (the default) keeps every
 * account trail as it is. The removal itself is the code every trail shares
 * (trailRetention.ts, `accountTrailKind`).
 *
 * In the files only, never in the platform configuration store: the trail of
 * an account records what administrators and accesses did to it, and an
 * administration session must not be able to shorten it.
 */

const PATH = ['audit', 'accountTrails', 'retentionDays'];
const KEY = PATH.join(':');

type ConfigReader = { get: (key: string) => unknown };
type FilterParam = { methods: { include: string[]; exclude: string[] } };
type Problem = { message: string; path: string[] };

/** The retention in days, or null (kept). A value the boot refuses reads as null: never a removal on a doubt. */
export function accountTrailsRetentionDays (config: ConfigReader): number | null {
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
 *  - `problems`: the boot is refused (`retentionDays` anything but null or a
 *    whole number from RETENTION_MIN_DAYS to RETENTION_MAX_DAYS, 0 too: null
 *    is the only spelling of "keep");
 *  - `warnings`: a retention under a year; a retention whose record of a cut
 *    would not be kept (nothing is then removed); the chain off (nothing is
 *    removed from a chained trail, each attempt writes a record outside the
 *    chain); the kept trails of erased accounts (`audit.onUserDelete: keep`)
 *    cut too.
 */
export function describeAccountTrailsRetention (config: ConfigReader): { problems: Problem[]; warnings: string[] } {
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
      message: `audit.accountTrails.retentionDays must be null (the account trails are kept) or a whole number of days from ${RETENTION_MIN_DAYS} to ${RETENTION_MAX_DAYS}. Got: ${JSON.stringify(value)}.`,
      path: PATH
    });
    return { problems, warnings };
  }
  if (value == null) return { problems, warnings };
  const days = value as number;
  if (days < RETENTION_ADVISORY_DAYS) {
    warnings.push(`audit.accountTrails.retentionDays is ${days}: shorter than a year. The records of who accessed an account's data are removed ` +
      'after that. Check what your obligations ask (HIPAA keeps the documentation of the Security Rule six years, 164.316(b)(2), which is ' +
      'commonly applied to audit records; GDPR Art.5(1)(e) asks that they are not kept longer than needed) and keep your backups accordingly.');
  }
  let keeps = true;
  try {
    keeps = accountTrailKeeps(config, ACCOUNT_PRUNED_METHOD_ID);
  } catch {
    keeps = true; // an invalid filter is a problem of its own check
  }
  if (!keeps) {
    warnings.push(`audit.accountTrails.retentionDays is ${days} but nothing will be removed: audit is off, or audit.storage.filter does not keep ` +
      `${ACCOUNT_PRUNED_METHOD_ID}, the record a removal writes first in the account's trail. Keep that record, or set the retention to null.`);
  } else if (chainOff(config)) {
    warnings.push(`audit.accountTrails.retentionDays is ${days} and audit.chain.active is false: nothing is removed from a trail that has a chain, ` +
      'and each daily attempt writes one record outside the chain (an unchained-row for verify). Set the retention to null while the chain is off.');
  }
  let onUserDelete: unknown;
  try {
    onUserDelete = config.get('audit:onUserDelete');
  } catch {
    onUserDelete = undefined;
  }
  if (onUserDelete === 'keep') {
    warnings.push(`audit.accountTrails.retentionDays is ${days} and audit.onUserDelete is keep: the kept trails of erased accounts are cut too, ` +
      `each record ${days} days after it was written. To keep them longer, set a longer retention (2190 for six years).`);
  }
  return { problems, warnings };
}

/** The chain set off in the configuration (absent: the shipped default, on). */
function chainOff (config: ConfigReader): boolean {
  try {
    return config.get('audit:chain:active') === false;
  } catch {
    return false;
  }
}

/** The line the boot logs when a retention is set (null: none). */
export function accountTrailsRetentionLine (config: ConfigReader): string | null {
  const days = accountTrailsRetentionDays(config);
  return days == null ? null : `Audit retention: account trails cut at ${days} days`;
}

const ALL_FILTER: FilterParam = { methods: { include: ['all'], exclude: [] } };

/**
 * Whether a record of `methodId` written now in an account's trail would be
 * kept: audit on, and `audit.storage.filter` selects it. A key the
 * configuration does not give reads as its shipped default
 * (bin/check-config.js reads a file without the defaults under it).
 */
export function accountTrailKeeps (config: ConfigReader, methodId: string): boolean {
  const active = config.get('audit:active');
  if (active != null && active !== true) return false;
  const filter = new AuditFilter({
    syslogFilter: (config.get('audit:syslog:filter') as FilterParam | undefined) ?? ALL_FILTER,
    storageFilter: (config.get('audit:storage:filter') as FilterParam | undefined) ?? ALL_FILTER
  });
  const channels = filter.isAudited(methodId);
  return channels !== false && channels != null && channels.storage === true;
}

// ------------------------------------------------------------------ the pass

const DAY_MS = 24 * 60 * 60 * 1000;
/** Wall time of one pass of the core, checked between trails and between visits of a trail: the next sweep goes on from the cursor. */
export const PRUNE_ACCOUNTS_BUDGET_MS = 5 * 60 * 1000;
/**
 * The pass visits a trail once its oldest record is older than the retention
 * plus this many days, and then cuts everything older than the retention:
 * each cut costs a record, two signatures and two anchor lines, so a trail
 * is not cut every day for the records of a day.
 */
export const PRUNE_ACCOUNT_CADENCE_DAYS = 7;
/** One pass per core in this window, held once a pass has walked every due trail. */
export const ACCOUNTS_PRUNE_WINDOW_MS = 23 * 60 * 60 * 1000;
export const ACCOUNTS_PRUNE_STATE_PREFIX = 'account-trails-prune/';
/** The window of a run over the account trails (the pass or `bin/admin.js audit prune-users`): the two never run at once. */
export const ACCOUNTS_PRUNE_RUN_WINDOW_MS = 60 * 60 * 1000;
export const ACCOUNTS_PRUNE_RUN_STATE_PREFIX = 'account-trails-prune-run/';
/** Where a pass stopped on its budget: `{ after: <userId>, cutoffTime }`; the next pass goes on after it. */
export const ACCOUNTS_PRUNE_CURSOR_PREFIX = 'account-trails-prune-cursor/';
export const ACCOUNTS_PRUNE_CURSOR_MS = 7 * DAY_MS;
/** Trail ids per page of the due listing. */
const LISTING_PAGE = 200;
/** Trail ids named in a line that counts trails. */
const NAMED = 10;

type PassLogger = { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string, err?: unknown) => void };
/** The audit storage as the pass reads it: the due listing (or every trail), and a trail's handle. */
export type AccountTrailsStorage = {
  auditTrailsDueBefore?: (beforeTime: number, afterUserId: string | null, limit: number) => Promise<DueTrails>;
  auditChainTrails?: () => Promise<string[]>;
  existingPathForUser?: (userId: string) => string;
  forUser: (userId: string) => Promise<Partial<PrunableTrail>>;
};
/** The platform's expiring state, with the plain write the cursor needs when the store has it. */
export type PassState = ExpiringState & { setAccessState?: (key: string, value: unknown, expiresAt: number) => Promise<void> };

/** What the record of a pass (or of a run by hand) in the platform trail holds: counts only, no account id. */
export type AccountTrailsPrunedRecord = {
  diff: { retentionDays: number | null; before?: number };
  result: { cutoffTime: number; trigger: PruneTrigger; trails: number; removed: number; refused: number; failed: number; waiting: number; stopped: boolean };
};

export type AccountTrailsPruneDeps = {
  /** The retention in days; null only for a run by hand, with `before`. */
  retentionDays: number | null;
  /** A run by hand: the cut asked (seconds); refused when later than the retention allows. */
  before?: number;
  /** Default `pass`. */
  trigger?: PruneTrigger;
  storage: AccountTrailsStorage;
  /** The platform's expiring state (windows, cursor); null: none. */
  state: PassState | null;
  coreId: string;
  /** Writes the record of a cut in the account's trail; resolves whether the audit took it (the cut reads it back). */
  record: (userId: string, record: AccountPrunedRecord) => Promise<boolean>;
  /** Writes the record of the pass in the platform trail (when it removed something); a report, never a gate. */
  recordPass?: (record: AccountTrailsPrunedRecord) => Promise<boolean>;
  checkpointer?: TrailPruneDeps<AccountPrunedRecord>['checkpointer'];
  /** Awaited after each trail cut: the anchor lines are written before the next trail (none dropped). */
  flushAnchor?: () => Promise<void>;
  logger: PassLogger;
  /** Milliseconds since the epoch. */
  now?: () => number;
  batchSize?: number;
  /** Statements per visit (default the kind's). */
  maxBatches?: number;
  /** Visits per trail while a visit ends capped (default PRUNE_ACCOUNT_VISITS). */
  visits?: number;
  /** Wall time of the run (default PRUNE_ACCOUNTS_BUDGET_MS), read on `clock` (default `Date.now`). */
  budgetMs?: number;
  clock?: () => number;
  /** These trails only, in this order (a run by hand); no listing, no cadence, no cursor. */
  users?: string[];
  /** List a trail only when its oldest record is older than the retention plus PRUNE_ACCOUNT_CADENCE_DAYS (default: a pass). */
  cadence?: boolean;
  /** Each trail's outcome, as it ends (a run by hand prints it). */
  onTrail?: (report: AccountTrailReport) => void;
  /** Tests: the uid taken as this process's when the pass checks a file's owner itself (null: the process's). */
  uid?: number | null;
};

/** One trail of a run: its last visit's outcome and what all its visits removed. */
export type AccountTrailReport = {
  userId: string;
  status: PruneOutcome['status'] | 'not-opened' | 'unreadable';
  removed: number;
  visits: number;
  capped: boolean;
  chainFailure?: PruneOutcome['chainFailure'];
  waiting?: PruneOutcome['waiting'];
  /** `not-opened`: the uid of the file's owner. */
  uid?: number;
};

export type AccountTrailsPassResult = {
  /** `busy`: a window is held by another run; `refused`: the cut asked is later than allowed; `stopped`: on its budget. */
  status: 'busy' | 'refused' | 'done' | 'stopped';
  cutoffTime: number;
  /** Trails visited. */
  trails: number;
  /** Trails from which something was removed. */
  cut: number;
  removed: number;
  /** Refused trails by class (`seq-gap`, `row-mismatch`, `chain-unreadable`, ...). */
  refused: Record<string, number>;
  failed: number;
  unrecorded: number;
  waiting: number;
  notOpened: number;
};

/** The counters of the pass (log-only, like the chain's own). */
const accountTrailsPrune = { passes: 0, trailsCut: 0, removed: 0, refused: 0, failed: 0, waiting: 0, notOpened: 0, budgetStops: 0 };
export function accountTrailsPruneCounters (): Readonly<typeof accountTrailsPrune> {
  return { ...accountTrailsPrune };
}

const isoOf = (seconds: number): string => new Date(seconds * 1000).toISOString();
const named = (ids: string[]): string => ids.slice(0, NAMED).join(', ') + (ids.length > NAMED ? ', ...' : '');

/** The owner of a trail's file when it is not this process's user (null: same user, no file, or not a file store). */
async function foreignOwner (storage: AccountTrailsStorage, userId: string, self: number | null): Promise<number | null> {
  if (typeof storage.existingPathForUser !== 'function' || self == null) return null;
  try {
    const { uid } = await stat(storage.existingPathForUser(userId));
    return uid !== self ? uid : null;
  } catch {
    return null;
  }
}

/**
 * One run over the account trails of the core (`audit.accountTrails.retentionDays`):
 * the daily pass (`trigger: 'pass'`) or a run by hand (`'cli'`). Never the
 * platform trail. Each trail is cut by the code every trail shares
 * (`pruneTrail`, the account kind), visit after visit while a visit ends
 * capped, at most `visits` times; then the next trail. The pass lists the
 * due trails by the time of their oldest record (`auditTrailsDueBefore`;
 * without it, every trail), keyset-paged, and stops on its budget between
 * trails and between visits: the cursor is stored and the next pass goes on
 * after it. A run holds the run window of the core (with a token), the pass
 * also the day window, kept only once every due trail was walked. Never
 * throws: a trail's trouble is its status, logged and counted.
 */
export async function pruneAccountTrails (deps: AccountTrailsPruneDeps): Promise<AccountTrailsPassResult> {
  const now = (deps.now ?? Date.now)();
  const trigger: PruneTrigger = deps.trigger ?? 'pass';
  const logger = deps.logger;
  const label = `account trails retention (${trigger})`;
  const allowed = latestCutAllowed(deps.retentionDays, now);
  const cutoffTime = deps.before ?? allowed;
  const result: AccountTrailsPassResult = { status: 'done', cutoffTime, trails: 0, cut: 0, removed: 0, refused: {}, failed: 0, unrecorded: 0, waiting: 0, notOpened: 0 };
  if (!Number.isFinite(cutoffTime) || (deps.before == null && deps.retentionDays == null) || cutoffTime > allowed) {
    logger.error(`${label}: a removal up to ${Number.isFinite(cutoffTime) ? isoOf(cutoffTime) : String(cutoffTime)} refused: the latest cut allowed is ${isoOf(allowed)} ` +
      `(${deps.retentionDays != null ? 'audit.accountTrails.retentionDays ' + deps.retentionDays : 'no retention: ' + RETENTION_MIN_DAYS + ' days'})`);
    return { ...result, status: 'refused' };
  }
  const state = deps.state;
  const dayKey = ACCOUNTS_PRUNE_STATE_PREFIX + deps.coreId;
  const runKey = ACCOUNTS_PRUNE_RUN_STATE_PREFIX + deps.coreId;
  const cursorKey = ACCOUNTS_PRUNE_CURSOR_PREFIX + deps.coreId;
  const runToken = randomUUID();
  let heldDay = false;
  let heldRun = false;
  const free = async (key: string): Promise<void> => {
    try {
      await state?.deleteAccessState(key);
    } catch (err) {
      logger.error(`${label}: the window ${key} was not released (it expires on its own)`, err);
    }
  };
  const byHand = deps.users != null;
  const usesCursor = trigger === 'pass' && !byHand;
  const cadence = deps.cadence ?? (trigger === 'pass');
  const clock = deps.clock ?? Date.now;
  const deadline = clock() + (deps.budgetMs ?? PRUNE_ACCOUNTS_BUDGET_MS);
  const visits = deps.visits ?? PRUNE_ACCOUNT_VISITS;
  const self = deps.uid !== undefined ? deps.uid : (typeof process.getuid === 'function' ? process.getuid() : null);
  const gapIds: string[] = [];
  const waitIds: string[] = [];
  let waitGone = false;
  const foreign: Array<{ userId: string, uid: number }> = [];
  const unreadable: string[] = [];
  let stopped = false;
  accountTrailsPrune.passes++;
  try {
    if (state != null) {
      if (trigger === 'pass' && !byHand) {
        heldDay = await state.setAccessStateIfAbsent(dayKey, { at: now }, now + ACCOUNTS_PRUNE_WINDOW_MS);
        if (!heldDay) return { ...result, status: 'busy' };
      }
      heldRun = await state.setAccessStateIfAbsent(runKey, { at: now, trigger, token: runToken }, now + ACCOUNTS_PRUNE_RUN_WINDOW_MS);
      if (!heldRun) {
        if (heldDay) {
          heldDay = false;
          await free(dayKey);
        }
        return { ...result, status: 'busy' };
      }
    }
    let after: string | null = null;
    if (usesCursor && state?.getAccessState != null) {
      try {
        const saved = (await state.getAccessState(cursorKey))?.value as { after?: unknown } | null | undefined;
        if (typeof saved?.after === 'string') after = saved.after;
      } catch (err) {
        logger.warn(`${label}: the cursor of the previous pass could not be read: the walk starts over (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    const listBefore = cadence ? cutoffTime - PRUNE_ACCOUNT_CADENCE_DAYS * DAY_MS / 1000 : cutoffTime;
    let everyTrail: string[] | null = null;
    // One page of trails to visit, after `after` (null: the end of the list).
    const page = async (): Promise<{ ids: string[], next: string | null } | null> => {
      if (byHand) return after == null ? { ids: deps.users!, next: null } : null;
      if (typeof deps.storage.auditTrailsDueBefore === 'function') {
        const listed = await deps.storage.auditTrailsDueBefore(listBefore, after, LISTING_PAGE);
        const notOpened = listed.notOpened.filter((t) => !isPlatformTrail(t.userId));
        const failedIds = (listed.failed ?? []).filter((id) => !isPlatformTrail(id));
        foreign.push(...notOpened);
        unreadable.push(...failedIds);
        // A run by hand prints a line for these too (never opened, or not examined).
        for (const t of notOpened) deps.onTrail?.({ userId: t.userId, status: 'not-opened', removed: 0, visits: 0, capped: false, uid: t.uid });
        for (const id of failedIds) deps.onTrail?.({ userId: id, status: 'unreadable', removed: 0, visits: 0, capped: false });
        return { ids: listed.due, next: listed.next };
      }
      // A storage without the listing: every trail it holds, opened in turn (a trail not due is found so by its visit).
      if (everyTrail == null) everyTrail = typeof deps.storage.auditChainTrails === 'function' ? [...await deps.storage.auditChainTrails()].sort() : [];
      const rest = everyTrail.filter((id) => after == null || id > after);
      const ids = rest.slice(0, LISTING_PAGE);
      return { ids, next: rest.length > LISTING_PAGE ? ids[ids.length - 1] : null };
    };
    let listed = await page();
    while (listed != null) {
      for (const userId of listed.ids) {
        // Never the platform trail: it has its own retention.
        if (isPlatformTrail(userId)) {
          after = userId;
          continue;
        }
        if (clock() >= deadline) {
          stopped = true;
          break;
        }
        const report = await visitTrail(userId);
        deps.onTrail?.(report);
        // Stopped between two visits of this trail: the next run visits it again.
        if (stopped) break;
        after = userId;
      }
      if (stopped || listed.next == null) break;
      after = listed.next;
      listed = await page();
    }
    if (usesCursor && state != null) {
      try {
        if (stopped && after != null) {
          if (typeof state.setAccessState === 'function') await state.setAccessState(cursorKey, { after, cutoffTime }, now + ACCOUNTS_PRUNE_CURSOR_MS);
          else {
            await state.deleteAccessState(cursorKey);
            await state.setAccessStateIfAbsent(cursorKey, { after, cutoffTime }, now + ACCOUNTS_PRUNE_CURSOR_MS);
          }
        } else if (!stopped) {
          await state.deleteAccessState(cursorKey);
        }
      } catch (err) {
        logger.error(`${label}: the cursor was not ${stopped ? 'stored (the next pass starts over)' : 'cleared'}`, err);
      }
    }
    if (stopped) {
      accountTrailsPrune.budgetStops++;
      result.status = 'stopped';
      // The day's work is not done: the next sweep goes on from the cursor.
      if (heldDay) {
        heldDay = false;
        await free(dayKey);
      }
    }
  } catch (err) {
    logger.error(`${label} failed (${result.removed} record(s) removed before the failure)`, err);
    result.failed++;
    accountTrailsPrune.failed++;
    if (heldDay) {
      heldDay = false;
      await free(dayKey);
    }
  } finally {
    if (heldRun) {
      try {
        const current = await state?.getAccessState?.(runKey);
        if (current == null || (current.value as { token?: unknown } | null)?.token === runToken) await free(runKey);
      } catch {
        await free(runKey);
      }
    }
  }
  report();
  if (result.removed > 0 && deps.recordPass != null) {
    try {
      const written = await deps.recordPass({
        diff: { retentionDays: deps.retentionDays, ...(deps.before != null ? { before: deps.before } : {}) },
        result: {
          cutoffTime,
          trigger,
          trails: result.cut,
          removed: result.removed,
          refused: Object.values(result.refused).reduce((a, n) => a + n, 0),
          failed: result.failed,
          waiting: result.waiting,
          stopped
        }
      });
      if (!written) logger.warn(`${label}: the record of the pass (admin.accountTrails.pruned) was not written in the platform trail`);
    } catch (err) {
      logger.warn(`${label}: the record of the pass (admin.accountTrails.pruned) was not written in the platform trail: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;

  /** Every visit of one trail; never throws. */
  async function visitTrail (userId: string): Promise<AccountTrailReport> {
    const report: AccountTrailReport = { userId, status: 'nothing', removed: 0, visits: 0, capped: false };
    const owner = await foreignOwner(deps.storage, userId, self);
    if (owner != null) {
      foreign.push({ userId, uid: owner });
      return { ...report, status: 'not-opened', uid: owner };
    }
    result.trails++;
    for (let v = 0; v < visits; v++) {
      if (v > 0 && clock() >= deadline) {
        stopped = true;
        break;
      }
      const lines: Array<{ level: 'info' | 'warn' | 'error', msg: string, err?: unknown }> = [];
      let outcome: PruneOutcome;
      try {
        // Read again through the storage at every visit: an account erased, restored or overwritten meanwhile is seen.
        const trail = await deps.storage.forUser(userId);
        if (typeof trail.pruneRange !== 'function' || typeof trail.pruneThrough !== 'function' || typeof trail.getEvents !== 'function') {
          throw new Error('the audit storage cannot remove records of this trail');
        }
        outcome = await pruneTrail(accountTrailKind(userId), {
          retentionDays: deps.retentionDays,
          ...(deps.before != null ? { before: deps.before } : {}),
          trigger,
          trail: trail as PrunableTrail,
          state: null,
          coreId: deps.coreId,
          record: (record) => deps.record(userId, record),
          checkpointer: deps.checkpointer,
          logger: {
            info: (msg) => lines.push({ level: 'info', msg }),
            warn: (msg) => lines.push({ level: 'warn', msg }),
            error: (msg, err) => lines.push({ level: 'error', msg, err })
          },
          now: () => now,
          batchSize: deps.batchSize,
          maxBatches: deps.maxBatches
        });
      } catch (err) {
        outcome = { status: 'failed', removed: 0, capped: false };
        lines.push({ level: 'error', msg: `account trail retention (${userId}) failed`, err });
      }
      report.visits++;
      report.removed += outcome.removed;
      report.status = outcome.status;
      report.capped = outcome.capped;
      if (outcome.chainFailure != null) report.chainFailure = outcome.chainFailure;
      if (outcome.waiting != null) report.waiting = outcome.waiting;
      // A permanent refusal (chained records removed by other means) and a trail that waits are counted in one line per pass.
      const gap = outcome.status === 'chain-failed' && outcome.chainFailure?.reason === 'seq-gap';
      for (const l of lines) {
        if (l.level === 'info') continue;
        if (gap && l.level === 'error') continue;
        if (outcome.waiting != null && l.level === 'warn' && l.msg.includes(' wait: ')) continue;
        if (l.level === 'error') logger.error(l.msg, l.err);
        else logger.warn(l.msg);
      }
      if (outcome.status !== 'pruned' || !outcome.capped) break;
    }
    result.removed += report.removed;
    accountTrailsPrune.removed += report.removed;
    if (report.removed > 0) {
      result.cut++;
      accountTrailsPrune.trailsCut++;
      if (deps.flushAnchor != null) {
        try {
          await deps.flushAnchor();
        } catch (err) {
          logger.error(`${label}: the anchor lines of ${userId} were not flushed`, err);
        }
      }
    }
    switch (report.status) {
      case 'chain-failed': {
        const reason = report.chainFailure?.reason ?? 'chain-failed';
        result.refused[reason] = (result.refused[reason] ?? 0) + 1;
        accountTrailsPrune.refused++;
        if (reason === 'seq-gap') gapIds.push(userId);
        break;
      }
      case 'failed':
        result.failed++;
        accountTrailsPrune.failed++;
        break;
      case 'unrecorded':
      case 'unanchored':
        result.unrecorded++;
        break;
      default:
        break;
    }
    if (report.waiting != null) {
      result.waiting++;
      accountTrailsPrune.waiting++;
      waitIds.push(userId);
      if (report.waiting.gone) waitGone = true;
    }
    return report;
  }

  /** The lines of the run: one per pass, one per kind of trouble counted over trails. */
  function report (): void {
    if (gapIds.length > 0) {
      logger.error(`${label}: ${gapIds.length} trail(s) NOT cut: chained records are missing from their audit chain (removed without a prune anchor, ` +
        `by hand or by a script); such a trail is never cut by the retention and keeps growing: ${named(gapIds)} ` +
        '(bin/audit-chain.js verify --user <id> names the gap)');
    }
    if (waitIds.length > 0) {
      const line = `${label}: ${waitIds.length} trail(s) wait: records older than the cut are chained after a record that is not old enough` +
        `${waitGone ? ' or whose record is gone (no cut passes it: verify the trail)' : ''}: ${named(waitIds)}`;
      if (waitGone) logger.warn(line);
      else logger.info(line);
    }
    if (foreign.length > 0) {
      result.notOpened += foreign.length;
      accountTrailsPrune.notOpened += foreign.length;
      logger.error(`${label}: ${foreign.length} trail(s) NOT opened: their audit file belongs to another OS user ` +
        `(uid ${[...new Set(foreign.map((f) => f.uid))].join(', ')}): ${named(foreign.map((f) => f.userId))}; run the core as that user`);
    }
    if (unreadable.length > 0) {
      result.failed += unreadable.length;
      accountTrailsPrune.failed += unreadable.length;
      logger.error(`${label}: ${unreadable.length} trail(s) could not be examined (their audit file could not be read): ${named(unreadable)}`);
    }
    const refused = Object.entries(result.refused).map(([k, n]) => `${k} ${n}`).join(', ');
    logger.info(`${label}: ${result.trails} trail(s) visited, ${result.cut} cut, ${result.removed} record(s) older than ${isoOf(cutoffTime)} removed` +
      (refused !== '' ? `, refused: ${refused}` : '') + (result.failed > 0 ? `, ${result.failed} failed` : '') +
      (result.unrecorded > 0 ? `, ${result.unrecorded} not recorded` : '') + (result.waiting > 0 ? `, ${result.waiting} waiting` : '') +
      (result.notOpened > 0 ? `, ${result.notOpened} not opened` : '') + (stopped ? '; stopped on its budget: the next run goes on' : ''));
  }
}
