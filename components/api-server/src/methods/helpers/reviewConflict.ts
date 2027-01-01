/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import { APIError } from 'errors';
import { ROLE_MEMBER } from 'cmc';
import { store as delegationStore, STATUS as DELEGATION_STATUS } from 'delegation';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import { getUsersRepository } from 'business/src/users/index.ts';
import { buildMallForCmc } from './cmcMall.ts';
import { isKeyLike } from './ownerGate.ts';

/**
 * Separation of duties in the OAuth review: an administrator does not decide
 * about an application or a publisher of its own account, nor of an account
 * it acts for as an active delegate (a delegate's token is a personal token
 * of that account), nor of an account it is a member of (a team member of a
 * group account drafts the account's applications), nor of an account one of
 * whose members it acts for as an active delegate (a delegate token of the
 * member's account reads the membership's endpoint and drafts as the member).
 *
 * The administrator session's account id is compared with the owner's (a
 * platform-wide fact: decided on every core). Then the owner's delegation
 * records and memberships, which live in the owner's account only: **the
 * owner's home core decides**. From the owner's list of delegates, the record
 * a delegate's token is issued from and only while it is `active`; from the
 * owner's accesses, every membership (role `member`, any team, any level)
 * that is not deleted nor expired. A record naming its delegate or member by
 * account id is compared by id; one without that id (written when the other
 * core did not report it) is compared through the username resolved on this
 * core, and counts as a conflict (`delegation-unverified`,
 * `membership-unverified`) when it cannot be told apart from the reviewer.
 * Last, for each active member whose account is on this core, that member's
 * list of delegates, read the same way (`delegate-of-member`,
 * `member-delegation-unverified`): only members of the owner's home core, a
 * member on another core holds its delegation records there and is not read.
 * One level only: a delegate of a delegate, a member of a member, are not
 * followed.
 * Every other core answers `421 not-home-core`: what the reviewer's own
 * account says about its relationships grants nothing and is not read.
 *
 * Fail closed: a lookup that fails answers `503 review-conflict-unavailable`
 * (never "no relationship"); a list of active delegates that reaches its read
 * limit (1000, only active records are read) counts as
 * `delegation-unverified` (the owner's) or `member-delegation-unverified` (a
 * member's), and a record naming the reviewer anywhere in a list decides
 * first. The admin key, a setup session and a core-to-core call hold
 * no account: never a conflict.
 */

export type ConflictReason = 'own-account' | 'delegate-of-owner' | 'delegation-unverified' | 'member-of-owner' | 'membership-unverified'
  | 'delegate-of-member' | 'member-delegation-unverified';

export type ReviewConflict =
  | { verdict: 'clear' }
  | { verdict: 'conflict'; reason: ConflictReason }
  /** Not decided on this core: the owner's home core decides. */
  | { verdict: 'elsewhere' }
  /** A lookup failed: nothing decided, the act is not done. */
  | { verdict: 'unavailable' };

type DelegationRecord = { status?: unknown; delegate?: unknown };
/** A membership of the account, as its access records it: the member's username and account id, the expiry. */
type MemberRecord = { username?: unknown; userId?: unknown; expires?: unknown };

/** How many delegation records one read returns at most (`listAnchorsStored`): a read that returns this many may be cut. */
export const DELEGATES_READ_LIMIT = 1000;

/** What the decision reads; injectable for tests. A lookup that throws makes the verdict `unavailable`. */
export type ConflictLookups = {
  /** The account's username when it is an account of this core, else null. */
  usernameOf: (userId: string) => Promise<string | null>;
  /** The id of the account of this core a name (username or alias) names, else null. */
  userIdOf: (name: string) => Promise<string | null>;
  /**
   * The `active` delegation records naming the account's delegates, as
   * stored (the account on this core). Only active records count, so the
   * read asks for those only: invited and stale records never fill the read
   * limit.
   */
  delegatesOf: (userId: string) => Promise<DelegationRecord[]>;
  /** The memberships of the account (its live accesses of role `member`, expired ones included), the account on this core. */
  membersOf: (userId: string) => Promise<MemberRecord[]>;
};

const CLEAR: ReviewConflict = Object.freeze({ verdict: 'clear' });
const ELSEWHERE: ReviewConflict = Object.freeze({ verdict: 'elsewhere' });
const UNAVAILABLE: ReviewConflict = Object.freeze({ verdict: 'unavailable' });
const conflict = (reason: ConflictReason): ReviewConflict => ({ verdict: 'conflict', reason });

type MallArg = Parameters<typeof delegationStore.listAnchorsStored>[0];

/** The lookups of this core: its users index, the owner's delegation records and memberships (read as stored: no credential opened, nothing written). */
export const coreLookups: ConflictLookups = {
  async usernameOf (userId) {
    return (await (await getUsersRepository()).getUsernameForUserId(userId)) ?? null;
  },
  async userIdOf (name) {
    return (await (await getUsersRepository()).resolveUsername(name.toLowerCase()))?.userId ?? null;
  },
  async delegatesOf (userId) {
    const mall = await buildMallForCmc();
    return (await delegationStore.listAnchorsStored(mall as unknown as MallArg, userId, { status: DELEGATION_STATUS.ACTIVE }))
      .map((e) => (e.content ?? {}) as DelegationRecord);
  },
  async membersOf (userId) {
    const mall = await buildMallForCmc();
    // The account's live accesses (a deleted one is not read), without limit.
    return (await mall.accesses.get(userId, {}))
      .filter((a) => a?.clientData?.cmc?.role === ROLE_MEMBER)
      .map((a) => {
        const cmcData = a.clientData!.cmc as { counterparty?: { username?: unknown } | null; membership?: { memberUserId?: unknown } | null };
        return { username: cmcData.counterparty?.username, userId: cmcData.membership?.memberUserId, expires: (a as { expires?: unknown }).expires };
      });
  }
};

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function field (ref: unknown, name: string): string | null {
  return text(ref != null && typeof ref === 'object' ? (ref as Record<string, unknown>)[name] : null);
}

/** What one decision learned about the reviewer: whether its account is on this core (read once). */
type Memo = { reviewerLocal: boolean | null };

/**
 * Whether a record naming an account (by id, else by username) names the
 * reviewer's account: `same`, `other`, or `unknown` when this core cannot
 * tell. A record with an id is compared by id. One with a username only:
 * resolved on this core (aliases included) and compared by id; a name not of
 * this core is not the reviewer's when the reviewer is an account of this
 * core (a former username stays an alias of its account, so a local reviewer
 * would have resolved); otherwise, or when the record names nobody, unknown.
 */
async function sameAccount (reviewer: string, named: { userId: string | null; username: string | null },
  lookups: ConflictLookups, memo: Memo): Promise<'same' | 'other' | 'unknown'> {
  if (named.userId != null) return named.userId === reviewer ? 'same' : 'other';
  const localId = named.username == null ? null : await lookups.userIdOf(named.username);
  if (localId != null) return localId === reviewer ? 'same' : 'other';
  memo.reviewerLocal ??= (await lookups.usernameOf(reviewer)) != null;
  if (named.username != null && memo.reviewerLocal) return 'other';
  return 'unknown';
}

/**
 * Whether one account's list of delegates names the reviewer on an `active`
 * record: `same` as soon as one does; else `unknown` when a record cannot be
 * told apart from the reviewer or the list was cut at its read limit (an
 * active record may be left out); else `none`. Used for the owner's list and
 * for each member's, so the two reads cannot drift.
 */
async function delegateMatch (records: DelegationRecord[], reviewer: string, lookups: ConflictLookups, memo: Memo): Promise<'same' | 'unknown' | 'none'> {
  let unknown = records.length >= DELEGATES_READ_LIMIT;
  for (const record of records) {
    if (record.status !== DELEGATION_STATUS.ACTIVE) continue;
    const which = await sameAccount(reviewer, { userId: field(record.delegate, 'userId'), username: field(record.delegate, 'username') }, lookups, memo);
    if (which === 'same') return 'same';
    if (which === 'unknown') unknown = true;
  }
  return unknown ? 'unknown' : 'none';
}

/**
 * The id of the account of this core a membership names (by id when the
 * record has one, else by username), or null when that account is not on
 * this core (its delegation records are not here: not read).
 */
async function localMemberId (member: { userId: string | null; username: string | null }, lookups: ConflictLookups): Promise<string | null> {
  if (member.userId != null) return (await lookups.usernameOf(member.userId)) != null ? member.userId : null;
  return member.username == null ? null : await lookups.userIdOf(member.username);
}

/**
 * Whether the administrator of `subject` may decide about the account
 * `ownerUserId`'s application or publisher row. `nowSeconds` decides which
 * memberships have expired.
 */
export async function reviewConflictOf (subject: AdminSubject | undefined, ownerUserId: string | null | undefined,
  lookups: ConflictLookups = coreLookups, nowSeconds: number = Date.now() / 1000): Promise<ReviewConflict> {
  // The admin key, a setup session and a signed core-to-core call are no
  // reviewer with an account; any other kind of subject is never cleared.
  if (subject == null || isKeyLike(subject) || subject.kind === 'peer') return CLEAR;
  if (subject.kind !== 'session') return conflict('delegation-unverified');
  // A session without an account cannot pass through the gate: never cleared.
  if (typeof subject.userId !== 'string' || subject.userId === '') return conflict('delegation-unverified');
  if (typeof ownerUserId !== 'string' || ownerUserId === '') return CLEAR;
  const reviewer = subject.userId;
  if (reviewer === ownerUserId) return conflict('own-account');
  try {
    if ((await lookups.usernameOf(ownerUserId)) == null) return ELSEWHERE;
    const memo: Memo = { reviewerLocal: null };
    const ownerDelegates = await delegateMatch(await lookups.delegatesOf(ownerUserId), reviewer, lookups, memo);
    if (ownerDelegates === 'same') return conflict('delegate-of-owner');
    if (ownerDelegates === 'unknown') return conflict('delegation-unverified');
    // The owner's memberships: any team, any level; an expired one (now past
    // its `expires`, as for any access) does not count. Every record is read
    // before a record that cannot be told apart decides, so a member named by
    // id is refused as a member wherever its record sits in the list.
    let unverified = false;
    const notReviewer: Array<{ userId: string | null; username: string | null }> = [];
    for (const member of await lookups.membersOf(ownerUserId)) {
      if (typeof member.expires === 'number' && nowSeconds > member.expires) continue;
      const named = { userId: text(member.userId), username: text(member.username) };
      let which = await sameAccount(reviewer, named, lookups, memo);
      // The membership's name was verified on the member's own endpoint when
      // it was recorded; its id is vouched by the member's core. When the id
      // is not the reviewer's but the name resolves on this core to the
      // reviewer, the name decides: a wrong id never clears a member.
      if (which === 'other' && named.userId != null && named.username != null &&
          (await lookups.userIdOf(named.username)) === reviewer) which = 'same';
      if (which === 'same') return conflict('member-of-owner');
      if (which === 'unknown') unverified = true;
      else notReviewer.push(named);
    }
    if (unverified) return conflict('membership-unverified');
    // The active delegates of the owner's members, for the members whose
    // account is on this core (another core holds a remote member's records:
    // not read). A match on any member decides over a member's list that
    // cannot be told apart.
    const memberIds = new Set<string>();
    for (const named of notReviewer) {
      const id = await localMemberId(named, lookups);
      if (id != null && id !== ownerUserId) memberIds.add(id);
    }
    let delegationUnverified = false;
    for (const memberId of memberIds) {
      const which = await delegateMatch(await lookups.delegatesOf(memberId), reviewer, lookups, memo);
      if (which === 'same') return conflict('delegate-of-member');
      if (which === 'unknown') delegationUnverified = true;
    }
    return delegationUnverified ? conflict('member-delegation-unverified') : CLEAR;
  } catch (err) {
    getLogger('system-admin').error('review conflict check: a lookup failed (the act is refused)', err);
    return UNAVAILABLE;
  }
}

const REASON_TEXT: Record<ConflictReason, string> = {
  'own-account': 'the reviewing administrator\'s account is the owner',
  'delegate-of-owner': 'the reviewing administrator\'s account is an active delegate of the owner',
  'delegation-unverified': 'a delegate of the owner could not be told apart from the reviewing administrator\'s account',
  'member-of-owner': 'the reviewing administrator\'s account is a member of the owner\'s account',
  'membership-unverified': 'a member of the owner\'s account could not be told apart from the reviewing administrator\'s account',
  'delegate-of-member': 'the reviewing administrator\'s account is an active delegate of a member of the owner\'s account',
  'member-delegation-unverified': 'a delegate of a member of the owner\'s account could not be told apart from the reviewing administrator\'s account'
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
      return new APIError('review-conflict-unavailable', 'Whether the reviewing administrator is related to the owner of ' + subjectText + ' could not be checked: nothing was done, retry later.',
        { httpStatus: 503, data: { ...data, check: 'review-conflict' } });
    case 'conflict':
      return new APIError('review-conflict-of-interest', 'This review act is refused: ' + REASON_TEXT[verdict.reason] + ' (reason ' + verdict.reason + '). Another reviewer decides.',
        { httpStatus: 403, data: { ...data, reason: verdict.reason } });
  }
}
