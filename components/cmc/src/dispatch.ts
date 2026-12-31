/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { CmcLogger, OutboundDeps, RetryContext, MallLike, VerifyCounterparty } from './_types.ts';
import type { CredentialStash } from './credentialScrub.ts';
import type { MemberAccessOptions, MintBudgetHandle, MintTarget } from './handleMemberAccess.ts';
import { settleMemberMint } from './memberMintRegistry.ts';
import type { MemberMintGateState, MemberMintRegistry, MintReservation } from './memberMintRegistry.ts';
import type { MemberSweep } from './memberSweep.ts';
import type { ConfirmGrant } from './counterpartyIdentity.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';

const require = createRequire(import.meta.url);

/**
 * CMC plugin: orchestration dispatch loop.
 *
 * Fires AFTER a CMC trigger event is persisted: picks the matching
 * handler by event type, runs it, and updates the trigger event's
 * content.status field as orchestration progresses.
 *
 * The events.create response carries the trigger as written, before any
 * status stamp (a request trigger alone is stamped `pending`, by the
 * capability mint hook, and is not dispatched). This dispatch then stamps
 * 'delivered', then 'completed' or 'failed' depending on the handler
 * outcome. The app subscribes to the trigger's home stream to see the
 * status updates land.
 *
 * The middleware wrapper (createDispatchMiddleware) kicks off the dispatch
 * without awaiting, so the events.create response returns to the client
 * immediately, except for the SYNC_DISPATCH_TYPES and an accept delivered
 * through an invite link (answered once handled, within a budget). The
 * dispatch never propagates errors back to the events.create chain (a
 * failed handler surfaces as content.status='failed' on the trigger).
 */

const C = require('./constants.ts');
const handleAcceptMod = require('./handleAccept.ts');
const handleSystemMod = require('./handleSystem.ts');
const handleChatMod = require('./handleChat.ts');
const handleRevokeMod = require('./handleRevoke.ts');
const handleIncomingAcceptMod = require('./handleIncomingAccept.ts');
const handleIncomingRevokeMod = require('./handleIncomingRevoke.ts');
const handleIncomingRefuseMod = require('./handleIncomingRefuse.ts');
const handleIncomingBackChannelMod = require('./handleIncomingBackChannel.ts');
const handleInvalidateLinkMod = require('./handleInvalidateLink.ts');
const handleMemberAccessMod: typeof import('./handleMemberAccess.ts') = require('./handleMemberAccess.ts');
const handleMemberRevokeMod: typeof import('./handleMemberRevoke.ts') = require('./handleMemberRevoke.ts');
const retryQueueMod = require('./retryQueue.ts');
const outbound = require('./outbound.ts');
const credentialScrub = require('./credentialScrub.ts');
const { isAccountGoneError } = require('./accountWriteGuard.ts');
const { CmcErrorIds } = require('./errorIds.ts');
const reachOffMod = (): typeof import('./reachOff.ts') => require('./reachOff.ts');

/**
 * Log a write of this loop that failed. A write refused because the account
 * is erased (see accountWriteGuard.ts) is expected, not a fault: info, and
 * without the error text.
 */
function logWriteFailure (deps: DispatchDeps, message: string, err: unknown, fields: Record<string, unknown>): void {
  if (isAccountGoneError(err)) {
    deps.logger?.info?.(message + ': the account is erased', fields);
    return;
  }
  deps.logger?.warn?.(message, { ...fields, error: String((err as Error)?.message ?? err) });
}

/**
 * Options for every write this loop makes to a trigger event.
 *
 * `skipVersioning` because these are the plugin's own status stamps on the
 * app's trigger, not user edits, and every one of them scrubs credentials
 * from the row (see stampTriggerStatus). Under
 * `versioning.forceKeepHistory`, a version row would snapshot the pre-update
 * content, preserving exactly what is being scrubbed and putting it back
 * within reach of `events.getOne?includeHistory=true`. The cost is that a
 * trigger's intermediate statuses leave no history rows, which is bookkeeping
 * noise rather than user data.
 *
 * Each stamp is merged onto the trigger as stored at write time (see
 * stampTriggerStatus), never built from the in-memory copy: an update a
 * client made to the trigger since dispatch read it is kept.
 */
const STATUS_STAMP_OPTS = { skipVersioning: true };

/**
 * Write a status stamp onto the trigger row as stored at write time: the
 * stamp's fields are set on the STORED content, which is then scrubbed. The
 * stored content never held a credential (the create hook stashes it before
 * the row is written), and the scrub runs anyway, so no token can come back
 * in. `failure` is server-owned and describes a failed attempt: any stamp
 * other than 'failed' drops it, as the in-memory copy (a retry re-dispatches
 * the snapshot taken before the failure) never carried it.
 */
async function stampTriggerStatus (deps: DispatchDeps, userId: string, eventId: string, stamp: Record<string, unknown>): Promise<void> {
  await deps.mall.events.updateWithMerge(userId, eventId, (stored) => {
    const content: Record<string, unknown> = { ...((stored.content as Record<string, unknown> | null | undefined) ?? {}), ...stamp };
    if (content.status !== 'failed') delete content.failure;
    return {
      ...stored,
      content: credentialScrub.scrubCredentials(content) ?? content,
      modified: Date.now() / 1000,
      modifiedBy: C.SYSTEM_ACCESS_ID,
    };
  }, null, STATUS_STAMP_OPTS);
}

type SelfIdentity = { username: string; host: string };

type CmcEvent = {
  id?: string;
  type: string;
  content?: Record<string, unknown> | null;
  streamIds?: string[];
  createdBy?: string;
  [k: string]: unknown;
};

type DispatchDeps = {
  mall: MallLike;
  fetch: OutboundDeps['fetch'];
  timeoutMs?: number;
  logger?: CmcLogger;
  selfIdentityFor: (userId: string) => Promise<SelfIdentity> | SelfIdentity;
  // The counterparty identity check (counterpartyIdentity.ts), for the
  // accept, the incoming accept and the back-channel. Absent, every
  // counterparty identity is refused.
  verifyCounterparty?: VerifyCounterparty;
  // The requester-side check that a granted access is the one minted for
  // this account (counterpartyIdentity.createGrantConfirmer). Absent, every
  // incoming accept is refused.
  confirmGrant?: ConfirmGrant;
  // Which platforms this one exchanges with (`cmc.allowedPeerHosts`,
  // peerHostGate.ts). Required: a wiring without it would refuse every
  // counterparty.
  peerPolicy: PeerHostPolicy;
  // Where an account of this platform lives (handleAccept judges a member's
  // stated account id with it). Absent, none is recorded.
  memberAccountOf?: (username: string) => Promise<{ userId: string } | { onOtherCore: true } | null>;
  // When true (default), retryable handler failures are auto-enqueued
  // in :_cmc:_internal:retries for later re-dispatch by the retry loop.
  // Disable for tests that don't want the side-effect.
  enqueueRetries?: boolean;
  // Optional callback fired after each status stamp we write on the
  // trigger event (status transitions). Lets the api-server emit
  // pubsub.USERNAME_BASED_EVENTS_CHANGED so the app's socket.io
  // subscription sees the status flip. No-op if undefined.
  notifyEventChanged?: (userId: string, event: { id?: string }) => void;
  // The AccessLogic instance of the access that wrote the trigger event
  // (carried over from context.access in the per-request deps closure).
  // handleAccept uses this to call canCreateAccess(payload) before
  // mall.accesses.create, mirroring the chain check the api-server's
  // accesses.create route enforces in applyPrerequisitesForCreation.
  // Defense-in-depth: cmcAcceptAccessGateHook already rejects non-personal
  // tokens at the events.create boundary (the plugin's own capability and
  // counterparty accesses aside); the chain check here closes the mall
  // bypass for any path that reaches handleAccept without the gate (test
  // fixtures, hypothetical future feature). Undefined on a retry-loop
  // re-dispatch: handleAccept, handleRevoke and the scope update then rebuild
  // the writer from the stored trigger's `createdBy` and judge it as it is
  // now, failing closed when it is gone, expired or cannot be resolved (see
  // replayWriterOf). Undefined too in unit-test contexts that mock dispatch
  // directly without a retry context: the chain check is skipped there (the
  // gate is the primary guard).
  triggerAccess?: {
    canCreateAccess?: (payload: unknown) => boolean | Promise<boolean>;
    canDeleteAccess?: (access: { type: string; id?: string; createdBy?: string }) => boolean | Promise<boolean>;
  };
  // Account delegation (see handleAccept.ts): the delegation plugin's
  // lineage reader, and a check that a relationship still exists on the
  // account. Wired by the api-server for live and retry dispatch alike.
  lineageOf?: (access: unknown) => { kind?: unknown; relId?: unknown; delegate?: unknown; viaAccessId?: unknown } | null;
  relationshipExists?: (userId: string, relId: string) => Promise<boolean> | boolean;
  // Whether the account's primary email address is proved (see
  // handleAccept.ts): an offer may require it. Wired like the two above.
  primaryEmailProved?: (userId: string) => Promise<boolean> | boolean;
  // Set by the retry loop on a re-dispatch: what the previous attempt
  // reported. Handlers read it to skip a step that already took effect
  // (handleRevoke: a delivery the peer already received). Absent live.
  retryContext?: RetryContext;
  // Group accounts: the per-core settings of the member access mint and the
  // registry whose in-flight lock the middleware releases once a mint
  // settled, and whose mint token it gives back unless a child was minted
  // (the gate hook took both at write time).
  memberAccess?: MemberAccessOptions;
  mintRegistry?: MemberMintRegistry;
  // Set by the middleware for a member access trigger: what the gate
  // resolved, and the mint budget of an ask admitted without a mint token.
  memberMintTarget?: MintTarget;
  memberMintBudget?: MintBudgetHandle;
  // The sweep entry points (memberSweep.ts), for the revoke handlers: a
  // membership that ends is swept, a patient relationship that ends has its
  // member children swept through the grant first.
  memberSweep?: MemberSweep;
  // How long the middleware's answer to an accept delivered through an
  // invite link waits for its handling (INCOMING_ACCEPT_SYNC_BUDGET_MS when
  // absent).
  incomingAcceptSyncBudgetMs?: number;
  // The single-use link claim the responses-stream write hook takes
  // (capabilityResponseHook.ts): an accept the retry loop runs again takes it
  // too (handleIncomingAccept). Wired for live and retry dispatch alike.
  claimAccept?: (userId: string, capabilityId: string, accepter: string) => Promise<boolean>;
};

type DispatchResult = {
  handled: boolean;
  eventType: string | null;
  status: 'pending' | 'delivered' | 'completed' | 'failed' | 'skipped';
  reason?: string;
  detail?: unknown;
  // A handler's payload for the synchronous caller only (the member access
  // mint's endpoint, token included): copied to the events.create response
  // by the middleware, read by no stamp, log line or retry snapshot.
  response?: Record<string, unknown>;
  // The member access mint: a new child, or the recorded one handed back.
  mintOutcome?: 'minted' | 'reused';
};

type HandlerResult = {
  ok?: boolean;
  reason?: string;
  detail?: unknown;
  response?: Record<string, unknown>;
  mintOutcome?: 'minted' | 'reused';
  // The member access mint's record on the trigger (never the token).
  memberAccess?: { accessId: string; name: string; expires: number; attribution: string };
  member?: { username: string; host: string };
  relationshipAccessId?: string;
  outcome?: Array<{ childAccessId: string; result: string; reason?: string }>;
  residuals?: Array<{ counterparty: { username: string; host: string }; childAccessId: string; expires: number; reason: string }>;
  dataGrantApiEndpoint?: string;
  dataGrantAccessId?: string;
  offerEventId?: string;
  capabilityId?: string;
  remoteEventId?: string;
  requesterIdentity?: { username: string; host: string };
  features?: { chat: boolean; systemMessaging: boolean; reach: boolean };
  backChannelAccessId?: string;
  anchorStreamIds?: string[];
  // Peer-delivery outcome, reported alongside a successful local action
  // (see markCompleted): `ok` covers the local work, these cover whether
  // the counterparty was actually reached.
  peerNotified?: boolean;
  deliveryFailure?: { reason: string; status?: number };
  deliveryQueued?: boolean;
};

// Middleware-fire-time context shape. The api-server passes its
// MethodContext here; we only read user.id + leave per-request deps
// up to buildPerRequestDeps callers.
type MiddlewareContext = { user?: { id?: string; [k: string]: unknown }; [k: string]: unknown };
type MiddlewareResult = { event?: CmcEvent; [k: string]: unknown };

/**
 * Dispatch a single CMC trigger event through its handler.
 *
 * Returns immediately if the event isn't a recognised cmc/* type (e.g.
 * an app-defined type written into :_cmc:apps:*).
 *
 * Errors from the handler are caught and surfaced as a 'failed' status,
 * never thrown back to the caller.
 */
async function dispatch (params: {
  userId: string;
  event: CmcEvent;
  deps: DispatchDeps;
}): Promise<DispatchResult> {
  const { userId, event, deps } = params;
  if (typeof event?.type !== 'string') {
    return { handled: false, eventType: null, status: 'skipped', reason: 'no-event-type' };
  }
  if (!C.isCmcEventType(event.type)) {
    return { handled: false, eventType: event.type, status: 'skipped', reason: 'not-cmc-event' };
  }

  // A request trigger is not dispatched: its status reports the invite's
  // outcome (inviteState.ts). Return before the 'delivered' stamp below, which
  // would overwrite that outcome.
  if (event.type === C.ET_REQUEST) {
    return { handled: false, eventType: event.type, status: 'skipped', reason: 'request-handled-elsewhere' };
  }
  // A record the server keeps (the relationship record) is no trigger: never
  // stamped, never handled.
  if (C.EVENT_TYPES_RECORD.includes(event.type)) {
    return { handled: false, eventType: event.type, status: 'skipped', reason: 'server-record' };
  }

  // An accept received through an invite link is recorded in the retry queue
  // BEFORE it is handled (a pending record, first due after
  // INCOMING_ACCEPT_RESUME_AFTER_MS): a handling cut between two of its
  // writes (a worker stopped or crashed) is then finished by the retry loop
  // after a restart, each step once (handleIncomingAccept judges a re-run).
  // Settled once the handling reached a verdict, re-armed with the real
  // reason when it failed retryably (markFailed). A record that cannot be
  // written (no seal, storage) leaves the accept handled unguarded, as before.
  // Live only: a re-dispatch is the record's own run.
  let guard: GuardRecord | null = null;
  if (isIncomingAccept(event) && deps.retryContext == null && deps.enqueueRetries !== false && deps.mall.events.create != null) {
    try {
      guard = await retryQueueMod.enqueueRetry({
        userId,
        trigger: event,
        failureReason: CmcErrorIds.INCOMING_ACCEPT_UNFINISHED,
        notBeforeMs: INCOMING_ACCEPT_RESUME_AFTER_MS,
        deps: { mall: deps.mall, dispatch, dispatchDeps: deps, logger: deps.logger },
      });
    } catch (err: unknown) {
      logWriteFailure(deps, 'cmc/dispatch: the record that resumes a cut accept could not be written (handled without it)', err, { eventId: event.id });
    }
  }

  // Stamp 'delivered' before running the handler (the handler may overwrite
  // to 'completed' or 'failed'; 'delivered' is the explicit "we've taken the
  // event off the queue" indicator).
  if (event.id != null && deps.mall.events.updateWithMerge != null) {
    try {
      const deliveredContent = { ...(event.content || {}), status: 'delivered' };
      // Scrubbed HERE too, not only at the terminal stamp (every stamp
      // scrubs, see stampTriggerStatus). This write is immediately followed
      // by `notifyEventChanged`, which tells the user's socket.io subscribers
      // to fetch the row right now, so a token left in it would publish a
      // credential AND invite a read of it. On an incoming back-channel that
      // token is the PEER's, which this account's apps never legitimately
      // held.
      await stampTriggerStatus(deps, userId, event.id, { status: 'delivered' });
      // The IN-MEMORY event deliberately keeps the usable content: the handler
      // about to run reads its `capabilityUrl` / `apiEndpoint` from here, and
      // `enqueueRetry` snapshots it into the internal retries stream so a
      // retry can re-dispatch. The stamps themselves merge onto the stored
      // row, never this copy. On the live path this object is the middleware's
      // re-hydrated COPY (see createDispatchMiddleware): the row in storage
      // never held the token in the first place. Carrying the status forward
      // also keeps a handler that rewrites `content` (the incoming-revoke
      // enrichment) from dropping it.
      event.content = deliveredContent;
      try { deps.notifyEventChanged?.(userId, event); } catch (_e) { /* notify is best-effort */ }
    } catch (err: unknown) {
      logWriteFailure(deps, 'cmc/dispatch: failed to mark trigger as delivered', err, { eventId: event.id });
    }
  }

  let selfIdentity: SelfIdentity;
  try {
    const resolved = await deps.selfIdentityFor(userId);
    selfIdentity = resolved;
  } catch (err: unknown) {
    return await markFailed(deps, userId, event, CmcErrorIds.DISPATCH_SELF_IDENTITY_FAILED, {
      message: String((err as Error)?.message ?? err),
    }, guard);
  }

  // Loop avoidance: events created by a relationship access on this user's
  // mall are peer-delivered (bob's plugin POSTed via the counterparty
  // access bob holds on alice's account). Re-dispatching them would re-POST
  // to bob, which arrives back at alice: the classic chat/system
  // ping-pong. Skip outbound handler types when `event.createdBy` resolves
  // to a relationship-role access on this mall (see isPeerDeliveredEvent).
  //
  // Lifecycle handlers (accept / refuse / back-channel) are exempt: accept
  // and refuse are routed by direction via `isOnInbox`, the back-channel
  // handler only honours an inbox delivery, and the incoming variants do
  // real protocol work (mint back-channel, update data-grant). A request is
  // not dispatched at all (above). Only chat / system / revoke handlers POST
  // unconditionally back out, so only they need the guard.
  //
  // Revoke is the one type whose incoming variant also does real protocol
  // work (it enforces the revocation locally), so it is routed on the inbox
  // stream as well, see below.
  if (OUTBOUND_LOOPABLE_TYPES.has(event.type)) {
    const peerDelivered = await isPeerDeliveredEvent(userId, event.createdBy, deps, event.type);
    // A revoke sitting on `:_cmc:inbox` is peer-delivered by construction:
    // `inboxWriteHook` refuses any write there that does not come from a
    // relationship access (counterparty or membership). The test is that
    // stream exactly, not `isOnInbox`, which also matches the per-capability
    // responses streams where that guarantee does not hold. Routing on the
    // stream as well as on `createdBy` matters because the incoming handler
    // DELETES that access, so
    // a later re-dispatch of the same event (retry loop, operator
    // re-processing) would otherwise fall through to `handleRevoke` with the
    // peer's foreign `content.accessId` and mark the withdrawal 'failed',
    // which an app reads as "the revocation did not work".
    // A peer revoke may also be written by its relationship access on another
    // stream than the inbox (its own channel leaf). Once the first run deleted
    // that access, `createdBy` no longer resolves: the retry loop's record of
    // that run, which dispatch marked as an incoming revoke's (server-written,
    // in the internal retries stream), keeps the replay on the incoming route.
    const incoming = peerDelivered ||
      (event.type === C.ET_REVOKE && (event.streamIds ?? []).includes(C.NS_INBOX)) ||
      (event.type === C.ET_REVOKE && wasIncomingRevoke(deps.retryContext));
    if (incoming) {
      // An incoming revoke is where the revocation is ENFORCED on this side:
      // the handler deletes the relationship access the peer holds here, then
      // marks a single-use invite it descends from as revoked. It POSTs
      // nothing (its deletes go through the mall, not the api-server route, so
      // they do not fire the accesses-delete hook), so the loop-safety above is
      // unaffected. A teardown that left an access in place
      // (`cmc-revoke-delete-failed`) fails the arrival and is queued for a
      // retry, which deletes what is left: the withdrawing peer must not keep
      // a working token here. A throw fails the arrival the same way
      // (`cmc-dispatch-handler-threw`, retried), carrying forward what a
      // previous attempt left in place. Every failure is marked as an
      // incoming revoke's, so its replay is routed here again.
      if (event.type === C.ET_REVOKE) {
        let incoming: { ok: boolean; reason?: string; detail?: unknown };
        try {
          incoming = await handleIncomingRevokeMod.handleIncomingRevoke({
            userId,
            event,
            deps: {
              mall: deps.mall,
              logger: deps.logger,
              notifyEventChanged: deps.notifyEventChanged,
              memberSweep: deps.memberSweep,
              retryContext: deps.retryContext,
            },
          });
        } catch (err: unknown) {
          const message = String((err as Error)?.message ?? err);
          deps.logger?.warn?.('cmc/dispatch: handleIncomingRevoke threw', { error: message });
          return await markFailed(deps, userId, event, CmcErrorIds.DISPATCH_HANDLER_THREW, {
            message,
            ...handleIncomingRevokeMod.carriedLeftOver(deps.retryContext),
            incomingRevoke: true,
          });
        }
        if (!incoming.ok) {
          const detail = incoming.detail != null && typeof incoming.detail === 'object' ? incoming.detail : {};
          return await markFailed(deps, userId, event, incoming.reason ?? CmcErrorIds.REVOKE_DELETE_FAILED, { ...detail, incomingRevoke: true });
        }
      }
      // The accepting side turned relationship reach off: this side's copy
      // (the relationship access that delivered the notice) and its record
      // follow. Only ever narrows; a failure is healed at the next reach mint.
      const deliveredFeatures = (event.content as { features?: { reach?: unknown } | null } | undefined)?.features;
      if (event.type === C.ET_SYSTEM_SCOPE_UPDATE && peerDelivered && deliveredFeatures?.reach === false) {
        await applyIncomingReachOff(userId, event.createdBy, deps);
      }
      // Reported 'skipped' (handled, no outbound needed) and not stamped
      // 'completed': the arrival keeps the 'delivered' stamp written above. A
      // re-dispatch by the retry loop reports that stamp, 'delivered', which
      // the loop reads as done ('skipped' would be retried).
      return {
        handled: true,
        eventType: event.type,
        status: deps.retryContext != null && event.type === C.ET_REVOKE ? 'delivered' : 'skipped',
        reason: 'cmc-incoming-from-peer',
      };
    }
  }

  let result: HandlerResult | undefined;
  try {
    switch (event.type) {
      case C.ET_ACCEPT:
        // Direction-aware routing:
        //   - consent/accept-cmc written on the capability's responses stream
        //     = peer-delivered (the accepter has just POSTed their accept to
        //     us via the capability URL; one on :_cmc:inbox is refused by the
        //     inbox hook). Mint the back-channel access + provision
        //     anchor streams via handleIncomingAccept.
        //   - consent/accept-cmc written on a :_cmc:apps:* stream = the LOCAL
        //     user is accepting an incoming request. handleAccept reads
        //     the offer via capability + creates the data-grant access +
        //     delivers the accept back to the peer.
        if (isOnInbox(event)) {
          result = await handleIncomingAcceptMod.handleIncomingAccept({
            userId, acceptEvent: event, selfIdentity, deps,
          });
        } else {
          result = await handleAcceptMod.handleAccept({
            userId, triggerEvent: event, selfIdentity, deps,
          });
        }
        break;
      case C.ET_REFUSE:
        // Direction-aware, like accept: a refuse on a responses stream was
        // delivered by the invited party (record it on the invite); one on a
        // :_cmc:apps:* stream is the local user declining (deliver it).
        if (isOnInbox(event)) {
          result = await handleIncomingRefuseMod.handleIncomingRefuse({
            userId, event, deps,
          });
        } else {
          result = await handleAcceptMod.handleRefuse({
            userId, triggerEvent: event, selfIdentity, deps,
          });
        }
        break;
      case C.ET_BACK_CHANNEL:
        // Back-channel info delivered by the requester to the accepter's
        // :_cmc:inbox. Updates the data-grant access with the requester's
        // back-channel apiEndpoint + remote stream-ids so future chat /
        // system deliveries from accepter to requester can resolve.
        result = await handleIncomingBackChannelMod.handleIncomingBackChannel({
          userId, event, deps,
        });
        break;
      case C.ET_SYSTEM_ALERT:
        result = await handleSystemMod.handleSystemAlert({
          userId, triggerEvent: event, selfIdentity, deps,
        });
        break;
      case C.ET_SYSTEM_ACK:
        result = await handleSystemMod.handleSystemAck({
          userId, triggerEvent: event, selfIdentity, deps,
        });
        break;
      case C.ET_CHAT:
        result = await handleChatMod.handleChat({
          userId, triggerEvent: event, selfIdentity, deps,
        });
        break;
      case C.ET_REVOKE:
        result = await handleRevokeMod.handleRevoke({
          userId, triggerEvent: event, selfIdentity, deps,
        });
        break;
      case C.ET_SYSTEM_SCOPE_REQUEST:
        result = await handleSystemMod.handleSystemScopeRequest({
          userId, triggerEvent: event, selfIdentity, deps,
        });
        break;
      case C.ET_SYSTEM_SCOPE_UPDATE:
        result = await handleSystemMod.handleSystemScopeUpdate({
          userId, triggerEvent: event, selfIdentity, deps,
        });
        break;
      case C.ET_INVALIDATE_LINK:
        // Per-capability lifecycle (open-link mode). Requester
        // invalidates their own capability locally; no peer delivery.
        result = await handleInvalidateLinkMod.handleInvalidateLink({
          userId, triggerEvent: event, deps,
        });
        break;
      case C.ET_MEMBER_REVOKE:
        // Group accounts: offboarding, server-written (memberSweep.ts).
        // Retryable: a patient core that is down leaves residuals the queue
        // re-sweeps from the snapshot.
        result = await handleMemberRevokeMod.handleMemberRevoke({
          userId,
          triggerEvent: event as Parameters<typeof handleMemberRevokeMod.handleMemberRevoke>[0]['triggerEvent'],
          deps: { mall: deps.mall, fetch: deps.fetch, timeoutMs: deps.timeoutMs, logger: deps.logger },
        });
        break;
      case C.ET_MEMBER_ACCESS:
        // Group accounts: mint a member's access on the patient's core
        // through the grant. Synchronous (the token is answered once), never
        // from the retry queue.
        result = await handleMemberAccessMod.handleMemberAccess({
          userId,
          triggerEvent: event as Parameters<typeof handleMemberAccessMod.handleMemberAccess>[0]['triggerEvent'],
          selfIdentity,
          deps: {
            mall: deps.mall,
            fetch: deps.fetch,
            timeoutMs: deps.timeoutMs,
            logger: deps.logger,
            peerPolicy: deps.peerPolicy,
            memberAccess: deps.memberAccess ?? memberAccessDefaults(),
            retryContext: deps.retryContext,
            triggerAccess: deps.triggerAccess as { id?: string } | undefined,
            target: deps.memberMintTarget,
            mintBudget: deps.memberMintBudget,
            notifyEventChanged: deps.notifyEventChanged,
          },
        });
        break;
      default:
        return { handled: false, eventType: event.type, status: 'skipped', reason: 'unknown-cmc-event' };
    }
  } catch (err: unknown) {
    return await markFailed(deps, userId, event, CmcErrorIds.DISPATCH_HANDLER_THREW, {
      message: String((err as Error)?.message ?? err),
    }, guard);
  }

  if (result?.ok) {
    await markCompleted(deps, userId, event, {
      // WITHOUT its token: the trigger event lives in the accepter's own
      // `:_cmc:apps:<app-code>` stream, which an app (typically the
      // requester's) can hold `read` on, and which every export of the
      // account carries. The full endpoint here is a working credential to
      // the accepter's own data; the record only needs to say WHICH access
      // was granted, and `dataGrantAccessId` below already does.
      acceptedBy: result?.dataGrantApiEndpoint
        ? { apiEndpoint: outbound.stripCredentials(result.dataGrantApiEndpoint) }
        : undefined,
      dataGrantAccessId: result?.dataGrantAccessId,
      offerEventId: result?.offerEventId,
      capabilityId: result?.capabilityId,
      // A collector's scope request arrives on the user's account as a
      // different event; the user side must answer THAT id, and this is the
      // only place the collector can learn it.
      remoteEventId: event.type === C.ET_SYSTEM_SCOPE_REQUEST ? result?.remoteEventId : undefined,
      // For handleAccept (accepter side): stamp the resolved REQUESTER
      // identity so listAcceptedRelationships's mapper picks up
      // `content.from = {username, host}` instead of falling through to
      // `content.acceptedBy` (which carries only the accepter's own
      // data-grant endpoint, token stripped). Without this the patient app
      // can't identify the doctor on each relationship row.
      from: result?.requesterIdentity,
      // handleAccept: the relationship's resolved features (the offer's,
      // narrowed by the accept), over the value the client wrote.
      features: result?.features,
      // handleIncomingAccept fields:
      backChannelAccessId: result?.backChannelAccessId,
      anchorStreamIds: result?.anchorStreamIds,
      // Delivery outcome (revoke, and any handler that reports it).
      // `status: 'completed'` means the LOCAL action succeeded; for a
      // revoke that is the authoritative part (the accesses are gone).
      // It does NOT mean the counterparty was told, so surface that
      // separately: a caller polling the trigger can now distinguish
      // "peer knows" from "peer was never reachable", instead of reading
      // an unqualified success. `deliveryFailure.reason` names which.
      peerNotified: result?.peerNotified,
      deliveryFailure: result?.deliveryFailure,
      deliveryQueued: result?.deliveryQueued,
      // The member access mint's record: which child, for whom, through
      // which relationship. The token travels on `response` below only.
      memberAccess: result?.memberAccess,
      member: result?.member,
      relationshipAccessId: result?.relationshipAccessId,
      // The sweep's per-child outcome (handleMemberRevoke).
      outcome: result?.outcome,
      residuals: result?.residuals,
    });
    if (guard != null) await settleGuard(deps, userId, guard);
    return {
      handled: true,
      eventType: event.type,
      status: 'completed',
      ...(result?.response != null ? { response: result.response } : {}),
      ...(result?.mintOutcome != null ? { mintOutcome: result.mintOutcome } : {}),
    };
  }

  return await markFailed(
    deps,
    userId,
    event,
    result?.reason || CmcErrorIds.DISPATCH_HANDLER_FAILED,
    result?.detail,
    guard
  );
}

/** A retry record written before an incoming accept is handled (see dispatch). */
type GuardRecord = { id?: string; type: string; content: Record<string, unknown>; streamIds?: string[]; time?: number; createdBy?: string };

/** Settle the record of an accept whose live handling reached a verdict; a failure is logged (the loop then runs the accept once more, harmlessly). */
async function settleGuard (deps: DispatchDeps, userId: string, guard: GuardRecord): Promise<void> {
  try {
    await retryQueueMod.settleRecord({ userId, record: guard, deps: { mall: deps.mall } });
  } catch (err: unknown) {
    logWriteFailure(deps, 'cmc/dispatch: the record of a handled accept could not be settled (it is run once more)', err, { retryEventId: guard.id });
  }
}

async function markCompleted (deps: DispatchDeps, userId: string, event: CmcEvent, extra: Partial<HandlerResult> & Record<string, unknown>): Promise<DispatchResult> {
  if (event.id == null || deps.mall.events.updateWithMerge == null) {
    return { handled: true, eventType: event.type, status: 'completed' };
  }
  try {
    const cleaned: Record<string, unknown> = {};
    if (extra != null) {
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined) cleaned[k] = v;
      }
    }
    // The app posts the invite URL, token included, as the trigger's
    // `capabilityUrl`, and the handler has just finished using it. Keep the
    // URL for reference but not the credential: the trigger sits in a
    // `:_cmc:apps:*` stream an app can be granted and an export includes,
    // and in open-link mode the capability stays live after the accept, so
    // the stored copy would remain a usable invite indefinitely. The stamp
    // scrubs the merged content on its way out.
    await stampTriggerStatus(deps, userId, event.id, { status: 'completed', ...cleaned });
    try { deps.notifyEventChanged?.(userId, event); } catch (_e) { /* best-effort */ }
  } catch (err: unknown) {
    logWriteFailure(deps, 'cmc/dispatch: failed to mark trigger as completed', err, { eventId: event.id });
  }
  return { handled: true, eventType: event.type, status: 'completed' };
}

async function markFailed (
  deps: DispatchDeps,
  userId: string,
  event: CmcEvent,
  reason: string,
  detail?: unknown,
  // The record written before an incoming accept was handled: re-armed with
  // this failure when it is retryable (one record per accept, never two),
  // settled once the failure is stamped when it is not.
  guard?: GuardRecord | null
): Promise<DispatchResult> {
  // Auto-enqueue a retry for retryable failures (default on; tests opt out
  // by setting enqueueRetries=false). Some types are never queued, whatever
  // the reason: checked before the reason classifier, which treats an
  // unknown reason as retryable.
  const retryable = !NEVER_ENQUEUE_TYPES.has(event.type) && retryQueueMod.isRetryableReason(reason, detail);
  const shouldQueue = deps.enqueueRetries !== false &&
    retryable &&
    deps.mall.events.create != null;
  if (guard != null && retryable) {
    try {
      await retryQueueMod.rearmRecord({ userId, record: guard, failureReason: reason, failureDetail: detail, deps: { mall: deps.mall } });
    } catch (err: unknown) {
      // Still pending under its first schedule: the loop runs the accept then.
      logWriteFailure(deps, 'cmc/dispatch: the record of an accept that failed could not be re-armed (it runs on its first schedule)', err, { eventId: event.id, retryEventId: guard.id });
    }
  } else if (guard == null && shouldQueue) {
    try {
      await retryQueueMod.enqueueRetry({
        userId,
        trigger: event,
        failureReason: reason,
        failureDetail: detail,
        deps: {
          mall: deps.mall,
          dispatch,
          dispatchDeps: deps,
          logger: deps.logger,
        },
      });
    } catch (err: unknown) {
      logWriteFailure(deps, 'cmc/dispatch: failed to enqueue retry', err, { eventId: event.id, type: event.type });
    }
  }
  if (event.id != null && deps.mall.events.updateWithMerge != null) {
    try {
      // Scrubbed like the success path, and for the same reason: this row
      // lives in a `:_cmc:apps:*` stream an app can be granted and an export
      // includes. A failure does not make the token safe to keep there: it
      // makes it MORE dangerous, because a failed single-use accept leaves
      // the requester's capability unconsumed, so the stored invite URL is
      // still live.
      //
      // Safe because the retry path never reads this row: `enqueueRetry`
      // above (or, for an incoming accept, the guard record written before
      // its handling) has already snapshotted the full content into a retry
      // event in `:_cmc:_internal:retries` (unreachable by any API read path), and
      // `processRetryEvent` rebuilds its synthetic trigger from THAT snapshot,
      // never from storage. Order matters: the enqueue precedes this write.
      try {
        await stampTriggerStatus(deps, userId, event.id, { status: 'failed', failure: { reason, detail: detail ?? null } });
      } catch (err: unknown) {
        if (detail == null) throw err;
        // The detail itself may be what the store refuses (text a peer sent,
        // that PostgreSQL cannot hold): the trigger is settled without it, so
        // it never stays without a status.
        logWriteFailure(deps, 'cmc/dispatch: the failure detail could not be stored; the trigger is marked failed without it', err, { eventId: event.id, reason });
        await stampTriggerStatus(deps, userId, event.id, { status: 'failed', failure: { reason, detail: null } });
      }
      try { deps.notifyEventChanged?.(userId, event); } catch (_e) { /* best-effort */ }
    } catch (err: unknown) {
      logWriteFailure(deps, 'cmc/dispatch: failed to mark trigger as failed', err, { eventId: event.id, reason });
    }
  }
  if (guard != null && !retryable) await settleGuard(deps, userId, guard);
  return { handled: true, eventType: event.type, status: 'failed', reason, detail };
}

/**
 * True if the event's streamIds list includes :_cmc:inbox OR is on a
 * per-capability responses stream (`:_cmc:_internal:responses:*`).
 *
 * Both hold peer-delivered events:
 *   - `:_cmc:inbox` is the standard one-shot lifecycle delivery
 *     (request, revoke, back-channel; an accept or a refuse posted there
 *     is refused by the inbox hook).
 *   - `:_cmc:_internal:responses:<capId>` is where the accepter's
 *     plugin posts consent/accept-cmc (or refuse) via the capability
 *     connection during the initial handshake (per INTERNALS.md flow 3).
 *
 * An accept therefore only reaches handleIncomingAccept from a responses
 * stream; the handler mints the back-channel access + provisions anchor
 * streams + mirrors a copy to :_cmc:inbox so the requester's app sees the
 * accept via standard inbox subscription.
 */
function isOnInbox (event: CmcEvent): boolean {
  const ids = Array.isArray(event?.streamIds) ? event.streamIds : [];
  if (ids.includes(C.NS_INBOX)) return true;
  for (const id of ids) {
    if (typeof id === 'string' && id.startsWith(C.NS_INTERNAL + ':responses:')) return true;
  }
  return false;
}

/** True for an accept delivered through an invite link (a responses stream). */
function isIncomingAccept (event: CmcEvent): boolean {
  if (event?.type !== C.ET_ACCEPT || !Array.isArray(event.streamIds)) return false;
  return event.streamIds.some((id) => typeof id === 'string' && id.startsWith(C.NS_INTERNAL + ':responses:'));
}

/**
 * How long the answer to an accept delivered through an invite link waits for
 * its handling. Within it, the accepting core reads the delivery as done only
 * once this side handled it (single-use link consumed, invite stamped,
 * back-channel delivered), so a client that reads the link right after its
 * accept completed sees it consumed. Past it, the answer goes and the handling
 * finishes in the background. Well under the accepting core's delivery
 * timeout: an accepter that timed out would deliver again, and a delivery
 * meeting a consumed link before the back-channel reached it rolls its grant
 * back.
 */
const INCOMING_ACCEPT_SYNC_BUDGET_MS = 5000;

/**
 * How long after an accept delivered through an invite link was received the
 * retry loop may first run it again, should its handling have been cut (the
 * record written before it is handled, see dispatch). Well above the longest
 * live handling (the identity check, the grant read, the back-channel post:
 * each bounded by its own timeout, under a minute together), so the loop does
 * not run an accept beside its live handling.
 */
const INCOMING_ACCEPT_RESUME_AFTER_MS = 120_000;

/**
 * At most this many accept deliveries of one account wait for their handling
 * at a time, in this process: a waiting delivery holds the account's call
 * slots (and those of the link's access), and the handling time is partly in
 * the caller's hands (it waits on the accepter's host). Above it, a delivery
 * is answered at once, as before, its handling in the background.
 */
const MAX_WAITING_ACCEPTS_PER_ACCOUNT = 6;
const waitingAcceptsByUserId = new Map<string, number>();

/** Takes a waiting place for the account; false when it has none left. */
function takeWaitingPlace (userId: string): boolean {
  const n = waitingAcceptsByUserId.get(userId) ?? 0;
  if (n >= MAX_WAITING_ACCEPTS_PER_ACCOUNT) return false;
  waitingAcceptsByUserId.set(userId, n + 1);
  return true;
}

function releaseWaitingPlace (userId: string): void {
  const left = (waitingAcceptsByUserId.get(userId) ?? 1) - 1;
  if (left > 0) waitingAcceptsByUserId.set(userId, left); else waitingAcceptsByUserId.delete(userId);
}

// Event types whose handlers MUST run synchronously inside the
// events.create chain (i.e. before next() is called); without this,
// the response would race the side-effect.
//
// ET_BACK_CHANNEL: the requester's handleIncomingAccept POSTs this to
// the accepter's :_cmc:inbox; the response from that POST signals to
// the requester that the data-grant access has been updated. If we
// dispatch fire-and-forget, the response returns BEFORE the update
// commits, and any chat / system delivery the accepter triggers
// immediately afterwards finds the data-grant without an apiEndpoint
// (`cmc-chat-no-remote-apiendpoint`).
//
// ET_MEMBER_ACCESS: the member access mint answers the child's endpoint
// once, in this response, and nowhere else.
const SYNC_DISPATCH_TYPES = new Set<string>([
  'consent/back-channel-cmc',
  'consent/member-access-cmc',
]);

/**
 * Event types never put on the retry queue, whatever the failure reason. A
 * member access mint re-dispatched from a snapshot has no caller to hand the
 * token to (and no writing access for its gate): a child minted on a retry
 * would be a live credential nobody holds. The member simply asks again.
 */
const NEVER_ENQUEUE_TYPES = new Set<string>([
  'consent/member-access-cmc',
]);

/**
 * The mint budget handed to the handler: a reservation the gate holds is
 * used as is; one it could not take (a probable reuse) is taken when the
 * handler needs to mint after all.
 */
function mintBudgetOf (registry: MemberMintRegistry, reservation: MintReservation): MintBudgetHandle {
  return {
    async ensure () {
      if (reservation.held) return { ok: true };
      const r = await registry.reserve('mint', reservation.membershipAccessId);
      if (!r.ok) return r;
      reservation.held = true;
      reservation.via = r.via;
      return { ok: true };
    },
  };
}

function memberAccessDefaults (): MemberAccessOptions {
  const d = C.MEMBER_ACCESS_CONFIG_DEFAULTS;
  return { defaultTtl: d.defaultTtl, minTtl: d.minTtl, maxTtl: d.maxTtl, allowNameOnly: d.allowNameOnly };
}

/**
 * Event types whose handlers ALWAYS POST outbound and would re-trigger on
 * the peer (creating a ping-pong loop) if dispatched on a peer-delivered
 * event. Skipped at dispatch time when `event.createdBy` resolves to a
 * relationship-role access (see `isPeerDeliveredEvent`).
 *
 * Lifecycle types (accept / refuse / back-channel / request) are NOT in
 * here: their incoming variants do real protocol work (mint back-channel,
 * update data-grant). Accept and refuse are routed by direction via
 * `isOnInbox`; the back-channel handler honours an inbox delivery only; a
 * request is not dispatched.
 *
 * `consent/revoke-cmc` is in here because its OUTBOUND handler POSTs, but its
 * incoming variant is not a no-op either: it tears down the access the peer
 * holds here. It is therefore additionally routed on the `:_cmc:inbox`
 * stream, so that an inbox revoke keeps taking the incoming path once that
 * access is gone.
 */
const OUTBOUND_LOOPABLE_TYPES = new Set<string>([
  'message/chat-cmc',
  'notification/alert-cmc',
  'notification/ack-cmc',
  'consent/scope-request-cmc',
  'consent/scope-update-cmc',
  'consent/revoke-cmc',
]);

/**
 * True when the event was created on this mall by a relationship-role
 * access, counterparty or membership (= the peer's plugin POSTed it via the
 * access we hold for them), a member's chat aside. False for user-originated
 * events (personal / app / shared accesses), for events with no `createdBy`
 * (defensive), and when the access lookup can't run.
 */
/**
 * Whether the previous attempt of a re-dispatched revoke ran on the incoming
 * route: dispatch marks every failure of that route (`incomingRevoke`) in the
 * detail the retry loop records.
 */
function wasIncomingRevoke (retryContext: RetryContext | undefined): boolean {
  const detail = retryContext?.lastFailureDetail as { incomingRevoke?: unknown } | null | undefined;
  return detail?.incomingRevoke === true;
}

/**
 * Apply a delivered `features: { reach: false }` to the relationship access
 * that delivered it, when it is this side's requester copy (best-effort,
 * logged).
 */
async function applyIncomingReachOff (userId: string, createdBy: string | undefined, deps: DispatchDeps): Promise<void> {
  if (typeof createdBy !== 'string' || createdBy.length === 0) return;
  const accessId = createdBy.split(' ')[0];
  try {
    const mallAccesses = deps.mall.accesses;
    const access = mallAccesses.getOne != null
      ? await mallAccesses.getOne(userId, { id: accessId })
      : ((await mallAccesses.get(userId, {})) ?? []).find((a) => a?.id === accessId) ?? null;
    if (access == null) return;
    await reachOffMod().applyRequestingSideReachOff(userId, access, {
      mall: { accesses: deps.mall.accesses, events: deps.mall.events },
      logger: deps.logger,
      notifyEventChanged: deps.notifyEventChanged,
    });
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/dispatch: reach could not be turned off on this side\'s copy', {
      userId, error: String((err as Error)?.message ?? err),
    });
  }
}

async function isPeerDeliveredEvent (
  userId: string,
  createdBy: string | undefined,
  deps: DispatchDeps,
  eventType?: string
): Promise<boolean> {
  if (typeof createdBy !== 'string' || createdBy.length === 0) return false;
  const mallAccesses = deps.mall.accesses;
  if (mallAccesses?.get == null) return false;
  // `createdBy` is the access id, but becomes `<accessId> <callerId>` when the
  // caller supplied a callerId (MethodContext joins them with a space).
  // Comparing the whole string silently misses every suffixed value, which
  // makes a peer-delivered event look user-originated, and this guard is what
  // stops chat/system ping-pong between the two accounts.
  const separatorIndex = createdBy.indexOf(' ');
  const createdByAccessId = separatorIndex === -1
    ? createdBy
    : createdBy.slice(0, separatorIndex);
  try {
    let acc;
    if (mallAccesses.getOne != null) {
      acc = await mallAccesses.getOne(userId, { id: createdByAccessId });
    } else {
      const list = await mallAccesses.get(userId, {});
      acc = Array.isArray(list) ? list.find((a) => a?.id === createdByAccessId) : null;
    }
    // A membership access is a peer for protocol deliveries: what it writes
    // on the group account came from the member's plugin. Except a chat: a
    // member's reply on a patient chat stream is a local trigger, relayed to
    // the patient as the group.
    const role = acc?.clientData?.cmc?.role;
    if (role === C.ROLE_MEMBER && eventType === C.ET_CHAT) return false;
    return C.RELATIONSHIP_ROLES.includes(role);
  } catch (_e) {
    return false;
  }
}

/**
 * Build a request-scoped dispatch middleware. `buildPerRequestDeps`
 * (optional) lets the caller overlay or replace deps at middleware-fire
 * time, used to bind a per-request `notifyEventChanged` to the live
 * pubsub username (which is only known after auth resolves).
 */
function createDispatchMiddleware (
  deps: DispatchDeps,
  buildPerRequestDeps?: (context: MiddlewareContext) => Partial<DispatchDeps>
): (context: MiddlewareContext, params: unknown, result: MiddlewareResult, next: () => void) => unknown {
  return function cmcDispatchMiddleware (context: MiddlewareContext, _params: unknown, result: MiddlewareResult, next: () => void) {
    // Read the event back from the result (api-server convention).
    const stored = result?.event;
    const userId = context?.user?.id;
    if (stored == null || userId == null || !C.isCmcEventType(stored.type)) {
      return next();
    }
    // Work from a COPY, re-hydrated with whatever the pre-persist stash hook
    // took out (see credentialStashHook.ts). Two reasons:
    //   - the orchestration needs the usable values: the handler reads the
    //     endpoint off this object, and `enqueueRetry` snapshots it into the
    //     internal retries stream so a retry can re-dispatch.
    //   - `result.event` is the response body, and the object
    //     `addIntegrityToContext` verified. `dispatch` stamps `event.content`
    //     in memory, so sharing the object would mutate the response after
    //     the fact. The copy keeps that from happening.
    // With no stash (a unit test, or a record that carried no token) the
    // hydration is the content unchanged.
    const stash = (context as { cmc?: { credentials?: CredentialStash } })?.cmc?.credentials;
    const event: CmcEvent = {
      ...stored,
      content: credentialScrub.restoreCredentials(stored.content, stash),
    };
    const requestDeps: DispatchDeps = buildPerRequestDeps != null
      ? { ...deps, ...buildPerRequestDeps(context) }
      : deps;
    if (isIncomingAccept(event) && takeWaitingPlace(userId)) {
      // Answered once handled, within a budget (INCOMING_ACCEPT_SYNC_BUDGET_MS):
      // the accepting core marks its trigger completed on this answer. The
      // response body stays the event as written: the caller holds the
      // invite link only, and the stored row would carry this account's
      // outcome fields. Each delivery holds its connection at most the budget,
      // and at most MAX_WAITING_ACCEPTS_PER_ACCOUNT wait (above: the
      // fire-and-forget branch below).
      let answered = false;
      const answer = () => {
        if (answered) return;
        answered = true;
        releaseWaitingPlace(userId);
        try {
          next();
        } catch (err: unknown) {
          // Called from a timer or a promise: a throw would escape the request.
          deps.logger?.warn?.('cmc/dispatch: the answer to a delivered accept failed', {
            error: String((err as Error)?.message ?? err),
          });
        }
      };
      const budgetMs = requestDeps.incomingAcceptSyncBudgetMs ?? INCOMING_ACCEPT_SYNC_BUDGET_MS;
      const timer = setTimeout(answer, budgetMs);
      timer.unref?.();
      Promise.resolve()
        .then(() => dispatch({ userId, event, deps: requestDeps }))
        .catch((err: unknown) => {
          deps.logger?.warn?.('cmc/dispatch: unexpected uncaught error', {
            error: String((err as Error)?.message ?? err),
          });
        })
        .then(() => {
          clearTimeout(timer);
          answer();
        });
      return;
    }
    if (SYNC_DISPATCH_TYPES.has(event.type)) {
      // Synchronous dispatch: await before returning so the response
      // reflects the side-effect.
      const gateState = (context as { cmc?: MemberMintGateState & { memberMintTarget?: MintTarget } })?.cmc;
      const reservation = gateState?.memberMintReservation;
      const registry = requestDeps.mintRegistry;
      const syncDeps: DispatchDeps = event.type === C.ET_MEMBER_ACCESS
        ? {
            ...requestDeps,
            memberMintTarget: gateState?.memberMintTarget,
            memberMintBudget: reservation != null && registry != null ? mintBudgetOf(registry, reservation) : undefined,
          }
        : requestDeps;
      let mintOutcome: DispatchResult['mintOutcome'];
      dispatch({ userId, event, deps: syncDeps })
        .then(async (dispatched) => {
          mintOutcome = dispatched.mintOutcome;
          // The handler's one-shot payload (the member access endpoint)
          // beside the event, for this caller only.
          if (dispatched.response != null) result.memberAccess = dispatched.response;
          // The row as stored once the dispatch settled, instead of the
          // pre-dispatch copy: the response then says `completed` (or
          // `failed`) and carries the outcome fields, not `pending`.
          await replaceWithStoredRow(requestDeps, userId, event.id, result);
        })
        .catch((err: unknown) => {
          deps.logger?.warn?.('cmc/dispatch: sync handler failed', {
            type: event.type,
            error: String((err as Error)?.message ?? err),
          });
          // Don't propagate as an events.create failure: the event was
          // persisted; the side-effect failed and is logged. The retry loop
          // re-processes from its own snapshot in the internal retries
          // stream, which is the ONLY re-dispatch source: the stored trigger
          // carries no usable endpoint at any point in its life.
        })
        .then(async () => {
          // The lock is released; the mint token is kept only by a new
          // child: a reuse, a failure or a throw gives it back. Once per
          // request (the create chain's error path settles it otherwise).
          await settleMemberMint(registry, gateState, mintOutcome);
          next();
        });
      return;
    }
    // Default: fire-and-forget. Errors captured inside dispatch.
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    Promise.resolve()
      .then(() => dispatch({ userId, event, deps: requestDeps }))
      .catch((err) => {
        deps.logger?.warn?.('cmc/dispatch: unexpected uncaught error', {
          error: String((err as Error)?.message ?? err),
        });
      });
    next();
  };
}

/**
 * Replace `result.event` with the trigger as stored now (status and
 * outcome fields stamped). Best-effort: on a failed read the pre-dispatch
 * copy stays.
 */
async function replaceWithStoredRow (deps: DispatchDeps, userId: string, eventId: string | undefined, result: MiddlewareResult): Promise<void> {
  if (eventId == null || deps.mall.events.getOne == null) return;
  try {
    const stored = await deps.mall.events.getOne(userId, eventId);
    if (stored != null) result.event = stored as CmcEvent;
  } catch (err: unknown) {
    deps.logger?.debug?.('cmc/dispatch: could not re-read the trigger after the sync dispatch', {
      eventId, error: String((err as Error)?.message ?? err),
    });
  }
}

export {
  dispatch,
  createDispatchMiddleware,
  SYNC_DISPATCH_TYPES,
  NEVER_ENQUEUE_TYPES,
  INCOMING_ACCEPT_SYNC_BUDGET_MS,
  INCOMING_ACCEPT_RESUME_AFTER_MS,
  MAX_WAITING_ACCEPTS_PER_ACCOUNT,
};
