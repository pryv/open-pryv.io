/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * AccessesStorage conformance test suite: the methods the accesses collection
 * carries beyond `UserStorage`, against a real collection on each engine
 * (components/storage/test/unit/accessesStorageConformance.test.js).
 *
 * @param {Function} getStorage - returns the initialized accesses storage
 * @param {Function} getUserId - returns (or resolves) a unique user id the storage accepts rows for
 * @param {Function} cleanupFn - function (userId, callback) called after the tests
 */
export default function conformanceTests (getStorage, getUserId, cleanupFn) {
  const assert = require('node:assert');
  const { validateAccessesStorage } = require('../AccessesStorage.ts');

  describe('AccessesStorage conformance', () => {
    let storage, userId, otherId;
    let n = 0;
    const EXCEPT = { clientDataKey: 'marked', serverApps: { createdBy: 'system', namePrefix: 'oauth:', unlessKey: 'cmc' } };

    const promised = (fn) => new Promise((resolve, reject) => fn((err, res) => (err ? reject(err) : resolve(res))));
    function insert (props, owner = userId) {
      n++;
      return promised((cb) => storage.insertOne(owner, {
        id: 'acc-' + n, token: 'acc-token-' + n + '-' + owner, type: 'shared', name: 'acc ' + n, permissions: [], created: n, createdBy: 'owner', modified: n, modifiedBy: 'owner', ...props
      }, cb));
    }
    const count = (max = 1000) => storage.countHeld(userId, max, EXCEPT);

    before(async () => {
      storage = getStorage();
      userId = await getUserId();
      otherId = await getUserId();
    });

    afterEach(async () => {
      for (const id of [userId, otherId]) await promised((cb) => storage.removeAll(id, cb));
    });

    after((done) => {
      if (cleanupFn == null) return done();
      cleanupFn(userId, (err) => (err ? done(err) : cleanupFn(otherId, done)));
    });

    it('[ASC1] must pass validateAccessesStorage', () => {
      validateAccessesStorage(storage);
    });

    it('[ASC2] countHeld() counts app and shared accesses, expired ones included, of this user only', async () => {
      assert.strictEqual(await count(), 0);
      await insert({});
      await insert({ type: 'app' });
      await insert({ expires: 1 });
      await insert({ type: 'personal' });
      await insert({}, otherId);
      assert.strictEqual(await count(), 3);
    });

    it('[ASC3] countHeld() leaves out deletion records and earlier versions', async () => {
      await insert({});
      const deleted = await insert({});
      await promised((cb) => storage.delete(userId, { id: deleted.id }, cb));
      const updated = await insert({});
      await promised((cb) => storage.snapshotHead(userId, updated.id, cb));
      assert.strictEqual(await count(), 2);
    });

    it('[ASC4] countHeld() leaves out what `except` describes, and nothing that only looks like it', async () => {
      await insert({ clientData: { marked: { role: 'x' } } });
      await insert({ type: 'app', name: 'oauth:c', createdBy: 'system' });
      await insert({ type: 'app', name: 'oauth:c', deviceName: 'd', createdBy: 'system', clientData: { oauth: { dataGrantId: 'g' } } });
      assert.strictEqual(await count(), 0);
      await insert({ clientData: { other: { marked: true } } });
      await insert({ type: 'app', name: 'oauth:c2', createdBy: 'owner' });
      await insert({ type: 'app', name: 'oauth-grant:c', createdBy: 'system' });
      await insert({ type: 'app', name: 'oauth:c3', createdBy: 'system', clientData: { cmc: {} } });
      await insert({ type: 'shared', name: 'oauth:c4', createdBy: 'system' });
      assert.strictEqual(await count(), 5);
    });

    it('[ASC5] countHeld() stops one above its bound', async () => {
      for (let i = 0; i < 4; i++) await insert({});
      assert.strictEqual(await count(4), 4);
      assert.strictEqual(await count(3), 4);
      assert.strictEqual(await count(1), 2);
    });

    it('[ASC6] permissionCounts() and fieldSizes() over the live accesses', async () => {
      assert.deepStrictEqual(await storage.permissionCounts(userId, 1), { over: 0, max: 0 });
      const permissions = (count) => Array.from({ length: count }, (_, i) => ({ streamId: 's' + i, level: 'read' }));
      await insert({ permissions: permissions(2) });
      await insert({ permissions: permissions(5), clientData: { k: 'a'.repeat(100) } });
      const deleted = await insert({ permissions: permissions(9), clientData: { k: 'a'.repeat(900) } });
      await promised((cb) => storage.delete(userId, { id: deleted.id }, cb));
      assert.deepStrictEqual(await storage.permissionCounts(userId, 2), { over: 1, max: 5 });
      assert.deepStrictEqual(await storage.permissionCounts(userId, 5), { over: 0, max: 5 });
      const sizes = await storage.fieldSizes(userId, 'clientData', 50);
      assert.strictEqual(sizes.over, 1);
      assert.ok(sizes.max >= 108 && sizes.max <= 110, String(sizes.max));
    });

    const versioned = (id, serial, update) => promised((cb) => storage.updateVersioned(userId, { id, serial }, update, cb));
    const history = async (id) => await storage.findHistory(userId, id);
    const stamps = (serial, extra = {}) => ({ modified: 100 + serial, modifiedBy: 'system', modifiedBySerial: null, serial, ...extra });

    it('[ASC7] updateVersioned() at the serial the access is at: a history row of the access as it was, the head updated', async () => {
      const a = await insert({ permissions: [{ streamId: 's1', level: 'read' }] });
      const first = await versioned(a.id, null, stamps(1, { permissions: [{ streamId: 's2', level: 'read' }] }));
      assert.strictEqual(first.id, a.id);
      assert.strictEqual(first.serial, 1);
      assert.deepStrictEqual(first.permissions, [{ streamId: 's2', level: 'read' }]);
      assert.strictEqual(first.token, a.token, 'the token stays');
      const second = await versioned(a.id, 1, stamps(2, { name: 'renamed' }));
      assert.strictEqual(second.serial, 2);
      const rows = await history(a.id);
      assert.deepStrictEqual(rows.map((r) => [r.serial ?? null, r.headId, r.permissions[0].streamId]), [[null, a.id, 's1'], [1, a.id, 's2']]);
      assert.ok(rows.every((r) => r.id !== a.id));
      if (a.integrity != null) {
        assert.ok(rows.every((r) => typeof r.integrity === 'string'), 'each history row has its own hash');
        assert.notStrictEqual(second.integrity, a.integrity);
      }
      const head = await promised((cb) => storage.findOne(userId, { id: a.id }, null, cb));
      assert.deepStrictEqual([head.serial, head.name], [2, 'renamed']);
    });

    it('[ASC8] updateVersioned() at another serial, or of a deleted access, or one of another user: null, nothing written', async () => {
      const a = await insert({});
      assert.strictEqual(await versioned(a.id, 1, stamps(2)), null);
      await versioned(a.id, null, stamps(1));
      assert.strictEqual(await versioned(a.id, null, stamps(2)), null);
      assert.strictEqual(await versioned(a.id, 2, stamps(3)), null);
      assert.strictEqual((await history(a.id)).length, 1);
      const theirs = await insert({}, otherId);
      assert.strictEqual(await versioned(theirs.id, null, stamps(1)), null);
      const gone = await insert({});
      await promised((cb) => storage.delete(userId, { id: gone.id }, cb));
      assert.strictEqual(await versioned(gone.id, null, stamps(1)), null);
      assert.strictEqual((await history(gone.id)).length, 0);
      assert.strictEqual(await versioned('no-such-access', null, stamps(1)), null);
    });

    it('[ASC9] updateVersioned(): of two at the same serial, one is written', async () => {
      const a = await insert({});
      const both = await Promise.all([versioned(a.id, null, stamps(1, { name: 'x' })), versioned(a.id, null, stamps(1, { name: 'y' }))]);
      assert.strictEqual(both.filter((r) => r != null).length, 1);
      assert.strictEqual((await history(a.id)).length, 1);
    });

    it('[ASC10] updateVersioned() renaming onto another live access is refused, nothing written', async () => {
      await insert({ name: 'taken' });
      const a = await insert({ name: 'free' });
      await assert.rejects(versioned(a.id, null, stamps(1, { name: 'taken' })));
      const head = await promised((cb) => storage.findOne(userId, { id: a.id }, null, cb));
      assert.deepStrictEqual([head.name, head.serial ?? null], ['free', null]);
      assert.strictEqual((await history(a.id)).length, 0);
    });

    it('[ASC11] updateVersioned() leaving name, type and device name as they are is not refused by a duplicate already stored', async function () {
      // Only an engine without a unique index can hold such a pair (written
      // before its check existed): `updateOne` writes a rename without the check.
      const pair = [1, 2].map((i) => ({ id: 'dup-' + i, token: 'dup-token-' + i + '-' + userId, type: 'shared', name: 'dup' + i, deviceName: 'd', permissions: [], created: i, createdBy: 'owner', modified: i, modifiedBy: 'owner' }));
      try {
        await promised((cb) => storage.insertMany(userId, pair, cb));
        for (const { id } of pair) await promised((cb) => storage.updateOne(userId, { id }, { name: 'dup' }, cb));
      } catch (err) {
        return this.skip(); // the engine refuses the pair itself
      }
      const live = await promised((cb) => storage.find(userId, { name: 'dup', deleted: null }, null, cb));
      if (live.length !== 2) return this.skip();
      const updated = await versioned('dup-1', null, stamps(1, { name: 'dup', deviceName: 'd', permissions: [{ streamId: 's1', level: 'read' }] }));
      assert.ok(updated, 'the update is written');
      assert.deepStrictEqual(updated.permissions, [{ streamId: 's1', level: 'read' }]);
      // A rename onto the other one is still refused.
      await promised((cb) => storage.insertOne(userId, { id: 'dup-3', token: 'dup-token-3-' + userId, type: 'shared', name: 'other', permissions: [], created: 3, createdBy: 'owner', modified: 3, modifiedBy: 'owner' }, cb));
      await assert.rejects(versioned('dup-3', null, stamps(1, { name: 'dup', deviceName: 'd' })));
    });

    // A restore targets an empty account: each live access is checked as
    // insertOne checks it, and a refusal leaves nothing of the batch.
    describe('[ASIM] insertMany() and importAll() of live accesses', () => {
      const access = (i, props = {}) => ({ id: 'im-' + i, token: 'im-token-' + i + '-' + userId, type: 'shared', name: 'im ' + i, permissions: [], created: i, createdBy: 'owner', modified: i, modifiedBy: 'owner', ...props });
      const ids = async () => (await promised((cb) => storage.findAll(userId, null, cb))).map((a) => a.id).sort();

      for (const method of ['insertMany', 'importAll']) {
        it(`[ASIM1] ${method}() of an access whose name, type and device name a stored live access has: a name duplicate, nothing written`, async () => {
          await insert({ name: 'taken', type: 'shared' });
          const before = await ids();
          await assert.rejects(promised((cb) => storage[method](userId, [access(1), access(2, { name: 'taken' })], cb)),
            (err) => err.isDuplicate === true);
          assert.deepStrictEqual(await ids(), before);
        });

        it(`[ASIM2] ${method}() of an access whose token a stored live access has: a duplicate, nothing written`, async () => {
          const stored = await insert({});
          const before = await ids();
          await assert.rejects(promised((cb) => storage[method](userId, [access(1), access(2, { token: stored.token })], cb)),
            (err) => err.isDuplicate === true);
          assert.deepStrictEqual(await ids(), before);
        });

        it(`[ASIM3] ${method}() of two live accesses with the same name, type and device name: a duplicate, nothing written`, async () => {
          await assert.rejects(promised((cb) => storage[method](userId, [access(1, { name: 'twice' }), access(2, { name: 'twice' })], cb)),
            (err) => err.isDuplicate === true);
          assert.deepStrictEqual(await ids(), []);
        });
      }
    });
  });
}
