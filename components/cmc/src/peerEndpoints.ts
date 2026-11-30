/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The peer endpoints of a relationship access: the token-bearing URLs at
 * which this core calls the other account. They live in the server-only
 * property `peerEndpoints` of the access (sealed at rest by the storage,
 * never returned by the API); `clientData.cmc` names the same endpoints
 * without their token (`counterparty.apiEndpoint`, `backChannelApiEndpoint`).
 *
 *   counterparty  the requester side's data grant on the accepter's account
 *                 (requester), the requester's back-channel (accepter)
 *   backChannel   the requester's back-channel, on the accepter's data grant
 *
 * Every CMC reader and writer goes through these accessors.
 */

import { getLogger } from '@pryv/boiler';
import type { CmcAccessLike } from './_types.ts';
import { hasUrlUserinfo, normalizedPeerEndpoints, peerEndpointNamedBy, withoutUserinfo } from 'storages/interfaces/_shared/peerEndpoints.ts';
import type { PeerEndpoints, PeerEndpointKind } from 'storages/interfaces/_shared/peerEndpoints.ts';

/** Accesses whose mismatching stored endpoint was logged by this process (once each, bounded). */
const mismatchLogged = new Set<string>();
function logMismatchOnce (accessId: unknown, kind: PeerEndpointKind): void {
  const key = JSON.stringify([accessId, kind]);
  if (mismatchLogged.has(key)) return;
  if (mismatchLogged.size >= 10000) mismatchLogged.clear();
  mismatchLogged.add(key);
  try {
    getLogger('cmc:peer-endpoints').error('access ' + JSON.stringify(accessId) + ': its stored ' + kind +
      ' peer endpoint names another endpoint than its clientData.cmc: not used');
  } catch (_e) { /* logger not initialised (unit context) */ }
}

/**
 * The token-bearing endpoint of `kind`, undefined when the access has none
 * (channel not established, or a stored value that did not open). The
 * storage seals the value bound to the access row, so a value copied from
 * another access does not open; as a second line, a stored value is used
 * only when, without its token, it is the endpoint `clientData.cmc` names
 * (which the access integrity covers), else it is not used (logged, ids
 * only). An access not converted yet still holds it in `clientData`: read
 * from there then.
 */
function peerEndpointOf (access: (Pick<CmcAccessLike, 'peerEndpoints' | 'clientData'> & { id?: unknown }) | null | undefined, kind: PeerEndpointKind): string | undefined {
  if (access == null) return undefined;
  const cmc = access.clientData?.cmc;
  const named = kind === 'counterparty' ? cmc?.counterparty?.apiEndpoint : cmc?.backChannelApiEndpoint;
  const stored = access.peerEndpoints?.[kind];
  if (typeof stored === 'string' && stored.length > 0) {
    if (peerEndpointNamedBy(access.clientData, kind, stored)) return stored;
    logMismatchOnce(access.id, kind);
    return undefined;
  }
  return hasUrlUserinfo(named) ? named : undefined;
}

/** The endpoint to call the peer of a relationship: `counterparty`, else `backChannel`. */
function peerApiEndpointOf (access: Pick<CmcAccessLike, 'peerEndpoints' | 'clientData'> | null | undefined): string | undefined {
  return peerEndpointOf(access, 'counterparty') ?? peerEndpointOf(access, 'backChannel');
}

/**
 * The `peerEndpoints` to write on `access` (null for a new one) with the
 * given endpoints set: the others it holds are kept. On update PostgreSQL
 * replaces the property and SQLite merges it one level: a writer that drops
 * one kind writes the whole value with that kind set to null (both engines
 * then store it without).
 */
function withPeerEndpoints (access: Pick<CmcAccessLike, 'peerEndpoints' | 'clientData'> | null | undefined, set: PeerEndpoints): PeerEndpoints {
  const out: PeerEndpoints = {};
  for (const kind of ['counterparty', 'backChannel'] as const) {
    const current = peerEndpointOf(access, kind);
    if (current != null) out[kind] = current;
  }
  return Object.assign(out, normalizedPeerEndpoints(set) ?? {});
}

/** The form of an endpoint kept in `clientData.cmc`: without its token. */
function clientDataEndpoint (apiEndpoint: string): string {
  return withoutUserinfo(apiEndpoint);
}

export {
  peerEndpointOf,
  peerApiEndpointOf,
  withPeerEndpoints,
  clientDataEndpoint
};
export type { PeerEndpoints, PeerEndpointKind };
