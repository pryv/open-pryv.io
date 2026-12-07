/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global it, describe, after */

const assert = require('node:assert');
const cache = require('cache').default;
const { injectTestConfigSnapshot } = require('test-helpers');

describe('[CISA] cache.isActive', function () {
  after(async function () {
    await cache.loadConfiguration();
  });

  it('[CIS1] follows the configuration loaded, not the value at module load', async function () {
    let restore = injectTestConfigSnapshot({ caching: { isActive: true } });
    try {
      await cache.loadConfiguration();
      assert.strictEqual(cache.isActive, true);
    } finally { restore(); }
    restore = injectTestConfigSnapshot({ caching: { isActive: false } });
    try {
      await cache.loadConfiguration();
      assert.strictEqual(cache.isActive, false);
    } finally { restore(); }
  });
});
