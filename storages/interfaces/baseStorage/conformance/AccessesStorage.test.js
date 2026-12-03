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
  });
}
