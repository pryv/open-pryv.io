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

import { endpointIdentity, truncated } from 'business/src/outbound/peerIdentity.ts';
import { CmcErrorIds } from './errorIds.ts';
import { peerEndpointOf } from './peerEndpoints.ts';
import * as outbound from './outbound.ts';
import { peerJsonProblem } from './peerJson.ts';
import type { CmcAccessLike, CounterpartyVerdict, VerifyCounterparty, CmcLogger } from './_types.ts';

type Failure = { ok: false; reason: string; detail: Record<string, unknown> };

// The plugin's unit suites stand for a wired core with a stub (set once in
// their setup file). Module state only: no config key or API reaches it, and
// it is ignored outside `NODE_ENV=test` (the seam is the fail-open of a
// security check).
let verifierForTests: VerifyCounterparty | null = null;

/** Tests only (`NODE_ENV=test`, else a no-op): the verifier used when the deps carry none; `null` restores the refusal. */
function setVerifierForTests (fn: VerifyCounterparty | null): void {
  if (process.env.NODE_ENV !== 'test') return;
  verifierForTests = fn;
}

/** Run the injected verifier; refused without one, unavailable when it throws. */
async function verifyCounterparty (
  deps: { verifyCounterparty?: VerifyCounterparty; logger?: CmcLogger },
  params: { claimed: { username?: unknown; host?: unknown }; endpoint: string; hostCandidates?: string[] }
): Promise<CounterpartyVerdict> {
  const claimed = { username: truncated(params.claimed?.username), host: truncated(params.claimed?.host) };
  const verifier = typeof deps.verifyCounterparty === 'function'
    ? deps.verifyCounterparty
    : (process.env.NODE_ENV === 'test' ? verifierForTests : null);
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

// ---- the granted access is ours (requester side) ----

/**
 * Endpoint equality names the account, not the token: a holder of an invite
 * link could name an account on that account's real endpoint with a grant the
 * account gave the holder. Before a relationship is recorded or re-paired, the
 * requester's core therefore reads `access-info` with the granted token and
 * requires the access to be the one the accepter's core minted for THIS
 * account: `clientData.cmc.role` the expected one (`counterparty`, `member`
 * for a membership), `clientData.cmc.counterparty` this account's identity
 * (as every release of the plugin stamps it on the grant it mints), the
 * invite's scope when both sides name one, and the account it opens (when
 * `access-info` names it) the named accepter.
 */
type GrantVerdict =
  | { ok: true }
  | { ok: false; reason: 'mismatch' | 'unavailable'; cause: string; detail?: Record<string, unknown> };
type ConfirmGrant = (params: {
  grantedApiEndpoint: string;
  requester: { username: string; host: string };
  accepter: { username: string; host: string };
  role: string;
  // The invite's scope as this side's own offer copy names it; compared with
  // the grant's when both are known (a grant is bound to its invite, not
  // only to the two accounts).
  scopeStreamId?: string | null;
}) => Promise<GrantVerdict>;
type GrantFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal; redirect?: string }) =>
Promise<{ status: number; json?: () => Promise<unknown>; text?: () => Promise<string> }>;

const GRANT_CHECK_TIMEOUT_MS = 10_000;

/** A host as compared here: lower case, one trailing dot removed, port kept. */
function comparableHost (host: string): string {
  const h = host.trim().toLowerCase();
  return h.endsWith('.') ? h.slice(0, -1) : h;
}

/**
 * Whether the identity stamped on a grant is exactly `b`: usernames equal
 * (lower case), hosts equal (`comparableHost`). Not the counterparty slug,
 * which is lossy (it drops the port and maps every `.` to `-`, so
 * `bob@a.b-c` and `bob@a-b.c` share one): a different identity must never
 * pass for this account.
 */
function sameIdentity (a: { username?: unknown; host?: unknown } | null | undefined, b: { username: string; host: string }): boolean {
  if (typeof a?.username !== 'string' || typeof a?.host !== 'string') return false;
  return a.username.toLowerCase() === b.username.toLowerCase() && comparableHost(a.host) === comparableHost(b.host);
}

/** The production confirmer: `GET <grant>/access-info` through the guarded peer fetch. */
function createGrantConfirmer (opts: { fetch: GrantFetch; timeoutMs?: number }): ConfirmGrant {
  return async function confirmGrant ({ grantedApiEndpoint, requester, accepter, role, scopeStreamId }) {
    const mismatch = (cause: string, extra: Record<string, unknown> = {}): GrantVerdict =>
      ({ ok: false, reason: 'mismatch', cause, detail: { cause, ...extra } });
    let token: string;
    let base: string;
    try {
      ({ token, base } = outbound.parseApiEndpoint(grantedApiEndpoint));
    } catch (_e) {
      return mismatch('invalid-endpoint');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? GRANT_CHECK_TIMEOUT_MS);
    let res: Awaited<ReturnType<GrantFetch>>;
    try {
      res = await opts.fetch(base + 'access-info', { method: 'GET', headers: { authorization: token, accept: 'application/json' }, signal: controller.signal, redirect: 'error' });
    } catch (err: unknown) {
      const e = err as { code?: unknown; kind?: unknown; message?: unknown };
      if (e?.code === 'EPEERREFUSED') return mismatch('destination-refused', { kind: String(e.kind ?? 'refused') });
      return { ok: false, reason: 'unavailable', cause: 'unreachable', detail: { cause: 'unreachable' } };
    } finally {
      clearTimeout(timer);
    }
    // A 404 is more often a proxy or a core starting up than an answer about
    // the token (a deleted access answers 401 / 403): retried like a 5xx.
    if (res.status >= 500 || res.status === 408 || res.status === 429 || res.status === 404) {
      return { ok: false, reason: 'unavailable', cause: 'http-' + res.status, detail: { cause: 'http-' + res.status } };
    }
    // 401 / 403 and the other 4xx: the token opens nothing there (a dead or foreign token).
    if (res.status < 200 || res.status >= 300) return mismatch('token-invalid', { status: res.status });
    let body: { clientData?: { cmc?: { role?: unknown; counterparty?: unknown; scopeStreamId?: unknown } }; user?: { username?: unknown } } | null;
    try {
      body = typeof res.json === 'function' ? await res.json() as typeof body : JSON.parse(await res.text!()) as typeof body;
    } catch (_e) {
      return { ok: false, reason: 'unavailable', cause: 'not-json', detail: { cause: 'not-json' } };
    }
    // An answer holding text that cannot be stored (a lone UTF-16 surrogate, a
    // NUL) or nested too deep is an unreadable answer too (peerJson.ts).
    if (peerJsonProblem(body) != null) {
      return { ok: false, reason: 'unavailable', cause: 'not-valid-json-text', detail: { cause: 'not-valid-json-text' } };
    }
    const cmc = body?.clientData?.cmc;
    if (cmc?.role !== role) return mismatch('role', { role: typeof cmc?.role === 'string' ? cmc.role : null, expected: role });
    if (!sameIdentity(cmc.counterparty as { username?: unknown; host?: unknown } | null, requester)) return mismatch('not-for-this-account');
    // The grant's scope (stamped since 2.0.0-rc.12, the offer's origin
    // stream) against the invite's, when both are known.
    if (typeof scopeStreamId === 'string' && typeof cmc.scopeStreamId === 'string' && cmc.scopeStreamId !== scopeStreamId) {
      return mismatch('other-scope');
    }
    // `access-info` reports an access's alias in place of the username; a
    // consent grant never has one (the plugin mints it through the mall, and
    // `accesses.update` refuses `alias`), so the name is the account's.
    const opened = body?.user?.username;
    if (typeof opened === 'string' && opened.toLowerCase() !== accepter.username.toLowerCase()) return mismatch('other-account');
    return { ok: true };
  };
}

let grantConfirmerForTests: ConfirmGrant | null = null;

/** Tests only (`NODE_ENV=test`, else a no-op): the confirmer used when the deps carry none; `null` restores the refusal. */
function setGrantConfirmerForTests (fn: ConfirmGrant | null): void {
  if (process.env.NODE_ENV !== 'test') return;
  grantConfirmerForTests = fn;
}

/** Run the injected confirmer; refused without one, unavailable when it throws. */
async function confirmGrant (deps: { confirmGrant?: ConfirmGrant; logger?: CmcLogger }, params: Parameters<ConfirmGrant>[0]): Promise<GrantVerdict> {
  const confirmer = typeof deps.confirmGrant === 'function'
    ? deps.confirmGrant
    : (process.env.NODE_ENV === 'test' ? grantConfirmerForTests : null);
  if (confirmer == null) return { ok: false, reason: 'mismatch', cause: 'no-confirmer', detail: { cause: 'no-confirmer' } };
  try {
    return await confirmer(params);
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/counterpartyIdentity: the grant check threw', { error: String((err as Error)?.message || err) });
    return { ok: false, reason: 'unavailable', cause: 'threw', detail: { cause: 'threw' } };
  }
}

/** The handler failure for a grant verdict that is not ok. */
function grantFailureOf (verdict: Exclude<GrantVerdict, { ok: true }>): Failure {
  return {
    ok: false,
    reason: verdict.reason === 'unavailable' ? CmcErrorIds.INCOMING_ACCEPT_GRANT_UNREADABLE : CmcErrorIds.INCOMING_ACCEPT_GRANT_MISMATCH,
    detail: { cause: verdict.cause, ...(verdict.detail ?? {}) },
  };
}

export {
  createGrantConfirmer,
  setGrantConfirmerForTests,
  confirmGrant,
  grantFailureOf,
  verifyCounterparty,
  setVerifierForTests,
  failureOf,
  recordedEndpointIdentity,
  endpointIdentity,
  sameIdentity,
  comparableHost,
};
export type { ConfirmGrant, GrantVerdict };
