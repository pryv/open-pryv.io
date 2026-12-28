/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * UserAccountStorage conformance test suite.
 * @param {Function} getStorage - async function returning an initialized UserAccountStorage instance
 * @param {Function} cleanupFn - async function called after tests for cleanup (receives userId)
 * @param {Function} [newUserId] - async function returning a fresh user id the
 *   storage accepts rows for (an engine may refuse ids its users index lacks);
 *   default: a bare cuid
 */
export default function conformanceTests (getStorage, cleanupFn, newUserId) {
  const assert = require('node:assert');
  const cuid = require('cuid');
  const timestamp = require('unix-timestamp');
  const encryption = require('utils').encryption;
  const { storeKeyValuesAsValues, STORE_KEY_VALUES_FORMAT } = require('../UserAccountStorage.ts');
  const newId = newUserId ?? (async () => cuid());

  describe('UserAccountStorage conformance', () => {
    const passwords = [];
    let userId;
    let storage;

    before(async () => {
      storage = await getStorage();
      userId = await newId();
      // create five passwords with one day delay between each other
      const now = timestamp.now();
      for (let i = 4; i >= 0; i--) {
        const password = `pass_${i}`;
        const passwordHash = await encryption.hash(password);
        const created = await storage.addPasswordHash(userId, passwordHash, 'test', timestamp.add(now, `-${i}d`));
        assert.ok(created.time != null);
        created.password = password;
        passwords.push(created);
      }
    });

    after(async () => {
      if (cleanupFn) await cleanupFn(userId);
    });

    describe('addPasswordHash()', () => {
      it('[B2I7] must throw an error if two passwords are added with the same time', async () => {
        const userId2 = await newId();
        const now = timestamp.now();
        await storage.addPasswordHash(userId2, 'hash_1', 'test', now);
        try {
          await storage.addPasswordHash(userId2, 'hash_2', 'test', now);
          assert.fail('should throw an error');
        } catch (e) {
          if (e.code === 'ERR_ASSERTION') throw e;
          // Expected: duplicate time constraint violation
        } finally {
          await storage._clearAll(userId2);
        }
      });
    });

    describe('getPasswordHash()', () => {
      it('must return the most recent password hash', async () => {
        const hash = await storage.getPasswordHash(userId);
        assert.ok(hash != null);
        // The most recent password is the last one added (pass_0)
        const lastPassword = passwords[passwords.length - 1];
        assert.strictEqual(hash, lastPassword.hash);
      });
    });

    describe('getCurrentPasswordTime()', () => {
      it('[85PW] must return the time of the current password', async () => {
        const uId = await newId();
        const time = timestamp.now('-1w');
        await storage.addPasswordHash(uId, 'hash', 'test', time);
        const actualTime = await storage.getCurrentPasswordTime(uId);
        assert.strictEqual(actualTime, time, 'times should match');
      });

      it('[V54S] must throw an error if there is no password for the user id', async () => {
        try {
          await storage.getCurrentPasswordTime(cuid());
        } catch (e) {
          assert.match(e.message, /No password found/);
          return;
        }
        assert.fail('should throw an error');
      });
    });

    describe('passwordExistsInHistory()', () => {
      it('[1OQP] must return true when looking for existing passwords', async () => {
        for (const password of passwords) {
          const passwordExists = await storage.passwordExistsInHistory(userId, password.password, passwords.length);
          assert.strictEqual(passwordExists, true, 'should find password ' + JSON.stringify(password));
        }
      });

      it('[DO33] must return false when looking for a non-existing password', async () => {
        const passwordExists = await storage.passwordExistsInHistory(userId, 'unknown-password', passwords.length);
        assert.strictEqual(passwordExists, false, 'should not find password with non-existing hash');
      });

      it('[FEYP] must return false when looking for an existing password that is beyond the given range', async () => {
        const oldestPassword = passwords[0];
        const passwordExists = await storage.passwordExistsInHistory(userId, oldestPassword.password, passwords.length - 1);
        assert.strictEqual(passwordExists, false, 'should not find password beyond the given range: ' + JSON.stringify(oldestPassword));
      });
    });

    describe('getKeyValueDataForStore()', () => {
      const storeId = 'test-store-' + cuid();

      it('must set and get a value', async () => {
        const kvStore = storage.getKeyValueDataForStore(storeId);
        await kvStore.set(userId, 'key1', { some: 'value' });
        const value = await kvStore.get(userId, 'key1');
        assert.deepStrictEqual(value, { some: 'value' });
      });

      it('must return null for non-existing key', async () => {
        const kvStore = storage.getKeyValueDataForStore(storeId);
        const value = await kvStore.get(userId, 'non-existing');
        assert.strictEqual(value, null);
      });

      it('must return all values with getAll', async () => {
        const kvStore = storage.getKeyValueDataForStore(storeId);
        await kvStore.set(userId, 'key2', 'value2');
        const all = await kvStore.getAll(userId);
        assert.ok(all.key1 != null);
        assert.ok(all.key2 != null);
      });

      it('[UAK1] setting a key to null removes it', async () => {
        const kvStore = storage.getKeyValueDataForStore(storeId);
        await kvStore.set(userId, 'key3', 'value3');
        await kvStore.set(userId, 'key3', null);
        assert.strictEqual(await kvStore.get(userId, 'key3'), null);
        assert.ok(!('key3' in await kvStore.getAll(userId)));
      });
    });

    // Optional methods (feature-detected by their callers): reads over many accounts at once.
    describe('reads over many accounts', () => {
      it('[UABR1] getAccountFieldForUsers() answers the latest version per account, leaves out a cleared field, an account without it and an unknown id', async function () {
        if (typeof storage.getAccountFieldForUsers !== 'function') this.skip();
        const [a, b, c] = [await newId(), await newId(), await newId()];
        const unknown = cuid();
        try {
          await storage.setAccountField(a, 'uabr', { v: 1 }, 'test', 1000);
          await storage.setAccountField(a, 'uabr', { v: 3 }, 'test', 3000);
          await storage.setAccountField(a, 'uabr', { v: 2 }, 'test', 2000);
          await storage.setAccountField(a, 'other', 'not this one', 'test', 4000);
          await storage.setAccountField(b, 'uabr', 'set', 'test', 1000);
          await storage.setAccountField(b, 'uabr', null, 'test', 2000);
          await storage.setAccountField(c, 'other', 'x', 'test', 1000);
          const got = await storage.getAccountFieldForUsers([a, b, c, unknown], 'uabr');
          assert.ok(got instanceof Map);
          assert.deepStrictEqual([...got.entries()], [[a, { v: 3 }]]);
          assert.deepStrictEqual(await storage.getAccountFieldForUsers([], 'uabr'), new Map());
        } finally {
          if (cleanupFn) for (const id of [a, b, c, unknown]) await cleanupFn(id);
        }
      });

      it('[UABR2] getAllForUsers() answers each account\'s keys of the store only, leaves out an account without any', async function () {
        const storeId = 'uabr-store-' + cuid();
        const kv = storage.getKeyValueDataForStore(storeId);
        if (typeof kv.getAllForUsers !== 'function') this.skip();
        const otherStore = storage.getKeyValueDataForStore(storeId + '-other');
        const [a, b, c] = [await newId(), await newId(), await newId()];
        const unknown = cuid();
        try {
          await kv.set(a, 'state', { deadline: 5 });
          await kv.set(a, 'transfer', { status: 'open' });
          await otherStore.set(a, 'state', 'other store');
          await otherStore.set(b, 'state', 'other store only');
          await kv.set(c, 'state', 'gone');
          await kv.set(c, 'state', null);
          const got = await kv.getAllForUsers([a, b, c, unknown]);
          assert.ok(got instanceof Map);
          assert.deepStrictEqual([...got.keys()], [a]);
          assert.deepStrictEqual(got.get(a), { state: { deadline: 5 }, transfer: { status: 'open' } });
          assert.deepStrictEqual(got.get(a), await kv.getAll(a), 'what getAll answers');
        } finally {
          if (cleanupFn) for (const id of [a, b, c, unknown]) await cleanupFn(id);
        }
      });

      it('[UABR3] both answer every account of a list longer than one statement takes', async function () {
        const storeId = 'uabr-many-' + cuid();
        const kv = storage.getKeyValueDataForStore(storeId);
        if (typeof storage.getAccountFieldForUsers !== 'function' || typeof kv.getAllForUsers !== 'function') this.skip();
        this.timeout(120000);
        const first = await newId();
        const last = await newId();
        const unknown = Array.from({ length: 1100 }, () => cuid());
        try {
          for (const id of [first, last]) {
            await storage.setAccountField(id, 'uabr', id, 'test', 1000);
            await kv.set(id, 'state', id);
          }
          const ids = [first, ...unknown, last];
          const fields = await storage.getAccountFieldForUsers(ids, 'uabr');
          assert.deepStrictEqual([...fields.entries()].sort(), [[first, first], [last, last]].sort());
          const all = await kv.getAllForUsers(ids);
          assert.deepStrictEqual([...all.entries()].sort(), [[first, { state: first }], [last, { state: last }]].sort());
        } finally {
          if (cleanupFn) for (const id of [first, last, ...unknown]) await cleanupFn(id);
        }
      });
    });

    describe('clearHistory()', () => {
      it('must clear password history for user', async () => {
        const uId = await newId();
        await storage.addPasswordHash(uId, 'hash1', 'test', timestamp.now());
        await storage.clearHistory(uId);
        const hash = await storage.getPasswordHash(uId);
        assert.strictEqual(hash, undefined);
      });
    });

    describe('getAccountFieldsWithMeta()', () => {
      it('[ATM06] must return each field\'s current value with its latest and first times', async () => {
        const uId = await newId();
        await storage.setAccountField(uId, 'email', 'a@example.com', 'first', 1000);
        await storage.setAccountField(uId, 'email', 'b@example.com', 'second', 3000);
        await storage.setAccountField(uId, 'email', 'c@example.com', 'third', 2000);
        await storage.setAccountField(uId, 'language', 'fr', 'lang', 1500);
        const fields = await storage.getAccountFieldsWithMeta(uId);
        assert.deepStrictEqual(fields, {
          email: { value: 'b@example.com', time: 3000, createdBy: 'second', firstTime: 1000 },
          language: { value: 'fr', time: 1500, createdBy: 'lang', firstTime: 1500 }
        });
        // same current values as getAccountFields()
        const plain = await storage.getAccountFields(uId);
        assert.deepStrictEqual(plain, { email: 'b@example.com', language: 'fr' });
        if (cleanupFn) await cleanupFn(uId);
      });

      it('[ATM07] must return an empty object for a user without fields', async () => {
        assert.deepStrictEqual(await storage.getAccountFieldsWithMeta(cuid()), {});
      });
    });

    describe('setAccountField()', () => {
      it('[ATM10] a write on the same instant as another version of the field goes just after it', async () => {
        const uId = await newId();
        await storage.setAccountField(uId, 'language', 'en', 'a', 1000);
        const second = await storage.setAccountField(uId, 'language', 'fr', 'b', 1000);
        assert.strictEqual(second.time, 1000.001);
        const third = await storage.setAccountField(uId, 'language', 'de', 'c', 1000);
        assert.strictEqual(third.time, 1000.002);
        assert.strictEqual(await storage.getAccountField(uId, 'language'), 'de');
        const history = await storage.getAccountFieldHistory(uId, 'language');
        assert.deepStrictEqual(history.map((h) => [h.value, h.time]), [['de', 1000.002], ['fr', 1000.001], ['en', 1000]]);
        // another field at the same instant is not moved
        const other = await storage.setAccountField(uId, 'email', 'x@example.com', 'd', 1000);
        assert.strictEqual(other.time, 1000);
        if (cleanupFn) await cleanupFn(uId);
      });

      it('[ATM09] concurrent writes of one field all land', async () => {
        const uId = await newId();
        const values = ['a', 'b', 'c', 'd', 'e'];
        await Promise.all(values.map((v) => storage.setAccountField(uId, 'language', v, v, 2000)));
        const history = await storage.getAccountFieldHistory(uId, 'language');
        assert.deepStrictEqual(history.map((h) => h.value).sort(), values);
        assert.strictEqual(new Set(history.map((h) => h.time)).size, values.length);
        if (cleanupFn) await cleanupFn(uId);
      });
    });

    describe('rewriteAccountFieldValue()', () => {
      it('[KRES1] replaces the current value in place only while it is the expected one: same time and author, no new version, false when changed or gone', async () => {
        const uId = await newId();
        await storage.setAccountField(uId, 'sealed', 'envelope-old-v1', 'holder-early', 1000);
        await storage.setAccountField(uId, 'sealed', 'envelope-old-v2', 'holder', 2000);
        await storage.setAccountField(uId, 'other', 'envelope-old-v2', 'holder', 2000);
        // not the current value (an earlier version holds it): nothing written
        assert.strictEqual(await storage.rewriteAccountFieldValue(uId, 'sealed', 'envelope-old-v1', 'envelope-new'), false);
        assert.strictEqual(await storage.getAccountField(uId, 'sealed'), 'envelope-old-v2');
        // the current value: written in place
        assert.strictEqual(await storage.rewriteAccountFieldValue(uId, 'sealed', 'envelope-old-v2', 'envelope-new'), true);
        assert.strictEqual(await storage.getAccountField(uId, 'sealed'), 'envelope-new');
        const history = await storage.getAccountFieldHistory(uId, 'sealed');
        assert.deepStrictEqual(history.map((h) => [h.value, h.time, h.createdBy]),
          [['envelope-new', 2000, 'holder'], ['envelope-old-v1', 1000, 'holder-early']], 'same time and author, no version added');
        assert.strictEqual(await storage.getAccountField(uId, 'other'), 'envelope-old-v2', 'another field with the same value untouched');
        // changed meanwhile: false, nothing written
        assert.strictEqual(await storage.rewriteAccountFieldValue(uId, 'sealed', 'envelope-old-v2', 'envelope-newer'), false);
        assert.strictEqual(await storage.getAccountField(uId, 'sealed'), 'envelope-new');
        // gone: false, nothing written
        await storage.deleteAccountField(uId, 'sealed');
        assert.strictEqual(await storage.rewriteAccountFieldValue(uId, 'sealed', 'envelope-new', 'envelope-newer'), false);
        assert.strictEqual(await storage.getAccountField(uId, 'sealed'), null);
        // another account with the same value: untouched
        const other = await newId();
        await storage.setAccountField(other, 'sealed', 'envelope-new', 'holder', 3000);
        await storage.setAccountField(uId, 'sealed', 'envelope-new', 'holder', 3000);
        assert.strictEqual(await storage.rewriteAccountFieldValue(uId, 'sealed', 'envelope-new', 'envelope-mine'), true);
        assert.strictEqual(await storage.getAccountField(other, 'sealed'), 'envelope-new');
        if (cleanupFn) {
          await cleanupFn(uId);
          await cleanupFn(other);
        }
      });
    });

    describe('migration methods', () => {
      it('_exportAll() must return passwords and storeKeyValues', async () => {
        const uId = await newId();
        const time = timestamp.now();
        await storage.addPasswordHash(uId, 'hash_export', 'test', time);
        const kvStore = storage.getKeyValueDataForStore('migration-store');
        await kvStore.set(uId, 'mkey', 'mvalue');

        const data = await storage._exportAll(uId);
        assert.ok(Array.isArray(data.passwords));
        assert.ok(data.passwords.length >= 1);
        assert.ok(Array.isArray(data.storeKeyValues));
      });

      it('[UAX1] _exportAll() then _importAll() must round-trip the password history with its author', async () => {
        const src = await newId();
        const dst = await newId();
        const t0 = timestamp.now('-2d');
        const t1 = timestamp.now('-1d');
        await storage.addPasswordHash(src, 'hash_rt_0', 'access-a', t0);
        await storage.addPasswordHash(src, 'hash_rt_1', 'access-b', t1);

        const exported = await storage._exportAll(src);
        const byTime = (a, b) => a.time - b.time;
        assert.deepStrictEqual(
          exported.passwords.map(p => ({ hash: p.hash, time: p.time, createdBy: p.createdBy })).sort(byTime),
          [
            { hash: 'hash_rt_0', time: t0, createdBy: 'access-a' },
            { hash: 'hash_rt_1', time: t1, createdBy: 'access-b' }
          ]
        );

        await storage._importAll(dst, exported);
        const reExported = await storage._exportAll(dst);
        assert.deepStrictEqual(
          reExported.passwords.map(p => ({ hash: p.hash, time: p.time, createdBy: p.createdBy })).sort(byTime),
          exported.passwords.map(p => ({ hash: p.hash, time: p.time, createdBy: p.createdBy })).sort(byTime)
        );
        assert.strictEqual(await storage.getPasswordHash(dst), 'hash_rt_1');
        await storage._clearAll(src);
        await storage._clearAll(dst);
      });

      // A backup made on either engine must list the account data in the same
      // order, so bundles of one account made on different engines are equal.
      it('[UAX3] _exportAll() lists passwords by time, field versions by field then time and store keys by store then key, on every engine', async () => {
        const uId = await newId();
        await storage.addPasswordHash(uId, 'hash_late', 'test', 3000);
        await storage.addPasswordHash(uId, 'hash_early', 'test', 1000);
        await storage.setAccountField(uId, 'language', 'fr', 'test', 2500);
        await storage.setAccountField(uId, 'email', 'b@example.com', 'test', 2000);
        await storage.setAccountField(uId, 'language', 'en', 'test', 1500);
        await storage.setAccountField(uId, 'email', 'a@example.com', 'test', 1000);
        await storage.getKeyValueDataForStore('order-z').set(uId, 'b', 1);
        await storage.getKeyValueDataForStore('order-a').set(uId, 'z', 2);
        await storage.getKeyValueDataForStore('order-a').set(uId, 'm', 3);
        // names sort byte-wise: an upper-case letter before every lower-case one
        await storage.getKeyValueDataForStore('order-a').set(uId, 'Y', 4);
        const exported = await storage._exportAll(uId);
        assert.deepStrictEqual(exported.passwords.map((p) => p.time), [1000, 3000]);
        assert.deepStrictEqual(exported.accountFields.map((f) => [f.field, f.time]),
          [['email', 1000], ['email', 2000], ['language', 1500], ['language', 2500]]);
        assert.deepStrictEqual(exported.storeKeyValues.map((kv) => [kv.storeId, kv.key]),
          [['order-a', 'Y'], ['order-a', 'm'], ['order-a', 'z'], ['order-z', 'b']]);
        await storage._clearAll(uId);
      });

      it('[UAX2] _importAll() must accept a legacy export whose password history lacks createdBy', async () => {
        const dst = await newId();
        const time = timestamp.now('-1d');
        await storage._importAll(dst, {
          passwords: [{ hash: 'hash_legacy', time }],
          storeKeyValues: []
        });
        assert.strictEqual(await storage.getPasswordHash(dst), 'hash_legacy');
        await storage._clearAll(dst);
      });

      // Store key-values cross engines in a backup: both engines export each
      // value as itself, with the format marker, and import that form. The
      // documents below are what either engine writes, so this suite run on
      // one engine restores what the other wrote.
      const KV_VALUES = { obj: { a: 1, nested: ['x', true] }, str: 'plain text', num: 42 };
      const kvRows = (values) => Object.entries(values).map(([key, value]) => ({ storeId: 'kv-store', key, value }));

      it('[UAKV1] _exportAll() exports store key-values as values, with the format marker', async () => {
        const uId = await newId();
        const kv = storage.getKeyValueDataForStore('kv-store');
        for (const [key, value] of Object.entries(KV_VALUES)) await kv.set(uId, key, value);
        const exported = await storage._exportAll(uId);
        assert.strictEqual(exported.storeKeyValuesFormat, STORE_KEY_VALUES_FORMAT);
        const byKey = Object.fromEntries(exported.storeKeyValues.filter((r) => r.storeId === 'kv-store').map((r) => [r.key, r.value]));
        assert.deepStrictEqual(byKey, KV_VALUES);
        await storage._clearAll(uId);
      });

      it('[UAKV2] _importAll() of an export of either engine restores each value as itself', async () => {
        const dst = await newId();
        await storage._importAll(dst, { storeKeyValuesFormat: STORE_KEY_VALUES_FORMAT, passwords: [], storeKeyValues: kvRows(KV_VALUES) });
        assert.deepStrictEqual(await storage.getKeyValueDataForStore('kv-store').getAll(dst), KV_VALUES);
        // and this engine's own export of it, again
        const again = await newId();
        await storage._importAll(again, await storage._exportAll(dst));
        assert.deepStrictEqual(await storage.getKeyValueDataForStore('kv-store').getAll(again), KV_VALUES);
        await storage._clearAll(dst);
        await storage._clearAll(again);
      });

      it('[UAKV3] an export of an earlier release restores each value as itself, from SQLite (JSON text) and from PostgreSQL', async () => {
        const fromSqlite = { passwords: [], storeKeyValues: Object.entries(KV_VALUES).map(([key, value]) => ({ storeId: 'kv-store', key, value: JSON.stringify(value) })) };
        const fromPg = { passwords: [], storeKeyValues: kvRows(KV_VALUES) };
        for (const [data, engine] of [[fromSqlite, 'sqlite'], [fromPg, 'postgresql']]) {
          const dst = await newId();
          await storage._importAll(dst, storeKeyValuesAsValues(data, engine));
          const kv = storage.getKeyValueDataForStore('kv-store');
          assert.deepStrictEqual(await kv.getAll(dst), KV_VALUES, engine);
          assert.deepStrictEqual(await kv.get(dst, 'obj'), KV_VALUES.obj, engine);
          assert.strictEqual(await kv.get(dst, 'str'), 'plain text', engine);
          await storage._clearAll(dst);
        }
      });

      // A restore targets an empty account: an entry already stored refuses
      // the whole import, on every engine, nothing of it written.
      it('[UAIM1] _importAll() onto a stored password, field version or store key: refused, nothing of the import written', async () => {
        const time = timestamp.now('-1d');
        const conflicts = {
          password: { passwords: [{ hash: 'hash_restored', time, createdBy: 'r' }] },
          field: { accountFields: [{ field: 'language', value: 'fr', time, createdBy: 'r' }] },
          key: { storeKeyValues: [{ storeId: 'kv-store', key: 'k', value: 'restored' }] }
        };
        for (const [what, conflict] of Object.entries(conflicts)) {
          const dst = await newId();
          await storage.addPasswordHash(dst, 'hash_stored', 'test', time);
          await storage.setAccountField(dst, 'language', 'en', 'test', time);
          await storage.getKeyValueDataForStore('kv-store').set(dst, 'k', 'stored');
          const before = await storage._exportAll(dst);
          const data = {
            storeKeyValuesFormat: STORE_KEY_VALUES_FORMAT,
            passwords: [{ hash: 'hash_new', time: time - 3600, createdBy: 'r' }, ...(conflict.passwords ?? [])],
            storeKeyValues: [{ storeId: 'kv-store', key: 'new', value: 1 }, ...(conflict.storeKeyValues ?? [])],
            accountFields: [{ field: 'phone', value: '1', time, createdBy: 'r' }, ...(conflict.accountFields ?? [])]
          };
          await assert.rejects(storage._importAll(dst, data), Error, what);
          assert.deepStrictEqual(await storage._exportAll(dst), before, what);
          await storage._clearAll(dst);
        }
      });

      it('_clearAll() must remove all data for user', async () => {
        const uId = await newId();
        await storage.addPasswordHash(uId, 'hash_clear', 'test', timestamp.now());
        await storage._clearAll(uId);
        const hash = await storage.getPasswordHash(uId);
        assert.strictEqual(hash, undefined);
      });
    });
  });
}
