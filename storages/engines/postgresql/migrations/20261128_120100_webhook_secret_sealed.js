/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
'use strict';

/**
 * Webhook signing secrets at rest: the `secret` column holds the secret
 * sealed with the access-token protection (bound to the account) instead of
 * in clear. This seals the secrets written before; every pass of the start
 * seals one found in clear again (a previous image ran since). No schema
 * change.
 *
 * Idempotent.
 */
module.exports = {
  async up (context) {
    const { protectTokensAtRest } = require('../src/tokensAtRest.ts');
    const res = await protectTokensAtRest(context.db);
    context.logger?.info?.('webhook secrets at rest: ' + res.webhookSecrets + ' secrets sealed');
    return res;
  }
};
