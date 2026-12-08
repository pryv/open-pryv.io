/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { CmcAccessLike } from './_types.ts';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: events.create middleware that gates the lifecycle
 * triggers (consent/accept-cmc, consent/scope-update-cmc) that mint
 * or widen access on the user's account to require a personal token.
 *
 * These triggers mint a new local data-grant access (`accept`) or
 * widen permissions on an existing counterparty access
 * (`scope-update`). The plugin's orchestrator treats the trigger
 * event as "the user clicked the action in the consent UI" and acts
 * with full authority, but a non-personal token can be held by any
 * app the user authorized for the trigger stream, with no guarantee
 * the user was present or aware of the offer being accepted.
 * Personal tokens are only minted via the login flow, so requiring
 * one enforces user-presence + user-authentication at the moment the
 * trigger is written.
 *
 * Apps without a personal token should hand off to app-web-user-account
 * via @pryv/cmc.requestAccept / requestScopeUpdate.
 *
 * **Revoke is NOT in this gate** (no personal token required). Revoke is a
 * contraction, not an escalation: the access being deleted bounds the
 * impact. It has its own gate below (`createCmcRevokeAccessGateHook`), which
 * applies the standard `AccessLogic.canDeleteAccess` rule (the same rule the
 * `accesses.delete` route enforces, honouring the `selfRevoke` feature
 * permission), or lets an app access holding `contribute` or `manage` on a
 * relationship's scope end it, at write time; handleRevoke applies it again at
 * dispatch. Apps holding the relationship's access can self-revoke without
 * bouncing through app-web-user-account, the natural Pryv access-management
 * model.
 *
 * Out of this gate (un-gated at events.create; the orchestrator may
 * apply per-handler permission checks):
 *   - consent/revoke-cmc: see the revoke gate below and handleRevoke.
 *   - consent/request-cmc: publishing an offer mints nothing on the
 *     writer's account beyond the capability access (read on the offer
 *     stream, create-only on its responses stream); the offer's
 *     permissions describe what the ACCEPTER will grant, so no chain
 *     check against the writer's own permissions applies. Any access with
 *     contribute on a `:_cmc:apps:*` scope stream publishes offers in the
 *     account's name.
 *   - consent/refuse-cmc: no access mutation; sender-attributable
 *     but no escalation surface. A relationship access (counterparty or
 *     membership) may not write one, though: refused by this middleware
 *     with `cmc-event-type-not-allowed` (no protocol flow has it do so).
 *   - consent/invalidate-link-cmc: closes an open-link capability
 *     to new accepters; existing relationships untouched. Not a
 *     destructive state change on data-grants.
 *   - consent/scope-request-cmc: collector proposes scope change to
 *     user; user's data-grant is not mutated by this event (the
 *     follow-up consent/scope-update-cmc IS gated).
 *   - message/chat-cmc, notification/alert-cmc, notification/ack-cmc:
 *     communication only.
 */

const C = require('./constants.ts');
const { CmcErrorIds } = require('./errorIds.ts');
const { relationshipAccessById, mayRevokeRelationship }: typeof import('./handleRevoke.ts') = require('./handleRevoke.ts');

const GATED_EVENT_TYPES = new Set<string>([
  C.ET_ACCEPT,
  C.ET_SYSTEM_SCOPE_UPDATE,
]);

type ErrorFactory = {
  // Matches the existing CMC plugin pattern (inboxWriteHook,
  // forge-prevention hooks). 400 invalid-operation with the
  // CMC-specific id under error.data.id is the convention; clients
  // pattern-match on data.id for token-class rejection UX.
  invalidOperation: (message: string, details?: Record<string, unknown>) => Error;
};

type Deps = { errors: ErrorFactory };

type AccessLike = {
  isPersonal?: () => boolean;
  type?: string;
  clientData?: { cmc?: { role?: string; kind?: string } } | null;
};

type MwContext = {
  newEvent?: { streamIds?: string[]; type?: string; content?: Record<string, unknown> | null };
  access?: AccessLike;
};
type MwNext = (err?: unknown) => void;
type Middleware = (context: MwContext, params: unknown, result: unknown, next: MwNext) => unknown | Promise<unknown>;

/**
 * Returns the middleware. Inserts at the same point in the events.create
 * chain as the other CMC hooks (after verifyCanCreateEventsOnStream,
 * before the orchestration dispatch).
 */
function createCmcAcceptAccessGateHook (deps: Deps): Middleware {
  return function cmcAcceptAccessGateHook (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null || typeof event.type !== 'string') return next();
    const access = context?.access;
    const cmcMeta = access?.clientData?.cmc;

    // A refuse is un-gated for the account's own accesses (it mints nothing),
    // but no protocol flow has a relationship access (counterparty or
    // membership) write one: the invited party's refusal reaches the
    // requester through the capability access, on its responses stream. One
    // written on a channel stream would reach the local refuse handler and
    // deliver a refusal in this account's name, so it is refused here. One
    // on `:_cmc:inbox` is left to the inbox hook, which refuses it with the
    // same id.
    if (event.type === C.ET_REFUSE && C.RELATIONSHIP_ROLES.includes(cmcMeta?.role) &&
        !(event.streamIds ?? []).includes(C.NS_INBOX)) {
      return next(deps.errors.invalidOperation(
        'A relationship access may not write "' + event.type + '"',
        { id: CmcErrorIds.EVENT_TYPE_NOT_ALLOWED, eventType: event.type }
      ));
    }

    if (!GATED_EVENT_TYPES.has(event.type)) return next();

    // Plugin-managed access exemption: pass through the one gated type each
    // access the CMC plugin itself created writes in a protocol flow:
    //   - clientData.cmc.kind === 'capability' writes `consent/accept-cmc`:
    //     the invite link's capability access (set at mint in capability.ts)
    //     used by the recipient's plugin to POST the accept event into the
    //     requester's :_cmc:_internal:responses:<capId> stream. The accept
    //     reaches the requester's mall as a write through this access;
    //     without the exemption the gate would block the cross-platform
    //     handshake (the capability access is `shared`, never personal).
    //   - clientData.cmc.role === 'counterparty' writes
    //     `consent/scope-update-cmc`: the notice an access update posts to
    //     the peer's collectors stream (accessesUpdateHook), through the
    //     relationship access the peer holds. No flow has a counterparty
    //     write an accept: one written on a channel stream would reach the
    //     local accept handler (an accept by this account), so it is refused
    //     here like any other non-personal writer's.
    // The user-initiated lifecycle triggers (the threat surface the
    // gate exists to close) come from a user's own personal/app/shared
    // access on their own account, NEVER from an access carrying
    // either of these plugin-stamped markers in clientData.cmc.
    // A membership access (`role === 'member'`) is deliberately NOT
    // exempt: a member may not accept consents on the group's behalf.
    if ((cmcMeta?.kind === 'capability' && event.type === C.ET_ACCEPT) ||
        (cmcMeta?.role === C.ROLE_COUNTERPARTY && event.type === C.ET_SYSTEM_SCOPE_UPDATE)) {
      return next();
    }

    // Reuse the existing AccessLogic primitive, no parallel isPersonal
    // implementation. If for any reason `access` or `isPersonal` is
    // missing (defensive: shouldn't happen in production middleware
    // chains), fall back to the access.type === 'personal' check.
    const isPersonal = typeof access?.isPersonal === 'function'
      ? access.isPersonal()
      : access?.type === 'personal';
    if (isPersonal) return next();

    return next(deps.errors.invalidOperation(
      'Writing "' + event.type + '" requires a personal access token. ' +
      'Apps without a personal token should hand off to app-web-user-account ' +
      'via @pryv/cmc helpers (requestAccept / requestScopeUpdate).',
      { id: CmcErrorIds.ACCEPT_REQUIRES_PERSONAL_TOKEN, eventType: event.type }
    ));
  };
}

type RevokeGateDeps = {
  errors: { forbidden: (message?: string, data?: unknown) => Error };
  mall: { accesses: { get: (userId: string, query: Record<string, unknown>) => Promise<CmcAccessLike[]> } };
};

type RevokeGateContext = {
  newEvent?: { streamIds?: string[]; type?: string; content?: Record<string, unknown> | null };
  access?: AccessLike & {
    canDeleteAccess?: (access: { type: string; id?: string; createdBy?: string }) => boolean | Promise<boolean>;
    isApp?: () => boolean;
    canUpdateEventsOnStream?: (streamId: string) => boolean | Promise<boolean>;
  };
  user?: { id?: string };
};

/**
 * events.create middleware: a `consent/revoke-cmc` naming a relationship
 * access the writer may not revoke is refused with 403 `forbidden`,
 * `data.id: 'cmc-revoke-forbidden'`, before anything is stored.
 *
 * Without it the trigger was stored, answered `pending`, and failed later in
 * handleRevoke, so a client that did not read the trigger status believed the
 * relationship had ended. The rule is handleRevoke's own (the same target
 * selection, the same `mayRevokeRelationship` judgement: the
 * `AccessLogic.canDeleteAccess` rule, or an app access with `contribute` or
 * `manage` on a counterparty relationship's scope, shared from
 * handleRevoke.ts); the handler keeps applying it at dispatch.
 *
 * Not gated:
 *   - a revoke on `:_cmc:inbox`, or one written by a relationship access
 *     (counterparty, membership): a peer delivery, routed to
 *     handleIncomingRevoke, which deletes the access it arrived through (a
 *     capability access writes no revoke in any protocol flow: judged here
 *     like any other writer);
 *   - a revoke whose `content.accessId` names no relationship access: the
 *     handler reports `cmc-revoke-counterparty-access-not-found` as before.
 */
function createCmcRevokeAccessGateHook (deps: RevokeGateDeps) {
  return async function cmcRevokeAccessGateHook (context: RevokeGateContext, _params: unknown, _result: unknown, next: MwNext) {
    const event = context?.newEvent;
    if (event == null || event.type !== C.ET_REVOKE) return next();
    if ((event.streamIds ?? []).includes(C.NS_INBOX)) return next();
    const access = context?.access;
    const cmcMeta = access?.clientData?.cmc;
    if (C.RELATIONSHIP_ROLES.includes(cmcMeta?.role)) return next();
    const accessId = event.content?.accessId;
    const userId = context?.user?.id;
    if (typeof accessId !== 'string' || accessId.length === 0 || typeof userId !== 'string') return next();
    let target: CmcAccessLike | null;
    try {
      target = relationshipAccessById(await deps.mall.accesses.get(userId, {}), accessId);
    } catch (err: unknown) {
      return next(err);
    }
    if (target == null) return next();
    if (await mayRevokeRelationship(access, target)) return next();
    return next(deps.errors.forbidden(
      'This access may not revoke the relationship access "' + accessId + '": ' +
      'the relationship access is not one it may delete (see accesses.delete), ' +
      'nor a relationship of a scope it holds at contribute or manage as an app access.',
      { id: CmcErrorIds.REVOKE_FORBIDDEN, accessId }
    ));
  };
}

export { createCmcAcceptAccessGateHook, createCmcRevokeAccessGateHook, GATED_EVENT_TYPES };
