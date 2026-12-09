/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Helper methods and setup for all unit tests.
const assert = require('node:assert');
const superagent = require('superagent');
const request = require('supertest');
require('test-helpers/src/api-server-tests-config.ts');

// Per-worker mocha hook so parallel-mode workers spawn their own rqlited
// + apply per-worker config overrides. Without this, `[USRP] Users
// repository` in concurrent workers shares the host rqlite instead of
// each worker's own, and `[WHBK] Webhook`
// storage writes go to the default DB.
//
// ALSO chain `helpers.dependencies.init()` into beforeAll: the
// `test/global.test.js` `before` only runs in workers that get
// `global.test.js` dispatched; in the other workers the storage proxies
// of `dependencies.storage.user.*` (e.g. `webhooks`) still point to the
// pre-init placeholder, whose every method throws. `init()` runs once per
// process, so calling it from both places is safe.
//
// `getMochaHooks(true)` also leaves out the per-test integrity hooks.
const base = require('test-helpers/src/helpers-base.ts');
const helpers = require('test-helpers');
base.init({});
const baseHooks = base.getMochaHooks(true);
export const mochaHooks = {
  ...baseHooks,
  async beforeAll () {
    await baseHooks.beforeAll.call(this);
    await helpers.dependencies.init();
  }
};

export { assert, superagent, request };
