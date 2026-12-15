/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import { createId as cuid } from '@paralleldrive/cuid2';
import timestamp from 'unix-timestamp';
import { ACCOUNT_PRUNED_METHOD_ID } from './trailRetention.ts';
import type { AccountPrunedRecord } from './trailRetention.ts';

/**
 * The record of a removal from an account's own trail by the retention
 * (`account.auditPruned`), written by the server in that trail as it writes
 * `account.restored` (type `audit-log/account`, `createdBy: 'system'`, the
 * stream of its action, no access stream): ids, times, counts, a hash and a
 * signature, no username, address or free text. The account holder reads it
 * with the rest of the trail.
 */

const logger = getLogger('account-trail-retention');

const ACCOUNT_EVENT_TYPE = 'audit-log/account';

type ConfigReader = { get (key: string): unknown };

/**
 * Writes the record of a removal in `userId`'s trail; resolves whether the
 * audit took it (whether it was stored is for the caller to read back: a
 * filter that drops it, or an erased account under `erase`, resolves true
 * with nothing stored). Never throws.
 */
export async function recordAccountAuditPruned (userId: string, record: AccountPrunedRecord, config: ConfigReader): Promise<boolean> {
  try {
    if (config.get('audit:active') !== true) return false;
    // Loaded on demand: the audit singleton must not be pulled in before the
    // storages have initialised it.
    const audit = (await import('./index.ts')).default;
    if (audit.filter == null) return false;
    const now = timestamp.now();
    await audit.eventForUser(userId, {
      id: cuid(),
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: [audit.CONSTANTS.ACTION_STREAM_ID_PREFIX + ACCOUNT_PRUNED_METHOD_ID],
      time: now,
      endTime: now,
      created: now,
      modified: now,
      trashed: false,
      type: ACCOUNT_EVENT_TYPE,
      content: { action: ACCOUNT_PRUNED_METHOD_ID, source: { name: 'system' }, record }
    }, ACCOUNT_PRUNED_METHOD_ID, 'event');
    return true;
  } catch (err) {
    logger.error(`Audit record "${ACCOUNT_PRUNED_METHOD_ID}" not written for ${userId}`, err);
    return false;
  }
}
