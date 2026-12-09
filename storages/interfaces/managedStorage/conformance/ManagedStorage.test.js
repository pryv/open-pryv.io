/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Managed store conformance suite (storage type `managedStorage`): the
 * DataStore part (streams and events as the mall hands them to a store) and
 * the retention methods. Run by each engine declaring the type.
 *
 * @param {Function} getStore - async function returning an initialised managed store
 *   (`createManagedDataStore(...)`, `initStorage()` and `init(params)` done)
 * @param {Function} getUserId - function returning a fresh user id
 * @param {string} prefix - test-code prefix of the engine's run (e.g. 'MGEP')
 */
export default function conformanceTests (getStore, getUserId, prefix) {
  const assert = require('node:assert');
  const { validateManagedStorage } = require('../ManagedStorage.ts');
  const timestamp = require('unix-timestamp');
  const code = (n) => `[${prefix}${n}]`;

  function streamData (id, parentId, name) {
    const now = timestamp.now();
    return { id, name: name ?? id, parentId, created: now, createdBy: 'test', modified: now, modifiedBy: 'test', deleted: null };
  }

  // The shape the mall hands a store (see the mall's convertEventToStore).
  function eventData (id, streamIds, overrides = {}) {
    const now = timestamp.now();
    return Object.assign({
      id,
      streamIds,
      time: now,
      endTime: now,
      type: 'count/generic',
      content: 1,
      description: null,
      attachments: null,
      clientData: null,
      trashed: false,
      created: now,
      createdBy: 'test',
      modified: now,
      modifiedBy: 'test',
      integrity: null,
      deleted: null
    }, overrides);
  }

  async function expectRefusal (promise, what) {
    await assert.rejects(promise, (err) => {
      assert.ok(['invalid-operation', 'unsupported-operation'].includes(err.id), `${what}: unexpected error ${err.id} ${err.message}`);
      return true;
    });
  }

  function findIn (tree, id) {
    for (const s of tree) {
      if (s.id === id) return s;
      const found = findIn(s.children ?? [], id);
      if (found) return found;
    }
    return null;
  }

  describe('ManagedStorage conformance', function () {
    let store, userId, otherUserId;

    before(async () => {
      store = await getStore();
      userId = getUserId();
      otherUserId = getUserId();
    });

    after(async () => {
      if (store == null) return;
      await store.purgeUser(userId);
      await store.purgeUser(otherUserId);
    });

    it(code(1) + ' passes validateManagedStorage and is a DataStore that keeps nothing in the account report', async () => {
      validateManagedStorage(store);
      for (const m of ['init', 'supports', 'newTransaction', 'deleteUser', 'getUserStorageInfos']) {
        assert.strictEqual(typeof store[m], 'function', m);
      }
      assert.strictEqual(typeof store.supports(), 'object');
      assert.deepStrictEqual(await store.getUserStorageInfos(userId), {});
    });

    describe('streams', function () {
      it(code(2) + ' stores a stream placed under the store root (`*`) as a root, and its child below it', async () => {
        await store.streams.create(userId, streamData('usage', '*', 'Usage'));
        await store.streams.create(userId, streamData('usage-llm', 'usage', 'LLM'));
        const tree = await store.streams.get(userId, {});
        const root = findIn(tree, 'usage');
        assert.ok(root, 'root stream listed');
        assert.ok(root.parentId == null, 'root has no parent, got ' + root.parentId);
        const child = findIn(tree, 'usage-llm');
        assert.strictEqual(child.parentId, 'usage');
        const one = await store.streams.getOne(userId, 'usage', { childrenDepth: 0 });
        assert.strictEqual(one.name, 'Usage');
        assert.deepStrictEqual(one.children, []);
      });

      it(code(3) + ' updates, trashes and deletes a stream, keeping a deletion record', async () => {
        await store.streams.create(userId, streamData('budget', null, 'Budget'));
        await store.streams.update(userId, Object.assign(streamData('budget', '*', 'Budget 2'), { trashed: true }));
        assert.strictEqual(await store.streams.getOne(userId, 'budget', {}), null, 'trashed hidden by default');
        const trashed = await store.streams.getOne(userId, 'budget', { includeTrashed: true });
        assert.strictEqual(trashed.name, 'Budget 2');
        assert.ok(trashed.parentId == null);
        await store.streams.delete(userId, 'budget');
        assert.strictEqual(await store.streams.getOne(userId, 'budget', { includeTrashed: true }), null);
        const deletions = await store.streams.getDeletions(userId, { deletedSince: 0 });
        assert.ok(deletions.some((s) => s.id === 'budget' && s.deleted != null));
        // the id can be used again after the deletion
        await store.streams.create(userId, streamData('budget', null, 'Budget'));
        assert.ok(await store.streams.getOne(userId, 'budget', {}));
      });

      it(code(4) + ' keeps each account apart', async () => {
        assert.deepStrictEqual(await store.streams.get(otherUserId, {}), []);
      });
    });

    describe('events', function () {
      it(code(5) + ' creates, reads, queries, updates and deletes events', async () => {
        const t0 = timestamp.now() - 1000;
        await store.events.create(userId, eventData('ev1', ['usage-llm'], { time: t0, endTime: t0, content: 1532 }));
        await store.events.create(userId, eventData('ev2', ['budget'], { type: 'money/chf', content: 20 }));
        const one = await store.events.getOne(userId, 'ev1');
        assert.strictEqual(one.content, 1532);
        assert.deepStrictEqual(one.streamIds, ['usage-llm']);

        const inLlm = await store.events.get(userId, { state: 'default', streams: [[{ any: ['usage-llm'] }]] }, { sortAscending: false });
        assert.deepStrictEqual(inLlm.map((e) => e.id), ['ev1']);
        const byType = await store.events.get(userId, { state: 'default', types: ['money/chf'] }, {});
        assert.deepStrictEqual(byType.map((e) => e.id), ['ev2']);
        const streamed = [];
        for await (const e of await store.events.getStreamed(userId, { state: 'default' }, { sortAscending: true })) streamed.push(e.id);
        assert.deepStrictEqual(streamed, ['ev1', 'ev2']);

        assert.ok(await store.events.update(userId, eventData('ev2', ['budget'], { type: 'money/chf', content: 30 })));
        assert.strictEqual((await store.events.getOne(userId, 'ev2')).content, 30);
        const merged = await store.events.updateWithMerge(userId, 'ev2', (stored) => Object.assign(stored, { content: 40 }), null);
        assert.strictEqual(merged.content, 40);
        assert.strictEqual((await store.events.getOne(userId, 'ev2')).content, 40);

        await store.events.delete(userId, await store.events.getOne(userId, 'ev2'));
        const deletions = [];
        for await (const e of await store.events.getDeletionsStreamed(userId, { deletedSince: 0 }, null)) deletions.push(e.id);
        assert.deepStrictEqual(deletions, ['ev2']);
        assert.deepStrictEqual((await store.events.get(userId, { state: 'all' }, {})).map((e) => e.id), ['ev1']);
      });

      it(code(6) + ' refuses high-frequency series types and attachments, writing nothing', async () => {
        await expectRefusal(store.events.create(userId, eventData('evs', ['usage'], { type: 'series:mass/kg' })), 'series create');
        assert.strictEqual(await store.events.getOne(userId, 'evs'), null);
        await expectRefusal(store.events.create(userId, eventData('eva', ['usage'], { attachments: [{ id: 'f', fileName: 'x' }] })), 'attachments create');
        assert.strictEqual(await store.events.getOne(userId, 'eva'), null);
        await expectRefusal(store.events.update(userId, eventData('ev1', ['usage-llm'], { type: 'series:mass/kg' })), 'series update');
        await expectRefusal(store.events.updateWithMerge(userId, 'ev1', (s) => Object.assign(s, { type: 'series:mass/kg' }), null), 'series merge');
        assert.strictEqual((await store.events.getOne(userId, 'ev1')).type, 'count/generic');
        await expectRefusal(store.events.addAttachment(userId, 'ev1', {}), 'addAttachment');
        await expectRefusal(store.events.getAttachment(userId, 'ev1', 'f'), 'getAttachment');
        await expectRefusal(store.events.deleteAttachment(userId, 'ev1', 'f'), 'deleteAttachment');
      });

      it(code(7) + ' writes inside a transaction', async () => {
        const transaction = await store.newTransaction();
        await transaction.exec(async () => {
          await store.events.create(userId, eventData('evt', ['usage'], { content: 7 }), transaction);
        });
        assert.strictEqual((await store.events.getOne(userId, 'evt')).content, 7);
      });

      it(code(8) + ' deleteUser keeps the data (an account erasure decides through retainUser / purgeUser)', async () => {
        await store.deleteUser(userId);
        assert.ok(await store.events.getOne(userId, 'ev1'));
        assert.deepStrictEqual(await store.countUserData(userId), { streams: 3, events: 2 });
        assert.deepStrictEqual(await store.countUserData(otherUserId), { streams: 0, events: 0 });
      });
    });

    describe('retention', function () {
      it(code(9) + ' records, lists (oldest first, paged) and replaces retention records', async () => {
        await store.retainUser(userId, { deletedAt: 2000, coreId: 'core-a', usernameHash: 'h1' });
        await store.events.create(otherUserId, eventData('o1', ['other'], {}));
        await store.retainUser(otherUserId, { deletedAt: 1000 });
        const rec = await store.getRetained(userId);
        assert.strictEqual(rec.userId, userId);
        assert.strictEqual(rec.deletedAt, 2000);
        assert.strictEqual(rec.coreId, 'core-a');
        assert.strictEqual(rec.usernameHash, 'h1');
        const all = (await store.listRetained()).filter((r) => [userId, otherUserId].includes(r.userId));
        assert.deepStrictEqual(all.map((r) => r.userId), [otherUserId, userId]);
        const everything = await store.listRetained();
        const page = await store.listRetained({ skip: 1, limit: 1 });
        assert.deepStrictEqual(page.map((r) => r.userId), [everything[1].userId]);
        const before = timestamp.now() - 1;
        assert.ok(rec.retainedAt >= before - 60, 'stamped retainedAt');
        await store.retainUser(userId, { deletedAt: 3000, retainedAt: 5 });
        const replaced = await store.getRetained(userId);
        assert.strictEqual(replaced.deletedAt, 3000);
        assert.strictEqual(replaced.coreId, undefined);
        assert.ok(replaced.retainedAt >= before, 'retainedAt is the storage\'s, not the caller\'s');
        assert.strictEqual(await store.getRetained(getUserId()), null);
      });

      it(code(10) + ' reads retained streams and events, a stream query covering the descendants', async () => {
        const tree = await store.getRetainedStreams(userId);
        assert.ok(findIn(tree, 'usage-llm'));
        const underUsage = await store.getRetainedEvents(userId, { streams: ['usage'], sortAscending: true });
        assert.deepStrictEqual(underUsage.map((e) => e.id).sort(), ['ev1', 'evt']);
        const typed = await store.getRetainedEvents(userId, { types: ['count/generic'], limit: 1 });
        assert.strictEqual(typed.length, 1);
        assert.deepStrictEqual(await store.getRetainedEvents(userId, { streams: ['no-such-stream'] }), []);
        assert.deepStrictEqual(await store.getRetainedStreams(getUserId()), []);
        assert.deepStrictEqual(await store.getRetainedEvents(getUserId(), {}), []);
      });

      it(code(11) + ' purgeUser removes the streams, events and record of the account only', async () => {
        await store.purgeUser(userId);
        assert.deepStrictEqual(await store.countUserData(userId), { streams: 0, events: 0 });
        assert.strictEqual(await store.getRetained(userId), null);
        assert.deepStrictEqual(await store.getRetainedStreams(userId), []);
        assert.ok(!(await store.listRetained()).some((r) => r.userId === userId));
        assert.ok(await store.getRetained(otherUserId));
        assert.deepStrictEqual(await store.countUserData(otherUserId), { streams: 0, events: 1 });
        // purging twice, or an account without data, is not an error
        await store.purgeUser(userId);
      });
    });

    describe('backup', function () {
      let source, target;

      before(() => {
        source = getUserId();
        target = getUserId();
      });

      after(async () => {
        await store.purgeUser(source);
        await store.purgeUser(target);
      });

      async function exportAll (id) {
        const streams = await store.exportUserStreams(id);
        const events = [];
        for await (const e of store.exportUserEvents(id)) events.push(e);
        return { streams, events };
      }

      const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

      it(code(12) + ' exports nothing (and creates nothing) for an account without managed data', async () => {
        const fresh = getUserId();
        assert.deepStrictEqual(await exportAll(fresh), { streams: [], events: [] });
        assert.deepStrictEqual(await store.countUserData(fresh), { streams: 0, events: 0 });
      });

      it(code(13) + ' exports every row (trashed, deleted, deletion records), parents first, and imports them back unchanged', async () => {
        await store.streams.create(source, streamData('b-root', '*', 'Root'));
        await store.streams.create(source, streamData('b-child', 'b-root', 'Child'));
        await store.streams.create(source, streamData('b-leaf', 'b-child', 'Leaf'));
        await store.streams.create(source, streamData('b-gone', null, 'Gone'));
        await store.streams.delete(source, 'b-gone');
        await store.streams.create(source, streamData('b-bin', null, 'Bin'));
        await store.streams.update(source, Object.assign(streamData('b-bin', '*', 'Bin'), { trashed: true }));
        await store.events.create(source, eventData('b-e1', ['b-leaf'], { content: 1 }));
        await store.events.create(source, eventData('b-e2', ['b-child'], { content: 2, trashed: true }));
        await store.events.create(source, eventData('b-e3', ['b-root'], { content: 3 }));
        await store.events.delete(source, await store.events.getOne(source, 'b-e3'));

        const exported = await exportAll(source);
        const ids = exported.streams.map((s) => s.id);
        assert.deepStrictEqual([...ids].sort(), ['b-bin', 'b-child', 'b-gone', 'b-leaf', 'b-root']);
        assert.ok(ids.indexOf('b-root') < ids.indexOf('b-child') && ids.indexOf('b-child') < ids.indexOf('b-leaf'), 'parents first: ' + ids);
        assert.ok(exported.streams.find((s) => s.id === 'b-gone').deleted != null, 'deletion record exported');
        assert.strictEqual(exported.streams.find((s) => s.id === 'b-bin').trashed, true);
        assert.ok(exported.streams.every((s) => s.children == null), 'flat');
        assert.deepStrictEqual(exported.events.map((e) => e.id).sort(), ['b-e1', 'b-e2', 'b-e3']);
        assert.ok(exported.events.find((e) => e.id === 'b-e3').deleted != null, 'deleted event exported');

        // Children before parents in the input: the import orders them.
        await store.importUserStreams(target, [...exported.streams].reverse());
        await store.importUserEvents(target, exported.events);
        const imported = await exportAll(target);
        assert.deepStrictEqual([...imported.streams].sort(byId), [...exported.streams].sort(byId));
        assert.deepStrictEqual([...imported.events].sort(byId), [...exported.events].sort(byId));

        // The imported account answers queries like the source (descendants included).
        const underRoot = await store.events.get(target, { state: 'all', streams: [[{ any: ['b-root', 'b-child', 'b-leaf'] }]] }, {});
        assert.deepStrictEqual(underRoot.map((e) => e.id).sort(), ['b-e1', 'b-e2']);
        assert.deepStrictEqual(await store.countUserData(target), await store.countUserData(source));
      });

      it(code(15) + ' an import onto an event id already stored is refused, nothing of it written (a restore targets an empty account)', async () => {
        const onto = getUserId();
        try {
          await store.events.create(onto, eventData('c-stored', ['c-s'], { content: 1 }));
          await assert.rejects(store.importUserEvents(onto, [eventData('c-new', ['c-s'], { content: 2 }), eventData('c-stored', ['c-s'], { content: 3 })]));
          const events = (await exportAll(onto)).events;
          assert.deepStrictEqual(events.map((e) => [e.id, e.content]), [['c-stored', 1]]);
        } finally {
          await store.purgeUser(onto);
        }
      });
    });

    describe('listing the ids holding data', function () {
      let withStream, withEvent, deletionOnly, recordOnly, fresh;

      before(() => {
        [withStream, withEvent, deletionOnly, recordOnly, fresh] = [getUserId(), getUserId(), getUserId(), getUserId(), getUserId()];
      });

      after(async () => {
        for (const id of [withStream, withEvent, deletionOnly, recordOnly, fresh]) await store.purgeUser(id);
      });

      /** Every id, page by page. */
      async function walk (limit) {
        const out = [];
        let after = null;
        for (;;) {
          const page = await store.listUserIdsWithData({ after, limit });
          assert.ok(page.length <= limit, 'page within the limit');
          out.push(...page);
          if (page.length < limit) return out;
          after = page[page.length - 1];
        }
      }

      it(code(14) + ' lists the ids holding a stream or event row in any state, ascending, keyset paged; never an id without rows; creates nothing', async () => {
        await store.streams.create(withStream, streamData('l-s', '*', 'S'));
        await store.events.create(withEvent, eventData('l-e', ['l-none'], {}));
        await store.streams.create(deletionOnly, streamData('l-gone', null, 'Gone'));
        await store.streams.delete(deletionOnly, 'l-gone');
        assert.deepStrictEqual(await store.countUserData(deletionOnly), { streams: 0, events: 0 });
        await store.retainUser(recordOnly, { deletedAt: 1 });
        await store.countUserData(fresh);

        const all = await walk(2);
        assert.strictEqual(new Set(all).size, all.length, 'no id twice');
        for (let i = 1; i < all.length; i++) assert.ok(all[i - 1] < all[i], 'ascending: ' + all[i - 1] + ' ' + all[i]);
        const ours = [withStream, withEvent, deletionOnly, recordOnly, fresh];
        assert.deepStrictEqual(all.filter((id) => ours.includes(id)), [withStream, withEvent, deletionOnly].sort());
        assert.deepStrictEqual(await walk(1000), all, 'the same whatever the page size');
        assert.deepStrictEqual(await store.listUserIdsWithData({ after: all[all.length - 1] }), [], 'after the last: empty');
        const firstTwo = await store.listUserIdsWithData({ limit: 2 });
        assert.deepStrictEqual(firstTwo, all.slice(0, 2), 'from the first when no `after`');
        assert.deepStrictEqual(await store.exportUserStreams(fresh), [], 'listing created nothing');
      });
    });
  });
}
