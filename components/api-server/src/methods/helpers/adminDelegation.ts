/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { store as delegationStore } from 'delegation';
import { factory as errors } from 'errors';
import { buildMallForCmc } from './cmcMall.ts';

/**
 * No administration while delegated. An account that has a delegate (a
 * delegation relationship where it is the controlled side, in any status: a
 * pending request, an active or a stale relationship, until the account
 * detaches it) opens, renews or steps up no administrator session, claims no
 * role, does not become the first administrator and is granted no role. A
 * delegate acts as the account's owner on its data and can reach a sign-in of
 * it (an email change then a password reset), so an account with a delegate
 * is never an administrator. The other way round, an account holding an
 * administrator role does not ask for a delegate (delegations.requestAttach).
 *
 * The relationship is stored on the account's own core, which is the core
 * that checks it: the personal-token routes run on the account's home core,
 * a role is granted on the account's home core.
 */

export const ACCOUNT_HAS_DELEGATE = 'account-has-delegate';
export const ACCOUNT_HOLDS_ADMIN_ROLE = 'account-holds-admin-role';

/** Whether the account (of this core) has a delegation relationship; a failed read throws. */
export async function hasDelegationRelationship (userId: string): Promise<boolean> {
  const mall = await buildMallForCmc();
  return await delegationStore.hasDelegationAnchor(mall as unknown as Parameters<typeof delegationStore.hasDelegationAnchor>[0], userId);
}

/** The refusal of an administrator route for an account with a delegate (its own sign-in: nothing hidden from it). */
export function delegatedAccountRefused () {
  return errors.invalidOperation('This account has a delegate (or a pending delegation request): an account with a delegate is not used for administration. Detach its delegates (or cancel the request) with a sign-in of the account, then repeat the request.',
    { id: ACCOUNT_HAS_DELEGATE });
}

/** The refusal of a role grant to an account with a delegate. */
export function delegatedAccountGrantRefused () {
  return errors.invalidOperation('This account has a delegate (or a pending delegation request): it gets no administrator role until it detaches its delegates.',
    { id: ACCOUNT_HAS_DELEGATE });
}

/** The refusal of a delegation request by an account holding an administrator role. */
export function adminAccountDelegationRefused () {
  return errors.invalidOperation('This account holds an administrator role: an administrator account has no delegate. Its role must be revoked first.',
    { id: ACCOUNT_HOLDS_ADMIN_ROLE });
}
