/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: the end of a relationship made by an accept that lost its
 * single-use link (requester side).
 *
 * An accept on a single-use link is refused as consumed (`cmc-capability-
 * consumed`) when another accept consumed the link (handleIncomingAccept,
 * `judgeConsumed` and the consume itself). When that refused accept had
 * already made its relationship (its handling was cut after the mint, or ran
 * beside the winner's), the relationship access holds the accepter's grant
 * and its record reads `live`, while the accepter was never paired: on its
 * core the grant is unpaired, or, when its delivery was answered, kept for
 * good. This module ends that relationship, on both sides:
 *
 *   1. a fresh read of the account's accesses, and three guards, all
 *      required: the relationship carries this link's id (only an accept
 *      through this link writes it) with the `counterparty` role; the link
 *      names a consumer and it is not this relationship; and another
 *      relationship is positively that consumer (another access of the
 *      account whose reference is the link's, or the invite's
 *      `backChannelAccessId`, which a later revoke of the winner keeps);
 *   2. the member accesses made through its grant are swept (group accounts);
 *   3. the relationship record turns `ended` (`endedBy: 'self'`);
 *   4. the relationship access is deleted; one that survives fails the
 *      accept retryably before anything is posted, so the accepter's grant
 *      stays alive for the next run (which reads it before its refusal);
 *   5. the accepter is told by a `consent/revoke-cmc` through the grant (its
 *      core deletes the grant, and any older grant of the same relationship,
 *      and marks the accept withdrawn), once, queued for the retry loop when
 *      its core is down. A run cut between the delete and the notice leaves
 *      the accepter untold.
 *
 * A relationship healed in place by the losing accept (an older relationship
 * of the same account, re-pointed to the new grant, its former pairing
 * already closed out) is ended too: the former grant's token is no longer
 * stored anywhere on this side, so it cannot be restored. The invite, the
 * link and the winner's relationship are never written. No wire change: the
 * notice is the revoke every release receives; a core older than 2.0.0-rc.19
 * records it but does not delete the grant.
 */

import * as C from './constants.ts';
import * as peerEndpoints from './peerEndpoints.ts';
import * as relationshipRecord from './relationshipRecord.ts';
import * as retryQueue from './retryQueue.ts';
import * as outbound from './outbound.ts';
import { consumedByRef } from './capability.ts';
import { accessBaseId } from 'business/src/accesses/refs.ts';
import { revokeNoticeContent, deliverRevokeWithRetry } from './handleRevoke.ts';
import type { CmcAccessLike, CmcLogger, FetchLike, MallLike, RetryContext } from './_types.ts';
import type { MemberSweep } from './memberSweep.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';

type Notice = 'delivered' | 'queued' | 'failed' | 'none';

// deliverRevokeWithRetry's reason when the post threw: only the endpoint
// parser throws (postToPeer reports every other failure as its result).
const REVOKE_DELIVERY_THREW = 'cmc-revoke-delivery-threw';

type LosingAcceptOutcome =
  | { ended: true; notice: Notice }
  // Nothing ended: the relationship is gone already, is not this link's, is
  // the link's own consumer, or the consumer could not be named.
  | { ended: false; cause: 'gone' | 'not-this-link' | 'own-consume' | 'consumer-not-identified' | 'no-consumer-reference' }
  // What the guards are judged on could not be read: nothing ended, retried.
  | { ended: false; cause: 'unreadable' }
  // The relationship access survived its delete: retried, nothing posted.
  | { ended: false; cause: 'delete-failed' };

type LosingAcceptDeps = {
  mall: Pick<MallLike, 'accesses'> & { events?: Partial<MallLike['events']> };
  logger?: CmcLogger;
  fetch?: FetchLike | ((url: string, init?: RequestInit) => Promise<Response>);
  timeoutMs?: number;
  peerPolicy?: PeerHostPolicy;
  notifyEventChanged?: (userId: string, event: { id?: string }) => void;
  memberSweep?: Partial<Pick<MemberSweep, 'sweepRelationship'>>;
  retryContext?: RetryContext;
  enqueueRetries?: boolean;
};

/**
 * End the relationship `loserAccessId` made by an accept refused because
 * another accept consumed its single-use link (`capabilityId`, whose recorded
 * consumer is `consumedBy`). See the module comment for the steps and guards.
 */
async function endLosingRelationship (params: {
  userId: string;
  loserAccessId: string;
  capabilityId: string;
  consumedBy: string | null;
  // The grant this accept delivered (confirmed with its own token): where the
  // notice goes when the relationship holds no readable endpoint.
  grantedApiEndpoint: string;
  // The single-use invite of the link (the capability's `requestEventId`).
  inviteEventId: string | null;
  acceptEvent: { id?: string };
  selfIdentity: { username: string; host: string };
  deps: LosingAcceptDeps;
}): Promise<LosingAcceptOutcome> {
  const { userId, loserAccessId, capabilityId, consumedBy, deps } = params;
  const { mall } = deps;

  // 1. A fresh read: the list the handling started from can be older than the
  // winner's mint.
  let accesses: CmcAccessLike[];
  try {
    const list = await mall.accesses.get(userId, {});
    accesses = Array.isArray(list) ? list : [];
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/losingAccept: the accesses could not be read (retried)', { accessId: loserAccessId, error: String((err as Error)?.message || err) });
    return { ended: false, cause: 'unreadable' };
  }
  const loser = accesses.find((a) => a?.id === loserAccessId) ?? null;
  if (loser == null) return { ended: false, cause: 'gone' };

  // 2. The guards.
  const cmc = loser.clientData?.cmc;
  if (cmc?.role !== C.ROLE_COUNTERPARTY || cmc?.capabilityId !== capabilityId) return { ended: false, cause: 'not-this-link' };
  if (typeof consumedBy !== 'string' || consumedBy.length === 0) return { ended: false, cause: 'no-consumer-reference' };
  // By the base id as well: a versioned reference (`<id>:<serial>`) names the
  // same access.
  if (consumedBy === consumedByRef(loser.id) || consumedBy === consumedByRef(accessBaseId(loser.id) ?? loser.id)) return { ended: false, cause: 'own-consume' };
  const consumer = await identifiedConsumer({ userId, accesses, loserId: loser.id, consumedBy, inviteEventId: params.inviteEventId, mall });
  if (consumer === 'unreadable') return { ended: false, cause: 'unreadable' };
  if (consumer == null) {
    deps.logger?.warn?.('cmc/losingAccept: the consumer of the single-use link could not be identified; the refused accept\'s relationship is left as it is', {
      accessId: loser.id, capabilityId, acceptEventId: params.acceptEvent.id ?? null,
    });
    return { ended: false, cause: 'consumer-not-identified' };
  }

  // 3. The member accesses made through the grant (group accounts), while
  // this side still holds its endpoint. Best-effort.
  if (deps.memberSweep?.sweepRelationship != null) {
    try {
      await deps.memberSweep.sweepRelationship(userId, loser);
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc/losingAccept: the member sweep of the relationship failed (continuing)', {
        accessId: loser.id, error: String((err as Error)?.message || err),
      });
    }
  }

  // 4. The record, before the delete: a cut between the two is repaired by
  // the next run, which finds the access again (the reverse order would leave
  // a `live` record with nothing to find it by).
  await relationshipRecord.recordEnd({
    userId,
    access: loser,
    endedBy: 'self',
    deps: { mall: mall as Parameters<typeof relationshipRecord.recordEnd>[0]['deps']['mall'], logger: deps.logger, notifyEventChanged: deps.notifyEventChanged },
  });

  // 5. The relationship access. Before the notice: while the access survives,
  // the accepter's grant must stay alive, since the next run reads it with its
  // own token before it reaches the refusal that ends the relationship (a
  // grant the notice already deleted would fail that check for good).
  try {
    await mall.accesses.delete(userId, { id: loser.id });
  } catch (err: unknown) {
    const gone = (err as { id?: unknown })?.id === 'unknown-resource' || !(await survives(mall, userId, loser.id));
    if (!gone) {
      deps.logger?.warn?.('cmc/losingAccept: the refused accept\'s relationship access could not be deleted (retried, the accepter not told yet)', {
        accessId: loser.id, error: String((err as Error)?.message || err),
      });
      return { ended: false, cause: 'delete-failed' };
    }
  }

  // 6. The accepter is told, from the access as read before the delete.
  const notice = await tellAccepter({
    userId,
    loser,
    endpoint: peerEndpoints.peerApiEndpointOf(loser) ?? params.grantedApiEndpoint,
    selfIdentity: params.selfIdentity,
    acceptEventId: params.acceptEvent.id ?? null,
    deps,
  });
  deps.logger?.info?.('cmc/losingAccept: the relationship of an accept refused on a single-use link another accept consumed was ended', {
    accessId: loser.id, capabilityId, acceptEventId: params.acceptEvent.id ?? null, notice,
  });
  return { ended: true, notice };
}

/**
 * Positive proof that another relationship consumed the link: an access of
 * the account (other than the loser) whose reference is `consumedBy`, else the
 * invite's `backChannelAccessId` (kept when the winner was revoked since).
 * Null when neither names it; `'unreadable'` when the invite read failed.
 */
async function identifiedConsumer (params: {
  userId: string;
  accesses: CmcAccessLike[];
  loserId: string;
  consumedBy: string;
  inviteEventId: string | null;
  mall: LosingAcceptDeps['mall'];
}): Promise<string | null | 'unreadable'> {
  const { accesses, loserId, consumedBy } = params;
  const live = accesses.find((a) => typeof a?.id === 'string' && a.id !== loserId && consumedByRef(a.id) === consumedBy);
  if (live != null) return live.id;
  const getOne = params.mall.events?.getOne;
  if (params.inviteEventId == null || getOne == null) return null;
  let invite: Record<string, unknown> | null;
  try {
    invite = await getOne.call(params.mall.events, params.userId, params.inviteEventId);
  } catch (_e) {
    return 'unreadable';
  }
  if (invite?.type !== C.ET_REQUEST) return null;
  const stamped = (invite.content as { backChannelAccessId?: unknown } | null | undefined)?.backChannelAccessId;
  if (typeof stamped !== 'string' || stamped.length === 0) return null;
  // Another access, by base id: a versioned form of the loser's own id is the
  // loser, never a proof that someone else consumed the link.
  if ((accessBaseId(stamped) ?? stamped) === (accessBaseId(loserId) ?? loserId)) return null;
  return consumedByRef(stamped) === consumedBy ? stamped : null;
}

/**
 * One attempt to post the revoke notice through the accepter's grant; a
 * retryable failure is queued for the retry loop when it runs. The content is
 * the one `handleRevoke` sends, without a reason.
 */
async function tellAccepter (params: {
  userId: string;
  loser: CmcAccessLike;
  endpoint: string | undefined;
  selfIdentity: { username: string; host: string };
  acceptEventId: string | null;
  deps: LosingAcceptDeps;
}): Promise<Notice> {
  const { userId, loser, endpoint, deps } = params;
  if (typeof endpoint !== 'string' || endpoint.length === 0 || typeof deps.fetch !== 'function') return 'none';
  const content = revokeNoticeContent(loser, params.selfIdentity);
  // Never throws: a failure of any kind is its result.
  const delivery = await deliverRevokeWithRetry({
    apiEndpoint: endpoint,
    content,
    deps: { fetch: deps.fetch as FetchLike, timeoutMs: deps.timeoutMs, logger: deps.logger, peerPolicy: deps.peerPolicy },
    // Bounded by the outbound timeout: a live handling is already late.
    attempts: 1,
  });
  if (delivery.ok) return 'delivered';
  const peerHost = outbound.stripCredentials(endpoint);
  // Queued as `handleRevoke` queues its notice: when the loop runs (the
  // wiring says so, or this is its own re-dispatch), never for a 4xx (the
  // peer's answer) nor a refused destination; nor for a post that threw,
  // which only a malformed endpoint makes (it would fail the same way for
  // hours).
  const loopWillSend = deps.enqueueRetries === true || deps.retryContext != null;
  const retryable = delivery.reason !== 'http-4xx' && delivery.reason !== 'refused' && delivery.reason !== REVOKE_DELIVERY_THREW;
  if (loopWillSend && retryable && typeof deps.mall.events?.create === 'function') {
    try {
      await retryQueue.enqueueDelivery({
        userId,
        delivery: { apiEndpoint: endpoint, path: 'events', body: { streamIds: [C.NS_INBOX], type: C.ET_REVOKE, content } },
        originalEventId: params.acceptEventId,
        originalType: C.ET_REVOKE,
        failureReason: delivery.reason,
        failureDetail: delivery.retryAfterMs != null ? { status: delivery.status, retryAfterMs: delivery.retryAfterMs } : { status: delivery.status },
        deps: { mall: deps.mall as unknown as Parameters<typeof retryQueue.enqueueDelivery>[0]['deps']['mall'], logger: deps.logger },
      });
      return 'queued';
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc/losingAccept: the revoke notice could not be queued, the accepter is NOT told', {
        accessId: loser.id, peerApiEndpoint: peerHost, error: String((err as Error)?.message || err),
      });
      return 'failed';
    }
  }
  deps.logger?.warn?.('cmc/losingAccept: the revoke notice was not delivered and is not retried', {
    accessId: loser.id, peerApiEndpoint: peerHost, reason: delivery.reason, status: delivery.status,
  });
  return 'failed';
}

/** Whether the access is still listed; a failed read counts it as there. */
async function survives (mall: LosingAcceptDeps['mall'], userId: string, accessId: string): Promise<boolean> {
  try {
    const list = await mall.accesses.get(userId, {});
    return (Array.isArray(list) ? list : []).some((a) => a?.id === accessId);
  } catch (_e) {
    return true;
  }
}

export { endLosingRelationship };
export type { LosingAcceptOutcome };
