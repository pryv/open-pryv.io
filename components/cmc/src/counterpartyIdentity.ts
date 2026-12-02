/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: the counterparty's identity, bound to its endpoint.
 *
 * A peer names itself in content it writes: the offer (`requesterUsername`,
 * `requesterHost`) on the accepter side, the accept (`from`) on the requester
 * side. That claim is taken only once the injected verifier
 * (`deps.verifyCounterparty`, business/src/outbound/peerIdentity.ts) has
 * found that the endpoint the traffic uses (the capability URL, the granted
 * `apiEndpoint`) is the one the claimed host's platform gives that user.
 * Without a verifier every claim is refused (fail closed).
 *
 * The endpoint the identity was verified on is recorded on the relationship
 * access (`clientData.cmc.counterparty.verifiedEndpoint`, no token): a later
 * back-channel must come from it, and an older grant is ended as replaced
 * only by a newer grant of the same endpoint.
 */

import { endpointIdentity } from 'business/src/outbound/peerIdentity.ts';
import { CmcErrorIds } from './errorIds.ts';
import { peerEndpointOf } from './peerEndpoints.ts';
import type { CmcAccessLike, CounterpartyVerdict, VerifyCounterparty, CmcLogger } from './_types.ts';

type Failure = { ok: false; reason: string; detail: Record<string, unknown> };

// The plugin's unit suites stand for a wired core with a stub (set once in
// their setup file). Module state only: no config key or API reaches it.
let verifierForTests: VerifyCounterparty | null = null;

/** Tests only: the verifier used when the deps carry none; `null` restores the refusal. */
function setVerifierForTests (fn: VerifyCounterparty | null): void {
  verifierForTests = fn;
}

/** Run the injected verifier; refused without one, unavailable when it throws. */
async function verifyCounterparty (
  deps: { verifyCounterparty?: VerifyCounterparty; logger?: CmcLogger },
  params: { claimed: { username?: unknown; host?: unknown }; endpoint: string; hostCandidates?: string[] }
): Promise<CounterpartyVerdict> {
  const claimed = { username: params.claimed?.username ?? null, host: params.claimed?.host ?? null };
  const verifier = typeof deps.verifyCounterparty === 'function' ? deps.verifyCounterparty : verifierForTests;
  if (verifier == null) {
    return { ok: false, reason: 'unverified', cause: 'no-verifier', detail: { claimed, cause: 'no-verifier' } };
  }
  try {
    return await verifier(params);
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/counterpartyIdentity: the verifier threw', { error: String((err as Error)?.message || err) });
    return { ok: false, reason: 'unavailable', cause: 'service-info-unreachable', detail: { claimed, cause: 'service-info-unreachable' } };
  }
}

/** The handler failure for a verdict that is not ok. */
function failureOf (verdict: Exclude<CounterpartyVerdict, { ok: true }>): Failure {
  return {
    ok: false,
    reason: verdict.reason === 'unavailable' ? CmcErrorIds.COUNTERPARTY_VERIFICATION_UNAVAILABLE : CmcErrorIds.COUNTERPARTY_UNVERIFIED,
    detail: { cause: verdict.cause, ...(verdict.detail ?? {}) },
  };
}

/**
 * The endpoint identity a relationship access names for its counterparty:
 * the verified one, else the recorded endpoint (the token-bearing one, else
 * its token-less form); null when it names none.
 */
function recordedEndpointIdentity (access: CmcAccessLike | null | undefined): string | null {
  const cp = access?.clientData?.cmc?.counterparty;
  if (typeof cp?.verifiedEndpoint === 'string' && cp.verifiedEndpoint.length > 0) return endpointIdentity(cp.verifiedEndpoint);
  return endpointIdentity(peerEndpointOf(access, 'counterparty') ?? cp?.apiEndpoint);
}

export {
  verifyCounterparty,
  setVerifierForTests,
  failureOf,
  recordedEndpointIdentity,
  endpointIdentity,
};
