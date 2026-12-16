/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import * as storages from 'storages';
import { accountTrailsRetentionDays, pruneAccountTrails } from 'audit/src/accountTrailsRetention.ts';
import type { AccountTrailsStorage, AccountTrailsPassResult, AccountTrailsPrunedRecord, PassState, AccountTrailReport } from 'audit/src/accountTrailsRetention.ts';
import { recordAccountAuditPruned } from 'audit/src/accountTrailRecords.ts';
import { ACCOUNT_TRAILS_PRUNED_METHOD_ID } from 'audit/src/trailRetention.ts';
import type { AccountPrunedRecord, PruneTrigger } from 'audit/src/trailRetention.ts';
import { getAuditCheckpointer, createAuditCheckpointer } from 'audit/src/auditCheckpoints.ts';
import type { AuditCheckpointer } from 'audit/src/auditCheckpoints.ts';
import { recordAdminAct } from './adminAudit.ts';
import type { AdminAuditContext } from './adminAudit.ts';

/**
 * The retention pass of the accounts' audit trails of this core
 * (`audit.accountTrails.retentionDays`), run after the platform trail's in
 * the chain of passes that follows each account auto-deletion sweep pass
 * (logic: audit/src/accountTrailsRetention.ts). Off when the retention is
 * null, audit is off, or the audit storage cannot remove records. Each cut
 * is recorded in the account's own trail (`account.auditPruned`) before
 * anything goes; a pass that removed something is recorded in the platform
 * trail (`admin.accountTrails.pruned`, counts only). Also the code of
 * `bin/admin.js audit prune-users` (`trigger: 'cli'`).
 */

const NO_TRACING = Object.freeze({ startSpan () {}, finishSpan () {}, logForSpan () {} });

/** The record of a pass in the platform trail, through the audit; false when not written. */
async function recordPassInPlatformTrail (record: AccountTrailsPrunedRecord): Promise<boolean> {
  const context: AdminAuditContext & Record<string, unknown> = {
    methodId: ACCOUNT_TRAILS_PRUNED_METHOD_ID,
    access: { id: 'system' },
    auditIntegrityPayload: { subject: { via: 'system' } },
    source: { name: 'system' },
    tracing: NO_TRACING
  };
  // Logs its own failure.
  return await recordAdminAct(context, ACCOUNT_TRAILS_PRUNED_METHOD_ID, record);
}

export type AccountTrailsRunOptions = {
  now?: () => number;
  batchSize?: number;
  maxBatches?: number;
  visits?: number;
  budgetMs?: number;
  /** The clock of the budget (default `Date.now`). */
  clock?: () => number;
  trigger?: PruneTrigger;
  before?: number;
  users?: string[];
  cadence?: boolean;
  record?: (userId: string, record: AccountPrunedRecord) => Promise<boolean>;
  recordPass?: (record: AccountTrailsPrunedRecord) => Promise<boolean>;
  storage?: AccountTrailsStorage;
  state?: PassState | null;
  onTrail?: (report: AccountTrailReport) => void;
  /** Tests: the uid taken as this process's for the owner check (null: the process's). */
  uid?: number | null;
};

/**
 * One run over the account trails of this core (null when it is off: no
 * retention and no cut asked by hand, audit off, or a storage that cannot
 * remove). `options` are for the hand command and tests.
 */
export async function pruneAccountTrailsPass (config: ConfigLike, options: AccountTrailsRunOptions = {}): Promise<AccountTrailsPassResult | null> {
  const retentionDays = accountTrailsRetentionDays(config);
  if ((retentionDays == null && options.before == null) || config.get('audit:active') !== true) return null;
  const logger = getLogger('account-trails-retention');
  const storage = options.storage ?? (storages.auditStorage as unknown as AccountTrailsStorage | null);
  if (storage == null || typeof storage.forUser !== 'function') return null;
  if (typeof storage.auditTrailsDueBefore !== 'function' && typeof storage.auditChainTrails !== 'function' && options.users == null) {
    logger.warn('the audit storage cannot list its trails: audit.accountTrails.retentionDays is not applied');
    return null;
  }
  let state: PassState | null;
  if (options.state !== undefined) {
    state = options.state;
  } else {
    const platformDB = storages.platformDB as unknown as Partial<PassState> | null;
    state = typeof platformDB?.setAccessStateIfAbsent === 'function' && typeof platformDB.deleteAccessState === 'function' ? platformDB as PassState : null;
    if (state == null) logger.warn('the platform store keeps no expiring state: the account trails retention pass runs at every sweep, with no window of a day');
  }
  // The anchor at each cut, signed with the core's checkpoint key when it has one. One that cannot be built removes nothing.
  let checkpointer: AuditCheckpointer;
  try {
    checkpointer = getAuditCheckpointer() ?? createAuditCheckpointer(config, logger);
  } catch (err) {
    logger.error('account trails retention: nothing removed: the audit chain checkpointer cannot be built: ' + (err instanceof Error ? err.message : String(err)));
    return null;
  }
  const anchor = checkpointer.anchor;
  return await pruneAccountTrails({
    retentionDays,
    ...(options.before != null ? { before: options.before } : {}),
    trigger: options.trigger ?? 'pass',
    storage,
    state,
    coreId: String(config.get('core:id') ?? 'single'),
    record: options.record ?? ((userId, record) => recordAccountAuditPruned(userId, record, config)),
    recordPass: options.recordPass ?? recordPassInPlatformTrail,
    checkpointer,
    ...(anchor != null ? { flushAnchor: () => anchor.flush() } : {}),
    logger,
    now: options.now,
    batchSize: options.batchSize,
    maxBatches: options.maxBatches,
    visits: options.visits,
    budgetMs: options.budgetMs,
    ...(options.clock != null ? { clock: options.clock } : {}),
    users: options.users,
    cadence: options.cadence,
    onTrail: options.onTrail,
    ...(options.uid !== undefined ? { uid: options.uid } : {})
  });
}
