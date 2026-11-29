/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import timestamp from 'unix-timestamp';
import { getMall } from 'mall';
import * as S from 'shared-secrets';
import type { ItemsMall } from 'shared-secrets/src/expiry.ts';
import { getUsersRepository } from 'business/src/users/index.ts';
import { SYSTEM_USER_ACCESS_ID } from 'business/src/users/UserRepositoryOptions.ts';

/**
 * The scrub of expired shared secrets on this core. Expiry is decided when an
 * item is read; an item nobody reads again would keep its payload after its
 * time ran out. This pass runs after each pass of the account auto-deletion
 * sweep (the core's background loop, every `account.autoDeletion.sweepIntervalMs`)
 * and moves every pending item past its expiry out of `pending` as a retrieval
 * would (status `discarded`, info `expired`, payload dropped). At most
 * MAX_SCRUBBED_PER_PASS items per pass; the rest wait for the next one.
 */

export const MAX_SCRUBBED_PER_PASS = 1000;

export async function scrubExpiredSharedSecrets (options: { now?: number; limit?: number; userIds?: string[] } = {}): Promise<{ accounts: number; scrubbed: number; failed: number }> {
  const logger = getLogger('shared-secrets');
  const mall = await getMall() as unknown as ItemsMall;
  const now = options.now ?? timestamp.now();
  const limit = options.limit ?? MAX_SCRUBBED_PER_PASS;
  const userIds = options.userIds ??
    ((await (await getUsersRepository()).getAllUsersIdAndName()) as Array<{ id: string }>).map((u) => u.id);
  let scrubbed = 0;
  let accounts = 0;
  let failed = 0;
  for (const userId of userIds) {
    if (scrubbed >= limit) break;
    try {
      const r = await S.scrubExpiredItems({ mall, userId, now, limit: limit - scrubbed, modifiedBy: SYSTEM_USER_ACCESS_ID });
      if (r.scrubbed > 0) accounts++;
      scrubbed += r.scrubbed;
    } catch (_err) {
      // Read again at the next pass; the line below counts it (no id, no content).
      failed++;
    }
  }
  if (scrubbed > 0 || failed > 0) {
    logger.info(`expired shared secrets: ${scrubbed} item(s) scrubbed in ${accounts} account(s)` +
      (failed > 0 ? `, ${failed} account(s) not read` : '') +
      (scrubbed >= limit ? ', pass limit reached (the rest at the next pass)' : ''));
  }
  return { accounts, scrubbed, failed };
}
