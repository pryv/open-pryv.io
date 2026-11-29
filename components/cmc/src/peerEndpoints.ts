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

import { createRequire } from 'node:module';
import type { CmcAccessLike } from './_types.ts';
import type { PeerEndpoints, PeerEndpointKind } from 'storages/interfaces/_shared/peerEndpoints.ts';

const require = createRequire(import.meta.url);
const { hasUrlUserinfo, withoutUserinfo, normalizedPeerEndpoints } =
  require('storages/interfaces/_shared/peerEndpoints.ts') as typeof import('storages/interfaces/_shared/peerEndpoints.ts');

/**
 * The token-bearing endpoint of `kind`, undefined when the access has none
 * (channel not established, or a stored value that did not open). An access
 * not converted yet still holds it in `clientData`: read from there then.
 */
function peerEndpointOf (access: Pick<CmcAccessLike, 'peerEndpoints' | 'clientData'> | null | undefined, kind: PeerEndpointKind): string | undefined {
  if (access == null) return undefined;
  const stored = access.peerEndpoints?.[kind];
  if (typeof stored === 'string' && stored.length > 0) return stored;
  const cmc = access.clientData?.cmc;
  const legacy = kind === 'counterparty' ? cmc?.counterparty?.apiEndpoint : cmc?.backChannelApiEndpoint;
  return hasUrlUserinfo(legacy) ? legacy : undefined;
}

/** The endpoint to call the peer of a relationship: `counterparty`, else `backChannel`. */
function peerApiEndpointOf (access: Pick<CmcAccessLike, 'peerEndpoints' | 'clientData'> | null | undefined): string | undefined {
  return peerEndpointOf(access, 'counterparty') ?? peerEndpointOf(access, 'backChannel');
}

/**
 * The `peerEndpoints` to write on `access` (null for a new one) with the
 * given endpoints set: the others it holds are kept.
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
