/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, assert */

/**
 * [QTAU] The usage figures an API worker keeps for the account quotas (unit
 * level, over a stubbed count): how long one is trusted, when it is counted
 * again, and the event creations a full account may still do.
 */

describe('[QTAU] account usage figures and quota exemptions', function () {
  let UsageCache, passesEventQuota, isHeldLocally;

  before(async function () {
    await initTests();
    ({ UsageCache, passesEventQuota, isHeldLocally } = require('../src/methods/helpers/accountQuotas.ts'));
  });

  /** A cache over `store.value` with a clock: `store.counts` counts were made. */
  function cacheOver (store, options = {}) {
    store.counts ??= 0;
    const clock = { now: 1000000 };
    const cache = new UsageCache(async () => { store.counts++; return store.value; }, { now: () => clock.now, ...options });
    return { cache, clock };
  }

  it('[QTAU1] far from the quota a figure is trusted for 60 s', async () => {
    const store = { value: 10 };
    const { cache, clock } = cacheOver(store);
    assert.strictEqual(await cache.allows('u', 'events', 100000, 1), true);
    clock.now += 59999;
    assert.strictEqual(await cache.allows('u', 'events', 100000, 1), true);
    assert.strictEqual(store.counts, 1);
    clock.now += 1;
    await cache.allows('u', 'events', 100000, 1);
    assert.strictEqual(store.counts, 2);
  });

  it('[QTAU2] near the quota it is trusted for 5 s, and a creation moves it', async () => {
    const store = { value: 8 };
    const { cache, clock } = cacheOver(store);
    assert.strictEqual(await cache.allows('u', 'events', 10, 1), true);
    cache.added('u', 'events', 1);
    assert.strictEqual(await cache.allows('u', 'events', 10, 1), true);
    cache.added('u', 'events', 1);
    assert.strictEqual(await cache.allows('u', 'events', 10, 1), false, 'full by what this worker created');
    assert.strictEqual(store.counts, 1);
    clock.now += 4999;
    assert.strictEqual(await cache.allows('u', 'events', 10, 1), false);
    assert.strictEqual(store.counts, 1, 'refused from memory');
    // something was deleted meanwhile
    store.value = 5;
    clock.now += 1;
    assert.strictEqual(await cache.allows('u', 'events', 10, 1), true);
    assert.strictEqual(store.counts, 2);
  });

  it('[QTAU3] at the quota: one count per 5 s at most, whatever the number of attempts', async () => {
    const store = { value: 10 };
    const { cache, clock } = cacheOver(store);
    for (let i = 0; i < 100; i++) {
      assert.strictEqual(await cache.allows('u', 'events', 10, 1), false);
      clock.now += 100;
    }
    assert.strictEqual(store.counts, 2);
  });

  it('[QTAU4] a large addition that would pass the quota is counted again before it is refused', async () => {
    const store = { value: 100 };
    const { cache, clock } = cacheOver(store);
    assert.strictEqual(await cache.allows('u', 'attachmentBytes', 1000000, 500000), true);
    cache.added('u', 'attachmentBytes', 500000);
    clock.now += 10000;
    assert.strictEqual(await cache.allows('u', 'attachmentBytes', 1000000, 600000), true, 'the file was deleted meanwhile');
    assert.strictEqual(store.counts, 2);
    assert.strictEqual(await cache.allows('u', 'attachmentBytes', 1000000, 999901), false, 'fresh: refused at once');
    assert.strictEqual(store.counts, 2);
  });

  it('[QTAU5] another limit is counted anew (a bounded count says nothing above its bound); kinds and accounts are separate', async () => {
    const store = { value: 11 };
    const { cache } = cacheOver(store);
    assert.strictEqual(await cache.allows('u', 'events', 10, 1), false);
    await cache.allows('u', 'events', 20, 1);
    await cache.allows('u', 'accesses', 20, 1);
    await cache.allows('v', 'events', 20, 1);
    assert.strictEqual(store.counts, 4);
  });

  it('[QTAU6] callers at once share one count; a failed count is not kept and fails the caller', async () => {
    let resolveCount;
    let counts = 0;
    const cache = new UsageCache(() => { counts++; return new Promise((resolve) => { resolveCount = resolve; }); });
    const all = Promise.all([1, 2, 3].map(() => cache.allows('u', 'events', 10, 1)));
    resolveCount(10);
    assert.deepStrictEqual(await all, [false, false, false]);
    assert.strictEqual(counts, 1);
    let failing = true;
    const flaky = new UsageCache(async () => { if (failing) throw new Error('no count'); return 1; });
    await assert.rejects(() => flaky.allows('u', 'events', 10, 1), /no count/);
    failing = false;
    assert.strictEqual(await flaky.allows('u', 'events', 10, 1), true);
  });

  it('[QTAU7] two workers over one store pass the quota by at most what the other wrote within 5 s', async () => {
    const store = { value: 6 };
    const a = cacheOver(store);
    const b = cacheOver(store);
    let created = 0;
    for (let i = 0; i < 50; i++) {
      const worker = i % 2 === 0 ? a : b;
      if (await worker.cache.allows('u', 'events', 10, 1)) {
        store.value++;
        created++;
        worker.cache.added('u', 'events', 1);
      }
      a.clock.now += 200;
      b.clock.now += 200;
    }
    assert.ok(created >= 4 && created <= 8, created + ' created, 4 fitted');
    assert.strictEqual(await a.cache.allows('u', 'events', 10, 1), false);
  });

  it('[QTAU8] the figures of the least recently seen accounts are dropped past the bound', async () => {
    const store = { value: 1 };
    const { cache } = cacheOver(store, { maxAccounts: 2 });
    for (const user of ['a', 'b', 'a', 'c']) await cache.allows(user, 'events', 100000, 1);
    assert.strictEqual(store.counts, 3);
    await cache.allows('a', 'events', 100000, 1);
    assert.strictEqual(store.counts, 3, 'a was used after b');
    await cache.allows('b', 'events', 100000, 1);
    assert.strictEqual(store.counts, 4);
  });

  it('[QTAU9] event creations a full account may still do: inbox deliveries, and ending something (a small event on consent streams only)', () => {
    const inbox = ':_cmc:inbox';
    const scope = ':_cmc:apps:my-app';
    assert.strictEqual(passesEventQuota({ type: 'consent/revoke-cmc', streamIds: [inbox], content: { x: 'a'.repeat(100000) } }), true);
    assert.strictEqual(passesEventQuota({ type: 'note/txt', streamIds: [inbox, 'other'] }), false);
    for (const type of ['consent/revoke-cmc', 'consent/refuse-cmc', 'consent/invalidate-link-cmc', 'consent/member-revoke-cmc']) {
      assert.strictEqual(passesEventQuota({ type, streamIds: [scope], content: { accessId: 'x' } }), true, type);
      assert.strictEqual(passesEventQuota({ type, streamIds: ['my-stream'], content: {} }), false, type + ' elsewhere');
      assert.strictEqual(passesEventQuota({ type, streamIds: [scope, 'my-stream'], content: {} }), false, type + ' elsewhere too');
      assert.strictEqual(passesEventQuota({ type, streamIds: [scope], content: { accessId: 'x', extra: 'a'.repeat(17000) } }), false, type + ' large content');
      assert.strictEqual(passesEventQuota({ type, streamIds: [scope], content: {}, clientData: { a: 'a'.repeat(17000) } }), false, type + ' large clientData');
    }
    for (const type of ['consent/request-cmc', 'consent/accept-cmc', 'message/chat-cmc', 'note/txt', undefined]) {
      assert.strictEqual(passesEventQuota({ type, streamIds: [scope], content: {} }), false, String(type));
    }
    assert.strictEqual(passesEventQuota({ type: 'consent/revoke-cmc', streamIds: [] }), false);
    assert.strictEqual(passesEventQuota({ type: 'consent/revoke-cmc' }), false);
  });

  it('[QTAU10] only the local store is counted', () => {
    assert.strictEqual(isHeldLocally(['a']), true);
    assert.strictEqual(isHeldLocally([':_cmc:inbox']), true);
    assert.strictEqual(isHeldLocally([':system:email']), false);
    assert.strictEqual(isHeldLocally([':_managed:x']), false);
    assert.strictEqual(isHeldLocally([':dummy:x']), false);
    assert.strictEqual(isHeldLocally(undefined), false);
  });
});
