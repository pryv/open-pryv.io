/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The policy of a core whose `cmc.allowedPeerHosts` is `list` and whose own
 * identity host is `localHost`.
 */
const { createPeerHostPolicy } = require('business/src/outbound/peerAllowList.ts');

function peerPolicyOf (list, localHost = 'own.example.net') {
  return createPeerHostPolicy({
    settings: () => ({ allowedPeerHosts: list, localHost, trustedPeers: [], allowInsecure: false, isPlatformHost: (h) => h === localHost }),
  });
}

module.exports = { peerPolicyOf };
