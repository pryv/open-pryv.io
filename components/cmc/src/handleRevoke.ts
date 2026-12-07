/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';

import type { OutboundDeps, RetryContext, CmcAccessLike as AccessLike, MallAccessesLike, MallEventsLike } from './_types.ts';
import type { MemberSweep } from './memberSweep.ts';

import { accessBaseId } from 'business/src/accesses/refs.ts';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: handleRevoke entry point.
 *
 * Triggered by `consent/revoke-cmc` written to a user-managed
 * `:_cmc:apps:*` scope stream (the client helpers' default) or to a
 * plugin-managed chats / collectors stream:
 *
 *   :_cmc:apps:<app-code>:[<path>:]chats:<slug>
 *   :_cmc:apps:<app-code>:[<path>:]collectors:<slug>
 *
 * Effect (acceptance-time chain):
 *   1. Resolve the local relationship access (counterparty or membership)
 *      by the trigger's `content.accessId` (authoritative), falling back
 *      to the (appCode + counterparty) tuple from the trigger stream or
 *      content.counterparty for legacy triggers without an id. The
 *      writer must be allowed to end it (mayRevokeRelationship).
 *   2. Look for a paired `role: 'data-grant'` access (legacy pairing
 *      model). NOTE: nothing in the current codebase stamps that role or
 *      `peerAccessId`, so this lookup never matches in practice and
 *      step 3 is effectively dead, retained only for accounts that may
 *      still hold accesses minted under the old model.
 *   3. Delete that data-grant access locally, if one was found. (Group
 *      accounts: the member children of a patient relationship are swept
 *      next, through its grant, before the endpoint is lost.)
 *   4. Deliver `consent/revoke-cmc` to the peer via the relationship
 *      access's stored peer endpoint. The receiving side classifies it as
 *      peer-delivered and runs `handleIncomingRevoke`, which deletes the
 *      access the revoke arrived through, i.e. OUR access on their account,
 *      the token this side was using against them. So both halves do die,
 *      but each is deleted by the server that hosts it: we never delete
 *      anything on the peer, and the peer-side teardown depends on delivery
 *      succeeding (see below).
 *   5. Delete our relationship access: this is the step that actually
 *      enforces the revocation on our side (it destroys the token the
 *      peer was using against this account). A revoked membership is then
 *      swept; on the requester side the relationship record turns `ended`.
 *   6. Record it: on the requester side the single-use invite is stamped
 *      `revoked`; on the accepter side the person's `consent/accept-cmc`
 *      gets `content.withdrawal` (`by: 'revoke-cmc'`). Best-effort.
 *
 * There is NO pre-acceptance revoke flow through this handler: a
 * requester cancels an open invite via `consent/invalidate-link-cmc`,
 * and an invited party declines via `consent/refuse-cmc`. (An earlier
 * `content.capabilityUrl` branch tried to deliver pre-acceptance
 * revokes through the capability access; it was unreachable (no
 * client emits such triggers) and undeliverable (the capability
 * access has neither inbox permission nor counterparty role), so it
 * was removed.)
 *
 * Delivery failures DO NOT roll back the local deletes: local revocation
 * is the authoritative signal; peer eventual-consistency is the retry
 * loop's job (the notice is queued when the loop runs and the peer was
 * unreachable, see step 4 in the code). When delivery never succeeds, the
 * peer never runs its own teardown either, so our access on THEIR account outlives the relationship
 * until their operator script prunes it. That is the residual cost of
 * best-effort delivery, not a second policy: on this side the revocation is
 * complete the moment step 5 returns.
 *
 * A step 5 delete that throws is different: if the relationship access is
 * still there the revocation did not happen, so the handler fails with
 * `cmc-revoke-delete-failed` (retryable) rather than letting the trigger read
 * `completed`, and records nothing (no invite stamp, no withdrawal). The
 * retry does not repeat a delivery the failed attempt already made (its
 * failure detail says `peerNotified: true`). A failed step 3 delete stays a
 * warning.
 */

const C = require('./constants.ts');
const slugMod = require('./slug.ts');
const outbound = require('./outbound.ts');
const relationshipKey = require('./relationshipKey.ts');
const peerEndpoints: typeof import('./peerEndpoints.ts') = require('./peerEndpoints.ts');
const inviteState = require('./inviteState.ts');
const acceptWithdrawal: typeof import('./acceptWithdrawal.ts') = require('./acceptWithdrawal.ts');
const { CmcErrorIds } = require('./errorIds.ts');
const retryQueue: typeof import('./retryQueue.ts') = require('./retryQueue.ts');
const relationshipRecord: typeof import('./relationshipRecord.ts') = require('./relationshipRecord.ts');

type Counterparty = { username: string; host: string };

type MallLike = { accesses: MallAccessesLike; events?: MallEventsLike };

// What decides whether a writer may delete an access: an AccessLogic, whose
// `canDeleteAccess` is the rule the accesses.delete route enforces.
// `isApp` and `canUpdateEventsOnStream` serve the app-token leave rule
// (`mayRevokeRelationship`).
type AccessDeleteJudge = {
  canDeleteAccess?: (access: { type: string; id?: string; createdBy?: string }) => boolean | Promise<boolean>;
  isApp?: () => boolean;
  canUpdateEventsOnStream?: (streamId: string) => boolean | Promise<boolean>;
};
type AccessLogicFactory = (userId: string, row: AccessLike) => AccessDeleteJudge | Promise<AccessDeleteJudge>;

type RevokeHandlerResult =
  | {
    ok: true;
    deletedAccessIds: string[];   // local accesses we deleted (counterparty + data-grant)
    // Whether the counterparty was actually told. `ok: true` means the
    // LOCAL revocation succeeded (which is the authoritative part); it
    // says nothing about the peer. Callers that care whether the other
    // side knows must read this, not `ok`.
    peerNotified: boolean;
    peerDeliveryStatus?: number;
    // Present only when peerNotified is false: why the peer was not
    // told, so the trigger event can report it instead of looking like
    // an unqualified success.
    deliveryFailure?: { reason: string; status?: number };
    // The notice is queued for the retry loop (minutes, then hours; then
    // `failed-permanent` for the operator). Absent when it was delivered,
    // when the failure is not retryable, or when the loop is off.
    deliveryQueued?: boolean;
  }
  | {
    ok: false;
    reason: string;
    detail?: Record<string, unknown>;
  };

/**
 * Handle a `consent/revoke-cmc` trigger event.
 *
 * Inputs (on triggerEvent.content):
 *   - accessId: string                   the relationship access to revoke
 *                                        (authoritative; the client helpers
 *                                        always send it)
 *   - counterparty: { username, host }   legacy fallback selector
 *   - appCode: string                    optional; narrows tuple matching
 *   - scopeStreamId: string              optional; narrows tuple matching
 *
 * The handler reads counterparty + appCode from triggerEvent.streamIds
 * when the trigger sits on a chats/collectors stream-id. Falls back to
 * content fields for triggers that carry them instead.
 */
async function handleRevoke (params: {
  userId: string;
  triggerEvent: { id?: string; type: string; content: Record<string, unknown>; streamIds?: string[]; createdBy?: string };
  selfIdentity: Counterparty;
  deps: {
    mall: MallLike;
    // The live request's access (its AccessLogic). Absent on a retry replay.
    triggerAccess?: AccessDeleteJudge;
    // Builds the judge of a stored writer row on a replay; defaults to
    // AccessLogic. Injected by unit tests.
    accessLogicFor?: AccessLogicFactory;
    // Set on a re-dispatch by the retry loop (see peerAlreadyNotified).
    retryContext?: RetryContext;
    // True when the retry loop runs (from `cmc.retryLoop.enabled`): a notice
    // the peer could not take is then queued. The loop's own re-dispatch
    // passes false, to keep a failing trigger from re-queueing itself; it
    // still queues a notice, since the loop that re-dispatched it is the one
    // that will send it.
    enqueueRetries?: boolean;
    notifyEventChanged?: (userId: string, event: { id?: string }) => void;
    // Group accounts (memberSweep.ts): the member children minted through a
    // patient relationship are swept before its revoke is delivered; a
    // membership revoked here is swept once it is gone.
    memberSweep?: Pick<MemberSweep, 'sweepMembership' | 'sweepRelationship'>;
  } & OutboundDeps;
}): Promise<RevokeHandlerResult> {
  const { userId, triggerEvent, selfIdentity, deps } = params;
  const { mall } = deps;

  if (triggerEvent.type !== C.ET_REVOKE) {
    return { ok: false, reason: 'cmc-handler-wrong-type', detail: { type: triggerEvent.type } };
  }

  // Source the (counterparty, appCode) tuple. Priority:
  //   1. triggerEvent.streamIds: parse chats/collectors streams to extract slug + appCode
  //   2. triggerEvent.content.{counterparty, appCode}: legacy triggers that carry them
  let counterparty: Counterparty | null = null;
  let appCode: string | null = null;
  let scopeStreamId: string | null = null;
  const streamIds = Array.isArray(triggerEvent.streamIds) ? triggerEvent.streamIds : [];
  for (const sid of streamIds) {
    const parsed = parseChatsOrCollectorsStreamId(sid);
    if (parsed != null) {
      appCode = parsed.appCode;
      scopeStreamId = parsed.scopeStreamId;
      // The slug gives only hostSlug; access matching below re-slugifies
      // this host, so the approximation is enough to match on.
      counterparty = {
        username: parsed.counterparty.username,
        // hostSlug → host approximation (dashes read as dots). The stream
        // wins over content.counterparty, which is read only when no
        // stream parses.
        host: parsed.counterparty.hostSlug.replace(/-/g, '.'),
      };
      break;
    }
  }
  // Legacy triggers may carry the counterparty in content instead of a
  // parseable stream id.
  if (counterparty == null && triggerEvent.content?.counterparty != null) {
    const cp = triggerEvent.content.counterparty as { username?: string; host?: string };
    if (typeof cp?.username === 'string' && typeof cp?.host === 'string') {
      counterparty = { username: cp.username, host: cp.host };
    }
  }
  // Explicit target: the client helpers always send `content.accessId`
  // (it is required by the revoke content schema). With several
  // relationships to the same counterparty the tuple match below is
  // ambiguous, so the explicit id is the authoritative selector.
  const explicitAccessId =
    (typeof triggerEvent.content?.accessId === 'string' && triggerEvent.content.accessId.length > 0)
      ? triggerEvent.content.accessId
      : null;
  if (counterparty == null && explicitAccessId == null) {
    return { ok: false, reason: 'cmc-revoke-counterparty-missing', detail: { streamIds } };
  }
  if (appCode == null && typeof triggerEvent.content?.appCode === 'string') {
    appCode = triggerEvent.content.appCode;
  }
  // A trigger on a plain scope stream has no channel stream-id to parse: it
  // may carry the scope in content instead.
  if (scopeStreamId == null && typeof triggerEvent.content?.scopeStreamId === 'string') {
    scopeStreamId = triggerEvent.content.scopeStreamId;
  }

  // Acceptance-time path: find the counterparty-access and its paired
  // data-grant access, then tear both down.
  //
  // Selection order:
  //   1. `content.accessId` (when present): resolved by id and required
  //      to be a CMC relationship access. NO tuple fallback when the id
  //      doesn't resolve: on a duplicate revoke (access already gone,
  //      e.g. after a raw accesses.delete) a fallback would select a
  //      DIFFERENT relationship to the same counterparty and tear that
  //      one down instead.
  //   2. (username, host, appCode, scope) tuple match: legacy triggers
  //      without an explicit id.
  const accesses = await mall.accesses.get(userId, {});
  let counterpartyAccess: AccessLike | null = null;
  if (explicitAccessId != null) {
    counterpartyAccess = relationshipAccessById(accesses, explicitAccessId);
    if (counterpartyAccess == null) {
      return {
        ok: false,
        reason: 'cmc-revoke-counterparty-access-not-found',
        detail: {
          accessId: explicitAccessId,
          counterparty,
          appCode,
        }
      };
    }
    // The trigger may sit on a plain app-scope stream (the client
    // helpers default to the invite's own stream, which is neither
    // chats nor collectors): derive the counterparty identity from
    // the resolved access when the trigger didn't provide one.
    const cp = counterpartyAccess.clientData?.cmc?.counterparty;
    if (counterparty == null && typeof cp?.username === 'string' && typeof cp?.host === 'string') {
      counterparty = { username: cp.username, host: cp.host };
    }
  } else {
    counterpartyAccess = findCounterpartyAccess(accesses, counterparty!, appCode, scopeStreamId);
    if (counterpartyAccess == null) {
      return {
        ok: false,
        reason: 'cmc-revoke-counterparty-access-not-found',
        detail: {
          counterparty,
          appCode,
        }
      };
    }
  }

  // Find the paired data-grant (issued by us; readable to peer). Look-up
  // priority: peerAccessId pointer, then counterparty-tuple match.
  const dataGrantAccess = findPairedDataGrant(accesses, counterpartyAccess, counterparty, appCode);

  // Permission check: the trigger-writing access must be allowed to end
  // each target (data-grant + relationship access) per
  // `mayRevokeRelationship`: the standard AccessLogic.canDeleteAccess rule
  // (the same rule the api-server's accesses.delete route enforces,
  // honouring the `selfRevoke` feature permission), or an app access with
  // `contribute` or `manage` on a counterparty relationship's scope stream.
  // The events.create revoke gate applies the same rule at write time.
  //
  // Personal token: always passes (isPersonal short-circuits).
  // Self-revoke (the access being revoked is the trigger writer): passes
  //   unless the writer's own `selfRevoke` is 'forbidden'. A relationship
  //   access writing here is a peer delivery, routed away by dispatch (see
  //   below), so in practice this branch does not apply.
  // App-token created the target: passes (createdBy match).
  // App-token with contribute / manage on the scope: passes for a
  //   `counterparty` target, never for a membership.
  // Otherwise: rejected with cmc-revoke-forbidden.
  //
  // Plugin-managed peer-delivered revokes never reach this handler: dispatch
  // routes them to `handleIncomingRevoke` and returns 'skipped' before this
  // code runs, on `isPeerDeliveredEvent` OR on the event sitting on
  // `:_cmc:inbox` (the latter keeps holding once the incoming handler has
  // deleted the access `createdBy` named). So we don't need to special-case
  // counterparty/capability accesses here.
  //
  // The writer is the live request's access. A retry-loop replay carries
  // none: the writer is then rebuilt from the stored trigger's `createdBy`
  // (still on the account), and judged by the same rule. A writer that cannot
  // be resolved (deleted since, expired since, server-written, no
  // `createdBy`) is refused: the check fails closed, it is never skipped.
  // Before this, a replay ran with no check at all, so a refused revoke
  // queued for retry deleted its target a minute later.
  const writer = deps.triggerAccess ?? await replayWriterOf(userId, accesses, triggerEvent.createdBy, deps.accessLogicFor);
  const canTriggerDelete = (target: AccessLike) => mayRevokeRelationship(writer, target);
  if (dataGrantAccess != null) {
    const ok = await canTriggerDelete(dataGrantAccess);
    if (!ok) {
      return {
        ok: false,
        reason: CmcErrorIds.REVOKE_FORBIDDEN,
        detail: { message: 'trigger-writing access lacks permissions to delete the data-grant access', accessId: dataGrantAccess.id },
      };
    }
  }
  {
    const ok = await canTriggerDelete(counterpartyAccess);
    if (!ok) {
      return {
        ok: false,
        reason: CmcErrorIds.REVOKE_FORBIDDEN,
        detail: { message: 'trigger-writing access lacks permissions to delete the counterparty access', accessId: counterpartyAccess.id },
      };
    }
  }

  // Step 3: delete the data-grant first (revokes peer's read immediately).
  // A failure here stays a warning: this legacy pairing is never minted by
  // the current code, and the trigger names the relationship access (step
  // 5), whose survival alone fails the revoke. A retry could not complete a
  // trigger whose relationship access is already gone.
  const deletedIds: string[] = [];
  if (dataGrantAccess != null && mall.accesses.delete != null) {
    try {
      await mall.accesses.delete(userId, { id: dataGrantAccess.id });
      deletedIds.push(dataGrantAccess.id);
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc/handleRevoke: failed to delete data-grant access', {
        accessId: dataGrantAccess.id,
        error: String((err as Error)?.message || err),
      });
    }
  }

  // Step 3b (group accounts): a patient relationship ending takes the member
  // children minted through its grant with it, swept through the grant
  // BEFORE the revoke is delivered and the grant endpoint is lost, so they die
  // even against a patient core that does not cascade. Best-effort: the
  // patient core of this release cascades on receipt anyway.
  const isMembership = counterpartyAccess.clientData?.cmc?.role === C.ROLE_MEMBER;
  if (!isMembership && deps.memberSweep != null) {
    try {
      await deps.memberSweep.sweepRelationship(userId, counterpartyAccess);
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc/handleRevoke: the member sweep of the relationship failed (continuing)', {
        accessId: counterpartyAccess.id, error: String((err as Error)?.message || err),
      });
    }
  }

  // Step 4: deliver to peer via the stored peer endpoint. Best
  // effort: local revocation is authoritative even on delivery failure.
  // Requester side: the `counterparty` peer endpoint; the accepter side
  // mirrors it there once the back-channel lands, with `backChannel` as the
  // fallback for accesses minted before the mirror existed.
  const remoteApiEndpoint: string | undefined = peerEndpoints.peerApiEndpointOf(counterpartyAccess);
  let peerNotified = false;
  let peerDeliveryStatus: number | undefined;
  let deliveryFailure: { reason: string; status?: number } | undefined;
  let deliveryQueued: boolean | undefined;
  const priorDelivery = peerAlreadyNotified(deps.retryContext, counterpartyAccess.id);
  if (priorDelivery != null) {
    // A retry of a revoke whose previous attempt reached the peer and then
    // failed to delete locally. The peer has already torn down its side,
    // including the token this endpoint carries, so a second POST could only
    // be refused and would report the peer as never told.
    peerNotified = true;
    peerDeliveryStatus = priorDelivery.peerDeliveryStatus;
  } else if (typeof remoteApiEndpoint === 'string' && remoteApiEndpoint.length > 0) {
    // The notice names the relationship access torn down here (see
    // revokeNoticeContent for what the peer requires).
    const revokeContent = revokeNoticeContent(counterpartyAccess, selfIdentity, triggerEvent.content?.reason);
    const body = { streamIds: [C.NS_INBOX], type: C.ET_REVOKE, content: revokeContent };
    const delivery = await deliverRevokeWithRetry({
      apiEndpoint: remoteApiEndpoint,
      content: revokeContent,
      deps,
    });
    peerNotified = delivery.ok;
    peerDeliveryStatus = delivery.status;
    if (!delivery.ok) {
      deliveryFailure = { reason: delivery.reason, status: delivery.status };
      // The peer is down (not a 4xx, which is its considered answer, nor a
      // refused destination, which can never be called): the notice is
      // queued with its endpoint, since the access that held it is deleted
      // below, and re-sent by the retry loop over the next hours.
      // Queued only when the wiring says the loop runs (`enqueueRetries`
      // true from config), or when this is the loop's own re-dispatch
      // (`retryContext`, which passes `enqueueRetries: false` to keep a
      // failing trigger from re-queueing itself). Absent = not queued: the
      // record would carry the peer token for a loop that may never run.
      const loopWillSend = deps.enqueueRetries === true || deps.retryContext != null;
      if (loopWillSend && delivery.reason !== 'http-4xx' && delivery.reason !== 'refused' && mall.events?.create != null) {
        try {
          await retryQueue.enqueueDelivery({
            userId,
            delivery: { apiEndpoint: remoteApiEndpoint, path: 'events', body },
            originalEventId: triggerEvent.id ?? null,
            originalType: C.ET_REVOKE,
            failureReason: delivery.reason,
            failureDetail: delivery.retryAfterMs != null ? { status: delivery.status, retryAfterMs: delivery.retryAfterMs } : { status: delivery.status },
            deps: { mall: mall as unknown as Parameters<typeof retryQueue.enqueueDelivery>[0]['deps']['mall'], logger: deps.logger },
          });
          deliveryQueued = true;
        } catch (err: unknown) {
          deps.logger?.error?.('cmc/handleRevoke: the revoke notice could not be queued, the counterparty is NOT told', {
            accessId: counterpartyAccess.id, error: String((err as Error)?.message || err),
          });
        }
      }
    }
  } else {
    // No endpoint stored on the relationship access: this side has never
    // been told where the peer lives, so the revocation CANNOT be
    // delivered, now or ever, for this relationship. Distinct from a
    // transient delivery failure: retrying changes nothing, the
    // precondition (a completed back-channel handshake) is what's
    // missing. Reported so the caller can see it instead of reading
    // `status: 'completed'` and assuming the peer was told.
    deliveryFailure = { reason: CmcErrorIds.REVOKE_NO_PEER_ENDPOINT };
    deps.logger?.warn?.('cmc/handleRevoke: no peer endpoint on the relationship access — peer NOT notified', {
      accessId: counterpartyAccess.id,
    });
  }

  // Step 5: delete the counterparty-access.
  let counterpartyDeleteThrew = false;
  // When the relationship access was deleted (the record's `endedAt`).
  let counterpartyDeletedAt: number | undefined;
  if (mall.accesses.delete != null) {
    try {
      await mall.accesses.delete(userId, { id: counterpartyAccess.id });
      counterpartyDeletedAt = Date.now() / 1000;
      deletedIds.push(counterpartyAccess.id);
    } catch (err: unknown) {
      counterpartyDeleteThrew = true;
      deps.logger?.warn?.('cmc/handleRevoke: failed to delete counterparty access', {
        accessId: counterpartyAccess.id,
        error: String((err as Error)?.message || err),
      });
    }
  }
  const counterpartyDeleted = deletedIds.includes(counterpartyAccess.id);

  // Step 5b (group accounts): a membership revoked by the group is offboarded
  // once the membership access is gone (so a mint racing this revoke finds no
  // membership and deletes what it minted).
  if (isMembership && counterpartyDeleted && deps.memberSweep != null) {
    try {
      await deps.memberSweep.sweepMembership(userId, counterpartyAccess, 'revoke');
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc/handleRevoke: the member sweep failed (the periodic pass sweeps the vanished membership)', {
        accessId: counterpartyAccess.id, error: String((err as Error)?.message || err),
      });
    }
  }

  // Step 5c: on the requester side, the relationship record turns `ended`
  // (relationshipRecord.ts), once the access is gone. Best-effort.
  if (counterpartyDeleted) {
    await relationshipRecord.recordEnd({
      userId,
      access: counterpartyAccess,
      endedBy: 'self',
      endedAt: counterpartyDeletedAt,
      deps: { mall, logger: deps.logger, notifyEventChanged: deps.notifyEventChanged },
    });
  }

  // Step 6: on the requester side, mark the single-use invite this relationship
  // descends from as `revoked`. Nothing to do for an open-link invite: the
  // deleted access was this subject's join, so they can accept the link again.
  // Only once the relationship access is gone (a retry stamps it then).
  // Best-effort.
  if (counterpartyDeleted) {
    const stamp = await inviteState.stampRevokedFromRelationship({
      userId,
      relationshipCmc: counterpartyAccess.clientData?.cmc,
      deps: { mall, logger: deps.logger, notifyEventChanged: deps.notifyEventChanged },
    });
    if (!stamp.ok) {
      deps.logger?.warn?.('cmc/handleRevoke: invite not stamped revoked (non-fatal)', { reason: stamp.reason });
    }
  }

  // Step 6b: on the accepter side, record the withdrawal on the person's own
  // `consent/accept-cmc` event (acceptWithdrawal.ts). Skipped on the requester
  // side, whose record is the invite stamped above. Only once the grant is
  // actually gone: the record is never overwritten, so a stamp for a grant
  // whose delete failed would outlive the grant's real end. Best-effort.
  if (counterpartyDeleted) {
    await acceptWithdrawal.stampWithdrawalOnAccept({
      userId,
      relationshipCmc: counterpartyAccess.clientData?.cmc,
      by: 'revoke-cmc',
      accessId: counterpartyAccess.id,
      access: counterpartyAccess,
      revokeEventId: triggerEvent.id,
      deps: { mall, logger: deps.logger, notifyEventChanged: deps.notifyEventChanged },
    });
  }

  // A delete of the relationship access that threw is only a failure if the
  // access is still there: one removed meanwhile by another path (a raw
  // delete racing this trigger) is the end state we wanted. A survivor fails
  // the trigger, so it never reads `completed` while the grant still works;
  // the reason is retryable, the retry finds the surviving access by the
  // trigger's `accessId` again, and the delivery outcome rides in the detail
  // so the retry does not re-deliver what the peer already received.
  if (counterpartyDeleteThrew) {
    const surviving = await survivingAccessIds(mall, userId, [counterpartyAccess.id]);
    if (surviving.length > 0) {
      return {
        ok: false,
        reason: CmcErrorIds.REVOKE_DELETE_FAILED,
        detail: { accessIds: surviving, deletedAccessIds: deletedIds, peerNotified, peerDeliveryStatus, deliveryFailure, deliveryQueued },
      };
    }
  }

  return {
    ok: true,
    deletedAccessIds: deletedIds,
    peerNotified,
    peerDeliveryStatus,
    deliveryFailure,
    deliveryQueued,
  };
}

/**
 * The content of the `consent/revoke-cmc` notice that ends `access` (a
 * relationship access of this account) on the peer's account. `accessId` is
 * REQUIRED by the peer's revoke content schema (validators.validateRevoke):
 * without it the peer's content validation hook refuses the inbox write with
 * 400 and the revocation is never observable on the other side. The
 * correlation ids (appCode, scope, offer / accept / invite event ids) are
 * stamped when the access carries them, so the peer can match the revocation
 * to the originating invite. `reason` is the localized text map of the
 * revoke trigger; undefined, it is not sent (JSON drops it).
 */
function revokeNoticeContent (access: AccessLike, selfIdentity: Counterparty, reason?: unknown): Record<string, unknown> {
  const revokeContent: Record<string, unknown> = {
    accessId: access.id,
    from: selfIdentity,
    reason,
  };
  const cpCmc = access.clientData?.cmc;
  if (typeof cpCmc?.appCode === 'string') revokeContent.appCode = cpCmc.appCode;
  // Which relationship is being revoked: lets the peer tear down THIS one
  // rather than whichever of ours it happens to match on (peer, appCode).
  const revokedScope = relationshipKey.scopeOfAccess(access);
  if (typeof revokedScope === 'string') revokeContent.scopeStreamId = revokedScope;
  if (typeof cpCmc?.offerEventId === 'string') revokeContent.offerEventId = cpCmc.offerEventId;
  if (typeof cpCmc?.acceptEventId === 'string') revokeContent.acceptEventId = cpCmc.acceptEventId;
  // When this revoke was issued: a notice that lands hours later (the
  // retry loop) must not take a relationship re-established meanwhile.
  revokeContent.revokedAt = Date.now() / 1000;
  // The invite the relationship descends from. Carried so the peer can match
  // the arrival against the request it already holds even when it is running
  // a build older than the receiver-side enrichment.
  if (typeof cpCmc?.inviteEventId === 'string') revokeContent.inviteEventId = cpCmc.inviteEventId;
  return revokeContent;
}

/**
 * On a retry, whether the previous attempt of this revoke already delivered
 * it to the peer for this same relationship access: it failed with
 * `cmc-revoke-delete-failed`, its detail says `peerNotified: true`, and the
 * access it left in place is this one. Returns that detail, or null (live
 * dispatch, another failure, or a delivery that did not land, which the
 * retry must attempt again).
 */
function peerAlreadyNotified (retryContext: RetryContext | undefined, accessId: string): { peerDeliveryStatus?: number } | null {
  if (retryContext == null || retryContext.lastFailureReason !== CmcErrorIds.REVOKE_DELETE_FAILED) return null;
  const detail = retryContext.lastFailureDetail as { peerNotified?: unknown; peerDeliveryStatus?: unknown; accessIds?: unknown } | null;
  if (detail?.peerNotified !== true) return null;
  if (!Array.isArray(detail.accessIds) || !detail.accessIds.includes(accessId)) return null;
  return typeof detail.peerDeliveryStatus === 'number' ? { peerDeliveryStatus: detail.peerDeliveryStatus } : {};
}

/**
 * Of `ids`, the accesses that still exist. A failed read counts them all as
 * surviving: never report a revocation done on a guess.
 */
async function survivingAccessIds (mall: MallLike, userId: string, ids: string[]): Promise<string[]> {
  try {
    const list = await mall.accesses.get(userId, {});
    const present = new Set((Array.isArray(list) ? list : []).map((a) => a?.id));
    return ids.filter((id) => present.has(id));
  } catch (_e) {
    return ids;
  }
}

/**
 * POST the revoke to the peer, retrying transient failures a bounded
 * number of times in-request.
 *
 * Why in-request rather than the durable retry queue: the relationship
 * access is deleted right after this returns, whatever the delivery outcome
 * (local revocation does not wait on the peer's answer). A queued retry of
 * the original trigger would then find no relationship access and fail with
 * `cmc-revoke-counterparty-access-not-found`: it can never converge.
 * So the short bounded retry here absorbs the common transient blip, and a
 * peer still down afterwards gets the notice itself queued (the endpoint
 * with it) in `:_cmc:_internal:retries`, which no API read path reaches,
 * for the retry loop to re-send over the next hours (retryQueue.ts).
 */
async function deliverRevokeWithRetry (params: {
  apiEndpoint: string;
  content: Record<string, unknown>;
  deps: OutboundDeps;
  attempts?: number;
}): Promise<{ ok: boolean; status?: number; reason: string; retryAfterMs?: number }> {
  const { apiEndpoint, content, deps } = params;
  const maxAttempts = params.attempts ?? 3;
  let last: { ok: boolean; status?: number; reason: string; retryAfterMs?: number } = { ok: false, reason: 'cmc-revoke-delivery-failed' };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const delivery = await outbound.postToPeer({
        apiEndpoint,
        path: 'events',
        body: { streamIds: [C.NS_INBOX], type: C.ET_REVOKE, content },
        purpose: 'revocation',
        deps,
      });
      if (delivery.ok) return { ok: true, status: delivery.status, reason: 'delivered' };
      if (outbound.isPeerAccessGone(delivery)) {
        // The peer revoked first: nothing left to tell it.
        deps.logger?.info?.('cmc/handleRevoke: revoke notice settled, peer access already gone', { accessId: content.accessId, status: delivery.status });
        return { ok: true, status: delivery.status, reason: 'peer-access-gone' };
      }
      last = {
        ok: false,
        status: delivery.status,
        reason: (delivery as { reason?: string }).reason ?? 'cmc-revoke-delivery-failed',
      };
      // A 4xx is the peer's considered answer: retrying re-sends the same
      // rejected payload. Stop.
      if (!outbound.isRetryableFailure(delivery)) break;
      // A 408 / 429, or a 503 naming a Retry-After, asks to come back later:
      // not a blip to absorb within a second. Stop here; the notice is
      // queued, its Retry-After honoured.
      const retryAfterMs = outbound.retryAfterOf(delivery);
      if ((delivery as { reason?: string }).reason === 'http-retry-later' || retryAfterMs != null) {
        if (retryAfterMs != null) last.retryAfterMs = retryAfterMs;
        break;
      }
    } catch (err: unknown) {
      last = { ok: false, reason: 'cmc-revoke-delivery-threw' };
      deps.logger?.warn?.('cmc/handleRevoke: peer notify threw', {
        attempt,
        error: String((err as Error)?.message || err),
      });
    }
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
  deps.logger?.warn?.('cmc/handleRevoke: peer NOT notified after retries', {
    attempts: maxAttempts,
    reason: last.reason,
    status: last.status,
  });
  return last;
}

/**
 * Parse either a chats or collectors stream-id. Returns null if neither.
 * The scope it returns is the relationship's identity: a revoke that
 * discarded it could resolve a sibling relationship's access.
 */
const parseChatsOrCollectorsStreamId: typeof relationshipKey.parseChannelStream = relationshipKey.parseChannelStream;

function findCounterpartyAccess (
  accesses: AccessLike[],
  counterparty: Counterparty,
  appCode: string | null,
  scopeStreamId?: string | null
): AccessLike | null {
  // When the caller knows which relationship is being revoked, say so:
  // revoking one study must not tear down or notify a sibling study run by
  // the same peer under the same app.
  return relationshipKey.selectRelationshipAccess({
    accesses,
    role: C.RELATIONSHIP_ROLES,
    counterparty: {
      username: counterparty.username,
      hostSlug: slugMod.slugifyHost(counterparty.host),
    },
    scopeStreamId,
    appCode,
  });
}

function findPairedDataGrant (
  accesses: AccessLike[],
  counterpartyAccess: AccessLike,
  counterparty: Counterparty | null,
  appCode: string | null
): AccessLike | null {
  // Prefer explicit pointer.
  const peerAccessId = counterpartyAccess.clientData?.cmc?.peerAccessId;
  if (typeof peerAccessId === 'string') {
    for (const acc of accesses) {
      if (acc.id === peerAccessId) return acc;
    }
  }
  // Tuple fallback needs a counterparty identity to match against.
  if (counterparty == null) return null;
  // Fallback: a data-grant for the same counterparty, narrowed to the same
  // relationship as the access we are pairing with when that is knowable.
  return relationshipKey.selectRelationshipAccess({
    accesses,
    role: 'data-grant',
    counterparty: {
      username: counterparty.username,
      hostSlug: slugMod.slugifyHost(counterparty.host),
    },
    scopeStreamId: relationshipKey.scopeOfAccess(counterpartyAccess),
    appCode,
  });
}

/**
 * The relationship access a revoke names by `content.accessId`, or null when
 * the id resolves to no access or to one that is not a CMC relationship
 * access (a membership access counts: the group offboards a member this way).
 * The API returns an updated access's id as `<base>:<serial>`: the base names
 * the access, whatever the serial (unlike accesses.delete, a stale one is not
 * refused: it must never stand between a person and the withdrawal).
 * Shared by handleRevoke and the events.create revoke gate, so both select
 * the same target.
 */
function relationshipAccessById (accesses: AccessLike[], accessId: string): AccessLike | null {
  const base = accessBaseId(accessId);
  const byId = base == null ? null : accesses.find((a) => a.id === base) ?? null;
  if (byId != null && C.RELATIONSHIP_ROLES.includes(byId.clientData?.cmc?.role)) return byId;
  return null;
}

/**
 * Whether `writer` may delete `target`, by `AccessLogic.canDeleteAccess` (the
 * accesses.delete rule; no second definition here). Fails closed: no writer,
 * a target without type or id, or a judge that throws all read as "no".
 * Shared by handleRevoke and the events.create revoke gate.
 */
async function writerCanDeleteAccess (writer: AccessDeleteJudge | null | undefined, target: AccessLike): Promise<boolean> {
  if (writer?.canDeleteAccess == null) return false;
  if (typeof target.type !== 'string' || typeof target.id !== 'string') return false;
  try {
    return (await writer.canDeleteAccess({ type: target.type, id: target.id, createdBy: target.createdBy })) === true;
  } catch (_e) {
    return false;
  }
}

/**
 * Whether `writer` may end the relationship `target` through
 * `consent/revoke-cmc`: it may delete the access (`writerCanDeleteAccess`, the
 * accesses.delete rule), or it is an app access holding `contribute` or
 * `manage` on the relationship's scope stream and the target is a
 * `counterparty` relationship (never a membership: offboarding a member stays
 * an administrator's act). That authority publishes the invites of the scope
 * and reads everything under it; ending a relationship widens nothing and the
 * peer is told. Shared accesses (a membership included) never take the second
 * branch, and a target whose scope cannot be resolved is refused. A `*`
 * permission at `contribute` or `manage` covers every scope stream. Fails
 * closed. Shared by handleRevoke and the events.create revoke gate.
 */
async function mayRevokeRelationship (writer: AccessDeleteJudge | null | undefined, target: AccessLike): Promise<boolean> {
  if (await writerCanDeleteAccess(writer, target)) return true;
  if (writer == null || typeof writer.isApp !== 'function' || typeof writer.canUpdateEventsOnStream !== 'function') return false;
  if (target.clientData?.cmc?.role !== C.ROLE_COUNTERPARTY) return false;
  const scope = relationshipKey.scopeOfAccess(target);
  if (typeof scope !== 'string' || scope.length === 0) return false;
  try {
    if (writer.isApp() !== true) return false;
    return (await writer.canUpdateEventsOnStream(scope)) === true;
  } catch (_e) {
    return false;
  }
}

/**
 * The judge of a revoke (or a scope update, handleSystem.ts) replayed
 * without its live request: the access named
 * by the stored trigger's `createdBy` (`<accessId>` or `<accessId> <callerId>`),
 * looked up among the account's live accesses (the storage lists no deleted
 * row). Null when it is not there, when it has expired since (the token could
 * no longer write the revoke, so its replay is not carried out either), or
 * when its judge cannot be built.
 */
async function replayWriterOf (userId: string, accesses: AccessLike[], createdBy: unknown, factory?: AccessLogicFactory, now: number = Date.now() / 1000): Promise<AccessDeleteJudge | null> {
  if (typeof createdBy !== 'string' || createdBy.length === 0) return null;
  const separatorIndex = createdBy.indexOf(' ');
  const accessId = separatorIndex === -1 ? createdBy : createdBy.slice(0, separatorIndex);
  const row = accesses.find((a) => a.id === accessId);
  if (row == null) return null;
  if (typeof row.expires === 'number' && row.expires <= now) return null;
  const build: AccessLogicFactory = factory ?? defaultAccessLogicFor;
  try {
    return await build(userId, structuredClone(row));
  } catch (_e) {
    return null;
  }
}

/**
 * An AccessLogic for a stored row, its permissions loaded as for a live
 * request (the self-revoke rule reads the feature permissions). A load that
 * fails throws: the caller refuses.
 */
async function defaultAccessLogicFor (userId: string, row: AccessLike): Promise<AccessDeleteJudge> {
  const { AccessLogic } = require('business/src/accesses/AccessLogic.ts');
  const logic = new AccessLogic(userId, row);
  await logic.loadPermissions();
  return logic;
}

export {
  handleRevoke,
  revokeNoticeContent,
  deliverRevokeWithRetry,
  relationshipAccessById,
  writerCanDeleteAccess,
  mayRevokeRelationship,
  parseChatsOrCollectorsStreamId,
  findCounterpartyAccess,
  findPairedDataGrant,
  replayWriterOf,
};
