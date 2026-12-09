/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global it, describe, before */
const assert = require('node:assert');
const { promisify } = require('node:util');
const cuid = require('cuid');
const storage = require('storage');

/**
 * `clearCollection` (what the test fixtures' `cleanEverything` calls) empties
 * the cross-user tables too, on every engine.
 */
describe('[SCLC] storage layer clearCollection of the shared tables', function () {
  let storageLayer;
  const call = (obj, method, ...args) => promisify(obj[method].bind(obj))(...args);

  before(async () => {
    await storage.userLocalDirectory.init();
    storageLayer = await storage.getStorageLayer();
  });

  it('[SCL1] sessions and password reset requests are gone after clearCollection', async function () {
    const username = 'scl-' + cuid().slice(-10);
    const sessionId = await call(storageLayer.sessions, 'generate', { username, appId: 'scl-app' }, null);
    const resetToken = await call(storageLayer.passwordResetRequests, 'generate', username);
    assert.ok(await call(storageLayer.sessions, 'get', sessionId) != null, 'session stored');
    assert.ok(await call(storageLayer.passwordResetRequests, 'get', resetToken, username) != null, 'reset request stored');

    await storageLayer.clearCollection('sessions');
    await storageLayer.clearCollection('password_resets');

    assert.ok(await call(storageLayer.sessions, 'get', sessionId) == null, 'session must be cleared');
    assert.ok(await call(storageLayer.passwordResetRequests, 'get', resetToken, username) == null, 'reset request must be cleared');
  });
});
