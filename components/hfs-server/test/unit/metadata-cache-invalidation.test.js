/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

require('test-helpers/src/api-server-tests-config.ts');
const assert = require('node:assert');
const { MetadataCache } = require('../../src/metadata_cache.ts');
const { getConfig } = require('@pryv/boiler');

// A loader whose loads are resolved by the test, one by one.
function deferredLoader () {
  const pending = [];
  return {
    pending,
    forSeries (userName, eventId, token) {
      return new Promise((resolve) => { pending.push({ token, resolve }); });
    }
  };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('[MCIN] HF series metadata cache: invalidation of an event', function () {
  let config, cache, loader;
  before(async function () {
    config = await getConfig();
  });
  beforeEach(function () {
    loader = deferredLoader();
    // `series` is null: these tests never drop a series.
    cache = new MetadataCache(null, loader, config);
  });
  afterEach(function () {
    cache.close();
  });

  it('[MCIN1] two loads of one event with two tokens at the same time: an update of the event drops both entries', async function () {
    const a = cache.forSeries('u', 'e', 'tokA');
    const b = cache.forSeries('u', 'e', 'tokB');
    await flush();
    assert.strictEqual(loader.pending.length, 2);
    loader.pending[0].resolve('meta-A');
    loader.pending[1].resolve('meta-B');
    assert.strictEqual(await a, 'meta-A');
    assert.strictEqual(await b, 'meta-B');
    assert.ok(cache.cache.has('u/e/tokA') && cache.cache.has('u/e/tokB'));
    cache.invalidateEvent({ username: 'u', event: { id: 'e' } });
    assert.strictEqual(cache.cache.has('u/e/tokA'), false, 'entry of token A dropped');
    assert.strictEqual(cache.cache.has('u/e/tokB'), false, 'entry of token B dropped');
  });

  it('[MCIN2] a load under way when the event is updated is not cached', async function () {
    const a = cache.forSeries('u', 'e', 'tokA');
    await flush();
    cache.invalidateEvent({ username: 'u', event: { id: 'e' } });
    loader.pending[0].resolve('meta-before-update');
    assert.strictEqual(await a, 'meta-before-update');
    assert.strictEqual(cache.cache.has('u/e/tokA'), false);
    // the next request loads again
    const again = cache.forSeries('u', 'e', 'tokA');
    await flush();
    assert.strictEqual(loader.pending.length, 2);
    loader.pending[1].resolve('meta-after-update');
    assert.strictEqual(await again, 'meta-after-update');
    assert.strictEqual(cache.cache.get('u/e/tokA'), 'meta-after-update');
  });
});
