/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
/**
 * CMC plugin: handleIncomingRevoke.
 *
 * Runs on the side that RECEIVES a `consent/revoke-cmc` from its peer (the
 * counterparty withdrew consent). It does two things, in this order, then
 * adds this side's ids for the relationship to the arrival (ENRICH):
 *
 *   1. ENFORCE: delete the relationship access the revoke arrived through.
 *      That access is the credential the withdrawing peer holds against THIS
 *      account, so deleting it is what makes the revocation real on our side.
 *      Without it the peer withdrew, both sides consider the relationship
 *      over, and their token kept reading our data until their own app got
 *      around to removing it.
 *   2. BOOKKEEP: when this account published the invite the relationship
 *      descends from (requester side), mark a single-use invite `revoked`.
 *      An open-link invite needs nothing: the deleted access was the
 *      subject's join, so they can accept the same link again. When this
 *      account accepted (the revoke arrived through a data grant), record the
 *      withdrawal on the person's `consent/accept-cmc` instead
 *      (`content.withdrawal`, `by: 'peer-revoke'`, acceptWithdrawal.ts).
 *
 * Enforcement runs FIRST because the failure modes are not symmetric: a crash
 * between the two leaves a stale invite status (cosmetic) whereas the opposite
 * order would leave a live token. A delete that fails for another reason than
 * the access being gone (or an account read that fails) fails the arrival
 * with `cmc-revoke-delete-failed`; dispatch queues it, and the retry loop's
 * re-run deletes what is left, the arrival access being gone or not.
 *
 * Identity is taken from the creating access's SERVER-stamped counterparty,
 * never from the peer-supplied `content.from` / `content.accessId` /
 * `content.scopeStreamId`. A peer can therefore only ever destroy what it
 * already holds on this account. Peer content may only narrow the teardown:
 * an `acceptEventId` naming an earlier accept drops the notice, and
 * `revokedAt` keeps the siblings created after it. The deletes go through the
 * mall rather than the api-server route, so they do not fire the
 * accesses-delete hook: this handler still POSTs nothing and cannot loop.
 *
 * Sibling sweep: the accepter mints a NEW data-grant on every accept while the
 * requester heals its single access in place, so one relationship can be served
 * by several grants, each of which handed the peer a live token. Every access
 * with the same role, the same server-stamped counterparty AND the same
 * non-null scope stream is the same relationship, and all of them die
 * together (see tearDownRelationship). Scope-less (ancient)
 * accesses are never swept: without a scope one relationship with a peer cannot
 * be told from another under the same app, and a wrong sweep would tear down a
 * live sibling relationship.
 */

import * as C from './constants.ts';
import * as inviteState from './inviteState.ts';
import * as acceptWithdrawal from './acceptWithdrawal.ts';
import * as relationshipKey from './relationshipKey.ts';
import * as slugMod from './slug.ts';
import { sameIdentity } from './counterpartyIdentity.ts';
import * as relationshipRecord from './relationshipRecord.ts';
import { CmcErrorIds } from './errorIds.ts';

import type { LogFn } from '@pryv/boiler';
import type { MallLike, CmcAccessLike, RetryContext } from './_types.ts';
import type { MemberSweep } from './memberSweep.ts';

type LoggerLike = { debug?: LogFn; warn?: LogFn; info?: LogFn; error?: LogFn };
type EventLike = {
  type?: string;
  content?: Record<string, unknown> | null;
  streamIds?: unknown;
  createdBy?: string;
  [k: string]: unknown;
};
type Deps = {
  mall: MallLike;
  logger?: LoggerLike;
  now?: () => number;
  notifyEventChanged?: (userId: string, event: EventLike) => void;
  // Group accounts (memberSweep.ts): a member leaving is offboarded; a
  // patient ending the relationship took the member children with the grant.
  memberSweep?: Pick<MemberSweep, 'sweepMembership' | 'relationshipEnded'>;
  // Set by the retry loop on a re-run: what the previous attempt reported
  // (its `failedAccessIds` when a delete failed).
  retryContext?: RetryContext;
};

async function handleIncomingRevoke (params: {
  userId: string;
  event: EventLike;
  deps: Deps;
}): Promise<{
  ok: boolean;
  inviteRevoked?: boolean;
  deletedAccessIds?: string[];
  enriched?: boolean;
  reason?: string;
  detail?: Record<string, unknown>;
}> {
  const { userId, event, deps } = params;
  const { mall, logger } = deps;

  // Resolve the access that created this peer-delivered revoke: the
  // relationship access the withdrawing peer holds on our mall. `createdBy`
  // may be `<accessId> <callerId>`; take the access id (same split as
  // dispatch.isPeerDeliveredEvent).
  const createdBy = event.createdBy;
  if (typeof createdBy !== 'string' || createdBy.length === 0) {
    return { ok: true, inviteRevoked: false, reason: 'no-created-by' };
  }
  if (mall.accesses?.get == null) {
    return { ok: true, inviteRevoked: false, reason: 'mall-unavailable' };
  }
  const sep = createdBy.indexOf(' ');
  const createdByAccessId = sep === -1 ? createdBy : createdBy.slice(0, sep);

  let accessList: CmcAccessLike[] = [];
  let createdByAccess: CmcAccessLike | null = null;
  try {
    const list = await mall.accesses.get(userId, {});
    accessList = Array.isArray(list) ? list : [];
    createdByAccess = accessList.find((a) => a?.id === createdByAccessId) ?? null;
  } catch (err: unknown) {
    logger?.warn?.('cmc/handleIncomingRevoke: access lookup failed', {
      error: String((err as Error)?.message || err),
    });
    // Nothing was torn down and the peer's access is presumably still live:
    // a failure the retry loop runs again. On a re-run, what the previous
    // attempt left in place is carried forward: this failure's record
    // replaces that attempt's, and the next run must still find it.
    return {
      ok: false,
      inviteRevoked: false,
      deletedAccessIds: [],
      reason: CmcErrorIds.REVOKE_DELETE_FAILED,
      detail: { cause: 'access-lookup-failed', ...carriedLeftOver(deps.retryContext), deletedAccessIds: [] },
    };
  }
  if (createdByAccess == null) {
    // A re-run after a teardown that deleted the access the revoke arrived
    // through but left a sibling in place: delete what the previous attempt
    // reported left over.
    const leftOver = leftOverAccessIds(deps.retryContext);
    if (leftOver.length > 0) {
      return await finishLeftOver({ userId, event, accessList, leftOver, deps });
    }
    // Already deleted, or the receiving user raw-deleted it between the inbox
    // write and dispatch. Nothing to enforce and nothing reliable to correlate.
    return { ok: true, inviteRevoked: false, deletedAccessIds: [], reason: 'created-by-access-gone' };
  }
  const cmcCd = createdByAccess.clientData?.cmc;
  // A member leaving the group delivers its revoke through its membership
  // access: that access is what the teardown destroys here.
  if (cmcCd == null || !C.RELATIONSHIP_ROLES.includes(cmcCd.role as string)) {
    return { ok: true, inviteRevoked: false, deletedAccessIds: [], reason: 'not-counterparty-access' };
  }

  // Withdrawing subject: SERVER-stamped identity only, never content.from.
  const accepter = cmcCd.counterparty;

  // A notice that names another accept than the one this access pairs with
  // belongs to an earlier relationship, re-established since (a revoke that
  // reached us hours late, after a re-accept healed this access in place):
  // the current relationship is not torn down by it. Judged only when both
  // sides stamped the pairing (cores of this release).
  if (namesEarlierAccept(event.content, cmcCd as { peerAcceptEventId?: unknown })) {
    logger?.info?.('cmc/handleIncomingRevoke: the revoke names an earlier accept than the one this access pairs with; the relationship was re-established since, nothing is torn down', {
      accessId: createdByAccess.id, noticeAcceptEventId: event.content?.acceptEventId, pairedAcceptEventId: (cmcCd as { peerAcceptEventId?: unknown }).peerAcceptEventId,
    });
    // The arrival stays in the inbox; marked so an app does not read it as
    // the end of the relationship it names by scope. Nothing was torn down
    // and nothing of ours is named, so the other receiver-owned fields are
    // dropped the same way `enrichArrival` drops them. Best effort.
    if (typeof event.id === 'string' && mall.events?.updateWithMerge != null) {
      const mark = (current: Record<string, unknown> | null | undefined): Record<string, unknown> =>
        ({ ...withoutReceiverOwned(current), superseded: 'relationship-re-established' });
      try {
        await mall.events.updateWithMerge(userId, event.id, (stored) => ({
          ...stored,
          content: mark(stored.content as Record<string, unknown> | null | undefined),
          modified: Date.now() / 1000,
          modifiedBy: C.SYSTEM_ACCESS_ID,
        }));
        event.content = mark(event.content);
        try { deps.notifyEventChanged?.(userId, event); } catch (_e) { /* best-effort */ }
      } catch (err: unknown) {
        logger?.warn?.('cmc/handleIncomingRevoke: could not mark the superseded revoke arrival', { eventId: event.id, error: String((err as Error)?.message || err) });
      }
    }
    return { ok: true, inviteRevoked: false, deletedAccessIds: [], reason: 'relationship-re-established' };
  }
  // When the notice says when it was issued, a sibling created after that is
  // a later relationship and survives.
  const revokedAtRaw = (event.content as { revokedAt?: unknown } | null | undefined)?.revokedAt;
  const revokedAt = typeof revokedAtRaw === 'number' && Number.isFinite(revokedAtRaw) ? revokedAtRaw : null;

  // Step 1: ENFORCE. Everything the later steps need has been read off the
  // access above, so the teardown can run before them.
  const scopeStreamId: string | null = relationshipKey.scopeOfAccess(createdByAccess);
  const peerScope = (event.content as { scopeStreamId?: unknown } | null | undefined)?.scopeStreamId;
  if (typeof peerScope === 'string' && peerScope.length > 0 &&
      scopeStreamId != null && peerScope !== scopeStreamId) {
    // Version skew, or a delivery that reached the wrong relationship. Worth an
    // operator's eye, but we act on OUR scope: peer content never selects a
    // deletion target.
    logger?.warn?.('cmc/handleIncomingRevoke: peer-supplied scope differs from the ' +
      'scope of the access the revoke arrived through; proceeding on ours', {
      peerScopeStreamId: peerScope,
      scopeStreamId,
      accessId: createdByAccess.id,
    });
  }
  const teardown = await tearDownRelationship({
    userId,
    createdByAccess,
    accessList,
    scopeStreamId,
    counterparty: accepter,
    revokedAt,
    mall,
    logger,
  });
  const deletedAccessIds = teardown.deleted;
  const deletedAccesses = accessesOf(deletedAccessIds, accessList);

  // Steps 1b and 1c: what ends with each deleted access (member sweep, the
  // relationship record).
  await settleEnded({ userId, deleted: deletedAccesses, endedAt: Date.now() / 1000, deps });

  // Step 2: BOOKKEEP. On the requester side, mark the single-use invite this
  // relationship descends from as `revoked`. For an open-link invite the
  // teardown above already was the un-join. A failure only costs a stale
  // invite status.
  const stamp = await inviteState.stampRevokedFromRelationship({
    userId,
    relationshipCmc: cmcCd,
    deps: { mall, logger, notifyEventChanged: deps.notifyEventChanged },
  });
  const inviteRevoked = stamp.ok && stamp.written;
  const reason: string | undefined = stamp.ok ? stamp.skipped : stamp.reason;

  // On the accepter side (the revoke arrived through a data grant), record the
  // withdrawal on the person's own `consent/accept-cmc` event, for every grant
  // the teardown destroyed: each re-accept minted its own grant from its own
  // accept event. The helper skips the requester side. Best-effort.
  await stampWithdrawals({ userId, deleted: deletedAccesses, event, deps });

  // Step 3: ENRICH. The arrival names the SENDER's access id, which this
  // account has never seen. Add the ids this side already holds for the
  // relationship, resolved from the access the revoke came through, so an app
  // can join the withdrawal to the invite it knows about. Runs last: it is a
  // convenience, and neither of the steps above should wait on it.
  const enriched = await enrichArrival({
    userId,
    event,
    createdByAccess,
    scopeStreamId,
    deletedAccessIds,
    mall,
    logger,
    notifyEventChanged: deps.notifyEventChanged,
  });

  if (teardown.failed.length > 0) {
    // An access this side holds for the withdrawn relationship is still live:
    // reported as a failure (the bookkeeping above covers what was deleted).
    // Dispatch stamps the arrival failed and queues a retry, whose re-run
    // deletes the `failedAccessIds` even once the access the revoke arrived
    // through is gone (finishLeftOver).
    return {
      ok: false,
      reason: CmcErrorIds.REVOKE_DELETE_FAILED,
      detail: { failedAccessIds: teardown.failed, failedPairings: pairingsOf(teardown.failed, accessList), deletedAccessIds },
      inviteRevoked,
      deletedAccessIds,
      enriched,
    };
  }
  return { ok: true, inviteRevoked, deletedAccessIds, enriched, ...(reason != null ? { reason } : {}) };
}

/** Whether a revoke names another accept than the one the access it came through pairs with (both stamped). */
function namesEarlierAccept (content: Record<string, unknown> | null | undefined, cmc: { peerAcceptEventId?: unknown } | null | undefined): boolean {
  const notice = content?.acceptEventId;
  const paired = cmc?.peerAcceptEventId;
  return typeof notice === 'string' && notice.length > 0 && typeof paired === 'string' && paired.length > 0 && notice !== paired;
}

/** The endpoint a relationship's counterparty was verified on, as recorded; null before the identity check. */
function verifiedEndpointOf (access: CmcAccessLike): string | null {
  const v = access.clientData?.cmc?.counterparty?.verifiedEndpoint;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Whether `sibling` (of the same slug) is held by the counterparty of
 * `revoked`: exactly the same identity, or verified on the same endpoint; by
 * the slug alone when either was recorded before the identity check.
 */
function sameCounterparty (revoked: CmcAccessLike, sibling: CmcAccessLike, counterparty: { username: string; host: string }): boolean {
  const a = verifiedEndpointOf(revoked);
  const b = verifiedEndpointOf(sibling);
  if (a == null || b == null) return true;
  return a === b || sameIdentity(sibling.clientData?.cmc?.counterparty, counterparty);
}

/**
 * The arrival's content without the fields only this server writes
 * (`REVOKE_RECEIVER_OWNED_FIELDS`). The inbox write hook already drops them
 * from a peer's write; dropped again here so every path that records a
 * decision on the arrival starts from the peer's claims alone.
 */
function withoutReceiverOwned (content: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const base: Record<string, unknown> = { ...(content || {}) };
  for (const owned of C.REVOKE_RECEIVER_OWNED_FIELDS) delete base[owned];
  return base;
}

/**
 * Add this account's own handles for the relationship to the inbox arrival.
 *
 * Which ids exist depends on the direction, and each side gets the names its
 * app already uses:
 *   - requester (the revoke arrived through the back-channel access): the
 *     back-channel's id and the invite event id, the same pair the accept
 *     mirror carries;
 *   - accepter (it arrived through the data-grant): the grant's id and the
 *     offer / accept event ids its accept trigger was stamped with.
 * Both directions also get the server-derived scope (never the peer's claim)
 * and the ids of the accesses the teardown actually destroyed.
 *
 * An id that cannot be resolved is left out rather than written as null, and a
 * value the peer supplied is never overwritten with nothing. Best-effort
 * throughout: the revocation is already enforced by the time this runs.
 */
async function enrichArrival (params: {
  userId: string;
  event: EventLike;
  createdByAccess: CmcAccessLike;
  scopeStreamId: string | null;
  deletedAccessIds: string[];
  mall: MallLike;
  logger?: LoggerLike;
  notifyEventChanged?: (userId: string, event: EventLike) => void;
}): Promise<boolean> {
  const {
    userId, event, createdByAccess, scopeStreamId, deletedAccessIds, mall, logger,
    notifyEventChanged,
  } = params;
  if (event.id == null || mall.events?.updateWithMerge == null) return false;

  const cmc = createdByAccess.clientData?.cmc ?? {};
  const added: Record<string, unknown> = {};
  // Which side are we on? The requester's back-channel access carries a
  // `capabilityId` KEY (null for a non-open-link relationship, so its presence
  // and not its value is the signal), and a data-grant carries the accept
  // trigger id. A relationship minted before either stamp existed answers to
  // neither: label nothing rather than guess, since a wrong label is worse than
  // a missing one in a shape apps match on. The scope and the revoked ids below
  // are still resolvable and still carried.
  const isRequesterSide = Object.prototype.hasOwnProperty.call(cmc, 'capabilityId');
  const isAccepterSide = !isRequesterSide && typeof cmc.acceptEventId === 'string';
  if (isRequesterSide) {
    added.backChannelAccessId = createdByAccess.id;
  } else if (isAccepterSide) {
    added.dataGrantAccessId = createdByAccess.id;
  }
  if (typeof cmc.inviteEventId === 'string') added.inviteEventId = cmc.inviteEventId;
  if (typeof cmc.offerEventId === 'string') added.offerEventId = cmc.offerEventId;
  if (typeof cmc.acceptEventId === 'string') added.acceptEventId = cmc.acceptEventId;
  if (scopeStreamId != null) added.scopeStreamId = scopeStreamId;
  if (deletedAccessIds.length > 0) added.revokedAccessIds = deletedAccessIds;

  // Requester side, relationship minted before the invite stamp: fall back to
  // the capability access, which is where that id has always lived.
  if (added.inviteEventId == null && isRequesterSide &&
      typeof cmc.capabilityId === 'string' && cmc.capabilityId.length > 0) {
    try {
      const list = await mall.accesses.get(userId, {});
      const capAccess = (Array.isArray(list) ? list : []).find((a) =>
        a?.clientData?.cmc?.kind === 'capability' &&
        a?.clientData?.cmc?.capabilityId === cmc.capabilityId);
      const requestEventId = capAccess?.clientData?.cmc?.requestEventId;
      if (typeof requestEventId === 'string') added.inviteEventId = requestEventId;
    } catch (err: unknown) {
      logger?.debug?.('cmc/handleIncomingRevoke: capability lookup for inviteEventId failed', {
        error: String((err as Error)?.message || err),
      });
    }
  }

  try {
    // Strip the keys this server owns before merging: they describe the
    // RECEIVING account, so a value the peer put there is meaningless at best.
    // Without this, a relationship we cannot label (neither stamp present)
    // would keep a peer-supplied `backChannelAccessId` and an app would read
    // it as ours; a peer-supplied `superseded` would present an enforced
    // revocation as dropped. Applied to the arrival as stored at write time
    // (an update landed since dispatch read it is kept) and, the same way, to
    // the in-memory copy.
    const enrich = (current: Record<string, unknown> | null | undefined): Record<string, unknown> =>
      ({ ...withoutReceiverOwned(current), ...added });
    await mall.events.updateWithMerge(userId, event.id as string, (stored) => ({
      ...stored,
      content: enrich(stored.content as Record<string, unknown> | null | undefined),
      modified: Date.now() / 1000,
      modifiedBy: C.SYSTEM_ACCESS_ID,
    }));
    event.content = enrich(event.content);
    try { notifyEventChanged?.(userId, event); } catch (_e) { /* notify is best-effort */ }
    return true;
  } catch (err: unknown) {
    logger?.warn?.('cmc/handleIncomingRevoke: could not enrich the revoke arrival', {
      eventId: event.id,
      error: String((err as Error)?.message || err),
    });
    return false;
  }
}

/**
 * Delete the access the revoke arrived through, plus every other access
 * serving the SAME relationship, and return the ids actually deleted.
 *
 * "Same relationship" = same role, same server-stamped counterparty AND the
 * same scope stream, which must be non-null on both sides; when the notice
 * carries `revokedAt`, a sibling created after it is kept. Counterparties
 * always share the slug (username + `slugifyHost`, the key
 * `selectRelationshipAccess` uses). When both accesses record the endpoint
 * the counterparty was verified on (`counterparty.verifiedEndpoint`, since the
 * identity check), they must also name the same endpoint (one account under
 * two spellings) or the exact same identity (`sameIdentity`: user name, host
 * with its port); a relationship recorded before matches on the slug alone.
 * Two counterparties that share a slug, both recorded since, are two
 * relationships: one's revoke never ends the other's. A scope-less access is
 * never swept: it cannot be told apart from another relationship with the
 * same peer under the same app code, and tearing down the wrong one is
 * precisely the defect class this component already paid for once.
 *
 * Every delete is independent: an "unknown resource" / "not found" race with
 * a local delete is expected and tolerated per item; any other failure leaves
 * that access in place and is returned in `failed`, so the handler reports
 * the arrival as failed rather than applied. Neither prevents the invite
 * bookkeeping that follows for what was deleted.
 */
async function tearDownRelationship (params: {
  userId: string;
  createdByAccess: CmcAccessLike;
  accessList: CmcAccessLike[];
  scopeStreamId: string | null;
  counterparty?: { username?: string; host?: string } | null;
  // When the notice was issued (unix seconds): a sibling created after it
  // belongs to a later relationship and is kept. Null: every sibling goes.
  revokedAt?: number | null;
  mall: MallLike;
  logger?: LoggerLike;
}): Promise<{ deleted: string[]; failed: string[] }> {
  const { userId, createdByAccess, accessList, scopeStreamId, counterparty, revokedAt, mall, logger } = params;
  if (mall.accesses?.delete == null) {
    // `_types.ts` declares `delete` required, so this is a unit fake, not
    // production. Say so rather than silently reporting a teardown that did
    // not happen.
    logger?.warn?.('cmc/handleIncomingRevoke: mall has no accesses.delete; ' +
      'the peer-held access was NOT torn down', { accessId: createdByAccess.id });
    return { deleted: [], failed: [] };
  }

  const targets: CmcAccessLike[] = [createdByAccess];
  if (scopeStreamId != null && counterparty != null &&
      typeof counterparty.username === 'string' && typeof counterparty.host === 'string') {
    const hostSlug = slugMod.slugifyHost(counterparty.host);
    // Siblings of the SAME role only: one account can be both a member of
    // the group and one of its patients under the same scope, and a member
    // leaving must not take the patient relationship with it (nor the
    // reverse).
    const role = createdByAccess.clientData?.cmc?.role;
    for (const acc of accessList) {
      if (acc == null || acc.id === createdByAccess.id) continue;
      const cmc = acc.clientData?.cmc;
      if (cmc == null || cmc.role !== role) continue;
      const cp = cmc.counterparty;
      if (cp == null || cp.username !== counterparty.username) continue;
      if (typeof cp.host !== 'string' || slugMod.slugifyHost(cp.host) !== hostSlug) continue;
      if (!sameCounterparty(createdByAccess, acc, counterparty as { username: string; host: string })) continue;
      if (relationshipKey.scopeOfAccess(acc) !== scopeStreamId) continue;
      if (revokedAt != null && typeof acc.created === 'number' && acc.created > revokedAt) {
        logger?.info?.('cmc/handleIncomingRevoke: a sibling created after the revoke was issued is kept', { accessId: acc.id, revokedAt });
        continue;
      }
      targets.push(acc);
    }
  }

  const outcome = await deleteEach({ userId, targets, mall, logger });
  if (outcome.deleted.length > 0) {
    logger?.info?.('cmc/handleIncomingRevoke: tore down the peer-held relationship access(es)', {
      deletedAccessIds: outcome.deleted,
      scopeStreamId,
    });
  }
  return outcome;
}

/**
 * Delete each target, independently: an "unknown resource" / "not found"
 * (raced with a local delete, already gone) is the end state wanted; any other
 * failure leaves that access in place and is returned in `failed`.
 */
async function deleteEach (params: {
  userId: string;
  targets: CmcAccessLike[];
  mall: MallLike;
  logger?: LoggerLike;
}): Promise<{ deleted: string[]; failed: string[] }> {
  const { userId, targets, mall, logger } = params;
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const target of targets) {
    if (typeof target.id !== 'string' || target.id.length === 0) continue;
    try {
      await mall.accesses.delete(userId, { id: target.id });
      deleted.push(target.id);
    } catch (err: unknown) {
      const message = String((err as Error)?.message || err);
      if (/unknown resource|not found/i.test(message)) {
        logger?.debug?.('cmc/handleIncomingRevoke: access delete failed (tolerated)', {
          accessId: target.id, error: message,
        });
        continue;
      }
      // The access is still live while the peer considers the relationship
      // withdrawn: reported, so the arrival is retried.
      failed.push(target.id);
      logger?.warn?.('cmc/handleIncomingRevoke: access delete failed; the access is still in place', {
        accessId: target.id, error: message,
      });
    }
  }
  return { deleted, failed };
}

/** The accesses of `accessList` with these ids, in that order. */
function accessesOf (ids: string[], accessList: CmcAccessLike[]): CmcAccessLike[] {
  const found: CmcAccessLike[] = [];
  for (const id of ids) {
    const access = accessList.find((a) => a?.id === id);
    if (access != null) found.push(access);
  }
  return found;
}

/**
 * What ends with each deleted relationship access, best-effort:
 *   - group accounts: a member leaving has everything minted for them swept
 *     now that the membership is gone; a patient revoking took the member
 *     children with the grant on their core, and the records are settled as
 *     absent;
 *   - requester side: the relationship's record turns `ended`
 *     (relationshipRecord.ts).
 */
async function settleEnded (params: { userId: string; deleted: CmcAccessLike[]; endedAt: number; deps: Deps }): Promise<void> {
  const { userId, deleted, endedAt, deps } = params;
  const { mall, logger } = deps;
  if (deps.memberSweep != null) {
    for (const access of deleted) {
      try {
        if (access.clientData?.cmc?.role === C.ROLE_MEMBER) {
          await deps.memberSweep.sweepMembership(userId, access, 'revoke');
        } else {
          await deps.memberSweep.relationshipEnded(userId, access.id as string, access);
        }
      } catch (err: unknown) {
        // A membership: the periodic pass sweeps it as vanished. A
        // relationship: its records stay live until they expire (the grant
        // went with the children on the patient core).
        logger?.warn?.('cmc/handleIncomingRevoke: the member sweep failed', {
          accessId: access.id, error: String((err as Error)?.message || err),
        });
      }
    }
  }
  for (const access of deleted) {
    await relationshipRecord.recordEnd({
      userId,
      access,
      endedBy: 'counterparty',
      endedAt,
      deps: { mall, logger, notifyEventChanged: deps.notifyEventChanged },
    });
  }
}

/** Accepter side: record the withdrawal on the accept event of each deleted grant (acceptWithdrawal.ts). */
async function stampWithdrawals (params: { userId: string; deleted: CmcAccessLike[]; event: EventLike; deps: Deps }): Promise<void> {
  const { userId, deleted, event, deps } = params;
  for (const access of deleted) {
    await acceptWithdrawal.stampWithdrawalOnAccept({
      userId,
      relationshipCmc: access.clientData?.cmc,
      by: 'peer-revoke',
      accessId: access.id as string,
      access,
      revokeEventId: typeof event.id === 'string' ? event.id : null,
      deps: { mall: deps.mall, logger: deps.logger, notifyEventChanged: deps.notifyEventChanged },
    });
  }
}

/**
 * How a relationship access is paired at a given time: the accept events it
 * was minted or last healed from, and when the peer's accept was received. A
 * re-accept that heals the access in place changes it.
 */
type Pairing = { acceptEventId: string | null; peerAcceptEventId: string | null; peerAcceptReceivedAt: number | null };

function pairingOf (access: CmcAccessLike): Pairing {
  const cmc = (access.clientData?.cmc ?? {}) as { acceptEventId?: unknown; peerAcceptEventId?: unknown; peerAcceptReceivedAt?: unknown };
  return {
    acceptEventId: typeof cmc.acceptEventId === 'string' ? cmc.acceptEventId : null,
    peerAcceptEventId: typeof cmc.peerAcceptEventId === 'string' ? cmc.peerAcceptEventId : null,
    peerAcceptReceivedAt: typeof cmc.peerAcceptReceivedAt === 'number' ? cmc.peerAcceptReceivedAt : null,
  };
}

/** The pairing of each access of `ids`, by id (recorded with a failed delete). */
function pairingsOf (ids: string[], accessList: CmcAccessLike[]): Record<string, Pairing> {
  const out: Record<string, Pairing> = {};
  for (const access of accessesOf(ids, accessList)) out[access.id as string] = pairingOf(access);
  return out;
}

function samePairing (a: Pairing, b: Pairing): boolean {
  return a.acceptEventId === b.acceptEventId && a.peerAcceptEventId === b.peerAcceptEventId &&
    a.peerAcceptReceivedAt === b.peerAcceptReceivedAt;
}

/**
 * The record of the previous attempt, from the retry loop (written by this
 * server, never by the peer). Read when that attempt failed a delete, or when
 * dispatch marked its failure as an incoming revoke's (a throw, or a record
 * carried forward), so a failure of another kind in between does not lose it.
 */
function previousDetail (retryContext: RetryContext | undefined): { failedAccessIds?: unknown; failedPairings?: unknown } | null {
  if (retryContext == null) return null;
  const detail = retryContext.lastFailureDetail as { failedAccessIds?: unknown; failedPairings?: unknown; incomingRevoke?: unknown } | null | undefined;
  if (retryContext.lastFailureReason !== CmcErrorIds.REVOKE_DELETE_FAILED && detail?.incomingRevoke !== true) return null;
  return detail ?? null;
}

/** The ids a previous attempt of this revoke could not delete. */
function leftOverAccessIds (retryContext: RetryContext | undefined): string[] {
  const ids = previousDetail(retryContext)?.failedAccessIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
}

/** The pairing each left-over access had when its delete failed, by id (absent for a record written without it). */
function leftOverPairings (retryContext: RetryContext | undefined): Record<string, Pairing> {
  const recorded = previousDetail(retryContext)?.failedPairings;
  if (recorded == null || typeof recorded !== 'object' || Array.isArray(recorded)) return {};
  const out: Record<string, Pairing> = {};
  for (const [id, p] of Object.entries(recorded as Record<string, unknown>)) {
    if (p == null || typeof p !== 'object') continue;
    const v = p as Record<string, unknown>;
    out[id] = {
      acceptEventId: typeof v.acceptEventId === 'string' ? v.acceptEventId : null,
      peerAcceptEventId: typeof v.peerAcceptEventId === 'string' ? v.peerAcceptEventId : null,
      peerAcceptReceivedAt: typeof v.peerAcceptReceivedAt === 'number' ? v.peerAcceptReceivedAt : null,
    };
  }
  return out;
}

/**
 * What a failure of this attempt must carry so the next one still deletes
 * what the previous one left in place: its ids and their recorded pairings.
 * Empty when there is nothing left over.
 */
function carriedLeftOver (retryContext: RetryContext | undefined): { failedAccessIds: string[]; failedPairings?: Record<string, Pairing> } {
  const failedAccessIds = leftOverAccessIds(retryContext);
  const pairings = leftOverPairings(retryContext);
  return Object.keys(pairings).length > 0 ? { failedAccessIds, failedPairings: pairings } : { failedAccessIds };
}

/**
 * A re-run whose arrival access is gone: delete the relationship accesses the
 * previous attempt left in place (those still carrying a relationship role),
 * then settle what ends with them as the first attempt did. The invite was
 * already stamped by the first attempt. Still failing: reported again, so the
 * retry loop runs it again.
 *
 * The first attempt's "relationship re-established" guard applies again: a
 * re-accept between two attempts heals the requester's access in place, and
 * that access then serves a new relationship. A left-over is kept when its
 * pairing is no longer the one recorded when its delete failed (or, for a
 * record without pairings, when the notice names another accept than the one
 * it pairs with).
 */
async function finishLeftOver (params: {
  userId: string;
  event: EventLike;
  accessList: CmcAccessLike[];
  leftOver: string[];
  deps: Deps;
}): Promise<{ ok: boolean; inviteRevoked: boolean; deletedAccessIds: string[]; reason?: string; detail?: Record<string, unknown> }> {
  const { userId, event, accessList, leftOver, deps } = params;
  const recorded = leftOverPairings(deps.retryContext);
  const candidates = accessList.filter((a) => a != null && typeof a.id === 'string' && leftOver.includes(a.id) &&
    C.RELATIONSHIP_ROLES.includes(a.clientData?.cmc?.role as string));
  const targets: CmcAccessLike[] = [];
  for (const access of candidates) {
    // The recorded pairing decides; a record without one falls back to the
    // notice's own accept id (a sibling legitimately paired with an earlier
    // accept of the same relationship is then kept, the cautious side).
    const was = recorded[access.id as string];
    const pairedAgain = was != null
      ? !samePairing(was, pairingOf(access))
      : namesEarlierAccept(event.content, access.clientData?.cmc as { peerAcceptEventId?: unknown });
    if (pairedAgain) {
      deps.logger?.warn?.('cmc/handleIncomingRevoke: a left-over access was paired again since its delete failed; the relationship it now serves is kept', {
        accessId: access.id, recordedPairing: was ?? null, pairing: pairingOf(access),
      });
      continue;
    }
    targets.push(access);
  }
  if (targets.length === 0 || deps.mall.accesses?.delete == null) {
    const reEstablished = candidates.length > 0 && targets.length === 0;
    return { ok: true, inviteRevoked: false, deletedAccessIds: [], reason: reEstablished ? 'relationship-re-established' : 'created-by-access-gone' };
  }
  const { deleted, failed } = await deleteEach({ userId, targets, mall: deps.mall, logger: deps.logger });
  const deletedAccesses = accessesOf(deleted, accessList);
  if (deleted.length > 0) {
    deps.logger?.info?.('cmc/handleIncomingRevoke: tore down the relationship access(es) a previous attempt left in place', {
      deletedAccessIds: deleted,
    });
  }
  await settleEnded({ userId, deleted: deletedAccesses, endedAt: Date.now() / 1000, deps });
  await stampWithdrawals({ userId, deleted: deletedAccesses, event, deps });
  if (failed.length > 0) {
    return {
      ok: false,
      inviteRevoked: false,
      deletedAccessIds: deleted,
      reason: CmcErrorIds.REVOKE_DELETE_FAILED,
      // The pairing recorded at the first failure stays the reference.
      detail: { failedAccessIds: failed, failedPairings: { ...pairingsOf(failed, accessList), ...pick(recorded, failed) }, deletedAccessIds: deleted },
    };
  }
  return { ok: true, inviteRevoked: false, deletedAccessIds: deleted, reason: 'left-over-deleted' };
}

function pick<T> (map: Record<string, T>, keys: string[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of keys) if (Object.prototype.hasOwnProperty.call(map, k)) out[k] = map[k];
  return out;
}

export { handleIncomingRevoke, carriedLeftOver };
