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
  let UsageCache, fullAccountClass, leavesFullAccountClass, isHeldLocally;

  before(async function () {
    await initTests();
    ({ UsageCache, fullAccountClass, leavesFullAccountClass, isHeldLocally } = require('../src/methods/helpers/accountQuotas.ts'));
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

  it('[QTAU9] the events a full account may still hold: deliveries to the inbox or through a link, endings on the account\'s app streams', () => {
    const inbox = ':_cmc:inbox';
    const scope = ':_cmc:apps:my-app';
    for (const type of ['consent/request-cmc', 'consent/revoke-cmc', 'consent/back-channel-cmc']) {
      assert.strictEqual(fullAccountClass({ type, streamIds: [inbox] }), 'arrival', type);
      assert.strictEqual(fullAccountClass({ type, streamIds: [inbox, 'other'] }), null, type);
    }
    assert.strictEqual(fullAccountClass({ type: 'note/txt', streamIds: [inbox] }), null);
    assert.strictEqual(fullAccountClass({ type: 'consent/refuse-cmc', streamIds: [':_cmc:_internal:responses:cap'] }), 'arrival');
    assert.strictEqual(fullAccountClass({ type: 'consent/accept-cmc', streamIds: [':_cmc:_internal:responses:cap'] }), null);
    for (const type of ['consent/revoke-cmc', 'consent/refuse-cmc', 'consent/invalidate-link-cmc']) {
      assert.strictEqual(fullAccountClass({ type, streamIds: [scope] }), 'ending', type);
      assert.strictEqual(fullAccountClass({ type, streamIds: [scope + ':collectors:x'] }), 'ending', type);
      for (const streamIds of [['my-stream'], [scope, 'my-stream'], [':_cmc:_internal:retries'], [':_cmc:appsx'], []]) {
        assert.strictEqual(fullAccountClass({ type, streamIds }), null, type + ' ' + streamIds);
      }
    }
    for (const type of ['consent/request-cmc', 'consent/accept-cmc', 'consent/member-revoke-cmc', 'message/chat-cmc', 'note/txt', undefined]) {
      assert.strictEqual(fullAccountClass({ type, streamIds: [scope] }), null, String(type));
    }
    assert.strictEqual(fullAccountClass({ type: 'consent/revoke-cmc' }), null);
  });

  it('[QTAUA] an update that makes one of them something else is judged like a creation; the others are not', () => {
    const ending = { type: 'consent/revoke-cmc', streamIds: [':_cmc:apps:a'], content: { accessId: 'x' }, description: 'why' };
    const arrival = { type: 'consent/request-cmc', streamIds: [':_cmc:inbox'], content: { a: 1 } };
    const big = (bytes) => ({ k: 'a'.repeat(bytes) });
    for (const merged of [{ type: 'note/txt' }, { streamIds: ['diary'] }, { streamIds: [':_cmc:apps:a', 'diary'] }, { content: { accessId: 'y' } }, { content: null }, { clientData: big(17000) }, { description: 'a'.repeat(17000) }]) {
      assert.strictEqual(leavesFullAccountClass(ending, { ...ending, ...merged }), true, JSON.stringify(merged).slice(0, 60));
    }
    for (const merged of [{}, { content: { accessId: 'x' } }, { streamIds: [':_cmc:apps:a:b'] }, { clientData: big(1000) }, { time: 1, trashed: true }]) {
      assert.strictEqual(leavesFullAccountClass(ending, { ...ending, ...merged }), false, JSON.stringify(merged).slice(0, 60));
    }
    // what the server stamped above the bound can be kept, not grown
    const stamped = { ...ending, content: big(20000) };
    assert.strictEqual(leavesFullAccountClass(stamped, { ...stamped, time: 1 }), false);
    assert.strictEqual(leavesFullAccountClass(stamped, { ...stamped, clientData: { a: 1 } }), true);
    assert.strictEqual(leavesFullAccountClass(arrival, { ...arrival, type: 'consent/revoke-cmc' }), true);
    assert.strictEqual(leavesFullAccountClass(arrival, { ...arrival, streamIds: ['diary'] }), true);
    assert.strictEqual(leavesFullAccountClass(arrival, { ...arrival, content: big(300000) }), true);
    assert.strictEqual(leavesFullAccountClass(arrival, { ...arrival, clientData: { read: true }, content: { a: 1, seen: true } }), false);
    assert.strictEqual(leavesFullAccountClass({ type: 'note/txt', streamIds: ['diary'], content: 'x' }, { type: 'note/txt', streamIds: ['other'], content: 'y'.repeat(100000) }), false);
  });

  it('[QTAUB] the byte figure is trusted 10 s far from the quota and 1 s near it', async () => {
    const store = { value: 0 };
    const { cache, clock } = cacheOver(store);
    const limit = 1000000;
    await cache.allows('u', 'attachmentBytes', limit, 10);
    clock.now += 9999;
    await cache.allows('u', 'attachmentBytes', limit, 10);
    assert.strictEqual(store.counts, 1);
    clock.now += 1;
    store.value = 950000;
    await cache.allows('u', 'attachmentBytes', limit, 10);
    assert.strictEqual(store.counts, 2);
    clock.now += 999;
    await cache.allows('u', 'attachmentBytes', limit, 10);
    assert.strictEqual(store.counts, 2);
    clock.now += 1;
    await cache.allows('u', 'attachmentBytes', limit, 10);
    assert.strictEqual(store.counts, 3);
    // far, but this file would come within reach of the quota
    store.value = 0;
    clock.now += 1000;
    await cache.allows('u', 'attachmentBytes', limit, 10);
    clock.now += 1000;
    await cache.allows('u', 'attachmentBytes', limit, 950000);
    assert.strictEqual(store.counts, 5);
  });

  it('[QTAUC] a worker counts again once it would have added a tenth of the room there was, at most once a second', async () => {
    const store = { value: 0 };
    const { cache, clock } = cacheOver(store);
    const add = async (n) => {
      assert.strictEqual(await cache.allows('u', 'events', 1000000, n), true);
      cache.added('u', 'events', n);
    };
    await add(60000);
    await add(60000);
    assert.strictEqual(store.counts, 1, 'the same second');
    clock.now += 1000;
    await add(1);
    assert.strictEqual(store.counts, 2);
    clock.now += 1000;
    await add(50000);
    assert.strictEqual(store.counts, 2, 'less than a tenth since the count');
    await add(60000);
    assert.strictEqual(store.counts, 3);
  });

  it('[QTAUD] workers filling a large byte quota together end above by about what they accept in a second', async () => {
    const limit = 1e9;
    const store = { value: 0 };
    const workers = Array.from({ length: 4 }, () => cacheOver(store));
    const file = 1.5e6; // each worker: 15 MB/s
    for (let i = 0; i < 3000; i++) {
      for (const { cache } of workers) {
        if (await cache.allows('u', 'attachmentBytes', limit, file)) {
          store.value += file;
          cache.added('u', 'attachmentBytes', file);
        }
      }
      for (const { clock } of workers) clock.now += 100;
    }
    assert.ok(store.value > 0.9 * limit, 'filled: ' + store.value);
    assert.ok(store.value <= limit + 4 * 15e6, 'ended at ' + store.value / limit + ' of the quota');
  });

  it('[QTAUE] 0 asks that the quota is not passed already; fresh counts again', async () => {
    const store = { value: 10 };
    const { cache, clock } = cacheOver(store);
    assert.strictEqual(await cache.allows('u', 'events', 10, 0), true);
    store.value = 11;
    assert.strictEqual(await cache.allows('u', 'events', 10, 0), true, 'trusted');
    clock.now += 1000;
    assert.strictEqual(await cache.allows('u', 'events', 10, 0, true), false);
    store.value = 9;
    assert.strictEqual(await cache.allows('u', 'events', 10, 1), false, 'from memory');
    assert.strictEqual(await cache.allows('u', 'events', 10, 1, true), true);
    cache.added('u', 'events', 1);
    cache.added('u', 'events', -1);
    assert.strictEqual(await cache.allows('u', 'events', 10, 1), true);
  });

  it('[QTAUF] a quota the local store cannot count is refused at boot, naming the key and the method; no quota, or only accesses: none is needed', async () => {
    const { ACCOUNT_LIMIT_DEFAULTS, unenforceableQuotas, quotaStoreProblem } = require('business/src/limits/accountLimits.ts');
    const missing = ['getLocalUsage', 'countLocalEvents'];
    assert.strictEqual(unenforceableQuotas(ACCOUNT_LIMIT_DEFAULTS, missing), null);
    assert.strictEqual(unenforceableQuotas({ ...ACCOUNT_LIMIT_DEFAULTS, maxAccesses: 5 }, missing), null);
    assert.strictEqual(unenforceableQuotas({ ...ACCOUNT_LIMIT_DEFAULTS, maxEvents: 5 }, []), null);
    assert.match(unenforceableQuotas({ ...ACCOUNT_LIMIT_DEFAULTS, maxEvents: 5 }, missing), /limits\.account\.maxEvents cannot be applied: the local data store has no getLocalUsage, countLocalEvents/);
    assert.match(unenforceableQuotas({ ...ACCOUNT_LIMIT_DEFAULTS, maxAttachmentBytes: 5 }, ['getLocalUsage']), /limits\.account\.maxAttachmentBytes cannot/);
    // the built-in local store has them; one replacing it may not
    const { Mall } = require('mall/src/Mall.ts');
    const mallWith = (store) => { const m = new Mall(); m.addStore(store, { id: 'local', name: 'Local' }); return m.missingLocalUsageMethods(); };
    assert.deepStrictEqual(mallWith({}), missing);
    assert.deepStrictEqual(mallWith({ getLocalUsage () {}, countLocalEvents () {} }), []);
    assert.deepStrictEqual((await require('mall').getMall()).missingLocalUsageMethods(), []);
    // the master checks the store this core will run with: the engine's, or the custom one replacing it
    const problem = (values, stores) => quotaStoreProblem((key) => values[key], { getLocalUsage () {}, countLocalEvents () {} }, (path) => {
      if (stores[path] == null) throw new Error('loaded ' + path);
      return stores[path];
    });
    const local = (path, more) => [{ id: 'x', path: 'other' }, { id: 'local', path, override: true, ...more }];
    const quota = { 'limits:account:maxEvents': 5 };
    assert.strictEqual(problem(quota, {}), null);
    assert.strictEqual(problem({ ...quota, 'custom:dataStores': [{ id: 'local', path: 'ignored' }] }, {}), null);
    assert.match(problem({ ...quota, 'custom:dataStores': local('old') }, { old: {} }), /no getLocalUsage, countLocalEvents/);
    assert.match(problem({ ...quota, 'custom:dataStores': local('old') }, { old: { default: { getLocalUsage () {} } } }), /no countLocalEvents/);
    assert.strictEqual(problem({ ...quota, 'custom:dataStores': local('new') }, { new: { default: { getLocalUsage () {}, countLocalEvents () {} } } }), null);
    assert.strictEqual(problem({ 'custom:dataStores': local('old') }, {}), null, 'no quota: the store is not even loaded');
    assert.match(quotaStoreProblem((key) => quota[key], {}, () => {}), /no getLocalUsage, countLocalEvents/);
    // the API methods refuse to register, so a worker does not start either
    const config = await require('@pryv/boiler').getConfig();
    const mall = await require('mall').getMall();
    const sinon = require('sinon');
    const register = require('../src/methods/events.ts').default;
    sinon.stub(mall, 'missingLocalUsageMethods').returns(missing);
    try {
      await require('test-helpers').withInjectedConfig({ limits: { account: { maxEvents: 5 } } }, async () => {
        assert.strictEqual(config.get('limits:account:maxEvents'), 5);
        await assert.rejects(() => register({ register () {} }), /limits\.account\.maxEvents cannot be applied/);
      });
    } finally {
      sinon.restore();
    }
  });

  it('[QTAU10] only the local store is counted', () => {
    assert.strictEqual(isHeldLocally(['a']), true);
    assert.strictEqual(isHeldLocally([':_cmc:inbox']), true);
    assert.strictEqual(isHeldLocally([':system:email']), false);
    assert.strictEqual(isHeldLocally([':_managed:x']), false);
    assert.strictEqual(isHeldLocally([':dummy:x']), false);
    // any local stream among others counts, wherever it stands in the list
    assert.strictEqual(isHeldLocally([':dummy:x', 'a']), true);
    assert.strictEqual(isHeldLocally(['a', ':dummy:x']), true);
    assert.strictEqual(isHeldLocally([':_managed:x', ':system:email']), false);
    assert.strictEqual(isHeldLocally(undefined), false);
  });
});
