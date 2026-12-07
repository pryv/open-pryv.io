/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [CVOB] The OAuth switches the boot validation refuses when they are not a
 * boolean: `oauth.audienceBoundSessions` (a security switch: an unreadable
 * value must never mean off) and `oauth.perUserIssuer`. The boot validation
 * (config/plugins/config-validation.js, run by the API server's config load)
 * stops the process on any problem it returns.
 */

const assert = require('node:assert/strict');
const { validate } = require('../../../config/plugins/config-validation.js');

/** A config with mail off (no unrelated problem) plus the given values. */
function config (values) {
  const all = { services: { email: { enabled: false } }, auth: { adminAccessKey: 'admin-key-'.repeat(4) }, ...values };
  const get = (key) => key == null ? all : key.split(':').reduce((node, seg) => (node == null ? undefined : node[seg]), all);
  return { get, getScopeAndValue: (key) => ({ value: get(key), scope: 'override-file', info: '' }) };
}

const problemsAt = async (values, path) => (await validate(config(values))).filter((p) => p.path?.join('.') === path);

describe('[CVOB] OAuth boolean switches refused at boot', () => {
  it('[CVOB1] oauth.audienceBoundSessions: a value that is not a boolean refuses the boot; booleans, their strings and unset pass', async () => {
    for (const value of ['yes', 'on', 1, 0, 'off']) {
      const p = await problemsAt({ oauth: { audienceBoundSessions: value } }, 'oauth.audienceBoundSessions');
      assert.equal(p.length, 1, JSON.stringify(value));
      assert.match(p[0].message, /true or false is expected/);
    }
    for (const value of [true, false, 'true', 'FALSE', undefined]) {
      assert.deepEqual(await problemsAt({ oauth: { audienceBoundSessions: value } }, 'oauth.audienceBoundSessions'), [], JSON.stringify(value));
    }
  });

  it('[CVOB2] oauth.perUserIssuer: a value that is not a boolean refuses the boot', async () => {
    const p = await problemsAt({ oauth: { perUserIssuer: 'on' } }, 'oauth.perUserIssuer');
    assert.equal(p.length, 1);
    assert.match(p[0].message, /true or false is expected/);
    assert.deepEqual(await problemsAt({ oauth: { perUserIssuer: 'false' } }, 'oauth.perUserIssuer'), []);
  });
});
