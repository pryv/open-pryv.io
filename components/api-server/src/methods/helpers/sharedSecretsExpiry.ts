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
 *
 * The accounts holding a pending item past its expiry are found first, in a
 * few reads over all the accounts of the core (`usersWithLapsedLocalEvents`),
 * and only those are read one by one. Where the local store cannot tell, or
 * that read fails (logged), every account is read, as before.
 */

export const MAX_SCRUBBED_PER_PASS = 1000;
/** Accounts asked about at once for lapsed items. */
const ACCOUNTS_PER_READ = 1000;

type UsernameLookup = { getUsernameForUserId: (userId: string) => Promise<string | null | undefined> };
type LapsedLookup = { usersWithLapsedLocalEvents?: (userIds: string[], type: string, now: number) => Promise<string[] | null> };

/**
 * Of `userIds` (in their order), those that may hold an expired pending item:
 * the accounts with a live item of the shared-secret type that has no positive
 * duration or ended by `now`. All of them when the store cannot tell or the
 * read failed: no account is left out on a guess.
 */
async function accountsToRead (mall: LapsedLookup, userIds: string[], now: number, logger: { warn: (msg: string) => void }): Promise<string[]> {
  if (typeof mall.usersWithLapsedLocalEvents !== 'function') return userIds;
  const found = new Set<string>();
  try {
    for (let i = 0; i < userIds.length; i += ACCOUNTS_PER_READ) {
      const some = await mall.usersWithLapsedLocalEvents(userIds.slice(i, i + ACCOUNTS_PER_READ), S.EVENT_TYPE, now);
      if (some == null) return userIds;
      for (const id of some) found.add(id);
    }
  } catch (err: unknown) {
    logger.warn(`expired shared secrets: the accounts holding expired items could not be found at once, every account is read in this pass: ${err instanceof Error ? err.message : String(err)}`);
    return userIds;
  }
  return userIds.filter((id) => found.has(id));
}

export async function scrubExpiredSharedSecrets (options: { now?: number; limit?: number; userIds?: string[]; usersRepository?: () => Promise<UsernameLookup> } = {}): Promise<{ accounts: number; scrubbed: number; failed: number }> {
  const logger = getLogger('shared-secrets');
  const mall = await getMall() as unknown as ItemsMall & LapsedLookup;
  const limit = options.limit ?? MAX_SCRUBBED_PER_PASS;
  // Accounts whose erasure is under way (or stopped half way) are left to it.
  const listed = options.userIds ?? await cmcLoopUserIds();
  const userIds = await accountsToRead(mall, listed, options.now ?? timestamp.now(), logger);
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
