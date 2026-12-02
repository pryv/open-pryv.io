/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { getConfigSync } from '@pryv/boiler';
import { peerFetch } from 'business/src/outbound/peerFetch.ts';
import { createPeerIdentityVerifier } from 'business/src/outbound/peerIdentity.ts';
import type { Verifier, PeerFetchLike } from 'business/src/outbound/peerIdentity.ts';
import { selfIdentityHost } from './selfIdentityHost.ts';
import { createGrantConfirmer } from 'cmc/src/counterpartyIdentity.ts';
import type { ConfirmGrant } from 'cmc/src/counterpartyIdentity.ts';

/**
 * The CMC plugin's `verifyCounterparty` dependency (see
 * business/src/outbound/peerIdentity.ts): a counterparty's claimed identity
 * is accepted only on the endpoint its host's platform gives that user. The
 * local identity host is derived exactly as this core stamps its own
 * accounts (`selfIdentityHost`); the config is read on every call. One
 * verifier for the process: the dispatch, the retry loop and the member
 * sweep share it (and its cache of templates).
 */
let shared: Verifier | null = null;

function cmcCounterpartyVerifier (): Verifier {
  if (shared != null) return shared;
  shared = createPeerIdentityVerifier({
    // Through the module function at call time: the test transport seam
    // (setPeerTransportForTests) applies.
    fetch: ((url, init) => peerFetch(url, init as Parameters<typeof peerFetch>[1])) as PeerFetchLike,
    settings: () => {
      const config = getConfigSync();
      const api = config.get('service:api');
      return {
        localHost: selfIdentityHost(config),
        localApi: typeof api === 'string' ? api : null,
        trustedPeers: config.get('cmc:trustedPeers'),
        allowInsecure: config.get('cluster:allowInsecurePeerUrl') === true,
      };
    },
  });
  return shared;
}

/**
 * The CMC plugin's `confirmGrant` dependency (cmc/src/counterpartyIdentity.ts):
 * the requester's core reads `access-info` with a granted token, through the
 * guarded peer fetch, before recording a relationship on it.
 */
let sharedConfirmer: ConfirmGrant | null = null;

function cmcGrantConfirmer (): ConfirmGrant {
  sharedConfirmer ??= createGrantConfirmer({
    fetch: ((url, init) => peerFetch(url, init as Parameters<typeof peerFetch>[1])) as Parameters<typeof createGrantConfirmer>[0]['fetch'],
  });
  return sharedConfirmer;
}

export { cmcCounterpartyVerifier, cmcGrantConfirmer };
