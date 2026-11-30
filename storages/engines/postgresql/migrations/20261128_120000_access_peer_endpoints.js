/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
'use strict';

/**
 * Peer endpoints of consent relationships: the token-bearing URLs at which
 * this core calls the other account move out of `clientData.cmc` into the
 * server-only column `peer_endpoints`, one value sealed with the access-token
 * protection. `clientData.cmc` keeps them without their token. The pass
 * rewrites the rows written before (live, deleted, history), their integrity
 * re-hashed in place; the start runs it again whenever access rows were
 * converted (a previous image ran since). No index: nothing queries by these
 * values.
 *
 * Idempotent.
 */
module.exports = {
  async up (context) {
    await context.db.query('ALTER TABLE accesses ADD COLUMN IF NOT EXISTS peer_endpoints TEXT;');
    const { protectTokensAtRest } = require('../src/tokensAtRest.ts');
    const res = await protectTokensAtRest(context.db, { peerEndpoints: true });
    context.logger?.info?.('access peer endpoints at rest: ' + res.peerEndpoints + ' access rows moved to the sealed column');
    return res;
  }
};
