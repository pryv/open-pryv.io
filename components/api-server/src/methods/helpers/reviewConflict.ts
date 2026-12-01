/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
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
 * The administrator session's account id is compared with the owner's (a
 * platform-wide fact: decided on every core). Then the owner's delegation
 * records, which live in the owner's account only: **the owner's home core
 * decides**, from the owner's list of delegates, the record a delegate's
 * token is issued from and only while it is `active`. A record naming its
 * delegate by account id is compared by id; one without that id (written
 * when the delegate's core did not report it) is compared through the
 * username resolved on this core, and counts as a conflict
 * (`delegation-unverified`) when it cannot be told apart from the reviewer.
 * Every other core answers `421 not-home-core`: what the reviewer's own
 * account says about its relationships grants nothing and is not read.
 *
 * Fail closed: a lookup that fails answers `503 review-conflict-unavailable`
 * (never "no relationship"); a list cut at its read limit counts as
 * `delegation-unverified`. The admin key, a setup session and a core-to-core
 * call hold no account: never a conflict.
 */

export type ConflictReason = 'own-account' | 'delegate-of-owner' | 'delegation-unverified';

export type ReviewConflict =
  | { verdict: 'clear' }
  | { verdict: 'conflict'; reason: ConflictReason }
  /** Not decided on this core: the owner's home core decides. */
  | { verdict: 'elsewhere' }
  /** A lookup failed: nothing decided, the act is not done. */
  | { verdict: 'unavailable' };

type DelegationRecord = { status?: unknown; delegate?: unknown };

/** How many delegation records one read returns at most (`listAnchorsStored`): a full read may be cut. */
export const DELEGATES_READ_LIMIT = 1000;

/** What the decision reads; injectable for tests. A lookup that throws makes the verdict `unavailable`. */
export type ConflictLookups = {
  /** The account's username when it is an account of this core, else null. */
  usernameOf: (userId: string) => Promise<string | null>;
  /** The id of the account of this core a name (username or alias) names, else null. */
  userIdOf: (name: string) => Promise<string | null>;
  /** The delegation records naming the account's delegates, as stored (the account on this core). */
  delegatesOf: (userId: string) => Promise<DelegationRecord[]>;
};

const CLEAR: ReviewConflict = Object.freeze({ verdict: 'clear' });
const ELSEWHERE: ReviewConflict = Object.freeze({ verdict: 'elsewhere' });
const UNAVAILABLE: ReviewConflict = Object.freeze({ verdict: 'unavailable' });
const conflict = (reason: ConflictReason): ReviewConflict => ({ verdict: 'conflict', reason });

type MallArg = Parameters<typeof delegationStore.listAnchorsStored>[0];

/** The lookups of this core: its users index and the owner's delegation records (read as stored: no credential opened, nothing written). */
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
  }
};

function field (ref: unknown, name: string): string | null {
  const v = ref != null && typeof ref === 'object' ? (ref as Record<string, unknown>)[name] : null;
  return typeof v === 'string' && v !== '' ? v : null;
}

/** Whether the administrator of `subject` may decide about the account `ownerUserId`'s application or publisher row. */
export async function reviewConflictOf (subject: AdminSubject | undefined, ownerUserId: string | null | undefined,
  lookups: ConflictLookups = coreLookups): Promise<ReviewConflict> {
  if (subject?.kind !== 'session') return CLEAR;
  // A session without an account cannot pass through the gate: never cleared.
  if (typeof subject.userId !== 'string' || subject.userId === '') return conflict('delegation-unverified');
  if (typeof ownerUserId !== 'string' || ownerUserId === '') return CLEAR;
  const reviewer = subject.userId;
  if (reviewer === ownerUserId) return conflict('own-account');
  try {
    if ((await lookups.usernameOf(ownerUserId)) == null) return ELSEWHERE;
    const records = await lookups.delegatesOf(ownerUserId);
    // A cut list may leave an active record out.
    if (records.length >= DELEGATES_READ_LIMIT) return conflict('delegation-unverified');
    let reviewerLocal: boolean | null = null;
    for (const record of records) {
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
      // The delegate's account is not on this core: it is not the reviewer's
      // when that one is (a former username stays an alias of its account, so
      // a local reviewer would have resolved above).
      reviewerLocal ??= (await lookups.usernameOf(reviewer)) != null;
      if (name != null && reviewerLocal) continue;
      return conflict('delegation-unverified');
    }
    return CLEAR;
  } catch (err) {
    getLogger('system-admin').error('review conflict check: a lookup failed (the act is refused)', err);
    return UNAVAILABLE;
  }
}

const REASON_TEXT: Record<ConflictReason, string> = {
  'own-account': 'the reviewing administrator\'s account is the owner',
  'delegate-of-owner': 'the reviewing administrator\'s account is an active delegate of the owner',
  'delegation-unverified': 'a delegate of the owner could not be told apart from the reviewing administrator\'s account'
};

/**
 * What the platform trail records of a refusal, in its target (the trail
 * keeps no error message): the reason of a conflict, else `elsewhere` (421)
 * or `unavailable` (503).
 */
export function conflictLabel (verdict: ReviewConflict): string {
  return verdict.verdict === 'conflict' ? verdict.reason : verdict.verdict;
}

/** The 421 of an act served by the owner's home core only. */
export function ownerNotHere (subjectText: string, data: Record<string, string>): APIError {
  return new APIError('not-home-core', 'The account that owns ' + subjectText + ' is not on this core: its home core serves this request.',
    { httpStatus: 421, data });
}

/**
 * The answer of a review act refused for a conflict (403
 * `review-conflict-of-interest`, `data.reason`, the reason also in the
 * message), not decided on this core (421 `not-home-core`, `data.check:
 * 'review-conflict'`) or not decided at all (503
 * `review-conflict-unavailable`); null when the act may go on.
 */
export function conflictRefusal (verdict: ReviewConflict, subjectText: string, data: Record<string, string>): APIError | null {
  switch (verdict.verdict) {
    case 'clear': return null;
    case 'elsewhere': return ownerNotHere(subjectText, { ...data, check: 'review-conflict' });
    case 'unavailable':
      return new APIError('review-conflict-unavailable', 'Whether the reviewing administrator acts for the owner of ' + subjectText + ' could not be checked: nothing was done, retry later.',
        { httpStatus: 503, data: { ...data, check: 'review-conflict' } });
    case 'conflict':
      return new APIError('review-conflict-of-interest', 'This review act is refused: ' + REASON_TEXT[verdict.reason] + ' (reason ' + verdict.reason + '). Another reviewer decides.',
        { httpStatus: 403, data: { ...data, reason: verdict.reason } });
  }
}
