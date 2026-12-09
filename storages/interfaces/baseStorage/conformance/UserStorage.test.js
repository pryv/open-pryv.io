/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * UserStorage conformance test suite.
 * Tests the common BaseStorage contract: insertOne -> find -> findOne ->
 * updateOne -> delete -> findDeletions -> removeAll -> count, the backup
 * round-trip, and the update-path contract [USUP]. Run against a real
 * collection on each engine by components/storage/test/unit/userStorageConformance.test.js.
 *
 * @param {Function} getStorage - function returning an initialized BaseStorage subclass instance
 * @param {Function} getUserId - function returning a unique userId for test isolation
 * @param {Function} cleanupFn - function(userId, callback) called after tests for cleanup
 */
export default function conformanceTests (getStorage, getUserId, cleanupFn) {
  const assert = require('node:assert');
  const { validateUserStorage } = require('../UserStorage.ts');

  describe('UserStorage conformance', () => {
    let storage;
    let userId;

    before(async () => {
      storage = getStorage();
      userId = await getUserId(); // may be async: an id the storage accepts rows for
    });

    after((done) => {
      if (cleanupFn) return cleanupFn(userId, done);
      done();
    });

    it('[US01] must pass validateUserStorage', () => {
      validateUserStorage(storage);
    });

    it('[US02] getCollectionInfo() must return name and useUserId', () => {
      const info = storage.getCollectionInfo(userId);
      assert.ok(info.name, 'must have a collection name');
      assert.strictEqual(info.useUserId, userId);
    });

    it('[US03] countAll() must return 0 initially', (done) => {
      storage.countAll(userId, (err, count) => {
        if (err) return done(err);
        assert.strictEqual(count, 0);
        done();
      });
    });

    it('[US04] insertOne() must insert an item', (done) => {
      storage.insertOne(userId, { id: 'test-item-1', data: 'hello' }, (err, result) => {
        if (err) return done(err);
        assert.ok(result, 'must return the inserted item');
        done();
      });
    });

    it('[US05] find() must return the inserted item', (done) => {
      storage.find(userId, {}, null, (err, items) => {
        if (err) return done(err);
        assert.ok(Array.isArray(items));
        assert.ok(items.length >= 1);
        done();
      });
    });

    it('[US06] findOne() must return a single item', (done) => {
      storage.findOne(userId, { id: 'test-item-1' }, null, (err, item) => {
        if (err) return done(err);
        assert.ok(item, 'must find the item');
        assert.strictEqual(item.id, 'test-item-1');
        done();
      });
    });

    it('[US07] count() must reflect inserted items', (done) => {
      storage.count(userId, {}, (err, count) => {
        if (err) return done(err);
        assert.ok(count >= 1);
        done();
      });
    });

    it('[US08] findOneAndUpdate() must update and return the item', (done) => {
      storage.findOneAndUpdate(userId, { id: 'test-item-1' }, { data: 'updated' }, (err, item) => {
        if (err) return done(err);
        assert.ok(item);
        assert.strictEqual(item.data, 'updated');
        done();
      });
    });

    it('[US09] removeOne() must remove a single item', (done) => {
      storage.insertOne(userId, { id: 'test-item-2', data: 'to-remove' }, (err) => {
        if (err) return done(err);
        storage.removeOne(userId, { id: 'test-item-2' }, (err2) => {
          if (err2) return done(err2);
          storage.findOne(userId, { id: 'test-item-2' }, null, (err3, item) => {
            if (err3) return done(err3);
            assert.strictEqual(item, null);
            done();
          });
        });
      });
    });

    it('[USIN1] find() with an empty $in list matches nothing', async () => {
      const promised = (fn) => new Promise((resolve, reject) => fn((err, res) => (err ? reject(err) : resolve(res))));
      const other = await getUserId();
      await promised((cb) => storage.insertOne(other, { id: 'in-1', data: 'x' }, cb));
      assert.deepStrictEqual(await promised((cb) => storage.find(other, { id: { $in: [] } }, null, cb)), []);
      assert.strictEqual((await promised((cb) => storage.find(other, { id: { $in: ['in-1'] } }, null, cb))).length, 1);
      await promised((cb) => storage.removeAll(other, cb));
    });

    it('[US15] fieldSizes() gives how many fields are above a size, and the largest', async () => {
      const promised = (fn) => new Promise((resolve, reject) => fn((err, res) => (err ? reject(err) : resolve(res))));
      const other = await getUserId();
      assert.deepStrictEqual(await storage.fieldSizes(other, 'data', 1), { over: 0, max: 0 });
      await promised((cb) => storage.insertOne(other, { id: 'size-1', data: { k: 'é'.repeat(50) } }, cb));
      await promised((cb) => storage.insertOne(other, { id: 'size-2', data: { k: 'a' } }, cb));
      await promised((cb) => storage.insertOne(userId, { id: 'size-3', data: { k: 'a'.repeat(5000) } }, cb));
      const sizes = await storage.fieldSizes(other, 'data', 50);
      assert.strictEqual(sizes.over, 1);
      // {"k":"..."}: 108 bytes, and the space an engine may store after the colon
      assert.ok(sizes.max === 108 || sizes.max === 109, String(sizes.max));
      assert.strictEqual((await storage.fieldSizes(other, 'data', 109)).over, 0);
      await promised((cb) => storage.removeAll(other, cb));
    });

    it('[US10] removeAll() must remove all items', (done) => {
      storage.removeAll(userId, (err) => {
        if (err) return done(err);
        storage.countAll(userId, (err2, count) => {
          if (err2) return done(err2);
          assert.strictEqual(count, 0);
          done();
        });
      });
    });

    describe('migration methods', () => {
      it('[US11] exportAll() must return all raw documents', (done) => {
        storage.insertOne(userId, { id: 'export-1', data: 'raw' }, (err) => {
          if (err) return done(err);
          storage.exportAll(userId, (err2, docs) => {
            if (err2) return done(err2);
            assert.ok(Array.isArray(docs));
            assert.ok(docs.length >= 1);
            done();
          });
        });
      });

      it('[US12] clearAll() must remove all documents', (done) => {
        storage.clearAll(userId, (err) => {
          if (err) return done(err);
          storage.countAll(userId, (err2, count) => {
            if (err2) return done(err2);
            assert.strictEqual(count, 0);
            done();
          });
        });
      });

      it('[US13] importAll() restores what exportAll() produced (the backup round-trip)', async () => {
        const call = (fn, ...args) => new Promise((resolve, reject) => fn.call(storage, userId, ...args, (err, res) => err ? reject(err) : resolve(res)));
        await call(storage.insertOne, { id: 'import-1', data: { a: 1 } });
        await call(storage.insertOne, { id: 'import-2', data: 'imported2' });
        const byId = (docs) => [...docs].sort((x, y) => x.id.localeCompare(y.id));
        const exported = byId(await call(storage.exportAll));
        assert.strictEqual(exported.length, 2);
        await call(storage.clearAll);
        await call(storage.importAll, exported);
        assert.deepStrictEqual(byId(await call(storage.exportAll)), exported);
        await call(storage.clearAll);
      });

      // A restore targets an empty account: a conflicting row refuses the
      // whole batch on every engine, nothing written.
      it('[USIM1] importAll() of an id already stored: a duplicate error, the stored row kept, nothing of the batch written', async () => {
        const call = (fn, ...args) => new Promise((resolve, reject) => fn.call(storage, userId, ...args, (err, res) => err ? reject(err) : resolve(res)));
        await call(storage.insertOne, { id: 'im-kept', data: 'stored' });
        await assert.rejects(call(storage.importAll, [{ id: 'im-new', data: 'new' }, { id: 'im-kept', data: 'restored' }]),
          (err) => err.isDuplicate === true);
        const ids = (await call(storage.exportAll)).map((d) => [d.id, d.data]);
        assert.deepStrictEqual(ids, [['im-kept', 'stored']]);
        await call(storage.clearAll);
      });

      it('[USIM2] importAll() of an id repeated in the batch: a duplicate error, nothing written', async () => {
        const call = (fn, ...args) => new Promise((resolve, reject) => fn.call(storage, userId, ...args, (err, res) => err ? reject(err) : resolve(res)));
        await assert.rejects(call(storage.importAll, [{ id: 'im-1', data: 'a' }, { id: 'im-2', data: 'b' }, { id: 'im-1', data: 'c' }]),
          (err) => err.isDuplicate === true);
        assert.deepStrictEqual(await call(storage.exportAll), []);
      });

      it('[US14] importAll() with empty array must be a no-op', (done) => {
        storage.importAll(userId, [], (err) => {
          if (err) return done(err);
          done();
        });
      });
    });

    // The shared update-path contract (interfaces/_shared/updatePath.ts): a
    // JSON field merges ONE level, the object form's sub-keys are literal (they
    // may contain dots), and a deeper dotted key is refused on every engine.
    describe('[USUP] update paths on a JSON field', () => {
      const call = (fn, ...args) => new Promise((resolve, reject) => fn.call(storage, userId, ...args, (err, res) => err ? reject(err) : resolve(res)));
      const read = async () => (await call(storage.findOne, { id: 'upd' }, null)).data;

      beforeEach(async () => {
        await call(storage.removeAll);
        await call(storage.insertOne, { id: 'upd', data: { keep: 1, drop: 2 } });
      });

      it('[USU1] $set and $unset of "field.key" touch that one entry', async () => {
        await call(storage.updateOne, { id: 'upd' }, { $set: { 'data.added': 3 }, $unset: { 'data.drop': '' } });
        assert.deepStrictEqual(await read(), { keep: 1, added: 3 });
      });

      it('[USU2] the object form merges one level, its sub-keys literal (dots included)', async () => {
        await call(storage.updateOne, { id: 'upd' }, { data: { 'com.example.app': { x: 1 }, drop: null } });
        assert.deepStrictEqual(await read(), { keep: 1, 'com.example.app': { x: 1 } });
      });

      it('[USU3] a deeper dotted key is refused and leaves the item untouched', async () => {
        await assert.rejects(call(storage.updateOne, { id: 'upd' }, { $set: { 'data.a.b': 1 } }));
        assert.deepStrictEqual(await read(), { keep: 1, drop: 2 });
      });

      it('[USU4] an operator no engine implements ($pull, $push) is refused and leaves the item untouched', async () => {
        await assert.rejects(call(storage.updateOne, { id: 'upd' }, { $set: { 'data.added': 3 }, $pull: { 'data.keep': 1 } }), /Unsupported update operator "\$pull"/);
        await assert.rejects(call(storage.updateMany, { id: 'upd' }, { $push: { data: 1 } }), /Unsupported update operator "\$push"/);
        assert.deepStrictEqual(await read(), { keep: 1, drop: 2 });
      });
    });

    // The compareAndSetJson contract (interfaces/_shared/jsonPath.ts), the same
    // answer on every engine.
    describe('[USCS] compareAndSetJson on a JSON field', () => {
      const call = (fn, ...args) => new Promise((resolve, reject) => fn.call(storage, userId, ...args, (err, res) => err ? reject(err) : resolve(res)));
      const cas = (id, guards, sets) => call(storage.compareAndSetJson, { id }, guards, sets);
      const read = async (id) => (await call(storage.findOne, { id }, null)).data;

      beforeEach(async () => {
        await call(storage.removeAll);
        await call(storage.insertOne, { id: 'cas', data: { n: 1, sub: { k: 'v' } } });
      });

      it('[USCS1] writes when the guards hold, refuses (false, nothing written) when one fails', async () => {
        assert.strictEqual(await cas('cas', [{ path: ['data', 'n'], lt: 2 }], [{ path: ['data', 'n'], value: 2 }]), true);
        assert.strictEqual(await cas('cas', [{ path: ['data', 'n'], lt: 2 }], [{ path: ['data', 'n'], value: 3 }]), false);
        assert.strictEqual(await cas('cas', [{ path: ['data', 'sub', 'k'], eq: 'v' }], [{ path: ['data', 'sub', 'k'], value: 'w' }]), true);
        assert.deepStrictEqual(await read('cas'), { n: 2, sub: { k: 'w' } });
      });

      it('[USCS2] an absent top-level field counts as an empty object: a 2-segment set creates it', async () => {
        await call(storage.insertOne, { id: 'cas-bare' });
        assert.strictEqual(await cas('cas-bare', [{ path: ['data', 't'], absent: true }], [{ path: ['data', 't'], value: { f: 1 } }]), true);
        assert.deepStrictEqual(await read('cas-bare'), { t: { f: 1 } });
      });

      it('[USCS3] a deeper set under an absent top-level field writes nothing and answers false', async () => {
        await call(storage.insertOne, { id: 'cas-bare' });
        assert.strictEqual(await cas('cas-bare', [{ path: ['data', 't'], absent: true }], [{ path: ['data', 't', 'f'], value: 1 }]), false);
        assert.ok((await read('cas-bare')) == null);
        assert.strictEqual(await cas('cas', [{ path: ['data', 'n'], eq: 1 }], [{ path: ['data', 'n', 'x'], value: 1 }]), false);
        assert.deepStrictEqual(await read('cas'), { n: 1, sub: { k: 'v' } });
      });
    });
  });
}
