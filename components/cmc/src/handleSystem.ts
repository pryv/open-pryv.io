/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import type { CmcLogger, OutboundDeps, CmcAccessLike as AccessLike, MallAccessesLike, RetryContext, MallEventsLike } from './_types.ts';
import type { DeliverResult } from './outbound.ts';
import { parseAccessRef, serializeAccessRef } from 'business/src/accesses/refs.ts';
import { sameEntries } from 'business/src/accesses/permissionSet.ts';
import type { AccessRef } from 'business/src/accesses/refs.ts';
import type { PeerHostFailure } from './peerHostGate.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';

const require = createRequire(import.meta.url);

/**
 * CMC plugin: system-channel handlers (alerts, acks, scope requests and
 * scope updates).
 *
 * The system channel carries operator-grade signalling between a user and
 * a counterparty: e.g. a peer is down, a scope-change happened, the
 * relationship was disrupted. Triggered by writes to:
 *
 *   :_cmc:apps:<app-code>:[<user-path>:]collectors:<counterparty-slug>
 *
 * Plugin orchestration (mirror of chat):
 *   1. Parse the trigger stream-id to extract counterparty slug + app scope.
 *   2. Resolve the user's relationship access by (scope stream,
 *      counterparty slug, app-code).
 *   3. Look up the remote system stream-id stored on the access's
 *      clientData.cmc.counterparty.remoteCollectorStreamId (filled when the
 *      back-channel handshake completes).
 *   4. POST the trigger's type and content (plus `from`) to the peer's
 *      collectors stream.
 */

const C = require('./constants.ts');
const slugMod = require('./slug.ts');
const outbound = require('./outbound.ts');
const accessesUpdateHookMod = require('./accessesUpdateHook.ts');
const relationshipKey = require('./relationshipKey.ts');
const peerEndpoints: typeof import('./peerEndpoints.ts') = require('./peerEndpoints.ts');
const validators = require('./validators.ts');
const peerHostGate: typeof import('./peerHostGate.ts') = require('./peerHostGate.ts');
const { CmcErrorIds } = require('./errorIds.ts');
// Loaded on use: handleRevoke's own requires reach the retry queue.
const handleRevokeMod = (): typeof import('./handleRevoke.ts') => require('./handleRevoke.ts');
const reachOffMod: typeof import('./reachOff.ts') = require('./reachOff.ts');

// Matches the trailing :collectors:<counterparty-slug> portion of a
// system-channel stream-id. Captures (1) the prefix (app scope), (2) the
// counterparty slug.
const COLLECTOR_STREAM_ID_RE = /^(:_cmc:apps:[^:]+(?::[^:]+)*):collectors:([a-z0-9-]+--[a-z0-9-]+)$/;

type Counterparty = { username: string; host: string };

type ParsedCollectorStream = {
  appCode: string;
  scopeStreamId: string;
  counterpartySlug: string;
  counterparty: { username: string; hostSlug: string };
};

/**
 * Parse a system-channel trigger stream-id. Returns null on shape mismatch.
 */
function parseCollectorStreamId (streamId: string): ParsedCollectorStream | null {
  if (typeof streamId !== 'string') return null;
  const m = streamId.match(COLLECTOR_STREAM_ID_RE);
  if (m == null) return null;
  const scopeStreamId = m[1];
  const counterpartySlug = m[2];
  let counterparty;
  try {
    counterparty = slugMod.parseCounterpartySlug(counterpartySlug);
  } catch (_e) {
    return null;
  }
  const appCode = C.getAppCode(scopeStreamId);
  if (appCode == null) return null;
  return { appCode, scopeStreamId, counterpartySlug, counterparty };
}

type SystemHandlerResult =
  | {
    ok: true;
    eventType: string;
    remoteEventId?: string;
    currentCount?: number;
    // Scope-update outcome (handleSystemScopeUpdate).
    accessId?: string;
    newPermissions?: Array<Record<string, unknown>>;
    applied?: boolean;
  }
  | {
    ok: false;
    reason: string;
    detail?: unknown;
  };

type DeliverSystemParams = {
  remoteApiEndpoint: string;
  remoteCollectorStreamId: string;
  eventType: string; // notification/alert-cmc or notification/ack-cmc
  payload: Record<string, unknown>;
  selfIdentity: Counterparty;
  deps: OutboundDeps;
};

/**
 * POST a system message to the counterparty's collectors stream.
 *
 * Returns outbound.postToPeer's discriminated-union result.
 */
async function deliverSystemToPeer (params: DeliverSystemParams): Promise<DeliverResult> {
  const { remoteApiEndpoint, remoteCollectorStreamId, eventType, payload, selfIdentity, deps } = params;
  return outbound.postToPeer({
    apiEndpoint: remoteApiEndpoint,
    path: 'events',
    body: {
      streamIds: [remoteCollectorStreamId],
      type: eventType,
      content: {
        ...(payload ?? {}),
        from: selfIdentity,
      },
    },
    deps,
  });
}

/** The trigger types handleSystemEvent delivers. */
const SYSTEM_EVENT_TYPES = new Set([
  C.ET_SYSTEM_ALERT,
  C.ET_SYSTEM_ACK,
  C.ET_SYSTEM_SCOPE_REQUEST,
  C.ET_SYSTEM_SCOPE_UPDATE,
]);

/**
 * Shared delivery core for the SYSTEM_EVENT_TYPES.
 *
 * Every type shares the same routing: resolve the relationship access,
 * deliver to the peer's collectors stream. The type field carried into the
 * peer body is the trigger's own. Alerts and acks may address a membership
 * and are refused when the relationship disabled `systemMessaging`; scope
 * requests and updates address a counterparty grant only.
 */
async function handleSystemEvent (params: {
  userId: string;
  triggerEvent: { id?: string; type: string; content: Record<string, unknown>; streamIds?: string[] };
  selfIdentity: Counterparty;
  deps: {
    mall: { accesses: MallAccessesLike };
    fetch: OutboundDeps['fetch'];
    timeoutMs?: number;
    logger?: CmcLogger;
    peerPolicy?: PeerHostPolicy;
  };
}): Promise<SystemHandlerResult> {
  const { userId, triggerEvent, selfIdentity, deps } = params;

  if (!SYSTEM_EVENT_TYPES.has(triggerEvent.type)) {
    return { ok: false, reason: 'cmc-handler-wrong-type', detail: { type: triggerEvent.type } };
  }

  // Pick the collector stream from the trigger's streamIds. An event may
  // be written to multiple streams; we route off the first one that
  // matches the collector pattern.
  const streamIds = Array.isArray(triggerEvent.streamIds) ? triggerEvent.streamIds : [];
  let parsed: ParsedCollectorStream | null = null;
  for (const sid of streamIds) {
    parsed = parseCollectorStreamId(sid);
    if (parsed != null) break;
  }
  if (parsed == null) {
    return { ok: false, reason: CmcErrorIds.SYSTEM_STREAM_NOT_COLLECTOR, detail: { streamIds } };
  }

  // Resolve the counterparty-access for this (appCode, counterparty).
  // The access stores the remote apiEndpoint + collectors stream-id.
  // We need to map the hostSlug back to the actual host: we read both
  // off the access (the hostSlug in the trigger stream-id is just a
  // routing tag, the access's stored host is canonical).
  const accessesList = await deps.mall.accesses.get(userId, {});
  // Resolve by the relationship's scope: the trigger arrived on
  // `<scope>:collectors:<peer>`, so the scope identifies which of this
  // peer's relationships this alert belongs to. Shared with the inbound
  // matcher so stamping and delivery cannot disagree.
  // A user alert or ack may address a member of the group (through its
  // membership access); a scope request or update always addresses a
  // counterparty grant.
  const isUserMessagingType = triggerEvent.type === C.ET_SYSTEM_ALERT || triggerEvent.type === C.ET_SYSTEM_ACK;
  const chosen: AccessLike | null = relationshipKey.selectRelationshipAccess({
    accesses: accessesList,
    role: isUserMessagingType ? C.RELATIONSHIP_ROLES : C.ROLE_COUNTERPARTY,
    counterparty: parsed.counterparty,
    scopeStreamId: parsed.scopeStreamId,
    appCode: parsed.appCode,
    logger: deps.logger,
  });
  if (chosen == null) {
    return {
      ok: false,
      reason: CmcErrorIds.SYSTEM_COUNTERPARTY_ACCESS_NOT_FOUND,
      detail: {
        appCode: parsed.appCode,
        counterpartySlug: parsed.counterpartySlug,
      }
    };
  }

  const cmc = chosen.clientData?.cmc;

  // Nothing is delivered to a platform the operator's list excludes.
  const notAllowed = relationshipHostFailure(deps, userId, chosen);
  if (notAllowed != null) return notAllowed;

  // Features gating: the offer's negotiated
  // `features.systemMessaging` is the relationship's binding contract.
  // When the relationship access carries
  // `clientData.cmc.features.systemMessaging === false`, alert + ack
  // sends are rejected. Scope-request / scope-update events are NOT
  // subject to this gate: they're protocol-level (relationship
  // governance), not user-level messaging.
  const isUserMessaging = triggerEvent.type === C.ET_SYSTEM_ALERT ||
                          triggerEvent.type === C.ET_SYSTEM_ACK;
  if (isUserMessaging && (cmc as { features?: { systemMessaging?: boolean } } | undefined)?.features?.systemMessaging === false) {
    return { ok: false, reason: 'cmc-system-messaging-disabled', detail: { accessId: chosen.id, eventType: triggerEvent.type } };
  }

  const remoteApiEndpoint = peerEndpoints.peerEndpointOf(chosen, 'counterparty');
  const remoteCollectorStreamId = (cmc as { counterparty?: { remoteCollectorStreamId?: string } } | undefined)?.counterparty?.remoteCollectorStreamId;
  if (typeof remoteApiEndpoint !== 'string' || remoteApiEndpoint.length === 0) {
    return { ok: false, reason: CmcErrorIds.SYSTEM_NO_REMOTE_APIENDPOINT, detail: { accessId: chosen.id } };
  }
  if (typeof remoteCollectorStreamId !== 'string' || remoteCollectorStreamId.length === 0) {
    return { ok: false, reason: CmcErrorIds.SYSTEM_NO_REMOTE_COLLECTOR_STREAM, detail: { accessId: chosen.id } };
  }

  let delivery: { ok?: boolean; response?: { status?: number; body?: unknown; reason?: string }; remoteEventId?: string; currentCount?: number; [k: string]: unknown } | undefined;
  try {
    delivery = await deliverSystemToPeer({
      remoteApiEndpoint,
      remoteCollectorStreamId,
      eventType: triggerEvent.type,
      payload: triggerEvent.content ?? {},
      selfIdentity,
      deps,
    });
  } catch (err: unknown) {
    return { ok: false, reason: 'cmc-handler-delivery-threw', detail: { message: String((err as Error)?.message || err) } };
  }

  if (!delivery?.ok) {
    const peerReason = (delivery as { reason?: string } | undefined)?.reason;
    const detail: { status?: number; peerReason?: string; retryAfterMs?: number } = { status: (delivery as { status?: number } | undefined)?.status, peerReason };
    // A 408 / 429 with Retry-After: the retry queue waits at least that long.
    const retryAfterMs = outbound.retryAfterOf(delivery as { reason?: string; retryAfterMs?: number } | undefined);
    if (retryAfterMs != null) detail.retryAfterMs = retryAfterMs;
    return {
      ok: false,
      reason: peerReason === 'refused' ? CmcErrorIds.HANDLER_DESTINATION_REFUSED : 'cmc-handler-delivery-failed',
      detail,
    };
  }

  return {
    ok: true,
    eventType: triggerEvent.type,
    remoteEventId: (delivery as { body?: { event?: { id?: string } } } | undefined)?.body?.event?.id,
  };
}

/**
 * Handle a `notification/alert-cmc` trigger.
 *
 * Thin wrapper around handleSystemEvent, kept distinct so the dispatch
 * switch is one-handler-per-event-type and future divergence (e.g. alert
 * needs to also write a local sentinel) is a localised change.
 */
async function handleSystemAlert (params: {
  userId: string;
  triggerEvent: { id?: string; type: string; content: Record<string, unknown>; streamIds?: string[] };
  selfIdentity: Counterparty;
  deps: { mall: { accesses: MallAccessesLike }; fetch: (url: string, init?: RequestInit) => Promise<Response>; logger?: CmcLogger; [k: string]: unknown };
}): Promise<SystemHandlerResult> {
  if (params.triggerEvent.type !== C.ET_SYSTEM_ALERT) {
    return { ok: false, reason: 'cmc-handler-wrong-type', detail: { type: params.triggerEvent.type } };
  }
  return handleSystemEvent(params);
}

/**
 * Handle a `notification/ack-cmc` trigger.
 */
async function handleSystemAck (params: {
  userId: string;
  triggerEvent: { id?: string; type: string; content: Record<string, unknown>; streamIds?: string[] };
  selfIdentity: Counterparty;
  deps: { mall: { accesses: MallAccessesLike }; fetch: (url: string, init?: RequestInit) => Promise<Response>; logger?: CmcLogger; [k: string]: unknown };
}): Promise<SystemHandlerResult> {
  if (params.triggerEvent.type !== C.ET_SYSTEM_ACK) {
    return { ok: false, reason: 'cmc-handler-wrong-type', detail: { type: params.triggerEvent.type } };
  }
  return handleSystemEvent(params);
}

/**
 * Handle a `consent/scope-request-cmc` trigger.
 *
 * Issued when the LOCAL side (the collector) wants other permissions on the
 * data-grant the peer issued to it. The content carries the requested
 * permission set; this handler delivers it via the system channel, nothing
 * is changed here.
 *
 * The grant is changed on the peer's account, if at all, once the peer's
 * user consents: the peer writes its own `consent/scope-update-cmc` trigger
 * (handleSystemScopeUpdate), which applies the change there and notifies
 * this side.
 */
async function handleSystemScopeRequest (params: {
  userId: string;
  triggerEvent: { id?: string; type: string; content: Record<string, unknown>; streamIds?: string[] };
  selfIdentity: Counterparty;
  deps: { mall: { accesses: MallAccessesLike }; fetch: (url: string, init?: RequestInit) => Promise<Response>; logger?: CmcLogger; [k: string]: unknown };
}): Promise<SystemHandlerResult> {
  if (params.triggerEvent.type !== C.ET_SYSTEM_SCOPE_REQUEST) {
    return { ok: false, reason: 'cmc-handler-wrong-type', detail: { type: params.triggerEvent.type } };
  }
  return handleSystemEvent(params);
}

/** The failure for a relationship whose counterparty's platform is not exchanged with, or null. */
function relationshipHostFailure (deps: { peerPolicy?: PeerHostPolicy; logger?: CmcLogger }, userId: string, access: AccessLike | null | undefined): PeerHostFailure | null {
  const host = (access?.clientData?.cmc as { counterparty?: { host?: unknown } } | undefined)?.counterparty?.host;
  return peerHostGate.peerHostFailure(deps, host, { userId, stage: 'relationship', direction: 'outbound' });
}

type ScopeUpdateJudge = {
  canUpdateAccess?: (target: Record<string, unknown>) => boolean | Promise<boolean>;
  canCreateAccess?: (payload: Record<string, unknown>) => boolean | Promise<boolean>;
};

type ScopeUpdateDeps = {
  mall: { accesses: MallAccessesLike; events?: Partial<MallEventsLike> };
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  logger?: CmcLogger;
  peerPolicy?: PeerHostPolicy;
  // The trigger-writer's AccessLogic, for the permission-chain re-check.
  triggerAccess?: ScopeUpdateJudge;
  // Builds the judge of a replay's writer from its stored row (tests); an
  // AccessLogic with its permissions loaded when absent.
  accessLogicFor?: (userId: string, row: AccessLike) => unknown;
  // Set by the retry loop: what the previous attempt reported.
  retryContext?: RetryContext;
  // Told of the events this handler stamps (the answered request, the
  // trigger's outcome before delivery), as the dispatch's own stamps are.
  notifyEventChanged?: (userId: string, event: { id?: string }) => void;
};

type ScopeUpdateParams = {
  userId: string;
  triggerEvent: { id?: string; type: string; content: Record<string, unknown>; streamIds?: string[]; createdBy?: string };
  selfIdentity: Counterparty;
  deps: ScopeUpdateDeps;
};

type PermissionList = Array<Record<string, unknown>>;

type RequestEventLike = {
  id?: string;
  type?: string;
  streamIds?: string[];
  createdBy?: string;
  trashed?: boolean;
  content?: Record<string, unknown>;
};

type ScopeUpdateTarget =
  // `expectedSerial`: the serial the answer names (undefined: none).
  | { ok: true; accessId: string; newPermissions: PermissionList; requestEvent?: RequestEventLike; expectedSerial?: number | null }
  | { ok: false; reason: string; detail?: unknown };

const isCmcMachinery = (p: Record<string, unknown>): boolean =>
  typeof p?.streamId === 'string' && C.isCmcStreamId(p.streamId);

/**
 * A `forcedStreams` feature entry: set by the server only (an access migrated
 * from v1, or one inheriting its creator's), never by a request, as on
 * accesses.update.
 */
const isForcedStreamsEntry = (p: Record<string, unknown>): boolean => p?.feature === 'forcedStreams';

/** Permissions no supplied set may write or drop: the plugin's channels and the forced streams. */
const isServerOwned = (p: Record<string, unknown>): boolean => isCmcMachinery(p) || isForcedStreamsEntry(p);

/** Whether the grant's permissions, the server-owned ones aside, are the ones asked. */
function holdsUserFacing (grant: AccessLike, asked: PermissionList): boolean {
  const userFacing = (list: PermissionList): PermissionList => list.filter((p) => !isServerOwned(p));
  return sameEntries(userFacing((grant.permissions ?? []) as PermissionList), userFacing(asked));
}

/** The reference an id names, or null when it is none. */
function accessRefOf (id: string): AccessRef | null {
  try {
    return parseAccessRef(id);
  } catch (_e) {
    return null;
  }
}

function firstCollectorStream (streamIds: unknown): string | null {
  if (!Array.isArray(streamIds)) return null;
  for (const sid of streamIds) {
    if (parseCollectorStreamId(sid) != null) return sid;
  }
  return null;
}

/**
 * Resolve and bind the collector's `consent/scope-request-cmc` a response
 * refers to. The request must be the one that ARRIVED on this account: written
 * by the counterparty grant that serves the request's own collectors stream.
 * That binding is what stops one peer's request from widening another peer's
 * grant, and a user-written event from posing as a peer's request.
 */
async function resolveScopeRequest (params: {
  userId: string;
  triggerEvent: ScopeUpdateParams['triggerEvent'];
  triggerStream: string;
  accessList: AccessLike[];
  deps: ScopeUpdateDeps;
}): Promise<{ ok: true; requestEvent: RequestEventLike; grant: AccessLike } | { ok: false; reason: string; detail?: unknown }> {
  const { userId, triggerEvent, triggerStream, accessList, deps } = params;
  const scopeRequestEventId = triggerEvent.content.scopeRequestEventId as string;
  const notFound = { ok: false as const, reason: CmcErrorIds.SCOPE_REQUEST_NOT_FOUND, detail: { scopeRequestEventId } };

  if (deps.mall.events?.getOne == null) return notFound;
  let requestEvent: RequestEventLike | null = null;
  try {
    // getOne, not get({ id }): the events query does not filter on `id`.
    requestEvent = (await deps.mall.events.getOne(userId, scopeRequestEventId)) as RequestEventLike | null;
  } catch (_e) {
    return notFound;
  }
  if (requestEvent == null || requestEvent.trashed === true || requestEvent.type !== C.ET_SYSTEM_SCOPE_REQUEST) {
    return notFound;
  }

  const notFromPeer = { ok: false as const, reason: CmcErrorIds.SCOPE_REQUEST_NOT_FROM_PEER, detail: { scopeRequestEventId } };
  const requestStream = firstCollectorStream(requestEvent.streamIds);
  if (requestStream == null) return notFromPeer;
  const createdBy = requestEvent.createdBy;
  if (typeof createdBy !== 'string' || createdBy.length === 0) return notFromPeer;
  // `createdBy` is `<accessId>` or `<accessId> <callerId>`.
  const sep = createdBy.indexOf(' ');
  const createdByAccessId = sep === -1 ? createdBy : createdBy.slice(0, sep);
  const grant = accessList.find((a) => a?.id === createdByAccessId) ?? null;
  if (grant == null || grant.clientData?.cmc?.role !== 'counterparty') return notFromPeer;
  // The grant's own channel permission names the relationship it serves; a
  // peer cannot choose which stream its grant may write to.
  const servesRequestStream = Array.isArray(grant.permissions) &&
    grant.permissions.some((p) => (p as { streamId?: unknown })?.streamId === requestStream);
  if (!servesRequestStream) return notFromPeer;

  if (triggerStream !== requestStream) {
    return {
      ok: false,
      reason: CmcErrorIds.SCOPE_REQUEST_STREAM_MISMATCH,
      detail: { scopeRequestEventId, requestStreamId: requestStream, triggerStreamId: triggerStream },
    };
  }

  const content = requestEvent.content ?? {};
  if (typeof content.expires === 'number' && content.expires < Date.now() / 1000) {
    return { ok: false, reason: CmcErrorIds.SCOPE_REQUEST_EXPIRED, detail: { scopeRequestEventId, expires: content.expires } };
  }
  // Answered by THIS trigger means a re-dispatch (retry): proceed.
  if (content.responseEventId != null && content.responseEventId !== triggerEvent.id) {
    return { ok: false, reason: CmcErrorIds.SCOPE_REQUEST_ALREADY_ANSWERED, detail: { scopeRequestEventId } };
  }

  return { ok: true, requestEvent, grant };
}

/**
 * Decide which grant a scope-update applies to and with which permissions.
 *
 *   (a) response to a collector's request (`scopeRequestEventId`): both come
 *       from the bound request, never from the client;
 *   (b) self-initiated, explicit (`accessId` + `newPermissions`): the target
 *       must be a counterparty grant;
 *   (c) self-initiated, implicit (`newPermissions` only): the relationship
 *       grant of the trigger's collectors stream.
 */
async function resolveScopeUpdateTarget (params: {
  userId: string;
  triggerEvent: ScopeUpdateParams['triggerEvent'];
  triggerStream: string;
  accessList: AccessLike[];
  deps: ScopeUpdateDeps;
}): Promise<ScopeUpdateTarget> {
  const { triggerEvent, triggerStream, accessList, deps } = params;
  const content = triggerEvent.content ?? {};

  if (typeof content.scopeRequestEventId === 'string') {
    // An answer must say what it answers: only an explicit acceptance applies.
    if (content.accept !== true) {
      return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_NOTHING_TO_APPLY, detail: { scopeRequestEventId: content.scopeRequestEventId } };
    }
    const bound = await resolveScopeRequest(params);
    if (!bound.ok) return bound;
    const requestContent = bound.requestEvent.content ?? {};
    const validation = validators.validate(C.ET_SYSTEM_SCOPE_REQUEST, requestContent);
    if (!validation.valid || !Array.isArray(requestContent.newPermissions)) {
      return {
        ok: false,
        reason: CmcErrorIds.SCOPE_REQUEST_INVALID,
        detail: { scopeRequestEventId: content.scopeRequestEventId },
      };
    }
    return {
      ok: true,
      accessId: bound.grant.id,
      newPermissions: requestContent.newPermissions as PermissionList,
      requestEvent: bound.requestEvent,
    };
  }

  if (typeof content.accessId === 'string' && Array.isArray(content.newPermissions)) {
    // The base id names the grant (the API returns an updated access's id as
    // `<base>:<serial>`); a serial that is not its current one is refused, as
    // by accesses.update: an id read before a later accesses.update or scope
    // update of the grant. Not when the grant already holds what is asked: a
    // trigger applied, then processed again before its outcome was kept.
    // Without a serial: no version named.
    const named = accessRefOf(content.accessId);
    const target = named == null ? null : accessList.find((a) => a?.id === named.base) ?? null;
    if (target == null || target.clientData?.cmc?.role !== 'counterparty') {
      return {
        ok: false,
        reason: CmcErrorIds.SCOPE_UPDATE_TARGET_NOT_COUNTERPARTY,
        detail: { accessId: content.accessId },
      };
    }
    const stale = named!.serial != null && named!.serial !== (target.serial ?? null);
    if (stale && !holdsUserFacing(target, content.newPermissions as PermissionList)) {
      return {
        ok: false,
        reason: CmcErrorIds.SCOPE_UPDATE_TARGET_STALE,
        detail: { accessId: content.accessId, currentSerial: target.serial ?? null },
      };
    }
    // The peer notified is resolved from the trigger stream: the grant changed
    // must be the one serving that stream, or the notice would describe
    // another relationship's grant.
    const servesTriggerStream = Array.isArray(target.permissions) &&
      target.permissions.some((p) => (p as { streamId?: unknown })?.streamId === triggerStream);
    if (!servesTriggerStream) {
      return {
        ok: false,
        reason: CmcErrorIds.SCOPE_UPDATE_TARGET_STREAM_MISMATCH,
        detail: { accessId: target.id, triggerStreamId: triggerStream },
      };
    }
    return {
      ok: true,
      accessId: target.id,
      newPermissions: content.newPermissions as PermissionList,
      ...(named!.serial != null && !stale ? { expectedSerial: named!.serial } : {}),
    };
  }

  if (Array.isArray(content.newPermissions)) {
    const parsed = parseCollectorStreamId(triggerStream) as ParsedCollectorStream;
    const chosen: AccessLike | null = relationshipKey.selectRelationshipAccess({
      accesses: accessList,
      counterparty: parsed.counterparty,
      scopeStreamId: parsed.scopeStreamId,
      appCode: parsed.appCode,
      logger: deps.logger,
    });
    if (chosen == null) {
      return {
        ok: false,
        reason: CmcErrorIds.SYSTEM_COUNTERPARTY_ACCESS_NOT_FOUND,
        detail: { appCode: parsed.appCode, counterpartySlug: parsed.counterpartySlug },
      };
    }
    return { ok: true, accessId: chosen.id, newPermissions: content.newPermissions as PermissionList };
  }

  return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_NOTHING_TO_APPLY };
}

/**
 * Best-effort: record on the stored request how it was answered, so a second
 * answer is refused and a reader of the request sees its outcome. The fields
 * are set on the request as stored at write time, so an update landed since
 * it was read is kept.
 */
async function stampScopeRequest (
  userId: string,
  requestEvent: RequestEventLike,
  status: 'accepted' | 'refused',
  responseEventId: string | undefined,
  deps: ScopeUpdateDeps
): Promise<void> {
  if (requestEvent.id == null || deps.mall.events?.updateWithMerge == null) return;
  try {
    await deps.mall.events.updateWithMerge(userId, requestEvent.id, (stored) => ({
      ...stored,
      content: { ...((stored.content as Record<string, unknown> | null | undefined) ?? {}), status, responseEventId },
      modified: Date.now() / 1000,
      modifiedBy: C.SYSTEM_ACCESS_ID,
    }));
    try { deps.notifyEventChanged?.(userId, { id: requestEvent.id }); } catch (_e) { /* notify is best-effort */ }
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/handleSystemScopeUpdate: failed to stamp the scope request', {
      scopeRequestEventId: requestEvent.id,
      error: String((err as Error)?.message || err),
    });
  }
}

const TRIGGER_OUTCOME_KEYS = C.SCOPE_UPDATE_OUTCOME_FIELDS;

/**
 * Best-effort: write the outcome recorded on the trigger (`applied`,
 * `accessRef`, `accessId`, `newPermissions`) before the peer delivery, which
 * may take up to the outbound timeout. A reader polling the trigger then sees
 * the truth while delivery is still in flight, not a bare `delivered`. Only
 * those keys are set, on the trigger as stored at write time: the in-memory
 * copy may be older than the row.
 */
async function persistTriggerOutcome (
  userId: string,
  triggerEvent: ScopeUpdateParams['triggerEvent'],
  deps: ScopeUpdateDeps
): Promise<void> {
  if (triggerEvent.id == null || deps.mall.events?.updateWithMerge == null) return;
  const outcome: Record<string, unknown> = {};
  for (const k of TRIGGER_OUTCOME_KEYS) {
    if (triggerEvent.content?.[k] !== undefined) outcome[k] = triggerEvent.content[k];
  }
  try {
    await deps.mall.events.updateWithMerge(userId, triggerEvent.id, (stored) => ({
      ...stored,
      content: { ...((stored.content as Record<string, unknown> | null | undefined) ?? {}), ...outcome },
      modified: Date.now() / 1000,
      modifiedBy: C.SYSTEM_ACCESS_ID,
    }));
    try { deps.notifyEventChanged?.(userId, { id: triggerEvent.id }); } catch (_e) { /* notify is best-effort */ }
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/handleSystemScopeUpdate: failed to record the outcome before delivery', {
      eventId: triggerEvent.id,
      error: String((err as Error)?.message || err),
    });
  }
}

/** The access that wrote the trigger, as `modifiedBy` / `modifiedBySerial` name it; null when unknown. */
function writerOf (createdBy: unknown, accessList: AccessLike[]): { ref: string; serial: number | null } | null {
  if (typeof createdBy !== 'string' || createdBy.length === 0) return null;
  // `createdBy` is `<accessId>` or `<accessId> <callerId>`.
  const id = createdBy.split(' ')[0];
  return { ref: createdBy, serial: accessList.find((a) => a?.id === id)?.serial ?? null };
}

/**
 * A scope update that only turns relationship reach off (`features: { reach:
 * false }`, no permission change): the relationship grant of the trigger's
 * collectors stream (or the one `accessId` names), which must be this side's
 * consent grant (the accepting side). Its reach children are deleted before
 * the requesting side is told; the grant's permissions are not touched.
 */
async function turnReachOffOnly (args: {
  userId: string;
  triggerEvent: ScopeUpdateParams['triggerEvent'];
  triggerStream: string;
  accessList: AccessLike[];
  params: ScopeUpdateParams;
}): Promise<SystemHandlerResult> {
  const { userId, triggerEvent, triggerStream, accessList, params } = args;
  const { deps } = params;
  const content = triggerEvent.content;
  let chosen: AccessLike | null = null;
  if (typeof content.accessId === 'string') {
    const named = accessRefOf(content.accessId);
    chosen = named == null ? null : accessList.find((a) => a?.id === named.base) ?? null;
  } else {
    const parsed = parseCollectorStreamId(triggerStream) as ParsedCollectorStream;
    chosen = relationshipKey.selectRelationshipAccess({
      accesses: accessList,
      counterparty: parsed.counterparty,
      scopeStreamId: parsed.scopeStreamId,
      appCode: parsed.appCode,
      logger: deps.logger,
    });
  }
  if (chosen == null || chosen.clientData?.cmc?.role !== C.ROLE_COUNTERPARTY) {
    return { ok: false, reason: CmcErrorIds.SYSTEM_COUNTERPARTY_ACCESS_NOT_FOUND };
  }
  if (!reachOffMod.isAcceptingSideGrant(chosen)) {
    return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_FEATURE_REFUSED, detail: { accessId: chosen.id } };
  }
  const notAllowed = relationshipHostFailure(deps, userId, chosen);
  if (notAllowed != null) return notAllowed;
  const off = await reachOffMod.applyAcceptingSideReachOff(userId, chosen, accessList, deps);
  if (off.childrenNotDeleted.length > 0 || off.relistFailed) {
    return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_REACH_CHILDREN_LEFT, detail: { accessId: chosen.id, accessIds: off.childrenNotDeleted } };
  }
  content.accessId = chosen.id;
  content.features = { reach: false };
  content.applied = true;
  await persistTriggerOutcome(userId, triggerEvent, deps);
  const delivered = await handleSystemEvent(params);
  if (!delivered.ok) return delivered;
  return { ...delivered, accessId: chosen.id as string, newPermissions: [], applied: true };
}

/**
 * Handle a `consent/scope-update-cmc` trigger.
 *
 * The local grant change is APPLIED here, before the peer is notified, and
 * the trigger records it: `accessId`, `accessRef` (the grant's id with its
 * new serial), `newPermissions` (the user-facing set applied) and
 * `applied: true` are written onto the trigger content, so a `completed`
 * status means the grant changed. A refusal applies nothing and records
 * `applied: false`.
 *
 * Accepted shapes are listed on `resolveScopeUpdateTarget`. The collector
 * receives the same content (plus `from`), so it learns the permission set
 * that is now in force.
 */
async function handleSystemScopeUpdate (params: ScopeUpdateParams): Promise<SystemHandlerResult> {
  if (params.triggerEvent.type !== C.ET_SYSTEM_SCOPE_UPDATE) {
    return { ok: false, reason: 'cmc-handler-wrong-type', detail: { type: params.triggerEvent.type } };
  }
  const { userId, triggerEvent, deps } = params;
  const content = triggerEvent.content ?? {};
  triggerEvent.content = content;
  // The outcome is this handler's to write. Only a retry's record, made from
  // the content below, may say the change is applied already.
  if (deps.retryContext == null) for (const field of C.SCOPE_UPDATE_SERVER_OWNED_FIELDS) delete content[field];

  const triggerStream = firstCollectorStream(triggerEvent.streamIds);
  if (triggerStream == null) {
    return { ok: false, reason: CmcErrorIds.SYSTEM_STREAM_NOT_COLLECTOR, detail: { streamIds: triggerEvent.streamIds } };
  }
  // Applied by an earlier attempt, whose delivery failed: only the delivery is
  // made again. Applying it again would undo a change made to the grant since.
  if (deps.retryContext != null && content.applied === true) {
    const redelivered = await handleSystemEvent(params);
    if (!redelivered.ok) return redelivered;
    return {
      ...redelivered,
      accessId: content.accessId as string,
      newPermissions: content.newPermissions as PermissionList,
      applied: true,
    };
  }
  const listed = await deps.mall.accesses.get(userId, {});
  const accessList: AccessLike[] = Array.isArray(listed) ? listed : [];

  // Refusal of a collector's request: bind it exactly like an acceptance,
  // apply nothing, tell the collector.
  if (content.accept === false) {
    if (typeof content.scopeRequestEventId !== 'string') {
      return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_NOTHING_TO_APPLY };
    }
    const bound = await resolveScopeRequest({ userId, triggerEvent, triggerStream, accessList, deps });
    if (!bound.ok) return bound;
    const notAllowed = relationshipHostFailure(deps, userId, bound.grant);
    if (notAllowed != null) return notAllowed;
    content.applied = false;
    await stampScopeRequest(userId, bound.requestEvent, 'refused', triggerEvent.id, deps);
    await persistTriggerOutcome(userId, triggerEvent, deps);
    return handleSystemEvent(params);
  }

  // Relationship reach turned off (`features: { reach: false }`): only by the
  // accepting side, on its own consent grant; never any other feature.
  const turnsReachOff = content.features != null;
  if (turnsReachOff && validators.scopeUpdateFeaturesRefused(content)) {
    return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_FEATURE_REFUSED };
  }
  if (turnsReachOff && content.scopeRequestEventId == null && !Array.isArray(content.newPermissions)) {
    return await turnReachOffOnly({ userId, triggerEvent, triggerStream, accessList, params });
  }

  const target = await resolveScopeUpdateTarget({ userId, triggerEvent, triggerStream, accessList, deps });
  if (!target.ok) return target;
  const { accessId, newPermissions } = target;
  if (turnsReachOff && !reachOffMod.isAcceptingSideGrant(accessList.find((a) => a?.id === accessId))) {
    return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_FEATURE_REFUSED, detail: { accessId } };
  }

  // AUTO-MERGE CMC MACHINERY: the plugin owns the `:_cmc:inbox` create-only
  // and the per-peer `:_cmc:apps:*:chats:<slug>` / `collectors:<slug>`
  // contribute permissions on each counterparty data-grant. Whoever supplies
  // the permission set (the collector's request, or the caller) states only
  // the USER-FACING part; writing it verbatim would drop the machinery perms
  // and the back-channel would go silent. We keep every `:_cmc:*` permission
  // the access currently has and overlay the non-machinery perms. `:_cmc:*`
  // entries in the supplied set are ignored (the plugin owns these), and so
  // are `forcedStreams` entries (the server's, kept from the grant below).
  const userFacing = newPermissions.filter((p) => !isServerOwned(p));
  const acc = accessList.find((a) => a?.id === accessId);
  // Relationship reach is never handed to the requester by a scope change
  // (refused at write; again here for a trigger written before the rule or
  // replayed): only a grant that already holds it keeps it.
  if (validators.grantsRelationshipReach(userFacing) && !validators.grantsRelationshipReach(acc?.permissions)) {
    return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_FEATURE_REFUSED, detail: { accessId } };
  }
  // The counterparty could not be told: the grant is not changed either (the
  // owner may still change or delete the access itself).
  const notAllowed = relationshipHostFailure(deps, userId, acc);
  if (notAllowed != null) return notAllowed;
  const machinery = Array.isArray(acc?.permissions) ? acc.permissions.filter(isCmcMachinery) : [];
  const mergedPerms = [...userFacing, ...machinery];

  // Chain check (defense in depth): the api-server's accesses.update
  // route runs the equivalent `canUpdateAccess` + `canCreateAccess`
  // permission-subset checks in applyPrerequisitesForUpdate. The
  // mall.accesses.update path bypasses them. Personal tokens
  // short-circuit both to true; non-personal tokens are blocked by
  // cmcAcceptAccessGateHook at events.create already, so this re-check
  // closes the bypass for any path that reaches the handler without
  // the gate. A retry-loop re-dispatch has no live request: the writer is
  // the account's access named by the trigger's `createdBy`, judged as it
  // is now, and a writer gone or expired since is refused (as handleRevoke
  // does). Skipped only when neither is there (unit-test dispatch with
  // mocked deps): the gate is the primary guard.
  let triggerAccess: ScopeUpdateJudge | undefined = deps.triggerAccess;
  if (triggerAccess == null && deps.retryContext != null) {
    const revokeMod = handleRevokeMod();
    const factory = deps.accessLogicFor as Parameters<typeof revokeMod.replayWriterOf>[3];
    const replayed = await revokeMod.replayWriterOf(userId, accessList, triggerEvent.createdBy, factory) as unknown as ScopeUpdateJudge | null;
    if (replayed?.canUpdateAccess == null || replayed?.canCreateAccess == null) {
      return {
        ok: false,
        reason: CmcErrorIds.INSUFFICIENT_PERMISSIONS,
        detail: {
          accessId,
          canUpdate: false,
          canGrant: false,
          message: 'the access that wrote the trigger is gone or expired: its replay is not applied',
        },
      };
    }
    triggerAccess = replayed;
  }
  if (triggerAccess?.canUpdateAccess != null && triggerAccess?.canCreateAccess != null) {
    let canUpdate = true;
    let canGrant = true;
    try {
      canUpdate = await triggerAccess.canUpdateAccess({ id: accessId, type: 'shared' });
    } catch (_e) { canUpdate = false; }
    try {
      // May append the granting access's narrower entries to mergedPerms,
      // which is the array written below.
      canGrant = await triggerAccess.canCreateAccess({ type: 'shared', permissions: mergedPerms });
    } catch (_e) { canGrant = false; }
    if (!canUpdate || !canGrant) {
      return {
        ok: false,
        reason: CmcErrorIds.INSUFFICIENT_PERMISSIONS,
        detail: {
          accessId,
          canUpdate,
          canGrant,
          message: canUpdate
            ? 'trigger-writing access cannot grant the proposed new permissions'
            : 'trigger-writing access cannot update the target counterparty access',
        },
      };
    }
  }

  // Account-stream rules of accesses.update (hidden or unknown account
  // streams, the account root or an account field above `read`): a collector's
  // request supplies the set, and mall.accesses.update applies none of them.
  // Runs on every dispatch, with or without triggerAccess: a retry replays
  // the trigger without it, and must reach the same refusal.
  const accountStreamsRefusal = await validators.accountStreamPermissionsError(mergedPerms);
  if (accountStreamsRefusal != null) {
    return {
      ok: false,
      reason: CmcErrorIds.OFFER_INVALID_PERMISSIONS,
      detail: { accessId, message: accountStreamsRefusal.message, data: accountStreamsRefusal.data ?? null },
    };
  }

  // The grant's forced streams are server-owned: the new set keeps them (next
  // to the writer's, which the chain check may have added), whoever wrote the
  // trigger, as accesses.update keeps them. Dropping one would widen the
  // grant's event reads.
  for (const entry of (Array.isArray(acc?.permissions) ? acc.permissions : []) as PermissionList) {
    if (isForcedStreamsEntry(entry) && !mergedPerms.some((p) => isDeepStrictEqual(p, entry))) mergedPerms.push(entry);
  }

  // The update is wrapped in runWithSuppression so the accesses.update
  // post-hook does NOT also notify the peer: this handler is the
  // authoritative notifier for the change.
  let updated: AccessLike | null | undefined;
  try {
    await accessesUpdateHookMod.runWithSuppression(async () => {
      const writer = writerOf(triggerEvent.createdBy, accessList);
      updated = await deps.mall.accesses.update(userId, {
        id: accessId,
        update: { permissions: mergedPerms, ...(writer != null ? { modifiedBy: writer.ref } : {}) },
        ...(writer?.serial != null ? { modifiedBySerial: writer.serial } : {}),
        ...(target.expectedSerial !== undefined ? { expectedSerial: target.expectedSerial } : {}),
      });
    });
  } catch (err: unknown) {
    // Changed by another writer since the list was read.
    if ((err as { id?: unknown })?.id === 'stale-resource') {
      return {
        ok: false,
        reason: CmcErrorIds.SCOPE_UPDATE_TARGET_STALE,
        detail: { accessId: content.accessId, currentSerial: (err as { currentSerial?: number | null }).currentSerial ?? null },
      };
    }
    // Deleted since the list was read.
    if ((err as { id?: unknown })?.id === 'unknown-resource') {
      return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_TARGET_NOT_COUNTERPARTY, detail: { accessId: content.accessId ?? accessId } };
    }
    return {
      ok: false,
      reason: CmcErrorIds.SCOPE_UPDATE_LOCAL_APPLY_FAILED,
      detail: { accessId, message: String((err as Error)?.message || err) },
    };
  }

  // The accesses the counterparty made through the grant are narrowed with
  // it; one that could not be keeps the reach just withdrawn: not done. A
  // retry writes the same set (no new version) and narrows them again.
  const narrowingFailed = (updated as { narrowingFailed?: unknown } | null | undefined)?.narrowingFailed;
  if (Array.isArray(narrowingFailed) && narrowingFailed.length > 0) {
    return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_NARROWING_INCOMPLETE, detail: { accessId, accessIds: narrowingFailed } };
  }

  // Reach off with the permission change: the grant loses the feature and its
  // reach children are deleted before the requesting side is told.
  if (turnsReachOff && acc != null) {
    const off = await reachOffMod.applyAcceptingSideReachOff(userId, acc, accessList, deps);
    if (off.childrenNotDeleted.length > 0 || off.relistFailed) {
      return { ok: false, reason: CmcErrorIds.SCOPE_UPDATE_REACH_CHILDREN_LEFT, detail: { accessId, accessIds: off.childrenNotDeleted } };
    }
  }

  // Record the outcome on the trigger BEFORE delivery: the content is both
  // what gets persisted (completed or failed) and what the collector
  // receives. A delivery failure after this point leaves a truthful
  // `applied: true` on a failed trigger; a retry only delivers again.
  content.accessId = accessId;
  // The grant's current id, as accesses.get returns it.
  content.accessRef = serializeAccessRef({ base: accessId, serial: updated?.serial ?? acc?.serial ?? null });
  content.newPermissions = userFacing;
  content.applied = true;
  if (target.requestEvent != null) {
    await stampScopeRequest(userId, target.requestEvent, 'accepted', triggerEvent.id, deps);
  }
  await persistTriggerOutcome(userId, triggerEvent, deps);

  const delivered = await handleSystemEvent(params);
  if (!delivered.ok) return delivered;
  return { ...delivered, accessId, newPermissions: userFacing, applied: true };
}

export {
  COLLECTOR_STREAM_ID_RE,
  SYSTEM_EVENT_TYPES,
  parseCollectorStreamId,
  deliverSystemToPeer,
  handleSystemEvent,
  handleSystemAlert,
  handleSystemAck,
  handleSystemScopeRequest,
  handleSystemScopeUpdate,
};
