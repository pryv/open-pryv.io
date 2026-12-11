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
 * still answer. The state is the `suspended` field of the account's schedule
 * row, cached per account (negative answers too) and busted with the account's
 * cached data (`cache.unsetUserData`) by every writer: the sweep, the holder's
 * reactivation, an administrator's reset.
 *
 * The lock is in force while the feature is on and the grace above 0
 * (`account.autoDeletion.enabled`, `suspension.graceDays`): read from this
 * process's configuration, the platform store applied (every process that
 * expands accesses loads it). Otherwise no account is locked and nothing is
 * read: the sweep then lifts the suspension of an account at its first use,
 * and erases one left unused at its stored date.
 */

import { getConfigSync } from '@pryv/boiler';
import cache from 'cache';
import { RELATIONSHIP_ROLES, canonicalLocalStreamId, NS_INBOX, ET_REVOKE, ET_BACK_CHANNEL } from 'cmc/src/constants.ts';
import { MAX_GRACE_DAYS } from './config.ts';
import { createAutoDeletionState } from './state.ts';
import type { AccountStorage, Suspension } from './state.ts';

/**
 * The methods the holder of a suspended account may call: reading its
 * schedule, reactivating it, signing out. Through their own HTTP route only
 * (never in a batch or over socket.io).
 */
export const SUSPENDED_ALLOWED_METHODS: ReadonlySet<string> = new Set(['account.getAutoDeletion', 'account.reactivate', 'auth.logout']);

type AccessLike = { type?: string; clientData?: { cmc?: { role?: unknown } | null; delegation?: { kind?: unknown } | null } | null } | null | undefined;

const isRelationshipAccess = (a: AccessLike): boolean => RELATIONSHIP_ROLES.includes(a?.clientData?.cmc?.role as string);
const delegationMarker = (kind: string) => (a: AccessLike): boolean => a?.clientData?.delegation?.kind === kind;

/**
 * What other accounts (on this core or another) may still do in a suspended
 * account, each with the access it must come with: write a notice or tear a
 * relationship down. None of them answers data of the account (see the
 * CHANGELOG entry and `[ASUB]`):
 *  - `events.create` by a relationship access (CMC counterparty or member):
 *    only a revocation or a back-channel notice into the inbox
 *    (`peerWriteRefusal`); answers the event it wrote;
 *  - `accesses.delete` by a relationship access (a peer deleting the access it
 *    holds); answers the deleted ids;
 *  - the delegation controlled-side calls that end a relationship or a pending
 *    invite (`releaseControl`, `undoCreation`: control bearer;
 *    `notifyDetach`: notify bearer; `refuseResponse`, `acceptComplete`:
 *    invite capability); they answer flags. `undoCreation` erases an account
 *    only while it is what its creation left, minutes old and never used:
 *    never an account old enough to be suspended. `issueToken`,
 *    `controlledStatus`, `getRelationshipStatus` and `acceptResponse` (a token, a fact
 *    of the account, a control endpoint) stay refused (a refused
 *    `getRelationshipStatus` leaves the controlled account's check undecided);
 *    their same-core dispatch, which skips the method chain, checks the
 *    suspension itself (`suspendedAccountRefusal` in methods/delegations.ts).
 */
export const PEER_WRITE_METHODS: Readonly<Record<string, (access: AccessLike) => boolean>> = Object.freeze({
  'events.create': isRelationshipAccess,
  'accesses.delete': isRelationshipAccess,
  'delegations.releaseControl': delegationMarker('control'),
  'delegations.undoCreation': delegationMarker('control'),
  'delegations.notifyDetach': delegationMarker('notify'),
  'delegations.refuseResponse': delegationMarker('invite-capability'),
  'delegations.acceptComplete': delegationMarker('invite-capability')
});

/**
 * The notices a peer may still deliver into a suspended account, and the
 * streams each goes to. (A member's revocation is written by the server, never
 * through `events.create`; a member leaving reaches the group by a revocation
 * in the inbox or the deletion of its membership access, both let through.)
 */
const inInbox = (id: string): boolean => id === NS_INBOX;
const PEER_NOTICES: Readonly<Record<string, (canonicalStreamId: string) => boolean>> = Object.freeze({
  [ET_REVOKE]: inInbox,
  [ET_BACK_CHANNEL]: inInbox
});

/**
 * Why a call is let through on a suspended account:
 *  - `holder`: one of `SUSPENDED_ALLOWED_METHODS`;
 *  - `sign-in`: the hand-off of a third-party sign-in (`sso`, built server
 *    side: the session it stores is then usable for the holder's methods only);
 *  - `peer-write`: one of `PEER_WRITE_METHODS` with its access, on its own
 *    HTTP route or as an in-process delivery (`local-delivery`).
 */
export type SuspendedCallKind = 'holder' | 'sign-in' | 'peer-write';

type ContextLike = {
  methodId: string | null;
  source?: { name?: string } | null;
  genericDispatch?: string;
  access?: AccessLike;
};

/** Why the call of `context` may run on a suspended account, or null: refused (a context without a method id included). */
export function suspendedCallKind (context: ContextLike): SuspendedCallKind | null {
  const source = context.source?.name;
  if (source === 'sso') return 'sign-in';
  const methodId = context.methodId;
  if (methodId == null || context.genericDispatch != null) return null;
  if (source === 'http' && SUSPENDED_ALLOWED_METHODS.has(methodId)) return 'holder';
  const peer = Object.hasOwn(PEER_WRITE_METHODS, methodId) ? PEER_WRITE_METHODS[methodId] : null;
  const peerSource = source === 'http' || (source === 'local-delivery' && methodId === 'events.create');
  if (peer != null && peerSource && peer(context.access)) return 'peer-write';
  return null;
}

/** Whether the call of `context` may run on a suspended account. */
export function mayCallWhileSuspended (context: ContextLike): boolean {
  return suspendedCallKind(context) != null;
}

/**
 * For an `events.create` let through as a peer write: true (refused) unless
 * it is one of `PEER_NOTICES` into its own stream only (a revocation or a
 * back-channel into `:_cmc:inbox`).
 */
export function peerWriteRefusal (params: { streamIds?: unknown; streamId?: unknown; type?: unknown } | null | undefined): boolean {
  const type = params?.type;
  const allowedIn = typeof type === 'string' && Object.hasOwn(PEER_NOTICES, type) ? PEER_NOTICES[type] : null;
  if (allowedIn == null) return true;
  const streamIds = Array.isArray(params?.streamIds) ? params.streamIds : (params?.streamId != null ? [params.streamId] : []);
  if (streamIds.length === 0) return true;
  return !streamIds.every((s) => {
    const id = canonicalLocalStreamId(s);
    return typeof id === 'string' && allowedIn(id);
  });
}

let state: { storage: unknown; value: ReturnType<typeof createAutoDeletionState> } | null = null;
async function getState () {
  // Loaded on use: the storage barrel is initialised by then. The state
  // object is built once per storage instance.
  const { getUserAccountStorage } = await import('storage');
  const storage = await getUserAccountStorage();
  if (state == null || state.storage !== storage) state = { storage, value: createAutoDeletionState(storage as unknown as AccountStorage) };
  return state.value;
}

/**
 * Whether the lock is in force: the feature on (`enabled`, true unless set to
 * false, as the request paths read it) and a grace above 0. A configuration
 * not loaded throws (the request fails), never "not locked".
 */
export function lockInForce (): boolean {
  const config = getConfigSync();
  const enabled = config.get('account:autoDeletion:enabled');
  if (enabled === false) return false;
  const grace = config.get('account:autoDeletion:suspension:graceDays');
  return Number.isInteger(grace) && (grace as number) > 0 && (grace as number) <= MAX_GRACE_DAYS;
}

/**
 * The suspension of account `userId` (`at`, `eraseAt`) while the lock is in
 * force, or null. A failed read throws: the request fails, it is neither let
 * through nor refused as locked.
 */
export async function suspensionOf (userId: string): Promise<Pick<Suspension, 'at' | 'eraseAt'> | null> {
  if (!lockInForce()) return null;
  const cached = cache.getAccountSuspension(userId);
  if (cached != null) return cached.suspension as Pick<Suspension, 'at' | 'eraseAt'> | null;
  const epoch = cache.getAccessLogicEpoch(userId);
  const row = await (await getState()).getBookkeeping(userId);
  const s = row?.suspended;
  const suspension = s != null ? { at: s.at, eraseAt: s.eraseAt } : null;
  cache.setAccountSuspension(userId, suspension, epoch);
  return suspension;
}
