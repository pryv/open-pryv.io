/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');

/**
 * [AELP] the error log treats a request as an administration one by its path
 * too (`/system/*`, `/reg/admin/*`, `/admin/*` behind the register host), so
 * a request the gate refused is logged without the account it names.
 */
describe('[AELP] administration requests in the error log', function () {
  const { isAdministrationPath } = require('../../../src/middleware/errors.ts');

  it('[AELP1] /system and the register administration routes are administration paths; account routes are not', function () {
    for (const url of ['/system/create-user', '/system/admin/audit?targetUsername=x', '/reg/admin/users/alice', '/admin/servers', '/SYSTEM/users/x']) {
      assert.strictEqual(isAdministrationPath(url), true, url);
    }
    for (const url of ['/users', '/alice/events', '/reg/access', '/reg/alice/check_username', '/systemx', undefined]) {
      assert.strictEqual(isAdministrationPath(url), false, String(url));
    }
  });
});
