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
 *     through its relationship access, `createPeerHostAccessGateHook` the
 *     accesses it creates through it;
 *   - outbound.requestPeer is the net under every delivery.
 *
 * A relationship that exists with such a host stays readable and revocable:
 * nothing here applies to a revocation, either way.
 *
 * Without a policy wired a check refuses (fail closed), like the identity
 * check without a verifier.
 */

import * as C from './constants.ts';
import { CmcErrorIds } from './errorIds.ts';
import { truncated } from 'business/src/outbound/peerIdentity.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';
import type { CmcLogger } from './_types.ts';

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
type HookContext = {
  newEvent?: { streamIds?: string[]; type?: string } | null;
  user?: { id?: string };
  access?: { id?: string; clientData?: { cmc?: { role?: string; counterparty?: { host?: unknown } } } } | null;
};
type HookNext = (err?: unknown) => void;
type Hook = (context: HookContext, params: unknown, result: unknown, next: HookNext) => void;
type HookDeps = { errors: ErrorFactory; peerPolicy: PeerHostPolicy; logger?: CmcLogger };

/** The refusal of an act of the calling relationship access, null when there is none. */
function callerRefusal (deps: HookDeps, context: HookContext): Error | null {
  if (!deps.peerPolicy.active) return null;
  const cmc = context?.access?.clientData?.cmc;
  if (typeof cmc?.role !== 'string' || !C.RELATIONSHIP_ROLES.includes(cmc.role)) return null;
  const failure = peerHostFailure(deps, cmc.counterparty?.host, { userId: context?.user?.id ?? '', stage: 'relationship', direction: 'inbound' });
  if (failure == null) return null;
  return deps.errors.forbidden('This platform does not exchange with the counterparty\'s platform', { id: failure.reason, ...failure.detail });
}

/**
 * events.create / events.update: what a counterparty of a host that is not
 * allowed writes in `:_cmc:` through its relationship access is refused
 * (403). Its revoke is not: it is enforced as always.
 */
function createPeerHostGateHook (deps: HookDeps): Hook {
  return function cmcPeerHostGate (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null || event.type === C.ET_REVOKE) return next();
    const inCmc = (Array.isArray(event.streamIds) ? event.streamIds : [])
      .some((id) => typeof id === 'string' && C.isCmcStreamId(id));
    if (!inCmc) return next();
    const refusal = callerRefusal(deps, context);
    return refusal == null ? next() : next(refusal);
  };
}

/** accesses.create: the same for an access made through a relationship access (a group's member access). */
function createPeerHostAccessGateHook (deps: HookDeps): Hook {
  return function cmcPeerHostAccessGate (context, _params, _result, next) {
    const refusal = callerRefusal(deps, context);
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
