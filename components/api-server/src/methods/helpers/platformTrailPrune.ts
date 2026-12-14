/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import * as storages from 'storages';
import { PLATFORM_TRAIL_USER_ID } from 'storages/interfaces/auditStorage/AuditStorage.ts';
import { platformTrailRetentionDays, platformTrailPruneOnlyExported, platformTrailKeeps, prunePlatformTrail, PRUNED_METHOD_ID } from 'audit/src/platformTrailRetention.ts';
import type { PrunableTrail, ExpiringState, PrunedRecord, PruneOutcome } from 'audit/src/platformTrailRetention.ts';
import { getAuditCheckpointer, createAuditCheckpointer } from 'audit/src/auditCheckpoints.ts';
import type { AuditCheckpointer } from 'audit/src/auditCheckpoints.ts';
import { recordAdminAct } from './adminAudit.ts';
import type { AdminAuditContext } from './adminAudit.ts';

/**
 * The retention pass of this core's platform trail
 * (`audit.platformTrail.retentionDays`), run after each account auto-deletion
 * sweep pass in the API worker designated for the core's background loops,
 * at most once a day per core (logic: audit/src/platformTrailRetention.ts).
 * Off when the retention is null, audit is off, or the audit storage does not
 * keep the trail. The record of each removal is written through the audit
 * (platform trail and syslog), subject `system`, `trigger: 'pass'`, before
 * the removal. With `audit.platformTrail.pruneOnlyExported` it stops where
 * the recorded exports stop.
 */

const NO_TRACING = Object.freeze({ startSpan () {}, finishSpan () {}, logForSpan () {} });

export type TrailStorage = { acceptsPlatformTrail?: () => boolean; forUser: (userId: string) => Promise<Partial<PrunableTrail>> };

/** The record of a removal, through the audit; false when it would not be kept or was not written. */
async function recordPruned (config: ConfigLike, record: PrunedRecord): Promise<boolean> {
  if (!platformTrailKeeps(config, PRUNED_METHOD_ID)) return false;
  const context: AdminAuditContext & Record<string, unknown> = {
    methodId: PRUNED_METHOD_ID,
    access: { id: 'system' },
    auditIntegrityPayload: { subject: { via: 'system' } },
    source: { name: 'system' },
    tracing: NO_TRACING
  };
  // Logs its own failure.
  return await recordAdminAct(context, PRUNED_METHOD_ID, record);
}

/**
 * One pass on this core (null when the retention is off). `options` are for
 * tests: the clock, the batch size and count, the record writer, the trail and its storage.
 */
export async function prunePlatformTrailPass (config: ConfigLike, options: { now?: () => number; batchSize?: number; maxBatches?: number; record?: (record: PrunedRecord) => Promise<boolean>; trail?: PrunableTrail; storage?: TrailStorage } = {}): Promise<PruneOutcome | null> {
  const retentionDays = platformTrailRetentionDays(config);
  if (retentionDays == null || config.get('audit:active') !== true) return null;
  const logger = getLogger('platform-trail-retention');
  const storage = options.storage ?? (storages.auditStorage as unknown as TrailStorage | null);
  if (storage == null || storage.acceptsPlatformTrail?.() !== true) return null;
  let trail: PrunableTrail | undefined = options.trail;
  if (trail == null) {
    const handle = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    if (typeof handle.pruneRange !== 'function' || typeof handle.pruneThrough !== 'function' || typeof handle.getEvents !== 'function') {
      logger.warn('the audit storage cannot remove records of the platform trail: audit.platformTrail.retentionDays is not applied');
      return null;
    }
    trail = handle as PrunableTrail;
  }
  const platformDB = storages.platformDB as unknown as Partial<ExpiringState> | null;
  const state = typeof platformDB?.setAccessStateIfAbsent === 'function' && typeof platformDB.deleteAccessState === 'function' ? platformDB as ExpiringState : null;
  if (state == null) logger.warn('the platform store keeps no expiring state: the platform trail retention pass runs at every sweep, with no window of a day');
  // The anchor at the cut, signed with the core's checkpoint key when it has
  // one (the audit's own checkpointer). One that cannot be built (the key
  // file gone since the boot) removes nothing.
  let checkpointer: AuditCheckpointer;
  try {
    checkpointer = getAuditCheckpointer() ?? createAuditCheckpointer(config, logger);
  } catch (err) {
    logger.error('platform trail retention: nothing removed: the audit chain checkpointer cannot be built: ' + (err instanceof Error ? err.message : String(err)));
    return { status: 'unanchored', removed: 0, capped: false };
  }
  return await prunePlatformTrail({
    retentionDays,
    pruneOnlyExported: platformTrailPruneOnlyExported(config),
    trigger: 'pass',
    trail,
    state,
    coreId: String(config.get('core:id') ?? 'single'),
    record: options.record ?? ((record) => recordPruned(config, record)),
    checkpointer,
    logger,
    now: options.now,
    batchSize: options.batchSize,
    maxBatches: options.maxBatches
  });
}
