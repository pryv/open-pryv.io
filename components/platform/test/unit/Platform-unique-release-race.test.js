/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { Platform } = require('../../src/Platform.ts');
const { PiiHasher, PEPPER_BYTES } = require('../../src/PiiHasher.ts');

/**
 * The paths that remove a unique value only while the account holds it
 * (releaseUserUniqueValue, the previous value of an update, a delete
 * operation) never remove a row another account claimed in the meantime: the
 * removal is one compare-and-delete on the owner. The fake below lets a test
 * hand the row to another account just before the removal statement runs,
 * the window a read-then-delete leaves open.
 */

const PEPPER_B64 = crypto.randomBytes(PEPPER_BYTES).toString('base64');
const SEP = '\0';

function makeFakePlatformDB () {
  const unique = new Map(); // `${field}\0${value}` -> owner
  const hooks = { beforeRemove: null };
  function beforeRemove (k) {
    if (hooks.beforeRemove != null) hooks.beforeRemove(k);
  }
  return {
    unique,
    hooks,
    async setUserUniqueField (username, field, value) { unique.set(field + SEP + value, username); },
    async setUserUniqueFieldIfNotExists (username, field, value) {
      const k = field + SEP + value;
      if (!unique.has(k)) unique.set(k, username);
      return unique.get(k) === username;
    },
    async deleteUserUniqueField (field, value) {
      const k = field + SEP + value;
      beforeRemove(k);
      unique.delete(k);
    },
    async replacePlatformKvIfValue (key, expected, next) {
      const m = /^user-unique\/([^/]*)\/(.*)$/s.exec(key);
      if (m == null || next !== null) return false;
      const k = m[1] + SEP + m[2];
      beforeRemove(k);
      if (unique.get(k) !== expected) return false;
      unique.delete(k);
      return true;
    },
    async getUsersUniqueField (field, value) {
      const k = field + SEP + value;
      return unique.has(k) ? unique.get(k) : null;
    },
    async getUsersUniqueFieldAnyCase () { return []; },
    async setUserIndexedField () {},
    async deleteUserIndexedField () {}
  };
}

for (const hashed of [false, true]) {
  const mode = hashed ? 'hashed' : 'cleartext';

  describe(`[UVCD] owner-guarded removal of a unique value is one compare-and-delete (${mode})`, () => {
    let platform, db, hasher;
    const stored = (field, value) => hasher == null ? value : hasher.hashFor(field, value);
    const rowKey = (value) => 'alias' + SEP + stored('alias', value);
    const owner = (value) => db.unique.get(rowKey(value)) ?? null;

    // Just before the removal of `value`'s row, another account takes it.
    function takenByAnotherBeforeRemoval (value, other) {
      db.hooks.beforeRemove = (k) => {
        if (k !== rowKey(value)) return;
        db.hooks.beforeRemove = null;
        db.unique.set(k, stored('username', other));
      };
    }

    beforeEach(async () => {
      platform = new Platform();
      db = makeFakePlatformDB();
      hasher = hashed ? new PiiHasher(PEPPER_B64) : null;
      platform._setDependenciesForTests(db, hasher);
      await platform.setUserUniqueField('uvcd-a', 'alias', 'v-one');
    });

    it('[UVCD1] releaseUserUniqueValue keeps the row another account took before the removal', async () => {
      takenByAnotherBeforeRemoval('v-one', 'uvcd-b');
      assert.equal(await platform.releaseUserUniqueValue('uvcd-a', 'alias', 'v-one'), false);
      assert.equal(owner('v-one'), stored('username', 'uvcd-b'));
    });

    it('[UVCD2] releaseUserUniqueValue removes the row while the account holds it, once', async () => {
      assert.equal(await platform.releaseUserUniqueValue('uvcd-a', 'alias', 'v-one'), true);
      assert.equal(owner('v-one'), null);
      assert.equal(await platform.releaseUserUniqueValue('uvcd-a', 'alias', 'v-one'), false);
      await platform.setUserUniqueField('uvcd-b', 'alias', 'v-one');
      assert.equal(await platform.releaseUserUniqueValue('uvcd-a', 'alias', 'v-one'), false);
      assert.equal(owner('v-one'), stored('username', 'uvcd-b'));
    });

    it('[UVCD3] an update keeps the previous value\'s row when another account took it before the removal', async () => {
      takenByAnotherBeforeRemoval('v-one', 'uvcd-b');
      await platform.updateUser('uvcd-a', [{ action: 'update', key: 'alias', value: 'v-two', previousValue: 'v-one', isUnique: true, isActive: true }]);
      assert.equal(owner('v-two'), stored('username', 'uvcd-a'));
      assert.equal(owner('v-one'), stored('username', 'uvcd-b'));
    });

    it('[UVCD4] a delete operation keeps the row another account took before the removal', async () => {
      takenByAnotherBeforeRemoval('v-one', 'uvcd-b');
      await assert.rejects(
        platform.updateUser('uvcd-a', [{ action: 'delete', key: 'alias', value: 'v-one', isUnique: true, isActive: true }]),
        /associated to another user/);
      assert.equal(owner('v-one'), stored('username', 'uvcd-b'));
    });

    it('[UVCD5] update and delete still remove the account\'s own rows; a delete of another\'s row is refused', async () => {
      await platform.updateUser('uvcd-a', [{ action: 'update', key: 'alias', value: 'v-two', previousValue: 'v-one', isUnique: true, isActive: true }]);
      assert.equal(owner('v-one'), null);
      await platform.updateUser('uvcd-a', [{ action: 'delete', key: 'alias', value: 'v-two', isUnique: true, isActive: true }]);
      assert.equal(owner('v-two'), null);
      await platform.updateUser('uvcd-a', [{ action: 'delete', key: 'alias', value: 'v-absent', isUnique: true, isActive: true }]);
      await platform.setUserUniqueField('uvcd-b', 'alias', 'v-three');
      await assert.rejects(
        platform.updateUser('uvcd-a', [{ action: 'delete', key: 'alias', value: 'v-three', isUnique: true, isActive: true }]),
        /associated to another user/);
      assert.equal(owner('v-three'), stored('username', 'uvcd-b'));
    });
  });
}
