/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');

const { Platform } = require('../../src/Platform.ts');

/**
 * Two levels of reserved usernames: the names the platform routes itself
 * (a host it answers, a path it serves) and the larger word list kept out
 * of new registrations. A restore refuses only the first kind.
 */
describe('[PLRR] reserved usernames: routing names vs the word list', () => {
  it('[PLRR1] the names the platform routes are routing-reserved, whatever their length or case', () => {
    const platform = new Platform();
    for (const name of ['reg', 'access', 'mfa', 'lsc', 'LSC', 'users', 'oauth2', 'system', 'adapter', 'Adapter', 'pryv', 'pryvsupport', 'PryvSupport']) {
      assert.equal(platform.isUsernameRoutingReserved(name), true, name);
      assert.equal(platform.isUsernameInReservedList(name), true, name);
    }
  });

  it('[PLRR2] a word of the list that the platform does not route is listed but not routing-reserved', () => {
    const platform = new Platform();
    for (const name of ['summer', 'john', 'health']) {
      assert.equal(platform.isUsernameInReservedList(name), true, name);
      assert.equal(platform.isUsernameRoutingReserved(name), false, name);
    }
    assert.equal(platform.isUsernameRoutingReserved('firstuser'), false);
  });

  it('[PLRR3] the id of the administration trail is refused as a new username, not routing-reserved', () => {
    const platform = new Platform();
    for (const name of ['platform-trail', 'Platform-Trail']) {
      assert.equal(platform.isUsernameReserved(name), true, name);
      assert.equal(platform.isUsernameInReservedList(name), true, name);
      assert.equal(platform.isUsernameRoutingReserved(name), false, 'a restore of such an account is not refused: ' + name);
    }
    assert.equal(platform.isUsernameReserved('platform-trails'), false);
  });

  it('[PLRR4] the first segments of the account routes are refused as new usernames, not routing-reserved', () => {
    const platform = new Platform();
    const segments = ['access-info', 'accesses', 'account', 'audit', 'auth', 'delegations', 'events', 'mfa', 'oauth-apps',
      'oauth-publisher', 'profile', 'service', 'shared-secrets', 'streams', 'webhooks'];
    for (const name of [...segments, 'Events']) {
      assert.equal(platform.isUsernameReserved(name), true, name);
      assert.equal(platform.isUsernameInReservedList(name), true, name);
    }
    for (const name of ['accesses', 'events', 'shared-secrets', 'webhooks']) {
      assert.equal(platform.isUsernameRoutingReserved(name), false, 'a restore of such an account is not refused: ' + name);
    }
    assert.equal(platform.isUsernameReserved('webhooks-of-mine'), false);
  });

  it('[PLRR5] what a mail template prints for a variable it is not given is refused as a new username, not routing-reserved', () => {
    const platform = new Platform();
    for (const name of ['undefined', 'Undefined', 'null']) {
      assert.equal(platform.isUsernameReserved(name), true, name);
      assert.equal(platform.isUsernameRoutingReserved(name), false, 'an account that holds it keeps its host: ' + name);
    }
    assert.equal(platform.isUsernameReserved('undefined-x'), false);
  });
});
