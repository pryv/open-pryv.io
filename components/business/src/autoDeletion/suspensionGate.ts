/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The lock of a suspended account (see `account.autoDeletion.suspension`):
 * whether an account is suspended, read at every access expansion
 * (`MethodContext.retrieveExpandedAccess`), and what a suspended account may
 * still call. The state is the `suspended` field of the account's schedule row,
 * cached per account (negative answers too) and busted with the account's
 * cached data (`cache.unsetUserData`) by every writer: the sweep, the holder's
 * reactivation, an administrator's reset.
 *
 * With the feature off (`account.autoDeletion.enabled: false`) no account is
 * locked: the sweep does not run, so a lock would never end.
 */

import { getConfigSync } from '@pryv/boiler';
import cache from 'cache';
import { normalizeAutoDeletionConfig } from './config.ts';
import { createAutoDeletionState } from './state.ts';
import type { AccountStorage, Suspension } from './state.ts';

/**
 * The methods a suspended account may call: reading its schedule,
 * reactivating it, signing out. Through their own HTTP route only (never in a
 * batch or over socket.io).
 */
export const SUSPENDED_ALLOWED_METHODS: ReadonlySet<string> = new Set(['account.getAutoDeletion', 'account.reactivate', 'auth.logout']);

type ContextLike = {
  methodId: string | null;
  source?: { name?: string } | null;
  genericDispatch?: string;
};

/**
 * Whether the call of `context` may run on a suspended account: one of the
 * allowed methods on its own HTTP route, or the hand-off of a third-party
 * sign-in (`sso`: the session it stores is then usable for the allowed
 * methods only). Anything else is refused, a context without a method id
 * included.
 */
export function mayCallWhileSuspended (context: ContextLike): boolean {
  const source = context.source?.name;
  if (source === 'sso') return true;
  return source === 'http' && context.genericDispatch == null && context.methodId != null && SUSPENDED_ALLOWED_METHODS.has(context.methodId);
}

async function getState () {
  // Loaded on use: the storage barrel is initialised by then.
  const { getUserAccountStorage } = await import('storage');
  return createAutoDeletionState(await getUserAccountStorage() as unknown as AccountStorage);
}

function featureEnabled (): boolean {
  let raw: unknown;
  try {
    raw = getConfigSync().get('account:autoDeletion');
  } catch {
    // Config not booted (unit contexts): nothing is locked.
    return false;
  }
  return normalizeAutoDeletionConfig(raw).enabled;
}

/**
 * The suspension of account `userId` (`at`, `eraseAt`), or null. A failed read
 * throws: the request fails, it is neither let through nor refused as locked.
 */
export async function suspensionOf (userId: string): Promise<Pick<Suspension, 'at' | 'eraseAt'> | null> {
  if (!featureEnabled()) return null;
  const cached = cache.getAccountSuspension(userId);
  if (cached != null) return cached.suspension as Pick<Suspension, 'at' | 'eraseAt'> | null;
  const epoch = cache.getAccessLogicEpoch(userId);
  const row = await (await getState()).getBookkeeping(userId);
  const s = row?.suspended;
  const suspension = s != null ? { at: s.at, eraseAt: s.eraseAt } : null;
  cache.setAccountSuspension(userId, suspension, epoch);
  return suspension;
}
