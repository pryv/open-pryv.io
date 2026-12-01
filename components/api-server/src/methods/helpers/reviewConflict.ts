/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { APIError } from 'errors';
import { store as delegationStore, STATUS as DELEGATION_STATUS } from 'delegation';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import { getUsersRepository } from 'business/src/users/index.ts';
import { buildMallForCmc } from './cmcMall.ts';

/**
 * Separation of duties in the OAuth review: an administrator does not decide
 * about an application or a publisher of its own account, nor of an account
 * it acts for as an active delegate (a delegate's token is a personal token
 * of that account).
 *
 * What is compared: the administrator session's account id with the owner's
 * account id (a platform-wide fact, decided on every core), then the owner's
 * delegation records. Those live in the owner's account only, so:
 *
 * - **the owner's home core** decides: the owner's list of delegates, the
 *   record the delegate's token is issued from, checked for an active
 *   relationship whose delegate is the administrator's account (by account
 *   id; a record written before ids were recorded names the delegate by
 *   username, resolved on this core; one that cannot be resolved here, while
 *   the administrator's account is not on this core either, counts as a
 *   conflict: `delegation-unverified`);
 * - **the administrator's home core** decides when the administrator acts for
 *   no account of another core (its own list of the accounts it acts for has
 *   no active relationship but with accounts of this core, which the owner is
 *   not): no conflict;
 * - **any other case** is not decided here: the act answers `421
 *   not-home-core`, to be sent to the owner's home core.
 *
 * A lookup that fails is not read as "no relationship": its error goes
 * through and the act is not done. The admin key, a setup session and a
 * core-to-core call hold no account: never a conflict.
 */

export type ConflictReason = 'own-account' | 'delegate-of-owner' | 'delegation-unverified';

export type ReviewConflict =
  | { verdict: 'clear' }
  | { verdict: 'conflict'; reason: ConflictReason }
  /** Not decidable on this core: the owner's home core decides. */
  | { verdict: 'elsewhere' };

type DelegationRecord = { status?: unknown; delegate?: unknown; controlled?: unknown };

/** What the decision reads; injectable for tests. Each lookup's error goes through. */
export type ConflictLookups = {
  /** The account's username when it is an account of this core, else null. */
  usernameOf: (userId: string) => Promise<string | null>;
  /** The id of the account of this core a name (username or alias) names, else null. */
  userIdOf: (name: string) => Promise<string | null>;
  /** The delegation records naming the account's delegates, as stored (the account on this core). */
  delegatesOf: (userId: string) => Promise<DelegationRecord[]>;
  /** The delegation records naming the accounts the account acts for, as stored (the account on this core). */
  controlledOf: (userId: string) => Promise<DelegationRecord[]>;
};

const CLEAR: ReviewConflict = Object.freeze({ verdict: 'clear' });
const ELSEWHERE: ReviewConflict = Object.freeze({ verdict: 'elsewhere' });
const conflict = (reason: ConflictReason): ReviewConflict => ({ verdict: 'conflict', reason });

type MallArg = Parameters<typeof delegationStore.listAnchorsStored>[0];

/** The lookups of this core: its users index and the accounts' delegation records (read as stored: no credential opened, nothing written). */
export const coreLookups: ConflictLookups = {
  async usernameOf (userId) {
    return (await (await getUsersRepository()).getUsernameForUserId(userId)) ?? null;
  },
  async userIdOf (name) {
    return (await (await getUsersRepository()).resolveUsername(name.toLowerCase()))?.userId ?? null;
  },
  async delegatesOf (userId) {
    const mall = await buildMallForCmc();
    return (await delegationStore.listAnchorsStored(mall as unknown as MallArg, userId)).map((e) => (e.content ?? {}) as DelegationRecord);
  },
  async controlledOf (userId) {
    const mall = await buildMallForCmc();
    return (await delegationStore.listMirrorsStored(mall as unknown as MallArg, userId)).map((e) => (e.content ?? {}) as DelegationRecord);
  }
};

function field (ref: unknown, name: string): string | null {
  const v = ref != null && typeof ref === 'object' ? (ref as Record<string, unknown>)[name] : null;
  return typeof v === 'string' && v !== '' ? v : null;
}

/** Whether the administrator of `subject` may decide about the account `ownerUserId`'s application or publisher row. */
export async function reviewConflictOf (subject: AdminSubject | undefined, ownerUserId: string | null | undefined,
  lookups: ConflictLookups = coreLookups): Promise<ReviewConflict> {
  if (subject?.kind !== 'session' || typeof subject.userId !== 'string' || subject.userId === '') return CLEAR;
  if (typeof ownerUserId !== 'string' || ownerUserId === '') return CLEAR;
  const reviewer = subject.userId;
  if (reviewer === ownerUserId) return conflict('own-account');

  let reviewerLocal: boolean | null = null;
  const isReviewerLocal = async () => (reviewerLocal ??= (await lookups.usernameOf(reviewer)) != null);

  if ((await lookups.usernameOf(ownerUserId)) != null) {
    // The owner's home core: its own list of delegates is the authority.
    for (const record of await lookups.delegatesOf(ownerUserId)) {
      if (record.status !== DELEGATION_STATUS.ACTIVE) continue;
      const delegateId = field(record.delegate, 'userId');
      if (delegateId != null) {
        if (delegateId === reviewer) return conflict('delegate-of-owner');
        continue;
      }
      // A record naming its delegate by username only.
      const name = field(record.delegate, 'username');
      const localId = name == null ? null : await lookups.userIdOf(name);
      if (localId != null) {
        if (localId === reviewer) return conflict('delegate-of-owner');
        continue;
      }
      // The delegate's account is not on this core: it is not the reviewer's when that one is.
      if (name != null && await isReviewerLocal()) continue;
      return conflict('delegation-unverified');
    }
    return CLEAR;
  }

  if (await isReviewerLocal()) {
    // The reviewer's home core: the accounts it acts for. One of this core is not the owner.
    for (const record of await lookups.controlledOf(reviewer)) {
      if (record.status !== DELEGATION_STATUS.ACTIVE) continue;
      const name = field(record.controlled, 'username');
      if (name != null && (await lookups.userIdOf(name)) != null) continue;
      return ELSEWHERE;
    }
    return CLEAR;
  }
  return ELSEWHERE;
}

const REASON_TEXT: Record<ConflictReason, string> = {
  'own-account': 'the reviewing administrator\'s account is the owner',
  'delegate-of-owner': 'the reviewing administrator\'s account is an active delegate of the owner',
  'delegation-unverified': 'a delegate of the owner could not be told apart from the reviewing administrator\'s account on this core'
};

/**
 * The answer of a review act refused for a conflict (403
 * `review-conflict-of-interest`, `data.reason`), or not decidable on this core
 * (421 `not-home-core`, `data.check: 'review-conflict'`); null when the act may go on.
 */
export function conflictRefusal (verdict: ReviewConflict, subjectText: string, data: Record<string, string>): APIError | null {
  if (verdict.verdict === 'clear') return null;
  if (verdict.verdict === 'elsewhere') {
    return new APIError('not-home-core', 'The account that owns ' + subjectText + ' is not on this core: its home core checks whether the reviewing administrator acts for that account; send the request there.',
      { httpStatus: 421, data: { ...data, check: 'review-conflict' } });
  }
  return new APIError('review-conflict-of-interest', 'This review act is refused: ' + REASON_TEXT[verdict.reason] + ' (reason ' + verdict.reason + '). Another reviewer decides.',
    { httpStatus: 403, data: { ...data, reason: verdict.reason } });
}
