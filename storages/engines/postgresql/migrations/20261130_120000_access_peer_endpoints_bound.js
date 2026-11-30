/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
'use strict';

/**
 * Peer endpoints of consent relationships: the sealed value is bound to the
 * account AND to the access row holding it, so a value copied to another
 * access does not open. Values sealed in the first form (bound to the account
 * only, written by builds made between the two changes and never released)
 * are re-sealed bound to their row when they name the row's endpoints; any
 * other is left and logged. Sealed values cannot be told apart by SQL: a
 * recorded migration, no start probe. No schema change.
 *
 * Idempotent.
 */
module.exports = {
  async up (context) {
    const { rebindPeerEndpointsAtRest } = require('../src/tokensAtRest.ts');
    const res = await rebindPeerEndpointsAtRest(context.db);
    context.logger?.info?.('access peer endpoints at rest: ' + res.peerEndpoints + ' access rows bound to their access' +
      (res.unreadable.length > 0 ? ', ' + res.unreadable.length + ' left (they do not open, see the errors above)' : ''));
    return res;
  }
};
