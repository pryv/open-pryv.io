/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore */

/**
 * The managed store (`_managed`) through the mall: routing by prefix (alias
 * spellings included), the store-level refusals of v1, and the store kept out
 * of every implicit listing. The mall here holds the managed store alone, so
 * the run needs no platform switch; the store is built as the boot builds it
 * (`storages.createManagedStore`), on the engine of the run.
 */

require('test-helpers/src/api-server-tests-config.ts');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cuid = require('cuid');

const storeDataUtils = require('../src/helpers/storeDataUtils.ts');
const eventsQueryUtils = require('../src/helpers/eventsQueryUtils.ts');
const { BUILT_IN_STORE_IDS, planCustomStores } = require('../src/index.ts');
const Mall = require('../src/Mall.ts').default;
const MallUserStreams = require('../src/MallUserStreams.ts').default;

describe('[MGMT] Managed store through the mall', function () {
  describe('[MGMR] routing', function () {
    it('[MGM1] routes `:_managed:` ids and their local-prefixed aliases to the managed store', () => {
      const parse = storeDataUtils.parseStoreIdAndStoreItemId;
      assert.deepStrictEqual(parse(':_managed:ai-usage'), ['_managed', 'ai-usage']);
      assert.deepStrictEqual(parse(':_managed:'), ['_managed', '*']);
      assert.deepStrictEqual(parse(':local::_managed:ai-usage'), ['_managed', 'ai-usage']);
      assert.deepStrictEqual(parse(':local::local::_managed:ai-usage'), ['_managed', 'ai-usage']);
      assert.deepStrictEqual(parse(':local::_managed:'), ['_managed', '*']);
      // the namespaces of the local store are not moved
      assert.deepStrictEqual(parse(':local::_cmc:apps'), ['local', ':_cmc:apps']);
      assert.deepStrictEqual(parse(':local:foo'), ['local', 'foo']);
      assert.strictEqual(storeDataUtils.canonicalStreamId(':local::_managed:ai-usage'), ':_managed:ai-usage');
      assert.strictEqual(storeDataUtils.canonicalStreamId(':local::local::_managed:x'), ':_managed:x');
      assert.strictEqual(storeDataUtils.getFullItemId('_managed', 'x'), ':_managed:x');
      assert.strictEqual(storeDataUtils.getFullItemId('_managed', '*'), ':_managed:');
      assert.strictEqual(storeDataUtils.ManagedStoreId, '_managed');
    });

    it('[MGM2] is a built-in id: a custom store cannot take it without `override`', () => {
      assert.ok(BUILT_IN_STORE_IDS.includes('_managed'));
      const plan = planCustomStores([{ id: '_managed', name: 'x', path: '/x' }]);
      assert.deepStrictEqual(plan.ignored.map((d) => d.id), ['_managed']);
    });

    it('[MGM3] a query without streams never reaches the managed store', () => {
      assert.deepStrictEqual(Object.keys(eventsQueryUtils.getParamsByStore({})).sort(), ['account', 'local']);
      assert.deepStrictEqual(Object.keys(eventsQueryUtils.getParamsByStore({ streams: [{ any: [':_managed:x'] }] })), ['_managed']);
    });

    it('[MGM4] the root listing of the local store never shows the managed store root', async () => {
      const fakeStreams = { get: async () => [], getOne: async () => null };
      const stores = new Map([['local', { streams: fakeStreams }], ['_managed', { streams: fakeStreams }], ['dummy', { streams: fakeStreams }]]);
      const names = new Map([...stores.values()].map((s, i) => [s, { name: ['Local', 'Managed', 'Dummy'][i] }]));
      const mallStreams = new MallUserStreams({ storesById: stores, storeDescriptionsByStore: names });
      const roots = await mallStreams.get('u1', { id: '*' });
      const ids = roots.map((s) => s.id);
      assert.ok(ids.includes(':dummy:'), 'other stores keep their root: ' + ids.join(', '));
      assert.ok(!ids.includes(':_managed:'), 'managed root listed: ' + ids.join(', '));
      // asked for by its root, it answers
      const managedRoot = await mallStreams.get('u1', { id: ':_managed:' });
      assert.deepStrictEqual(managedRoot.map((s) => s.id), [':_managed:']);
    });
  });

  describe('[MGMS] a mall with the managed store', function () {
    let mall, store, root;
    const userId = cuid();

    before(async function () {
      await initTests();
      await initCore();
      const storages = require('storages');
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-mall-'));
      const cfg = { get: (key) => key === 'storages:managed' ? { sqlite: { path: root } } : undefined };
      store = await storages.createManagedStore(cfg, storages.pluginLoader.getEngineFor('baseStorage'));
      mall = new Mall();
      mall.addStore(store, { id: '_managed', name: 'Managed', settings: {} });
      await mall.init();
    });

    after(async function () {
      if (store != null) {
        await store.purgeUser(userId);
        await store.close();
      }
      if (root != null) fs.rmSync(root, { recursive: true, force: true });
    });

    it('[MGM5] is not covered by `*`', () => {
      assert.ok(!mall.includedInStarPermissions.includes('_managed'));
    });

    it('[MGM6] creates streams with prefixed ids under the store root; the in-store id alone is refused', async () => {
      const usage = await mall.streams.create(userId, { id: ':_managed:ai-usage', name: 'AI usage', parentId: ':_managed:' });
      assert.strictEqual(usage.id, ':_managed:ai-usage');
      assert.strictEqual(usage.parentId, ':_managed:');
      const llm = await mall.streams.create(userId, { id: ':_managed:ai-usage-llm', name: 'LLM calls', parentId: ':_managed:ai-usage' });
      assert.strictEqual(llm.parentId, ':_managed:ai-usage');
      const noId = await mall.streams.create(userId, { name: 'AI budget', parentId: ':_managed:' });
      assert.ok(noId.id.startsWith(':_managed:') && noId.id.length > ':_managed:'.length, noId.id);
      await assert.rejects(mall.streams.create(userId, { id: 'ai-other', name: 'Other', parentId: ':_managed:' }),
        (err) => err.id === 'invalid-request-structure');
      const [rootStream] = await mall.streams.get(userId, { id: ':_managed:', childrenDepth: -1 });
      assert.strictEqual(rootStream.id, ':_managed:');
      const childIds = rootStream.children.map((s) => s.id).sort();
      assert.deepStrictEqual(childIds, [':_managed:ai-usage', noId.id].sort());
      assert.deepStrictEqual(rootStream.children.find((s) => s.id === ':_managed:ai-usage').children.map((s) => s.id), [':_managed:ai-usage-llm']);
    });

    it('[MGM7] creates, queries, updates and deletes events', async () => {
      const event = await mall.events.create(userId, { streamIds: [':_managed:ai-usage-llm'], type: 'count/generic', content: 1532, time: Date.now() / 1000 });
      assert.ok(event.id.startsWith(':_managed:'), event.id);
      assert.deepStrictEqual(event.streamIds, [':_managed:ai-usage-llm']);
      const found = await mall.events.get(userId, { streams: [{ any: [':_managed:ai-usage-llm'] }] });
      assert.deepStrictEqual(found.map((e) => e.id), [event.id]);
      const updated = await mall.events.update(userId, Object.assign({}, event, { content: 1600 }));
      assert.strictEqual(updated.content, 1600);
      assert.strictEqual((await mall.events.getOne(userId, event.id)).content, 1600);
      await mall.events.delete(userId, await mall.events.getOne(userId, event.id));
      assert.deepStrictEqual(await mall.events.get(userId, { streams: [{ any: [':_managed:ai-usage-llm'] }] }), []);
    });

    it('[MGM8] refuses cross-store stream ids and moves to another store', async () => {
      const isStructure = (err) => err.id === 'invalid-request-structure';
      await assert.rejects(mall.events.create(userId, { streamIds: [':_managed:ai-usage', 'a-local-stream'], type: 'note/txt', content: 'x' }), isStructure);
      await assert.rejects(mall.events.create(userId, { streamIds: ['a-local-stream', ':_managed:ai-usage'], type: 'note/txt', content: 'x' }), isStructure);
      await assert.rejects(mall.events.create(userId, { streamIds: [':_managed:ai-usage', ':_system:language'], type: 'note/txt', content: 'x' }), isStructure);
      const event = await mall.events.create(userId, { streamIds: [':_managed:ai-usage'], type: 'note/txt', content: 'stay' });
      await assert.rejects(mall.events.update(userId, Object.assign({}, event, { streamIds: ['a-local-stream'] })), isStructure);
      await assert.rejects(mall.streams.update(userId, { id: ':_managed:ai-usage', name: 'AI usage', parentId: 'a-local-stream' }), isStructure);
      assert.deepStrictEqual((await mall.events.getOne(userId, event.id)).streamIds, [':_managed:ai-usage']);
    });

    it('[MGM9] refuses attachments and high-frequency series types with invalid-operation, writing nothing', async () => {
      const isInvalidOp = (err) => err.id === 'invalid-operation';
      const before = await mall.events.get(userId, { streams: [{ any: [':_managed:ai-usage'] }] });
      await assert.rejects(mall.events.create(userId, { streamIds: [':_managed:ai-usage'], type: 'series:mass/kg', content: null }), isInvalidOp);
      await assert.rejects(mall.events.createWithAttachments(userId, { streamIds: [':_managed:ai-usage'], type: 'note/txt', content: 'x' },
        [{ fileName: 'a.txt', type: 'text/plain', size: 1, attachmentData: null }]), isInvalidOp);
      const after = await mall.events.get(userId, { streams: [{ any: [':_managed:ai-usage'] }] });
      assert.strictEqual(after.length, before.length);
      await assert.rejects(mall.events.addAttachment(userId, before[0].id, { fileName: 'a.txt' }), isInvalidOp);
    });

    it('[MGM10] alias spellings `:local::_managed:` write to the managed store', async () => {
      const stream = await mall.streams.create(userId, { id: ':local::_managed:alias-s', name: 'Alias', parentId: ':local::_managed:' });
      assert.strictEqual(stream.id, ':_managed:alias-s');
      const event = await mall.events.create(userId, { streamIds: [':local::_managed:alias-s'], type: 'note/txt', content: 'a' });
      assert.ok(event.id.startsWith(':_managed:'), event.id);
      assert.deepStrictEqual(event.streamIds, [':_managed:alias-s']);
      const found = await mall.events.get(userId, { streams: [{ any: [':_managed:alias-s'] }] });
      assert.deepStrictEqual(found.map((e) => e.id), [event.id]);
    });

    it('[MGM11] an account deletion keeps the managed data; it never counts in the storage report', async () => {
      await mall.deleteUser(userId);
      assert.ok((await mall.streams.get(userId, { id: ':_managed:ai-usage' })).length === 1);
      const infos = await mall.getUserStorageInfos(userId);
      assert.deepStrictEqual(infos._managed, {});
      const counts = await store.countUserData(userId);
      assert.ok(counts.streams >= 4 && counts.events >= 2, JSON.stringify(counts));
    });
  });
});
