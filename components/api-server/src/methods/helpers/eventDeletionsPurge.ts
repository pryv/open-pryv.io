/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import { getMall } from 'mall';
import { purgeEventDeletionRecords, readEventDeletionRetentionDays, RETENTION_SETTING } from 'business/src/events/deletionRecordsPurge.ts';
import type { DeletionRecordsStore, PurgeResult } from 'business/src/events/deletionRecordsPurge.ts';
import { cmcLoopUserIds } from './cmcMall.ts';
import { recordAdminAct } from './adminAudit.ts';
import type { AdminAuditContext } from './adminAudit.ts';

/**
 * The purge of event deletion records past
 * `versioning.deletionRecords.retentionDays` on this core (logic:
 * business/src/events/deletionRecordsPurge.ts). Run in the chain of passes
 * that follows each account auto-deletion sweep pass, at most once a day per
 * process: the first sweep pass after a start runs one, and so does the next
 * sweep pass after one that stopped at its limit or left an account. The
 * value is read at
 * each pass (a platform store value applies to the next one). The accounts
 * under erasure are left to it. A pass that removed something is recorded in
 * the platform trail (`admin.eventDeletionRecords.pruned`, counts only: no
 * account, no event id), after the removals.
 */

const PASS_INTERVAL_MS = 24 * 3600 * 1000;

export const EVENT_DELETION_RECORDS_PRUNED_ACT = 'admin.eventDeletionRecords.pruned';

/** The record of a pass in the platform trail: counts only. */
export type EventDeletionRecordsPrunedRecord = {
  diff: { retentionDays: number };
  result: { trigger: 'pass'; records: number; versions: number; accounts: number; failed: number; capped: boolean };
};

const NO_TRACING = Object.freeze({ startSpan () {}, finishSpan () {}, logForSpan () {} });

/** The record of a pass, through the audit (platform trail and syslog); false when not written (logged by `recordAdminAct`). */
async function recordPassInPlatformTrail (record: EventDeletionRecordsPrunedRecord): Promise<boolean> {
  const context: AdminAuditContext & Record<string, unknown> = {
    methodId: EVENT_DELETION_RECORDS_PRUNED_ACT,
    access: { id: 'system' },
    auditIntegrityPayload: { subject: { via: 'system' } },
    source: { name: 'system' },
    tracing: NO_TRACING
  };
  return await recordAdminAct(context, EVENT_DELETION_RECORDS_PRUNED_ACT, record);
}

let lastPassAt: number | null = null;

/** Forget the last pass: the next call runs one (tests). */
export function resetEventDeletionsPurgeState (): void {
  lastPassAt = null;
}

export type EventDeletionsPassOptions = {
  /** ms, for the once-a-day window */
  clock?: () => number;
  /** pryv seconds, for the cutoff */
  now?: () => number;
  store?: DeletionRecordsStore;
  listUserIds?: () => Promise<string[]>;
  maxRecords?: number;
  /** false: run whatever the time of the last pass (tests, a run by hand) */
  daily?: boolean;
  /** The writer of the pass's platform-trail record (tests). */
  recordPass?: (record: EventDeletionRecordsPrunedRecord) => Promise<boolean>;
};

/**
 * One pass, or null when the retention is off, the last pass is less than a
 * day old, or the setting is malformed (logged).
 */
export async function purgeEventDeletionRecordsPass (config: ConfigLike, options: EventDeletionsPassOptions = {}): Promise<PurgeResult | null> {
  const logger = getLogger('event-deletions-purge');
  let retentionDays: number | null;
  try {
    retentionDays = readEventDeletionRetentionDays(config);
  } catch (err) {
    logger.warn(`[event-deletions-purge] not run: ${(err as Error).message}`);
    return null;
  }
  if (retentionDays == null) return null;
  const clock = options.clock ?? Date.now;
  if (options.daily !== false && lastPassAt != null && clock() - lastPassAt < PASS_INTERVAL_MS) return null;
  lastPassAt = clock();
  const t0 = Date.now();
  let r: PurgeResult;
  try {
    const store = options.store ?? (await getMall() as unknown as DeletionRecordsStore);
    r = await purgeEventDeletionRecords({
      store,
      listUserIds: options.listUserIds ?? (() => cmcLoopUserIds()),
      retentionDays,
      ...(options.now != null ? { now: options.now } : {}),
      ...(options.maxRecords != null ? { maxRecords: options.maxRecords } : {}),
      logger
    });
  } catch (err) {
    // A pass that could not run (the accounts not listed): the next sweep pass tries again.
    lastPassAt = null;
    throw err;
  }
  // A pass that stopped at its limit or left an account is followed by
  // another at the next sweep pass, not a day later.
  if (r.capped || r.failed > 0) lastPassAt = null;
  if (r.unsupported) {
    logger.warn(`[event-deletions-purge] the local store cannot remove event deletion records: ${RETENTION_SETTING} is not applied`);
  } else if (r.records > 0 || r.failed > 0) {
    logger.info(`[event-deletions-purge] removed ${r.records} event deletion record(s) older than ${retentionDays} day(s) ` +
      `(${r.versions} version row(s), ${r.users} of ${r.accounts} account(s), ${r.failed} account(s) left for the next pass) in ${Date.now() - t0} ms` +
      (r.capped ? ', pass limit reached (the rest at the next pass)' : ''));
  }
  // Audit off: no trail to write to (the log line above stays).
  const recordPass = options.recordPass ?? (config.get('audit:active') === true ? recordPassInPlatformTrail : null);
  if (r.records > 0 && recordPass != null) {
    const record: EventDeletionRecordsPrunedRecord = {
      diff: { retentionDays },
      result: { trigger: 'pass', records: r.records, versions: r.versions, accounts: r.users, failed: r.failed, capped: r.capped }
    };
    try {
      const written = await recordPass(record);
      if (!written) logger.warn(`[event-deletions-purge] the record of the pass (${EVENT_DELETION_RECORDS_PRUNED_ACT}) was not written in the platform trail`);
    } catch (err) {
      logger.warn(`[event-deletions-purge] the record of the pass (${EVENT_DELETION_RECORDS_PRUNED_ACT}) was not written in the platform trail: ${(err as Error).message}`);
    }
  }
  return r;
}
