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
const { setTimeout } = require('timers/promises');
const cache = require('cache').default;
const synchro = require('../../src/synchro.ts');

// A fill is only kept once the broker confirmed the user's subscription.
async function followed (userId) {
  cache.getStreamsEpoch(userId, 'local');
  const started = Date.now();
  while (!synchro.isFollowing(userId)) {
    if (Date.now() - started > 2000) throw new Error('subscription not confirmed for ' + userId);
    await setTimeout(5);
  }
}

/**
 * Fences the streams-cache set-after-unset race (mirror of the access-logic
 * epoch): a producer captures getStreamsEpoch() before its storage read and
 * passes it back to setStreams(), which skips re-inserting a now-stale stream
 * tree if an invalidation moved the epoch meanwhile.
 */
describe('[SEP] Streams-cache unset epoch', function () {
  before(async function () {
    await cache.loadConfiguration();
  });

  let seq = 0;
  function freshUserId () { return 'sep-' + (++seq) + '-' + process.pid; }

  it('[SEP1] setStreams skips the insert when unsetStreams moved the epoch (nothing cached still bumps)', function () {
    const u = freshUserId();
    const epoch = cache.getStreamsEpoch(u, 'local');
    cache.unsetStreams(u, 'local'); // routes through _unsetStreams -> bumps
    cache.setStreams(u, 'local', ['stale'], epoch);
    assert.ok(cache.getStreams(u, 'local') == null, 'stale stream tree must not be re-inserted');
  });

  it('[SEP2] setStreams inserts when the epoch is unchanged', async function () {
    const u = freshUserId();
    await followed(u);
    const epoch = cache.getStreamsEpoch(u, 'local');
    cache.setStreams(u, 'local', ['fresh'], epoch);
    assert.deepStrictEqual(cache.getStreams(u, 'local'), ['fresh']);
  });

  it('[SEP3] setStreams inserts when no expected epoch is passed (back-compat)', function () {
    const u = freshUserId();
    cache.setStreams(u, 'local', ['fresh']);
    assert.deepStrictEqual(cache.getStreams(u, 'local'), ['fresh']);
  });

  it('[SEP4] unsetUserData bumps the streams epoch (via _unsetStreams)', function () {
    const u = freshUserId();
    const epoch = cache.getStreamsEpoch(u, 'local');
    cache.unsetUserData(u);
    cache.setStreams(u, 'local', ['stale'], epoch);
    assert.ok(cache.getStreams(u, 'local') == null, 'stale stream tree must not be re-inserted');
  });

  it('[SEP6] an epoch captured before the broker confirmed the subscription never lets the fill in', async function () {
    const u = freshUserId();
    const epoch = cache.getStreamsEpoch(u, 'local'); // first sight of the user: not confirmed yet
    assert.strictEqual(synchro.isFollowing(u), false);
    await followed(u);
    cache.setStreams(u, 'local', ['early'], epoch);
    assert.ok(cache.getStreams(u, 'local') == null, 'a bust routed before the confirmation could have been missed');
    cache.setStreams(u, 'local', ['next'], cache.getStreamsEpoch(u, 'local'));
    assert.deepStrictEqual(cache.getStreams(u, 'local'), ['next']);
  });

  it('[SEP5] a pre-clear epoch cannot recur after clear() plus a later bump (monotonic, no ABA)', async function () {
    const u = freshUserId();
    await followed(u);
    cache.unsetStreams(u, 'local'); // epoch now > 0
    const epochBeforeClear = cache.getStreamsEpoch(u, 'local');
    assert.ok(epochBeforeClear > 0);
    cache.clear(); // clears the epoch map but NOT the monotonic counter
    cache.unsetStreams(u, 'local'); // a later invalidation must be strictly larger
    cache.setStreams(u, 'local', ['stale'], epochBeforeClear);
    assert.ok(cache.getStreams(u, 'local') == null, 'pre-clear epoch must invalidate the insert');
  });

  it('[SEP7] no fill is kept while a streams write of the user is in progress', async function () {
    const u = freshUserId();
    const other = freshUserId();
    await followed(u);
    await followed(other);
    const epoch = cache.getStreamsEpoch(u, 'local');
    const first = cache.streamsWriteStarted(u);
    const second = cache.streamsWriteStarted(u);
    cache.setStreams(u, 'local', ['older'], epoch);
    assert.ok(cache.getStreams(u, 'local') == null);
    first();
    first(); // more than once: no effect on the write still in progress
    cache.setStreams(u, 'local', ['older'], epoch);
    assert.ok(cache.getStreams(u, 'local') == null, 'one write left');
    cache.setStreams(other, 'local', ['x'], cache.getStreamsEpoch(other, 'local'));
    assert.deepStrictEqual(cache.getStreams(other, 'local'), ['x'], 'another user is not concerned');
    second();
    cache.setStreams(u, 'local', ['fresh'], epoch);
    assert.deepStrictEqual(cache.getStreams(u, 'local'), ['fresh']);
  });

  it('[SEP8] no tree is served while a streams write of the user is in progress', async function () {
    // The write commits before its invalidation runs: meanwhile a storage read
    // already returns the new stream, and a cache hit answered after it would
    // take it back from the same caller.
    const u = freshUserId();
    const other = freshUserId();
    await followed(u);
    await followed(other);
    cache.setStreams(u, 'local', ['before'], cache.getStreamsEpoch(u, 'local'));
    cache.setStreams(other, 'local', ['x'], cache.getStreamsEpoch(other, 'local'));
    assert.deepStrictEqual(cache.getStreams(u, 'local'), ['before']);
    const over = cache.streamsWriteStarted(u);
    assert.ok(cache.getStreams(u, 'local') == null, 'the tree cached before the write is not served during it');
    assert.deepStrictEqual(cache.getStreams(other, 'local'), ['x'], 'another user is not concerned');
    cache.unsetUserData(u);
    over();
    cache.setStreams(u, 'local', ['after'], cache.getStreamsEpoch(u, 'local'));
    assert.deepStrictEqual(cache.getStreams(u, 'local'), ['after'], 'served again once the write is over');
  });
});
