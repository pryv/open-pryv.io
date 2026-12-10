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
import { SYSTEM_USER_ACCESS_ID } from 'business/src/users/UserRepositoryOptions.ts';
import { getUsersRepository } from 'business/src/users/index.ts';
import { cmcLoopUserIds } from './cmcMall.ts';
import { createStoredEventChangeNotifier, notifierByUserId } from './eventChangeNotifications.ts';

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

type UsernameLookup = { getUsernameForUserId: (userId: string) => Promise<string | null | undefined> };

export async function scrubExpiredSharedSecrets (options: { now?: number; limit?: number; userIds?: string[]; usersRepository?: () => Promise<UsernameLookup> } = {}): Promise<{ accounts: number; scrubbed: number; failed: number }> {
  const logger = getLogger('shared-secrets');
  const mall = await getMall() as unknown as ItemsMall;
  const limit = options.limit ?? MAX_SCRUBBED_PER_PASS;
  // Accounts whose erasure is under way (or stopped half way) are left to it.
  const userIds = options.userIds ?? await cmcLoopUserIds();
  // A scrubbed item's listeners are told as an events write would tell them.
  // The users repository is reached per notification, inside the notifier
  // (which never throws): a failure there costs the signal, never the scrub.
  const usersRepository = options.usersRepository ?? (getUsersRepository as () => Promise<UsernameLookup>);
  const notifyEventChanged = notifierByUserId(
    createStoredEventChangeNotifier((userId: string, eventId: string) => mall.events.getOne(userId, eventId), logger),
    (userId: string) => usersRepository().then((r) => r.getUsernameForUserId(userId)));
  let scrubbed = 0;
  let accounts = 0;
  let failed = 0;
  for (const userId of userIds) {
    if (scrubbed >= limit) break;
    try {
      const now = options.now ?? timestamp.now();
      const onScrubbed = (eventId: string) => notifyEventChanged(userId, { id: eventId });
      const r = await S.scrubExpiredItems({ mall, userId, now, limit: limit - scrubbed, modifiedBy: SYSTEM_USER_ACCESS_ID, onScrubbed });
      if (r.scrubbed > 0) accounts++;
      scrubbed += r.scrubbed;
    } catch (err: unknown) {
      // Read again at the next pass; the line below counts it.
      failed++;
      logger.debug(`expired shared secrets: account ${userId} not read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (scrubbed > 0 || failed > 0) {
    logger.info(`expired shared secrets: ${scrubbed} item(s) scrubbed in ${accounts} account(s)` +
      (failed > 0 ? `, ${failed} account(s) not read` : '') +
      (scrubbed >= limit ? ', pass limit reached (the rest at the next pass)' : ''));
  }
  return { accounts, scrubbed, failed };
}
