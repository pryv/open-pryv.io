/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { OutboundDeps, CmcAccessLike, MallAccessesLike, MallEventsLike, MallStreamsLike, RetryContext } from './_types.ts';
import { retryAfterOf } from './outbound.ts';
import type { Features } from './features.ts';

const require = createRequire(import.meta.url);

/**
 * CMC plugin: handleAccept / handleRefuse entry points.
 *
 * These are the orchestration loop's response to `consent/accept-cmc` and
 * `consent/refuse-cmc` triggers. They wire the primitives in
 * acceptOrchestration.ts together with the local mall + status updates
 * on the trigger event.
 *
 * Each handler returns a result object (no exceptions for orchestration
 * failure modes: the dispatch loop turns these into trigger-event status
 * updates). All side effects go through deps so the handlers are
 * unit-testable with fakes.
 */

const C = require('./constants.ts');
const ao = require('./acceptOrchestration.ts');
const slugMod = require('./slug.ts');
const anchors = require('./anchorStreams.ts');
const validators = require('./validators.ts');
const provisioning = require('./provisioning.ts');
const { createUnderReservedParent }: typeof import('./reservedParents.ts') = require('./reservedParents.ts');
const { CmcErrorIds, CAPABILITY_REFUSAL_IDS } = require('./errorIds.ts');
// Tree-aware consent guard (hierarchical-masking class), see
// business/src/accesses/consentEffectiveGuard.ts.
const { assertGrantedWithinOffer } = require('business/src/accesses/consentEffectiveGuard.ts');
const { featuresFromOffer, resolveFeatures }: typeof import('./features.ts') = require('./features.ts');
const replacedGrants: typeof import('./replacedGrants.ts') = require('./replacedGrants.ts');
const acceptWithdrawal: typeof import('./acceptWithdrawal.ts') = require('./acceptWithdrawal.ts');
const relationshipKey: typeof import('./relationshipKey.ts') = require('./relationshipKey.ts');
const counterpartyIdentity: typeof import('./counterpartyIdentity.ts') = require('./counterpartyIdentity.ts');
const counterpartyConflict: typeof import('./counterpartyConflict.ts') = require('./counterpartyConflict.ts');
const peerHostGate: typeof import('./peerHostGate.ts') = require('./peerHostGate.ts');

type OfferShape = {
  id?: string;
  type?: string;
  streamIds?: string[];
  content?: {
    features?: Record<string, unknown> | null;
    reason?: string;
    requesterMeta?: { username?: string; from?: { username?: string; host?: string }; host?: string; [k: string]: unknown };
    requesterUsername?: string;
    requesterHost?: string;
    // A membership offer: the member's account id, stamped by the member's core.
    requesterUserId?: unknown;
    [k: string]: unknown;
  };
  [k: string]: unknown;
};
type MallLike = { accesses: MallAccessesLike; events: MallEventsLike; streams?: MallStreamsLike };

/**
 * The `delegated-child` lineage marker a grant made through an account
 * delegation carries (`clientData.delegation`). Produced by the delegation
 * plugin's `lineageOf` from the writing access's own marker, injected so this
 * plugin does not import the delegation plugin.
 */
type DelegationLineage = { kind: string; relId: string; delegate: unknown; viaAccessId: string };
type LineageOf = (access: unknown) => { kind?: unknown; relId?: unknown; delegate?: unknown; viaAccessId?: unknown } | null;

/**
 * Account-delegation deps for the accept path. Both are wired by the
 * api-server; absent in unit dispatch with mocked deps.
 *   - lineageOf: the marker a grant made by an access carries, or null when
 *     the access is not delegation-derived.
 *   - relationshipExists: true while the delegation `relId` still exists on
 *     this account.
 */
type DelegationDeps = {
  lineageOf?: LineageOf;
  relationshipExists?: (userId: string, relId: string) => Promise<boolean> | boolean;
};

/**
 * Verified-email deps for the accept path, wired by the api-server:
 * `primaryEmailProved` is true when the account has a primary email address
 * whose ownership was proved. Absent, an offer that requires one is refused.
 */
type VerifiedEmailDeps = {
  primaryEmailProved?: (userId: string) => Promise<boolean> | boolean;
};

/**
 * Membership deps, wired by the api-server: where an account of this
 * platform lives (its id when on this core, `onOtherCore` when the platform
 * places it on another core, null when unknown). Absent, a membership is
 * recorded without its member's account id.
 */
type MemberAccount = { userId: string } | { onOtherCore: true } | null;
type MemberIdDeps = {
  memberAccountOf?: (username: string) => Promise<MemberAccount> | MemberAccount;
};

/**
 * The access that wrote an accept, as far as the chain check needs it: its
 * AccessLogic (`canCreateAccess` may append its inherited entries to the
 * payload).
 */
type AcceptWriter = { canCreateAccess?: (payload: unknown) => boolean | Promise<boolean> };
type AccessLogicFactory = (userId: string, row: CmcAccessLike) => AcceptWriter | Promise<AcceptWriter>;
type GrantedWithinOfferResult = { ok: true } | { ok: false; violations: unknown[] };
type GrantedWithinOffer = (params: { userId: string; granted: unknown[]; offered: unknown[] }) => Promise<GrantedWithinOfferResult>;

/**
 * Writer deps for the accept path:
 *   - triggerAccess: the live request's access (its AccessLogic). Absent on
 *     a retry replay.
 *   - accessLogicFor: builds the judge of a stored writer row on a replay;
 *     defaults to AccessLogic. Injected by unit tests.
 *   - assertGrantedWithinOffer: the tree-aware consent guard; defaults to
 *     business/src/accesses/consentEffectiveGuard.ts. Injected by unit tests
 *     (it resolves levels through the account's live stream tree).
 */
type WriterDeps = {
  triggerAccess?: AcceptWriter;
  accessLogicFor?: AccessLogicFactory;
  assertGrantedWithinOffer?: GrantedWithinOffer;
};

type AcceptHandlerResult =
  | {
    ok: true;
    capabilityId: string | null;
    dataGrantAccessId: string;
    dataGrantApiEndpoint: string;
    offerEventId: string;
    backChannelApiEndpoint: string | null; // filled later when requester returns it
    anchorStreamIds: string[];             // chats/collectors anchors created on this side
    requesterIdentity: { username: string; host: string }; // stamped onto trigger.content.from by dispatch
    features: Features;                    // resolved; stamped onto trigger.content.features by dispatch
  }
  | {
    ok: false;
    reason: string;
    detail?: unknown;
  };

/**
 * Handle a `consent/accept-cmc` trigger event.
 *
 * Steps (matching INTERNALS.md flow 3):
 *   1. Read offer via the capability connection, check where it was minted,
 *      and verify the requester identity it claims.
 *   2. Provision the anchor streams and build the data-grant payload.
 *   3. Create the local data-grant access via mall.accesses.create (or
 *      reuse the one an earlier dispatch of this accept minted).
 *   4. Deliver `consent/accept-cmc` to the requester's responses stream via
 *      the capability connection, carrying data-grant.apiEndpoint.
 *   5. On a 4xx or a refused destination, roll back the data-grant access
 *      (so we don't leak a half-formed access pair), unless the requester
 *      already paired it or a redelivery may have consumed the link itself.
 *
 * Status updates on the trigger event are the dispatch loop's job; this
 * handler returns the result for the loop to apply.
 */
async function handleAccept (params: {
  userId: string;
  triggerEvent: { id?: string; type: string; content: Record<string, unknown>; streamIds?: string[]; createdBy?: string };
  selfIdentity: { username: string; host: string };
  deps: { mall: MallLike; retryContext?: RetryContext; notifyEventChanged?: (userId: string, event: { id?: string }) => void } & OutboundDeps & DelegationDeps & VerifiedEmailDeps & MemberIdDeps & WriterDeps;
}): Promise<AcceptHandlerResult> {
  const { userId, triggerEvent, selfIdentity, deps } = params;
  const { mall } = deps;

  if (triggerEvent.type !== C.ET_ACCEPT) {
    return { ok: false, reason: 'cmc-handler-wrong-type', detail: { type: triggerEvent.type } };
  }
  // A replay from the retry queue is a server act, not one of the person: it
  // must never restore a consent the person's own record says has ended. The
  // marker lives on the trigger as stored (the queue's snapshot predates it):
  // `withdrawal` set (the grant was deleted, revoked or replaced) refuses the
  // replay before anything is read, minted or delivered. A read that fails is
  // retried, never taken as a pass. On a live dispatch the trigger was just
  // written and cannot carry the server-owned marker.
  let acceptCreated: number | null = null;
  if (deps.retryContext != null && typeof triggerEvent.id === 'string' && triggerEvent.id.length > 0 && mall.events?.getOne != null) {
    let stored: Record<string, unknown> | null;
    try {
      stored = await mall.events.getOne(userId, triggerEvent.id);
    } catch (err: unknown) {
      return { ok: false, reason: 'cmc-handler-trigger-unreadable', detail: { message: String((err as Error)?.message || err) } };
    }
    if ((stored?.content as { withdrawal?: unknown } | null | undefined)?.withdrawal != null) {
      return { ok: false, reason: CmcErrorIds.ACCEPT_WITHDRAWN };
    }
    // The person deleted the accept trigger (a personal token may) while its
    // retry was pending: the record a replay would stand on is gone, refused
    // the same way. A deleted event can read back by id with `deleted` set.
    if (stored == null || stored.deleted != null) {
      return { ok: false, reason: CmcErrorIds.ACCEPT_WITHDRAWN, detail: { reason: 'trigger-gone' } };
    }
    if (typeof stored?.created === 'number') acceptCreated = stored.created;
  }
  const capabilityUrl = (triggerEvent.content as { capabilityUrl?: string })?.capabilityUrl;
  if (typeof capabilityUrl !== 'string' || capabilityUrl.length === 0) {
    return { ok: false, reason: 'cmc-handler-missing-capability-url' };
  }
  const accessName = (triggerEvent.content as { accessName?: string })?.accessName;
  // A name of the form the plugin derives for a relationship's accesses is
  // refused when the trigger is written; a trigger stored before that rule
  // (or changed since) mints nothing under it either.
  if (C.isDerivedAccessName(accessName)) {
    return { ok: false, reason: CmcErrorIds.RESERVED_ACCESS_NAME };
  }

  // An account cannot consent to itself. The capability access lives on the
  // requester's account, so a capability token that is one of our own
  // accesses means we made this offer, whatever identity it was stamped with.
  if (await isOwnCapability(mall, userId, capabilityUrl)) {
    return { ok: false, reason: CmcErrorIds.SELF_ACCEPT_FORBIDDEN };
  }

  // The platforms this one exchanges with (`cmc.allowedPeerHosts`): the invite
  // of another one is not even read.
  const urlNotAllowed = peerHostGate.peerUrlFailure(deps, capabilityUrl, { userId, stage: 'capability-url', direction: 'outbound' });
  if (urlNotAllowed != null) return urlNotAllowed;

  // 1. Read the offer.
  let offer: OfferShape | undefined;
  try {
    offer = (await ao.readOfferViaCapability({ capabilityUrl, deps })) as OfferShape | undefined;
  } catch (err: unknown) {
    const e = err as { id?: string; message?: string };
    return {
      ok: false,
      reason: e?.id || 'cmc-handler-offer-read-failed',
      detail: { message: String(e?.message || err) },
    };
  }

  if (offer == null) {
    return { ok: false, reason: 'cmc-handler-offer-read-failed' };
  }

  // 1b. Provenance: an offer is valid only in the offer stream of its own
  // capability, where the requester's core mints it (capability.ts). An event
  // written on any other stream and read through a shared access is not an
  // offer, whatever its type and content.
  const offerCapabilityId = (offer.content as { capabilityId?: unknown } | undefined)?.capabilityId;
  if (typeof offerCapabilityId !== 'string' || offerCapabilityId.length === 0 ||
      !Array.isArray(offer.streamIds) || offer.streamIds.length !== 1 ||
      offer.streamIds[0] !== C.offerStreamIdFor(offerCapabilityId)) {
    return {
      ok: false,
      reason: CmcErrorIds.CAPABILITY_OFFER_NOT_MINTED,
      detail: { offerEventId: offer.id ?? null, streamIds: Array.isArray(offer.streamIds) ? offer.streamIds : null },
    };
  }

  // A membership offer (the requester asks to join this group account): the
  // rule on what a membership may hold is re-applied here on the offer as
  // read, whatever the requester's core enforced at write, and the access
  // minted below is the membership access.
  const offerRequest = (offer.content as { request?: unknown } | undefined)?.request;
  const isMembership = (offerRequest as { membership?: unknown } | null | undefined)?.membership === true;
  if (isMembership) {
    const violations = validators.membershipOfferViolations(offerRequest);
    if (violations.length > 0) {
      return { ok: false, reason: CmcErrorIds.MEMBERSHIP_PERMISSIONS_INVALID, detail: { errors: violations } };
    }
  }
  // Any offer: nothing the plugin manages on this account can be offered
  // (validators.offerPermissionViolations), whatever the requester's core
  // checked at write.
  const offerViolations = validators.offerPermissionViolations((offerRequest as { permissions?: unknown } | null | undefined)?.permissions);
  if (offerViolations.length > 0) {
    return { ok: false, reason: CmcErrorIds.OFFER_STREAM_NOT_OFFERABLE, detail: { errors: offerViolations } };
  }

  // An offer that requires a verified email: refused, before anything is
  // created, while this account's primary address is not proved. The offer's
  // own rule is re-applied first (an older or foreign requester core did not
  // check it). The proof is a condition of the grant, checked when it is
  // made: a replay that finds the grant an earlier dispatch minted only
  // delivers it again.
  const emailViolations = validators.verifiedEmailOfferViolations(offerRequest);
  if (emailViolations.length > 0) {
    return { ok: false, reason: CmcErrorIds.OFFER_INVALID_PERMISSIONS, detail: { errors: emailViolations } };
  }
  const requireVerifiedEmail = (offerRequest as { requireVerifiedEmail?: unknown } | null | undefined)?.requireVerifiedEmail === true;
  if (requireVerifiedEmail) {
    const earlierGrant = await findDataGrantByAcceptEventId({ mall, userId, acceptEventId: triggerEvent?.id });
    if (earlierGrant == null && !(await isPrimaryEmailProved(userId, deps))) {
      return { ok: false, reason: CmcErrorIds.VERIFIED_EMAIL_REQUIRED };
    }
  }

  // The relationship's features: the offer's, narrowed by what the accept
  // asks (a `true` there never turns on a feature the offer turned off).
  // This resolved pair is what the grant, the delivered accept and the
  // trigger record, and what decides whether a chat channel is provisioned.
  // A membership has no chat channel and no reach in this release, whatever
  // was sent.
  const features: Features = resolveFeatures(
    featuresFromOffer(offer.content),
    (triggerEvent.content as { features?: { chat?: unknown; systemMessaging?: unknown; reach?: unknown } | null })?.features
  );
  if (isMembership) {
    features.chat = false;
    features.reach = false;
  }
  // Reach acts through a delegable grant only (an invite asking `accessType:
  // 'app'`): recorded false on any other, so the record says what holds.
  if ((offerRequest as { accessType?: unknown } | null | undefined)?.accessType !== 'app') features.reach = false;

  // The counterparty (requester): the identity the offer claims, taken only
  // once it is verified to be the one the capability URL belongs to (the
  // claimed host's platform gives that user this very endpoint). Nothing is
  // provisioned, minted or delivered before.
  const claim = counterpartyClaim(offer, capabilityUrl);
  if (claim == null) {
    return { ok: false, reason: 'cmc-handler-counterparty-unknown' };
  }
  // The host the offer claims (the candidates, when it names none) is never
  // looked up unless it is allowed.
  const hostCandidates = claim.hostCandidates?.filter((h) => peerHostGate.isPeerHostAllowed(deps, h));
  if (claim.claimed.host != null || hostCandidates == null || hostCandidates.length === 0) {
    const hostNotAllowed = peerHostGate.peerHostFailure(deps, claim.claimed.host ?? claim.hostCandidates?.[0], { userId, stage: 'claimed-identity', direction: 'outbound' });
    if (hostNotAllowed != null) return hostNotAllowed;
  }
  const verdict = await counterpartyIdentity.verifyCounterparty(deps, { claimed: claim.claimed, endpoint: capabilityUrl, hostCandidates });
  if (!verdict.ok) {
    deps.logger?.warn?.('cmc/handleAccept: the offer\'s requester identity is not the one of the capability URL; refused', {
      acceptEventId: triggerEvent.id ?? null, cause: verdict.cause, reason: verdict.reason,
    });
    return counterpartyIdentity.failureOf(verdict);
  }
  const counterparty: { username: string; host: string } = verdict.identity;
  const verifiedEndpoint = verdict.endpointIdentity;
  const peerNotAllowed = peerHostGate.peerHostFailure(deps, counterparty.host, { userId, stage: 'claimed-identity', direction: 'outbound' });
  if (peerNotAllowed != null) return peerNotAllowed;
  const memberUserId = isMembership ? await confirmedMemberUserId({ offer, via: verdict.via, username: counterparty.username, deps }) : null;
  // Same account by identity (covers a capability served by another core
  // for this account): refused before any stream or access exists. Exact
  // identity: this account's slug under another spelling is refused by the
  // slug conflict check below.
  if (counterpartyIdentity.sameIdentity(counterparty, selfIdentity)) {
    return { ok: false, reason: CmcErrorIds.SELF_ACCEPT_FORBIDDEN };
  }

  // One counterparty per slug on this account: a new relationship with an
  // identity whose slug is another counterparty's (a live relationship, or
  // the per-peer streams of this scope) is refused before anything exists.
  const anchorScope = pickScopeFromOfferOrTrigger(offer, triggerEvent);
  const conflict = await counterpartyConflict.checkCounterpartyConflict({
    userId, counterparty, verifiedEndpoint, selfIdentity, scopeStreamId: anchorScope, deps: { mall, logger: deps.logger },
  });
  if (!conflict.ok) return conflict;

  // 2a. Provision our anchor streams BEFORE creating the data-grant
  // access: the access carries contribute permissions on those streams
  // (so the counterparty can POST chat / system messages to us via the
  // same data-grant apiEndpoint), and access creation requires the
  // referenced streams to exist.
  let preCreatedAnchorIds: string[] = [];
  let chatStream: string | null = null;
  let collectorStream: string | null = null;
  if (anchorScope != null && mall.streams?.create != null) {
    const peerSlug = slugMod.counterpartySlug({
      username: counterparty.username,
      host: counterparty.host,
    });
    const provisioned = await anchors.provisionAnchorStreams({
      userId,
      scopeStreamId: anchorScope,
      peerSlug,
      mall,
      chat: features.chat,
      owner: { counterparty, enforce: conflict.isNew, vouchedFor: conflict.vouchedFor, stamp: conflict.stamp },
      logger: deps.logger,
    });
    if (provisioned.conflict === true) {
      // Another counterparty's accept stamped the leaf first (concurrent
      // accepts on one scope): nothing has been minted yet.
      return {
        ok: false,
        reason: CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT,
        detail: { cause: 'anchor-stream', counterparty: { username: counterparty.username, host: counterparty.host }, scopeStreamId: anchorScope },
      };
    }
    // A new relationship whose per-peer leaf could not be made or read: whose
    // the leaf is was not established, so no grant is minted (a grant would
    // make this identity a counterparty of the account, never refused again
    // in this scope). Retried.
    if (!provisioned.ok && provisioned.peerLeafFailed === true && conflict.isNew) {
      deps.logger?.warn?.('cmc/handleAccept: a per-peer stream could not be provisioned for a new relationship; refused for now', {
        streamId: provisioned.failedStreamId,
        error: provisioned.failureMessage,
      });
      return {
        ok: false,
        reason: CmcErrorIds.COUNTERPARTY_CONFLICT_CHECK_FAILED,
        detail: { cause: 'anchor-stream-unverified', streamId: provisioned.failedStreamId ?? null },
      };
    }
    if (provisioned.ok) {
      preCreatedAnchorIds = provisioned.created;
      // No chat leaf, so no chat permission, for a relationship without chat.
      chatStream = features.chat ? C.chatStreamUnder(anchorScope, peerSlug) : null;
      collectorStream = C.collectorStreamUnder(anchorScope, peerSlug);
    } else {
      deps.logger?.warn?.('cmc/handleAccept: anchor-stream creation failed (non-fatal)', {
        streamId: provisioned.failedStreamId,
        error: provisioned.failureMessage,
      });
    }
  }

  // 2b. Build the data-grant payload: include contribute on our anchor
  // streams so the peer can deliver chats / system events back to us,
  // PLUS create-only on :_cmc:inbox so the peer can POST a follow-up
  // `consent/back-channel-cmc` event carrying their back-channel apiEndpoint
  // (handleIncomingAccept on the peer side does this right after they
  // mint the back-channel access; without inbox-create here, that
  // delivery 403s and we never learn the peer's apiEndpoint).
  let dataGrantPayload: Record<string, unknown> | undefined;
  try {
    const extraPermissions: Array<Record<string, unknown>> = [
      { streamId: C.NS_INBOX, level: 'create-only' },
    ];
    if (chatStream != null) extraPermissions.push({ streamId: chatStream, level: 'contribute' });
    if (collectorStream != null) extraPermissions.push({ streamId: collectorStream, level: 'contribute' });
    const grantedPermissions = (triggerEvent.content as { grantedPermissions?: Array<Record<string, unknown>> })?.grantedPermissions;
    dataGrantPayload = ao.buildDataGrantPayload({
      offerEvent: offer,
      // The endpoint the identity was verified on rides on the grant: a
      // back-channel must come from it (handleIncomingBackChannel).
      counterparty: { ...counterparty, verifiedEndpoint },
      accessName,
      features,
      extraPermissions: extraPermissions.length > 0 ? extraPermissions : undefined,
      grantedPermissions,
      acceptEventId: triggerEvent?.id,
      // Same scope the anchor streams were provisioned under, so the grant
      // and its channels name one relationship consistently.
      scopeStreamId: anchorScope,
      // `approvedBy` is completed once the delegation lineage is known (3c).
      membership: isMembership ? { approvedBy: null, memberUserId } : undefined,
    });
  } catch (err: unknown) {
    const e = err as { id?: string; message?: string };
    return {
      ok: false,
      reason: e?.id || 'cmc-handler-build-data-grant-failed',
      detail: { message: String(e?.message || err) },
    };
  }

  // 3. Chain check (defense in depth): the api-server's accesses.create
  // route runs `context.access.canCreateAccess(payload)` in
  // applyPrerequisitesForCreation before insertOne. mall.accesses.create
  // (storage-layer) bypasses that check. The primary protection is
  // cmcAcceptAccessGateHook (events.create middleware) which rejects
  // non-personal tokens before dispatch runs; this re-check closes the
  // mall bypass for any path that reaches here without the gate. Reuses
  // AccessLogic.canCreateAccess, no parallel implementation. A replay from
  // the retry queue runs without the writing access: the writer is then
  // rebuilt from the stored trigger's `createdBy` (still on the account) and
  // judged by the same rule, so the replay also carries the writer's
  // inherited entries (forced streams, carve-outs) into the grant. A writer
  // that cannot be resolved (deleted or expired since, server-written, no
  // `createdBy`) is refused: on a replay the check fails closed, it is never
  // skipped. Only a live dispatch without triggerAccess (unit dispatch with
  // mocked deps) skips it; the gate is the primary guard there.
  let writer: AcceptWriter | null | undefined = deps.triggerAccess;
  if (writer == null && deps.retryContext != null) {
    const replayed = await replayWriterOf(mall, userId, triggerEvent.createdBy, deps.accessLogicFor);
    if (!replayed.ok) return replayed.failure;
    writer = replayed.writer;
    if (writer == null || typeof writer.canCreateAccess !== 'function') {
      return {
        ok: false,
        reason: CmcErrorIds.INSUFFICIENT_PERMISSIONS,
        detail: { message: 'the access that wrote this accept cannot be resolved for a replay (deleted or expired since, server-written, or unknown)' },
      };
    }
  }
  if (writer?.canCreateAccess != null) {
    let canCreate = true;
    try {
      // May append the granting access's narrower entries to the payload's
      // permissions, which is what gets created below.
      canCreate = await writer.canCreateAccess(dataGrantPayload!);
    } catch (err: unknown) {
      return {
        ok: false,
        reason: CmcErrorIds.INSUFFICIENT_PERMISSIONS,
        detail: { message: 'canCreateAccess threw: ' + String((err as Error)?.message || err) },
      };
    }
    if (!canCreate) {
      return {
        ok: false,
        reason: CmcErrorIds.INSUFFICIENT_PERMISSIONS,
        detail: { message: 'trigger-writing access lacks permissions to mint the data-grant access' },
      };
    }
  }

  // 3a. Account-stream rules of accesses.create (hidden or unknown account
  // streams, the account root or an account field above `read`): the offer
  // comes from the requester, and mall.accesses.create applies none of them.
  // Runs on every dispatch, with or without triggerAccess: a retry replays
  // the trigger without it, and must reach the same refusal. Judged on
  // copies, so the payload keeps the spelling the offer used.
  const accountStreamsRefusal = await validators.accountStreamPermissionsError(dataGrantPayload!.permissions);
  if (accountStreamsRefusal != null) {
    return {
      ok: false,
      reason: CmcErrorIds.OFFER_INVALID_PERMISSIONS,
      detail: { message: accountStreamsRefusal.message, data: accountStreamsRefusal.data ?? null },
    };
  }

  // 3b. Effective-permission guard (hierarchical-masking class). The pure
  // entry-subset check in buildDataGrantPayload cannot see that dropping a
  // restrictive descendant re-inherits a broader ancestor and WIDENS the
  // grant. Runs whenever an explicit downgrade was sent (else granted ==
  // whole offer, no mask), on every dispatch, a replay from the retry queue
  // included: it needs the account's stream tree, not the writing access.
  // extraPermissions (anchor streams) are the accepter's own messaging
  // channels, outside the offer, so not compared.
  const grantedForGuard = (triggerEvent.content as { grantedPermissions?: Array<Record<string, unknown>> })?.grantedPermissions;
  if (grantedForGuard != null) {
    let eff;
    try {
      const offeredPerms = ao.permissionsFromOffer(offer);
      const guard = deps.assertGrantedWithinOffer ?? assertGrantedWithinOffer;
      eff = await guard({ userId, granted: grantedForGuard, offered: offeredPerms });
    } catch (err: unknown) {
      return {
        ok: false,
        reason: CmcErrorIds.GRANTED_PERMISSIONS_NOT_SUBSET,
        detail: { message: 'effective-permission guard failed: ' + String((err as Error)?.message || err) },
      };
    }
    if (!eff.ok) {
      return {
        ok: false,
        reason: CmcErrorIds.GRANTED_PERMISSIONS_NOT_SUBSET,
        detail: { message: 'granted permissions widen the offer under the stream hierarchy', violations: eff.violations },
      };
    }
  }

  // 3c. Account delegation. An accept written with a delegation-derived
  // token (a carer accepting for the account it manages) mints a grant that
  // must end with the delegation: it carries the `delegated-child` lineage
  // marker, so access-info names the delegate and detach revokes it. The
  // lineage comes from the access that wrote the trigger, never from the
  // content; the relationship must still exist when the accept is processed.
  const lineageResult = await resolveDelegationLineage({ userId, triggerEvent, deps });
  if (!lineageResult.ok) return lineageResult.failure;
  const lineage = lineageResult.lineage;
  if (lineage != null) {
    const live = await delegationStillLive({ userId, lineage, deps });
    if (!live.ok) return delegationEnded(live.why);
    dataGrantPayload!.clientData = {
      ...((dataGrantPayload!.clientData as Record<string, unknown> | undefined) ?? {}),
      delegation: lineage,
    };
  }
  if (isMembership) {
    // Who approved the member: the delegate administrator, or the owner
    // (null). The same identity fields the accept event's `approvedBy` holds.
    const approvedBy = approvedByFromLineage(lineage);
    // A delegate administrator may not approve their own membership: the
    // membership would be a delegate token in all but name, publishing
    // invites the owner never consented to and free of the delegation guard.
    if (approvedBy != null && isSameIdentity(approvedBy.delegate as { username: string; hostSlug?: string }, counterparty)) {
      return { ok: false, reason: CmcErrorIds.MEMBERSHIP_PERMISSIONS_INVALID, detail: { errors: ['a delegate administrator cannot approve their own membership'] } };
    }
    const cmcData = (dataGrantPayload!.clientData as { cmc: { membership: { approvedBy: unknown } } }).cmc;
    cmcData.membership.approvedBy = approvedBy;
    // The teams the member was granted must exist on this account: the member
    // writes its invites and mint triggers there. The administrator consented
    // to each one, so creating a missing one is part of the approval.
    if (mall.streams?.create != null) {
      const perms = (dataGrantPayload!.permissions as Array<{ streamId?: unknown }>) ?? [];
      for (const p of perms) {
        if (typeof p.streamId !== 'string' || !C.isUserCreatableStreamId(p.streamId)) continue;
        for (const streamId of anchors.scopeAncestors(p.streamId)) {
          try {
            // A missing `:_cmc:apps` is recreated and the create tried once more.
            await createUnderReservedParent({ mall: { streams: mall.streams }, logger: deps.logger }, userId, {
              id: streamId,
              parentId: streamId.substring(0, streamId.lastIndexOf(':')),
              name: streamId.split(':').pop() ?? streamId,
              clientData: { cmc: { kind: 'app-scope', autoProvisioned: true } },
            });
          } catch (err: unknown) {
            if (provisioning.isAlreadyExistsError(err)) continue;
            deps.logger?.warn?.('cmc/handleAccept: could not provision a membership scope stream (non-fatal)', {
              streamId, error: String((err as Error)?.message || err),
            });
            break;
          }
        }
      }
    }
  }

  // 4. Create the local data-grant access. Accesses are unique on
  // (name, type, deviceName), so a fixed client-side accessName (typical
  // for apps passing their own app name on every accept) collides with
  // the access minted by a PREVIOUS accept, and a re-dispatch of THIS
  // accept (retry after a delivery failure) collides with its own prior
  // data-grant. Neither may surface as a permanent raw-DB failure:
  //   - own prior data-grant (matched via clientData.cmc.acceptEventId)
  //     → reuse it, making re-dispatch idempotent;
  //   - unrelated access → retry once with a deterministic per-accept
  //     suffix so distinct accepts never fight over one name;
  //   - still colliding → typed permanent failure (no retry, no raw
  //     constraint message echoed to the client).
  let dataGrantAccess: CmcAccessLike | undefined | null;
  dataGrantAccess = await findDataGrantByAcceptEventId({ mall, userId, acceptEventId: triggerEvent?.id });

  // 3d. A replay of an accept the person has since replaced: a NEWER grant
  // of the same relationship (role, counterparty, scope) exists than this
  // accept's own grant (or than the accept itself, when it minted none). The
  // latest accept of the person wins: nothing is minted or delivered again.
  //   - an own grant the requester never paired (no back-channel) is ended
  //     and its accept marked `replaced` (only once the delete succeeded; a
  //     failed delete is retried, nothing marked);
  //   - an own grant the requester DID pair took this accept: it stands, the
  //     replay completes without a new delivery, and a later pairing of the
  //     newer grant ends it (replacedGrants.endReplacedGrants).
  // The relationship is the one of the own grant's stored stamps when it
  // exists (not of the offer as read now), and the own grant is judged on the
  // same read of the accesses as the newer one.
  let alreadyTaken = false;
  if (deps.retryContext != null && typeof mall.accesses.get === 'function') {
    const accesses = await mall.accesses.get(userId, {});
    const own = dataGrantAccess == null ? null : (accesses.find((a) => a?.id === dataGrantAccess!.id) ?? null);
    const after = typeof dataGrantAccess?.created === 'number' ? dataGrantAccess.created : acceptCreated;
    const ownCmc = own?.clientData?.cmc;
    const relationship = ownCmc != null && typeof ownCmc.role === 'string'
      ? { role: ownCmc.role, counterparty: ownCmc.counterparty, scopeStreamId: relationshipKey.scopeOfAccess(own) }
      : { role: isMembership ? C.ROLE_MEMBER : C.ROLE_COUNTERPARTY, counterparty, scopeStreamId: anchorScope };
    if (after != null && relationship.scopeStreamId != null) {
      // Only a newer grant of the same endpoint (the same account) counts: a
      // grant recorded under the same name on another endpoint never blocks
      // this accept.
      const endpoint = counterpartyIdentity.recordedEndpointIdentity(own) ?? verifiedEndpoint;
      const newer = replacedGrants.newerGrantOf({ accesses, ...relationship, endpoint, after, excludeId: dataGrantAccess?.id ?? null });
      if (newer != null && own != null && hasBackChannel(own)) {
        alreadyTaken = true;
        dataGrantAccess = own;
      } else if (newer != null) {
        const newerAcceptEventId = typeof newer.clientData?.cmc?.acceptEventId === 'string' ? newer.clientData.cmc.acceptEventId : null;
        const replacedBy = { acceptEventId: newerAcceptEventId, accessId: newer.id };
        if (dataGrantAccess != null) {
          // Gone from the list read above: deleted meanwhile, as wanted.
          if (own != null) {
            try {
              if (mall.accesses.delete == null) throw new Error('mall-no-delete');
              await mall.accesses.delete(userId, { id: own.id });
            } catch (err: unknown) {
              if ((err as { id?: unknown })?.id !== 'unknown-resource') {
                deps.logger?.error?.('cmc/handleAccept: the grant of a replaced accept could not be deleted; retried', {
                  acceptEventId: triggerEvent.id ?? null, dataGrantAccessId: own.id, error: String((err as Error)?.message || err),
                });
                return { ok: false, reason: 'cmc-handler-replaced-grant-delete-failed', detail: { dataGrantAccessId: own.id, replacedBy } };
              }
            }
          }
          await acceptWithdrawal.stampWithdrawalOnAccept({
            userId,
            relationshipCmc: (own ?? dataGrantAccess).clientData?.cmc,
            by: 'replaced',
            accessId: dataGrantAccess.id,
            access: own ?? dataGrantAccess,
            replacedBy,
            deps: { mall, logger: deps.logger, notifyEventChanged: deps.notifyEventChanged },
          });
        }
        deps.logger?.info?.('cmc/handleAccept: a replayed accept was replaced by a newer one of the same relationship; not delivered', {
          acceptEventId: triggerEvent.id ?? null, newerAccessId: newer.id,
        });
        return { ok: false, reason: CmcErrorIds.ACCEPT_WITHDRAWN, detail: { replacedBy } };
      }
    }
  }
  const mintedHere = dataGrantAccess == null;
  if (dataGrantAccess == null) {
    try {
      // Invariant: dataGrantPayload is assigned in the build step above; the
      // earlier catch returns before reaching this call.
      dataGrantAccess = await mall.accesses.create(userId, dataGrantPayload!);
    } catch (err: unknown) {
      if (!isDuplicateNameError(err)) {
        return {
          ok: false,
          reason: 'cmc-handler-data-grant-create-failed',
          detail: { message: String((err as Error)?.message || err) },
        };
      }
      const baseName = String(dataGrantPayload!.name ?? '');
      const suffixSource = triggerEvent?.id;
      if (typeof suffixSource !== 'string' || suffixSource.length === 0) {
        return {
          ok: false,
          reason: CmcErrorIds.HANDLER_DATA_GRANT_NAME_CONFLICT,
          detail: { name: baseName, message: 'data-grant access name is already in use' },
        };
      }
      // Deterministic across re-dispatches of the same accept event, so a
      // later retry converges on the same name instead of minting another.
      dataGrantPayload!.name = baseName + ' (' + suffixSource.slice(-8) + ')';
      try {
        dataGrantAccess = await mall.accesses.create(userId, dataGrantPayload!);
      } catch (err2: unknown) {
        if (isDuplicateNameError(err2)) {
          return {
            ok: false,
            reason: CmcErrorIds.HANDLER_DATA_GRANT_NAME_CONFLICT,
            detail: {
              name: baseName,
              message: 'data-grant access name is already in use (uniquified retry collided too)',
            },
          };
        }
        return {
          ok: false,
          reason: 'cmc-handler-data-grant-create-failed',
          detail: { message: String((err2 as Error)?.message || err2) },
        };
      }
    }
  }
  if (dataGrantAccess?.apiEndpoint == null) {
    return {
      ok: false,
      reason: 'cmc-handler-data-grant-no-apiendpoint',
    };
  }

  // Checked again now that the grant exists and before it is delivered: the
  // primary address may have changed since the first check.
  if (requireVerifiedEmail && mintedHere && !(await isPrimaryEmailProved(userId, deps))) {
    await deleteGrantQuietly(mall, userId, dataGrantAccess.id!, deps);
    return { ok: false, reason: CmcErrorIds.VERIFIED_EMAIL_REQUIRED };
  }

  if (lineage != null) {
    // A grant reused from an earlier dispatch of this same accept (minted
    // before it carried lineage) is given the marker now.
    const existing = (dataGrantAccess.clientData as { delegation?: { relId?: unknown } } | undefined)?.delegation;
    if (existing?.relId !== lineage.relId) {
      try {
        await mall.accesses.update(userId, {
          id: dataGrantAccess.id,
          // Only the marker: the object form merges one level, so the rest of
          // `clientData` is left as stored (a back-channel write since this
          // grant was read is not overwritten).
          update: { clientData: { delegation: lineage } },
        });
      } catch (err: unknown) {
        await deleteGrantQuietly(mall, userId, dataGrantAccess.id!, deps);
        return delegationEnded('the reused grant could not be given its lineage: ' + String((err as Error)?.message || err));
      }
    }
    // Checked again now that the grant exists. A detach that ran while the
    // grant was being minted either deleted the approving access already
    // (caught here) or runs its sweep after this point and finds the grant
    // by its marker. Either way no grant outlives the delegation.
    const live = await delegationStillLive({ userId, lineage, deps });
    if (!live.ok) {
      await deleteGrantQuietly(mall, userId, dataGrantAccess.id!, deps);
      return delegationEnded(live.why);
    }
  }

  // 4. Deliver the accept response back to the requester via capability.
  // Not again for a replay the requester already took (3d: its grant carries
  // the back-channel): the relationship stands, the replay completes.
  if (alreadyTaken) {
    deps.logger?.info?.('cmc/handleAccept: a replayed accept the requester already took (back-channel present): completed without a new delivery', {
      acceptEventId: triggerEvent?.id, dataGrantAccessId: dataGrantAccess.id,
    });
    return acceptedResult();
  }
  const capabilityId: string | null = ((offer?.content as { capabilityId?: string } | undefined)?.capabilityId ?? null) as string | null;
  if (typeof capabilityId !== 'string' || capabilityId.length === 0) {
    return {
      ok: false,
      reason: 'cmc-handler-offer-missing-capability-id',
      detail: { offerEventId: offer?.id },
    };
  }
  // Include the requester's appCode + their original trigger
  // streamId in the delivered accept so the requester's
  // handleIncomingAccept can mint the back-channel access scoped
  // exactly under their per-request stream, preserving any user-
  // chosen sub-path (e.g. :_cmc:apps:my-app:study-1 vs the bare app
  // root). The requester takes the scope from its own copy of the offer
  // first; these values are its fallback when that copy carries none.
  // The same app-code the data-grant was stamped with (origin stream first,
  // requesterMeta.appId only for offers without one).
  const requesterAppCode = ao.requesterAppCodeFromOffer(offer) ?? undefined;
  const originStreamId = (offer?.content as { originStreamId?: string } | undefined)?.originStreamId;
  let delivery: { ok?: boolean; response?: { status?: number; reason?: string; body?: unknown }; [k: string]: unknown } | undefined;
  try {
    delivery = await ao.deliverAcceptViaCapability({
      capabilityUrl,
      capabilityId,
      dataGrantApiEndpoint: dataGrantAccess.apiEndpoint,
      counterparty: selfIdentity,
      features,
      requesterAppCode,
      requesterOriginStreamId: originStreamId,
      offerEventId: offer?.id,
      acceptEventId: triggerEvent?.id,
      membership: isMembership,
      deps,
    });
  } catch (err: unknown) {
    // Network / unexpected: leave the data-grant in place so a retry
    // can re-deliver. The failure reason is a retryable one.
    return {
      ok: false,
      reason: 'cmc-handler-delivery-threw',
      detail: { message: String((err as Error)?.message || err), dataGrantAccessId: dataGrantAccess!.id },
    };
  }

  if (!delivery?.ok) {
    // 5. 4xx (non-retryable) → roll back the data-grant access so we don't
    // leak a half-formed access pair. 5xx / network / 408 / 429 → leave the
    // access in place; the outbound retry queue will re-attempt delivery. A
    // refused destination is as permanent as a 4xx: same roll-back.
    const refused = delivery?.response?.reason === 'refused';
    const permanent = delivery?.response?.reason === 'http-4xx' || refused;
    const rejection = delivery?.response?.reason === 'http-4xx' ? capabilityRejectionReason(delivery?.response?.body) : null;
    // A grant the requester already paired (its back-channel arrived) is never
    // rolled back, whatever the capability answers now: an earlier delivery
    // whose answer was lost went through, and the link may have been consumed,
    // invalidated (an open link closed after this subject joined), expired or
    // collected since. Judged on the grant as stored now.
    const paired = permanent && hasBackChannel(await currentGrant(mall, userId, dataGrantAccess, deps));
    // A redelivery after an attempt whose answer was lost (a connection cut
    // while the requester handled it) may meet the link this very accept
    // consumed, before the requester's back-channel reached the grant: the
    // grant is kept and the next retry looks for the pairing again. On an open
    // link the same accept having landed reads "already accepted by you" (the
    // requester holds the relationship it made): kept and awaited alike. The
    // requester's core finishes a handling that was cut, back-channel
    // included, which must then find the grant.
    const mayBeOwnConsume = !paired &&
      (rejection === CmcErrorIds.CAPABILITY_CONSUMED || rejection === CmcErrorIds.CAPABILITY_ALREADY_ACCEPTED_BY_YOU) &&
      earlierDeliveryMayHaveLanded(deps.retryContext);
    if (mayBeOwnConsume) {
      deps.logger?.info?.('cmc/handleAccept: a redelivered accept met a link it may have taken itself and its grant is not paired yet: kept, pairing awaited', {
        acceptEventId: triggerEvent?.id, dataGrantAccessId: dataGrantAccess.id, rejection,
      });
      return {
        ok: false,
        reason: CmcErrorIds.HANDLER_ACCEPT_AWAITING_PAIRING,
        detail: { status: delivery?.response?.status, dataGrantAccessId: dataGrantAccess.id },
      };
    }
    if (paired) {
      deps.logger?.info?.('cmc/handleAccept: the requester already took this accept (back-channel present): completed, grant kept', {
        acceptEventId: triggerEvent?.id, dataGrantAccessId: dataGrantAccess.id, reason: rejection ?? delivery?.response?.reason,
      });
    } else if (permanent) {
      try {
        if (mall.accesses.delete != null) {
          await mall.accesses.delete(userId, { id: dataGrantAccess.id });
        }
      } catch (_e) {
        // Best-effort rollback. If the rollback fails, the grant stays
        // without a back-channel: nothing removes it automatically.
      }
      if (refused) {
        const r = (delivery?.response ?? {}) as { kind?: string; host?: string };
        return { ok: false, reason: CmcErrorIds.HANDLER_DESTINATION_REFUSED, detail: { status: 0, reason: 'refused', kind: r.kind, host: r.host } };
      }
      return {
        ok: false,
        reason: capabilityRejectionReason(delivery?.response?.body),
        detail: { status: delivery?.response?.status, body: delivery?.response?.body },
      };
    } else {
      return {
        ok: false,
        reason: 'cmc-handler-delivery-failed',
        detail: deliveryFailedDetail(delivery?.response),
      };
    }
  }

  // Anchor streams already provisioned at step 2a (so they could be
  // referenced in the data-grant access permissions).

  return acceptedResult();

  function acceptedResult (): AcceptHandlerResult {
    return {
      ok: true,
      capabilityId: ((offer?.content as { capabilityId?: string } | undefined)?.capabilityId ?? null) as string | null,
      dataGrantAccessId: dataGrantAccess!.id!,
      dataGrantApiEndpoint: dataGrantAccess!.apiEndpoint!,
      offerEventId: offer!.id!,
      backChannelApiEndpoint: null, // filled in by a follow-up pass when the requester returns it
      anchorStreamIds: preCreatedAnchorIds,
      // Return the resolved counterparty (the REQUESTER's identity) so the
      // dispatcher can stamp `content.from = {username, host}` on the
      // accept trigger event. Without this, listAcceptedRelationships's
      // mapper falls back to `content.acceptedBy` (which carries the
      // accepter's own data-grant endpoint with its token stripped, not the
      // requester identity), and the patient app can't discover WHICH doctor
      // each relationship belongs to.
      // Non-null: checked before anything is minted (narrowing does not reach this closure).
      requesterIdentity: counterparty!,
      // The resolved features, stamped on the trigger by the dispatcher over
      // whatever the client wrote, so the app reads the relationship's value.
      features,
    };
  }
}

/**
 * The grant as stored now (the copy in hand may predate the requester's
 * back-channel), null when it is gone; the copy in hand when it cannot be
 * read.
 */
async function currentGrant (mall: MallLike, userId: string, grant: CmcAccessLike, deps: OutboundDeps): Promise<CmcAccessLike | null> {
  if (typeof grant?.id !== 'string') return grant;
  try {
    return await findAccessById(mall, userId, grant.id);
  } catch (err: unknown) {
    deps.logger?.debug?.('cmc/handleAccept: the grant could not be re-read; judged on the copy in hand', {
      dataGrantAccessId: grant.id, error: String((err as Error)?.message || err),
    });
    return grant;
  }
}

type AcceptFailure = { ok: false; reason: string; detail?: unknown };

/**
 * The detail of a retryable delivery failure (5xx, network, timeout, 408 /
 * 429): the status and outbound reason, plus the peer's Retry-After when it
 * sent one, which the retry queue honours.
 */
function deliveryFailedDetail (response: { status?: number; reason?: string; retryAfterMs?: number } | undefined): { status?: number; reason?: string; retryAfterMs?: number } {
  const detail: { status?: number; reason?: string; retryAfterMs?: number } = { status: response?.status, reason: response?.reason };
  const retryAfterMs = retryAfterOf(response);
  if (retryAfterMs != null) detail.retryAfterMs = retryAfterMs;
  return detail;
}

/**
 * A retry whose previous attempt may have delivered the accept although its
 * answer was lost: a delivery that failed retryably (5xx, timeout, network)
 * or threw, or a previous attempt that was already awaiting the pairing.
 * Never on a live dispatch.
 */
function earlierDeliveryMayHaveLanded (retryContext: RetryContext | undefined): boolean {
  const last = retryContext?.lastFailureReason;
  return last === CmcErrorIds.HANDLER_DELIVERY_FAILED ||
    last === CmcErrorIds.HANDLER_DELIVERY_THREW ||
    last === CmcErrorIds.HANDLER_ACCEPT_AWAITING_PAIRING;
}

/**
 * The failure reason of a 4xx answer to a write on the capability's responses
 * stream (an accept or a refusal). A refusal by the capability itself
 * (consumed / invalidated / already accepted by you) is the outcome the
 * accepter needs, so its typed id is the reason; any other 4xx is the generic
 * rejection. Both are permanent (not retried).
 */
function capabilityRejectionReason (body: unknown): string {
  const peerId = (body as { error?: { data?: { id?: unknown } } } | undefined)?.error?.data?.id;
  return typeof peerId === 'string' && CAPABILITY_REFUSAL_IDS.has(peerId)
    ? peerId
    : CmcErrorIds.HANDLER_DELIVERY_REJECTED;
}

/**
 * The `approvedBy` record of a membership: `{ delegate: { username,
 * hostSlug? }, relId }` for a delegate administrator, null for the owner.
 * Identity fields only, nothing else from the marker.
 */
function approvedByFromLineage (lineage: DelegationLineage | null): Record<string, unknown> | null {
  if (lineage == null) return null;
  const delegate = (lineage.delegate != null && typeof lineage.delegate === 'object')
    ? lineage.delegate as { username?: unknown; hostSlug?: unknown }
    : {};
  if (typeof delegate.username !== 'string' || delegate.username === '') return null;
  const record: { delegate: { username: string; hostSlug?: string }; relId: string } = {
    delegate: { username: delegate.username },
    relId: lineage.relId,
  };
  if (typeof delegate.hostSlug === 'string' && delegate.hostSlug.length > 0) record.delegate.hostSlug = delegate.hostSlug;
  return record;
}

/** The delegate of an `approvedBy` marker and a counterparty identity name one account. */
function isSameIdentity (delegate: { username: string; hostSlug?: string }, identity: { username: string; host: string }): boolean {
  if (delegate.username !== identity.username) return false;
  if (typeof delegate.hostSlug !== 'string' || delegate.hostSlug.length === 0) return true;
  try {
    return slugMod.slugifyHost(identity.host) === delegate.hostSlug;
  } catch (_e) {
    return true;
  }
}

function delegationEnded (why: string): AcceptFailure {
  return {
    ok: false,
    reason: CmcErrorIds.HANDLER_DELEGATION_ENDED,
    detail: { message: 'the account delegation this accept was given through has ended: ' + why },
  };
}

/** Normalise what `lineageOf` returned; null when it is not a usable marker. */
function toLineage (raw: ReturnType<LineageOf> | undefined): DelegationLineage | null | 'malformed' {
  if (raw == null) return null;
  if (typeof raw.relId !== 'string' || raw.relId.length === 0 ||
      typeof raw.viaAccessId !== 'string' || raw.viaAccessId.length === 0) {
    return 'malformed';
  }
  return {
    kind: String(raw.kind),
    relId: raw.relId,
    delegate: raw.delegate,
    viaAccessId: raw.viaAccessId,
  };
}

/**
 * The delegation lineage of the access that wrote an accept trigger, or null
 * for an accept the account owner wrote.
 *
 * Live dispatch carries the authenticated access (`deps.triggerAccess`). A
 * retry has no request context: the trigger's `createdBy` (kept in the retry
 * snapshot) names the access, which is read back from storage. In both cases
 * the source is the access, never the trigger content.
 *
 * `content.approvedBy` is server-stamped from that same access when the
 * trigger is written (acceptServerOwnedFieldsHook). When it is present the
 * lineage MUST resolve, to the same relationship: if the approving access is
 * gone or unknown, the accept fails rather than minting an unmarked grant.
 */
async function resolveDelegationLineage (params: {
  userId: string;
  triggerEvent: { content: Record<string, unknown>; createdBy?: string };
  deps: { mall: MallLike } & DelegationDeps;
}): Promise<{ ok: true; lineage: DelegationLineage | null } | { ok: false; failure: AcceptFailure }> {
  const { userId, triggerEvent, deps } = params;
  const approvedBy = triggerEvent.content?.approvedBy as { relId?: unknown } | undefined;
  const claimsDelegation = approvedBy != null;

  let raw: ReturnType<LineageOf> | undefined;
  const triggerAccess = (deps as { triggerAccess?: unknown }).triggerAccess;
  if (deps.lineageOf != null) {
    if (triggerAccess != null) {
      raw = deps.lineageOf(triggerAccess);
    } else if (typeof triggerEvent.createdBy === 'string' && triggerEvent.createdBy.length > 0) {
      const writer = await findAccessById(deps.mall, userId, accessIdOf(triggerEvent.createdBy));
      if (writer == null) {
        // The writing access no longer exists. For an owner accept that is
        // harmless (it carried no lineage); for a delegate's it means the
        // delegation was torn down.
        if (claimsDelegation) return { ok: false, failure: delegationEnded('the approving access no longer exists') };
      } else {
        raw = deps.lineageOf(writer);
      }
    }
  }

  const lineage = toLineage(raw);
  if (lineage === 'malformed') {
    return { ok: false, failure: delegationEnded('the approving access carries an unreadable delegation marker') };
  }
  if (claimsDelegation) {
    if (lineage == null) {
      return { ok: false, failure: delegationEnded('the approving access cannot be resolved') };
    }
    if (approvedBy!.relId !== lineage.relId) {
      return { ok: false, failure: delegationEnded('the recorded relationship does not match the approving access') };
    }
  }
  return { ok: true, lineage };
}

/**
 * True while the delegation a grant was given through still stands: its
 * relationship anchor exists, and the access that approved still exists with
 * the same relationship marker (detach deletes that access first).
 */
async function delegationStillLive (params: {
  userId: string;
  lineage: DelegationLineage;
  deps: { mall: MallLike } & DelegationDeps & Pick<OutboundDeps, 'logger'>;
}): Promise<{ ok: true } | { ok: false; why: string }> {
  const { userId, lineage, deps } = params;
  if (deps.relationshipExists == null) {
    // No way to verify: never mint a delegate's grant unverified.
    return { ok: false, why: 'the relationship cannot be verified on this server' };
  }
  let exists = false;
  try {
    exists = await deps.relationshipExists(userId, lineage.relId);
  } catch (err: unknown) {
    // The storage message stays in the log: the failure detail is written on the
    // trigger event, readable by every access that reads the owner's CMC scope.
    deps.logger?.warn?.('cmc/handleAccept: the relationship check failed', {
      userId, relId: lineage.relId, error: String((err as Error)?.message || err),
    });
    return { ok: false, why: 'the relationship check failed' };
  }
  if (!exists) return { ok: false, why: 'the relationship no longer exists' };
  if (deps.mall.accesses?.get != null || deps.mall.accesses?.getOne != null) {
    const via = await findAccessById(deps.mall, userId, lineage.viaAccessId);
    const viaLineage = via == null || deps.lineageOf == null ? null : toLineage(deps.lineageOf(via));
    if (viaLineage == null || viaLineage === 'malformed' || viaLineage.relId !== lineage.relId) {
      return { ok: false, why: 'the approving access no longer exists' };
    }
  }
  return { ok: true };
}

/**
 * True when the account's primary email address is proved. False when it
 * cannot be told (no check wired, or a check that failed): an offer that
 * requires a verified email never mints on an unknown.
 */
async function isPrimaryEmailProved (userId: string, deps: VerifiedEmailDeps & Pick<OutboundDeps, 'logger'>): Promise<boolean> {
  if (deps.primaryEmailProved == null) return false;
  try {
    return (await deps.primaryEmailProved(userId)) === true;
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/handleAccept: the verified-email check failed', {
      userId, error: String((err as Error)?.message || err),
    });
    return false;
  }
}

/** `createdBy` is `<accessId>` or `<accessId> <callerId>`. */
function accessIdOf (createdBy: string): string {
  const separatorIndex = createdBy.indexOf(' ');
  return separatorIndex === -1 ? createdBy : createdBy.slice(0, separatorIndex);
}

/**
 * The judge of an accept replayed without its live request: the access named
 * by the stored trigger's `createdBy` (`<accessId>` or `<accessId>
 * <callerId>`), looked up among the account's live accesses (the storage
 * lists no deleted row). `writer` is null when it is not there, when it has
 * expired since (the token could no longer write the accept, so its replay is
 * not carried out either), or when its judge cannot be built. A list that
 * cannot be read is a retryable failure, never a verdict.
 */
async function replayWriterOf (
  mall: MallLike,
  userId: string,
  createdBy: unknown,
  factory: AccessLogicFactory | undefined,
  now: number = Date.now() / 1000
): Promise<{ ok: true; writer: AcceptWriter | null } | { ok: false; failure: AcceptFailure }> {
  if (typeof createdBy !== 'string' || createdBy.length === 0) return { ok: true, writer: null };
  if (typeof mall.accesses?.get !== 'function') return { ok: true, writer: null };
  let accesses: CmcAccessLike[];
  try {
    accesses = await mall.accesses.get(userId, {});
  } catch (err: unknown) {
    return { ok: false, failure: { ok: false, reason: CmcErrorIds.HANDLER_WRITER_UNREADABLE, detail: { message: String((err as Error)?.message || err) } } };
  }
  const accessId = accessIdOf(createdBy);
  const row = (Array.isArray(accesses) ? accesses : []).find((a) => a?.id === accessId);
  if (row == null) return { ok: true, writer: null };
  const expires = (row as { expires?: unknown }).expires;
  if (typeof expires === 'number' && expires <= now) return { ok: true, writer: null };
  try {
    return { ok: true, writer: await (factory ?? defaultAccessLogicFor)(userId, structuredClone(row)) };
  } catch (_e) {
    return { ok: true, writer: null };
  }
}

/**
 * An AccessLogic for a stored row, its permissions loaded as for a live
 * request. A load that fails throws: the caller refuses.
 */
async function defaultAccessLogicFor (userId: string, row: CmcAccessLike): Promise<AcceptWriter> {
  const { AccessLogic } = require('business/src/accesses/AccessLogic.ts');
  const logic = new AccessLogic(userId, row);
  await logic.loadPermissions();
  return logic;
}

async function findAccessById (mall: MallLike, userId: string, accessId: string): Promise<CmcAccessLike | null> {
  if (mall.accesses?.getOne != null) {
    return await mall.accesses.getOne(userId, { id: accessId });
  }
  if (typeof mall.accesses?.get !== 'function') return null;
  const list = await mall.accesses.get(userId, {});
  return (Array.isArray(list) ? list : []).find((a) => a?.id === accessId) ?? null;
}

/**
 * True when the requester's back-channel has arrived on this data grant
 * (stamped by handleIncomingBackChannel): the requester took the accept, the
 * relationship formed, whatever the accepter's side last heard.
 */
function hasBackChannel (access: CmcAccessLike | null | undefined): boolean {
  const endpoint = (access?.clientData?.cmc as { backChannelApiEndpoint?: unknown } | undefined)?.backChannelApiEndpoint;
  return typeof endpoint === 'string' && endpoint.length > 0;
}

async function deleteGrantQuietly (mall: MallLike, userId: string, accessId: string, deps: OutboundDeps): Promise<void> {
  try {
    if (mall.accesses.delete != null) await mall.accesses.delete(userId, { id: accessId });
  } catch (err: unknown) {
    deps.logger?.error?.('cmc/handleAccept: a grant whose condition no longer held could not be deleted', {
      accessId,
      error: String((err as Error)?.message || err),
    });
  }
}

/**
 * True when an accesses.create rejection is the (name, type, deviceName)
 * uniqueness violation. Both storage engines decorate the error with
 * `isDuplicate`; the id / message checks mirror handleIncomingAccept's
 * back-channel duplicate detection for robustness across layers.
 */
function isDuplicateNameError (err: unknown): boolean {
  const e = err as { isDuplicate?: boolean; id?: string; message?: string };
  if (e?.isDuplicate === true) return true;
  if (e?.id === 'item-already-exists' || e?.id === 'duplicate-key') return true;
  return /duplicate key|already exists|item-already-exists/i.test(String(e?.message || err));
}

/**
 * Find the data-grant access a PREVIOUS dispatch of the same accept event
 * already minted (`clientData.cmc.acceptEventId` is stamped at build time).
 * Reusing it makes accept re-dispatch idempotent: a retry after a delivery
 * failure must not fail on its own prior access's name, nor mint a second
 * data-grant. Returns null when no acceptEventId or no match.
 */
async function findDataGrantByAcceptEventId (params: {
  mall: MallLike;
  userId: string;
  acceptEventId?: string;
}): Promise<CmcAccessLike | null> {
  const { mall, userId, acceptEventId } = params;
  if (typeof acceptEventId !== 'string' || acceptEventId.length === 0) return null;
  if (typeof mall.accesses?.get !== 'function') return null;
  const list = await mall.accesses.get(userId, {});
  for (const a of (Array.isArray(list) ? list : [])) {
    const cmcMeta = a?.clientData?.cmc;
    if (C.RELATIONSHIP_ROLES.includes(cmcMeta?.role) && cmcMeta?.acceptEventId === acceptEventId) {
      return a;
    }
  }
  return null;
}

/**
 * Pick the FIRST :_cmc:apps:* scope stream-id from the trigger's
 * streamIds (skipping :_cmc:inbox + other non-scope ids). Returns null
 * if none can be found.
 */
function pickScopeFromTrigger (trigger: { streamIds?: string[] }): string | null {
  const ids = Array.isArray(trigger.streamIds) ? trigger.streamIds : [];
  for (const sid of ids) {
    if (typeof sid === 'string' && sid.startsWith(C.NS_APPS + ':')) {
      // Strip any chats/collectors/<slug> suffix: we want the app-scope
      // PARENT, not the per-counterparty leaf.
      const m = sid.match(/^(:_cmc:apps:[^:]+(?::[^:]+)*?)(?::(?:chats|collectors)(?::[^:]+)?)?$/);
      if (m != null) return m[1];
      return sid;
    }
  }
  return null;
}

/**
 * Pick the anchor scope, preferring the requester's per-request streamId
 * stamped on the offer (`offer.content.originStreamId` set by capability
 * mint). Falls back to the local trigger streamId via pickScopeFromTrigger.
 *
 * Why: the accepter typically writes their `consent/accept-cmc` on the bare
 * `:_cmc:apps:<app>` parent (they don't know the requester's per-request
 * sub-path). The anchor streams must mirror the REQUESTER's per-request
 * scope (e.g. `:_cmc:apps:my-app:study-1`) so chat / system deliveries
 * land in matching streams on both sides: the dispatcher resolves the
 * counterparty access by walking the trigger streamId, and that
 * resolution requires the local provisioned streams to share the
 * remote's path structure.
 */
function pickScopeFromOfferOrTrigger (offer: OfferShape | undefined, trigger: { streamIds?: string[] }): string | null {
  const fromOffer = offer?.content?.originStreamId;
  if (typeof fromOffer === 'string' && fromOffer.startsWith(C.NS_APPS + ':')) {
    return fromOffer;
  }
  return pickScopeFromTrigger(trigger);
}

/**
 * Handle a `consent/refuse-cmc` trigger event. No data-grant created; just
 * deliver the refusal to the requester via the capability connection.
 */
async function handleRefuse (params: {
  userId: string;
  triggerEvent: { id?: string; type: string; content: Record<string, unknown> };
  selfIdentity: { username: string; host: string };
  deps: OutboundDeps;
}): Promise<{ ok: boolean; reason?: string; detail?: unknown }> {
  const { userId, triggerEvent, selfIdentity, deps } = params;

  if (triggerEvent.type !== C.ET_REFUSE) {
    return { ok: false, reason: 'cmc-handler-wrong-type', detail: { type: triggerEvent.type } };
  }
  const capabilityUrl = (triggerEvent.content as { capabilityUrl?: string })?.capabilityUrl;
  if (typeof capabilityUrl !== 'string' || capabilityUrl.length === 0) {
    return { ok: false, reason: 'cmc-handler-missing-capability-url' };
  }

  // A refusal is a delivery: none to a platform this one does not exchange with.
  const urlNotAllowed = peerHostGate.peerUrlFailure(deps, capabilityUrl, { userId, stage: 'capability-url', direction: 'outbound' });
  if (urlNotAllowed != null) return urlNotAllowed;

  // Read the offer first to recover capabilityId (we need it to build
  // the responses streamId: the capability access has create-only on
  // :_cmc:_internal:responses:<capId>, not the parent).
  let capabilityId: string;
  try {
    const offer = await ao.readOfferViaCapability({ capabilityUrl, deps }) as OfferShape | undefined;
    const cid = (offer?.content as { capabilityId?: string } | undefined)?.capabilityId;
    if (typeof cid !== 'string' || cid.length === 0) {
      return {
        ok: false,
        reason: 'cmc-handler-offer-missing-capability-id',
        detail: { offerEventId: offer?.id },
      };
    }
    capabilityId = cid;
  } catch (err: unknown) {
    const e = err as { id?: string; message?: string };
    return {
      ok: false,
      reason: e?.id || 'cmc-handler-offer-read-failed',
      detail: { message: String(e?.message || err) },
    };
  }

  type DeliveryResult = { ok?: boolean; response?: { status?: number; reason?: string; body?: unknown }; [k: string]: unknown };
  let delivery: DeliveryResult | undefined;
  try {
    delivery = await ao.deliverRefuseViaCapability({
      capabilityUrl,
      capabilityId,
      counterparty: selfIdentity,
      reason: (triggerEvent.content as { reason?: string })?.reason,
      deps,
    });
  } catch (err: unknown) {
    return { ok: false, reason: 'cmc-handler-delivery-threw', detail: { message: String((err as Error)?.message || err) } };
  }

  if (!delivery?.ok) {
    if (delivery?.response?.reason === 'refused') {
      const r = (delivery?.response ?? {}) as { kind?: string; host?: string };
      return {
        ok: false,
        reason: CmcErrorIds.HANDLER_DESTINATION_REFUSED,
        detail: { status: delivery?.response?.status, reason: 'refused', kind: r.kind, host: r.host },
      };
    }
    // A 4xx is the requester's answer, as for an accept: the capability's own
    // refusal id (consumed / invalidated) or the generic rejection, both
    // permanent. Re-sending the refusal cannot change it.
    if (delivery?.response?.reason === 'http-4xx') {
      return {
        ok: false,
        reason: capabilityRejectionReason(delivery?.response?.body),
        detail: { status: delivery?.response?.status, body: delivery?.response?.body },
      };
    }
    return {
      ok: false,
      reason: 'cmc-handler-delivery-failed',
      detail: deliveryFailedDetail(delivery?.response),
    };
  }

  return { ok: true };
}

/**
 * The requester identity an offer claims, to be verified against the
 * capability URL (handleAccept). Username: `requesterUsername` (stamped by
 * the requester's core), else `requesterMeta.username`, else
 * `requesterMeta.from.username`. Host: `requesterHost`; an offer without one
 * (an older core) gives the candidates the capability URL suggests, its host
 * then that host without its first label (`<user>.<domain>` names `<domain>`).
 * Null without a username.
 */
function counterpartyClaim (offer: OfferShape, capabilityUrl: string): { claimed: { username: string; host?: string }; hostCandidates?: string[] } | null {
  const meta = offer?.content?.requesterMeta;
  let username: string | null = null;
  const stampedUsername = offer?.content?.requesterUsername;
  if (typeof stampedUsername === 'string' && stampedUsername.length > 0) username = stampedUsername;
  else if (typeof meta?.username === 'string' && meta.username.length > 0) username = meta.username;
  else if (typeof meta?.from?.username === 'string' && meta.from.username.length > 0) username = meta.from.username;
  if (username == null) return null;
  const stampedHost = offer?.content?.requesterHost;
  if (typeof stampedHost === 'string' && stampedHost.length > 0) return { claimed: { username, host: stampedHost } };
  let urlHost: string;
  try {
    urlHost = new URL(capabilityUrl).host;
  } catch (_e) {
    return null;
  }
  const dot = urlHost.indexOf('.');
  const parent = dot === -1 ? null : urlHost.slice(dot + 1);
  return { claimed: { username }, hostCandidates: parent != null && parent.includes('.') ? [urlHost, parent] : [urlHost] };
}

/**
 * The member's account id a membership offer carries (`requesterUserId`,
 * stamped by the member's core): 1 to 100 characters of the account id
 * charset (letters, digits, `.`, `_`, `-`), else null (an offer of an
 * earlier release, or a malformed value).
 */
const MEMBER_USER_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
function memberUserIdOf (offer: OfferShape): string | null {
  const v = offer?.content?.requesterUserId;
  return typeof v === 'string' && MEMBER_USER_ID_RE.test(v) ? v : null;
}

/**
 * The member's account id to record on a membership: the one the offer
 * states, only when the member was verified as an account of this platform
 * (`via: 'local'`: the offer was read from the member's own endpoint, in an
 * offer stream its core minted), and
 *   - the account is on this core and its id is that one, or
 *   - the platform places the account on another of its cores (only that
 *     core knows the id; it stamped the offer it serves for that account).
 * An account id cannot be checked through another platform's service
 * information, so it is trusted less than the name, never more: in every
 * other case (a remote or pinned platform, a mismatch, an account the
 * platform does not know, a lookup that fails) the membership is recorded
 * without one.
 */
async function confirmedMemberUserId (params: {
  offer: OfferShape;
  via: string;
  username: string;
  deps: MemberIdDeps & { logger?: OutboundDeps['logger'] };
}): Promise<string | null> {
  const stated = memberUserIdOf(params.offer);
  if (stated == null || params.via !== 'local' || typeof params.deps.memberAccountOf !== 'function') return null;
  try {
    const account = await params.deps.memberAccountOf(params.username);
    if (account == null) return null;
    if ('onOtherCore' in account) return account.onOtherCore === true ? stated : null;
    return account.userId === stated ? stated : null;
  } catch (err: unknown) {
    params.deps.logger?.warn?.('cmc/handleAccept: the member\'s account id could not be confirmed; recorded without it', {
      error: String((err as Error)?.message || err),
    });
    return null;
  }
}

/** Whether the capability URL's token is one of this account's own accesses. */
async function isOwnCapability (mall: MallLike, userId: string, capabilityUrl: string): Promise<boolean> {
  let token: string;
  try {
    token = new URL(capabilityUrl).username;
  } catch (_e) {
    return false;
  }
  if (token.length === 0 || typeof mall.accesses?.get !== 'function') return false;
  try {
    const accesses = await mall.accesses.get(userId, {});
    return Array.isArray(accesses) && accesses.some((a) => (a as { token?: string })?.token === token);
  } catch (_e) {
    return false;
  }
}

export {
  handleAccept,
  handleRefuse,
  findDataGrantByAcceptEventId,
  hasBackChannel,
  counterpartyClaim,
  pickScopeFromTrigger,
  pickScopeFromOfferOrTrigger,
};
