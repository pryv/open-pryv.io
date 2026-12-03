/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: `cmc.allowedPeerHosts` enforced (the policy itself:
 * business/src/outbound/peerAllowList.ts, injected as `deps.peerPolicy`).
 *
 * Both directions, before anything is read from, minted for or sent to a host
 * that is neither this platform's nor listed:
 *   - the handlers check the URL an exchange starts from (`peerUrlFailure`)
 *     and the identity host of the counterparty (`peerHostFailure`);
 *   - `createPeerHostGateHook` refuses what a counterparty writes in `:_cmc:`
 *     through its relationship access or an access it made with it,
 *     `createPeerHostAccessGateHook` the accesses it creates or changes;
 *   - outbound.requestPeer is the net under every delivery.
 *
 * A relationship that exists with such a host stays readable and revocable:
 * a revocation is never refused, either way. The one such a counterparty
 * delivers is taken without the text it carries (`revokeToEnforce`).
 *
 * Without a policy wired a check refuses (fail closed), like the identity
 * check without a verifier.
 */

import * as C from './constants.ts';
import { CmcErrorIds } from './errorIds.ts';
import * as relationshipKey from './relationshipKey.ts';
import { namesEarlierAccept } from './handleIncomingRevoke.ts';
import { truncated } from 'business/src/outbound/peerIdentity.ts';
import { managingAccessBase, SYSTEM_CREATED_BY } from 'business/src/accesses/refs.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';
import type { CmcAccessLike, CmcLogger } from './_types.ts';

// Where an exchange was stopped: the URL of the invite, the identity the
// offer or the accept claims, the endpoint granted, an existing relationship.
type PeerHostStage = 'capability-url' | 'claimed-identity' | 'granted-endpoint' | 'relationship';
type PeerDirection = 'outbound' | 'inbound';
type PeerHostFailure = { ok: false; reason: string; detail: { host: string | null; stage: PeerHostStage } };
type GateDeps = { peerPolicy?: PeerHostPolicy; logger?: CmcLogger };

// The plugin's unit suites stand for a wired core with a stub (set once in
// their setup file); ignored outside `NODE_ENV=test`.
let policyForTests: PeerHostPolicy | null = null;

/** Tests only (`NODE_ENV=test`, else a no-op): the policy used when the deps carry none; `null` restores the refusal. */
function setPeerPolicyForTests (policy: PeerHostPolicy | null): void {
  if (process.env.NODE_ENV !== 'test') return;
  policyForTests = policy;
}

function policyOf (deps: { peerPolicy?: PeerHostPolicy }): PeerHostPolicy | null {
  return deps.peerPolicy ?? (process.env.NODE_ENV === 'test' ? policyForTests : null);
}

/** The host of a URL, for a log line or a failure detail (never its credentials). */
function urlHostOf (url: unknown): string | null {
  try {
    return truncated(new URL(url as string).host);
  } catch (_e) {
    return null;
  }
}

type Where = { userId: string; stage: PeerHostStage; direction: PeerDirection };

function refused (deps: GateDeps, where: Where, host: string | null): PeerHostFailure {
  deps.logger?.warn?.('cmc/peerPolicy: refused, host not in cmc.allowedPeerHosts', { ...where, host });
  return { ok: false, reason: CmcErrorIds.PEER_HOST_NOT_ALLOWED, detail: { host, stage: where.stage } };
}

/** The failure for a counterparty's identity host, null when it is allowed. */
function peerHostFailure (deps: GateDeps, host: unknown, where: Where): PeerHostFailure | null {
  if (policyOf(deps)?.hostAllowed(host) === true) return null;
  return refused(deps, where, truncated(host));
}

/** The failure for a URL an exchange starts from, null when it may be contacted. */
function peerUrlFailure (deps: GateDeps, url: unknown, where: Where): PeerHostFailure | null {
  if (policyOf(deps)?.urlAllowed(url) === true) return null;
  return refused(deps, where, urlHostOf(url));
}

/** Whether `host` may be looked up at all (the host candidates of an offer that names none). */
function isPeerHostAllowed (deps: GateDeps, host: unknown): boolean {
  return policyOf(deps)?.hostAllowed(host) === true;
}

// ---- the write hooks ----

type ErrorFactory = { forbidden: (message?: string, details?: Record<string, unknown>) => Error };
type EventLike = { streamIds?: string[]; type?: string; content?: unknown; time?: number; created?: number; createdBy?: string; modified?: number; modifiedBy?: string };
type CallerCmc = { role?: string; viaAccessId?: unknown; peerAcceptEventId?: unknown; counterparty?: { host?: unknown } };
type CallerAccess = {
  id?: string;
  type?: string;
  createdBy?: unknown;
  permissions?: unknown;
  clientData?: { cmc?: CallerCmc };
};
type HookContext = {
  newEvent?: EventLike | null;
  oldEvent?: unknown;
  uploadedFiles?: unknown;
  user?: { id?: string };
  access?: CallerAccess | null;
};
type HookNext = (err?: unknown) => void;
type Hook = (context: HookContext, params: unknown, result: unknown, next: HookNext) => Promise<void>;
type HookDeps = {
  errors: ErrorFactory;
  peerPolicy: PeerHostPolicy;
  // The account's accesses: a child is judged on the grant it was made through.
  mall: { accesses: { get: (userId: string, query: Record<string, unknown>) => Promise<CmcAccessLike[]> } };
  logger?: CmcLogger;
};

function isRelationshipRole (role: unknown): boolean {
  return typeof role === 'string' && C.RELATIONSHIP_ROLES.includes(role);
}

/** The access a child was made through: its stamp, else the access that created it; null when it is no child. */
function parentIdOf (access: CallerAccess): string | null {
  const cmc = access.clientData?.cmc;
  if (cmc?.role === C.ROLE_MEMBER_CHILD) return typeof cmc.viaAccessId === 'string' ? cmc.viaAccessId : null;
  // A grant (an app access) only ever creates shared accesses.
  if (access.type !== 'shared' || typeof access.createdBy !== 'string' || access.createdBy === SYSTEM_CREATED_BY) return null;
  try {
    return managingAccessBase(access.createdBy);
  } catch (_e) {
    return null;
  }
}

/**
 * The host the calling access acts for: its own counterparty's (a relationship
 * access), or that of the grant it was made through (a child). `null`: an
 * access of the account itself. A stamped child whose grant is not found names
 * no host, which is not allowed.
 */
async function counterpartyOfCaller (deps: HookDeps, context: HookContext): Promise<{ host: unknown } | null> {
  const access = context?.access;
  if (access == null) return null;
  const cmc = access.clientData?.cmc;
  if (isRelationshipRole(cmc?.role)) return { host: cmc?.counterparty?.host };
  const stamped = cmc?.role === C.ROLE_MEMBER_CHILD;
  const parentId = parentIdOf(access);
  if (parentId == null || typeof context.user?.id !== 'string') return stamped ? { host: null } : null;
  const list = await deps.mall.accesses.get(context.user.id, {});
  const parent = (Array.isArray(list) ? list : []).find((a) => a?.id === parentId)?.clientData?.cmc as CallerCmc | undefined;
  if (isRelationshipRole(parent?.role)) return { host: parent?.counterparty?.host };
  return stamped ? { host: null } : null;
}

/** The refusal of an act of a counterparty's access, null when there is none. Throws when its grant cannot be read. */
async function callerRefusal (deps: HookDeps, context: HookContext): Promise<Error | null> {
  if (!deps.peerPolicy.active) return null;
  const caller = await counterpartyOfCaller(deps, context);
  if (caller == null) return null;
  const failure = peerHostFailure(deps, caller.host, { userId: context?.user?.id ?? '', stage: 'relationship', direction: 'inbound' });
  if (failure == null) return null;
  return deps.errors.forbidden('This platform does not exchange with the counterparty\'s platform', { id: failure.reason, ...failure.detail });
}

// An id as any core mints it (`<id>`, `<id>:<serial>` for an updated access).
const ID_RE = /^[A-Za-z0-9_-]{1,40}(:[0-9]{1,9})?$/;

/**
 * The revoke a counterparty of a host that is not allowed delivers, reduced to
 * what the protocol needs to end the relationship it is written through; null
 * when it would end none (a notice of an earlier relationship, an attachment):
 * refused as any other write. Nothing the sender words is kept: no reason, no
 * description, no field of its own, no id that does not read as one.
 */
function revokeToEnforce (context: HookContext): EventLike | null {
  const event = context.newEvent!;
  const access = context.access;
  if (context.oldEvent != null || event.type !== C.ET_REVOKE || !isRelationshipRole(access?.clientData?.cmc?.role)) return null;
  if (event.streamIds?.length !== 1 || event.streamIds[0] !== C.NS_INBOX) return null;
  if (Array.isArray(context.uploadedFiles) && context.uploadedFiles.length > 0) return null;
  const sent = event.content;
  // Not an object: left to the content validation, which refuses it.
  if (sent == null || typeof sent !== 'object' || Array.isArray(sent)) return event;
  const s = sent as Record<string, unknown>;
  if (namesEarlierAccept(s, access!.clientData!.cmc)) return null;
  const isId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);
  const content: Record<string, unknown> = {};
  // Required, and naming the sender's own access: one that does not read as an
  // id is replaced by the access the revoke ends here.
  if (typeof s.accessId === 'string' && s.accessId.length > 0) content.accessId = isId(s.accessId) ? s.accessId : access!.id;
  if (isId(s.acceptEventId)) content.acceptEventId = s.acceptEventId;
  if (typeof s.revokedAt === 'number') content.revokedAt = s.revokedAt;
  if (typeof s.scopeStreamId === 'string' && s.scopeStreamId === relationshipKey.scopeOfAccess(access as never)) content.scopeStreamId = s.scopeStreamId;
  const { streamIds, type, time, created, createdBy, modified, modifiedBy } = event;
  return { streamIds, type, time, content, created, createdBy, modified, modifiedBy };
}

/**
 * events.create / events.update: what a counterparty of a host that is not
 * allowed writes in `:_cmc:` is refused (403), through its relationship access
 * or through an access it made with it. Its revoke, delivered on the inbox, is
 * not: it is enforced as always, without the sender's text.
 */
function createPeerHostGateHook (deps: HookDeps): Hook {
  return async function cmcPeerHostGate (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null) return next();
    const inCmc = (Array.isArray(event.streamIds) ? event.streamIds : [])
      .some((id) => typeof id === 'string' && C.isCmcStreamId(id));
    if (!inCmc) return next();
    let refusal: Error | null;
    try {
      refusal = await callerRefusal(deps, context);
    } catch (err: unknown) {
      return next(err);
    }
    if (refusal == null) return next();
    const revoke = revokeToEnforce(context);
    if (revoke == null) return next(refusal);
    context.newEvent = revoke;
    next();
  };
}

/** accesses.create / accesses.update: the same for an access made or changed through a relationship access (a group's member access). */
function createPeerHostAccessGateHook (deps: HookDeps): Hook {
  return async function cmcPeerHostAccessGate (context, _params, _result, next) {
    let refusal: Error | null;
    try {
      refusal = await callerRefusal(deps, context);
    } catch (err: unknown) {
      return next(err);
    }
    return refusal == null ? next() : next(refusal);
  };
}

export {
  createPeerHostGateHook,
  createPeerHostAccessGateHook,
  peerHostFailure,
  peerUrlFailure,
  isPeerHostAllowed,
  setPeerPolicyForTests,
};
export type { PeerHostStage, PeerHostFailure };
