/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
'use strict';

/**
 * Peer endpoints of consent relationships: a partial index over the rows
 * whose `clientData.cmc` still holds a token-bearing endpoint, empty in steady
 * state, like `idx_access_token_clear`. Every start pass probes for such rows
 * (a pass interrupted after a rollback and re-upgrade); without it the probe
 * reads the whole `accesses` table (the planner walks the primary key: about
 * half a second per million rows measured). The predicate is the probe's
 * own constant, so the two cannot drift. One table read to build it.
 *
 * Idempotent.
 */
module.exports = {
  async up (context) {
    const { CLEAR_PEER_ENDPOINTS_WHERE } = require('../src/user/AccessesPG.ts');
    await context.db.query('CREATE INDEX IF NOT EXISTS idx_access_peer_clear ON accesses(user_id, id) WHERE ' + CLEAR_PEER_ENDPOINTS_WHERE);
    await context.db.query('ANALYZE accesses');
  }
};
