/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, assert, cuid */

/**
 * [PRKE] The pepper rotation of an account's platform rows against the
 * platform engine the tests run on (not an in-memory map): rows written under
 * the outgoing pepper by the platform itself are found, re-keyed and deleted
 * (non-zero counts), a second run finds nothing left, a run after a crash
 * between "new row written" and "old row deleted" finishes without a
 * conflict, and a wrong outgoing pepper finds nothing and writes nothing.
 *
 * Each test removes its rows before it ends (the platform integrity check
 * that runs after each test knows no such account).
 */

const crypto = require('node:crypto');
const { Platform } = require('platform/src/Platform.ts');
const { PiiHasher, PEPPER_BYTES } = require('platform/src/PiiHasher.ts');
const { rotateAccountRows, accountRowsFound, emptyRotation } = require('platform/src/piiRotation.ts');
const { rotateAccessIndexOwners, putAccessIndex, getAccessIndex, deleteAccessIndexForUser } = require('platform/src/accessIndex.ts');

const OLD = crypto.randomBytes(PEPPER_BYTES).toString('base64');
const NEW = crypto.randomBytes(PEPPER_BYTES).toString('base64');
const CORE = 'prke-core';

describe('[PRKE] pepper rotation of an account\'s rows on the platform engine', function () {
  this.timeout(60000);
  let db;

  before(async function () {
    await initTests();
    await initCore();
    db = require('storages').platformDB;
  });

  function platformWith (pepper) {
    const platform = new Platform();
    platform._setDependenciesForTests(db, new PiiHasher(pepper));
    return platform;
  }
  const hashers = () => ({ oldHasher: new PiiHasher(OLD), newHasher: new PiiHasher(NEW) });

  /** An account as a hashed-mode core wrote it under the outgoing pepper. */
  async function seed () {
    const id = cuid().toLowerCase().slice(-10);
    const account = {
      username: 'prke' + id,
      uniqueValues: [{ field: 'email', value: id + '@prke.example.com' }, { field: 'email', value: id + '-2@prke.example.com' }],
      aliases: ['prkeformer' + id, 'r-' + id.slice(-8)]
    };
    const before = platformWith(OLD);
    await before.setUserCore(account.username, CORE);
    for (const { field, value } of account.uniqueValues) await before.setUserUniqueField(account.username, field, value);
    for (const alias of account.aliases) {
      await before.setUserUniqueField(account.username, 'alias', alias);
      await before.setUserCore(alias, CORE);
    }
    await before.setUserIndexedField(account.username, 'language', 'fr');
    await before.setUserUniqueField(account.username, 'sso-prke', 'subject-' + id);
    const accessId = 'prke-acc-' + id;
    await putAccessIndex(before, account.username, { id: accessId, type: 'app', created: 1 });
    return { account, accessId };
  }

  async function removeRows ({ account, accessId }) {
    for (const pepper of [OLD, NEW]) {
      const platform = platformWith(pepper);
      await platform.deleteUserRowsByPreHashedUsername(platform.hashFor('username', account.username));
      for (const name of [account.username, ...account.aliases]) await db.deleteUserCore(platform.hashFor('username', name));
    }
    await db.deletePlatformKv('access-index/' + accessId);
  }

  it('[PRKE1] rows written under the outgoing pepper are re-keyed (non-zero counts); a second run finds nothing left', async function () {
    const seeded = await seed();
    const { account, accessId } = seeded;
    try {
      const { oldHasher, newHasher } = hashers();
      assert.strictEqual(await accountRowsFound(db, hashers(), account.username), true);
      const dry = await rotateAccountRows(db, hashers(), account, CORE, true);
      const counts = await rotateAccountRows(db, hashers(), account, CORE, false);
      assert.deepStrictEqual(counts, { ...emptyRotation(), userCore: 1, aliasUserCore: 2, unique: 2, aliases: 2, indexed: 1, signInBindings: 1 });
      assert.deepStrictEqual(dry, counts);
      const rekeys = new Map([[oldHasher.hashFor('username', account.username), newHasher.hashFor('username', account.username)]]);
      assert.deepStrictEqual(await rotateAccessIndexOwners(db, rekeys, false), { rows: 1, accounts: 1 });

      const after = platformWith(NEW);
      const own = after.hashFor('username', account.username);
      assert.strictEqual(await after.getUserCore(account.username), CORE);
      for (const alias of account.aliases) {
        assert.strictEqual(await after.getUserCore(alias), CORE);
        assert.strictEqual(await after.getUsersUniqueField('alias', alias), own);
      }
      for (const { field, value } of account.uniqueValues) assert.strictEqual(await after.getUsersUniqueField(field, value), own);
      assert.strictEqual(await after.getUserIndexedField(account.username, 'language'), 'fr');
      assert.strictEqual((await getAccessIndex(after, accessId)).usernameToken, own);
      // nothing left under the outgoing pepper; the sign-in binding is gone
      assert.deepStrictEqual(await db.getAllForUser(oldHasher.hashFor('username', account.username)), []);
      assert.strictEqual(await platformWith(OLD).getUserCore(account.username), null);
      assert.deepStrictEqual((await db.getAllForUser(own)).filter((e) => e.field.startsWith('sso-')), []);

      assert.deepStrictEqual(await rotateAccountRows(db, hashers(), account, CORE, false), emptyRotation());
      assert.deepStrictEqual(await rotateAccessIndexOwners(db, rekeys, false), { rows: 0, accounts: 0 });
      assert.strictEqual(await deleteAccessIndexForUser(after, account.username), 1);
    } finally {
      await removeRows(seeded);
    }
  });

  it('[PRKE2] after a crash between "new row written" and "old row deleted", a re-run finishes: no conflict, old rows gone', async function () {
    const seeded = await seed();
    const { account } = seeded;
    try {
      const after = platformWith(NEW);
      await after.setUserCore(account.username, CORE);
      await after.setUserUniqueField(account.username, 'email', account.uniqueValues[0].value);
      await after.setUserUniqueField(account.username, 'alias', account.aliases[0]);
      await after.setUserIndexedField(account.username, 'language', 'fr');
      const counts = await rotateAccountRows(db, hashers(), account, CORE, false);
      assert.strictEqual(counts.conflicts, 0);
      assert.strictEqual(counts.userCore, 1);
      assert.strictEqual(counts.unique, 2);
      assert.strictEqual(counts.aliases, 2);
      assert.strictEqual(counts.indexed, 1);
      const old = platformWith(OLD);
      assert.deepStrictEqual(await db.getAllForUser(old.hashFor('username', account.username)), []);
      assert.strictEqual(await old.getUserCore(account.username), null);
      const own = after.hashFor('username', account.username);
      assert.strictEqual(await after.getUsersUniqueField('email', account.uniqueValues[0].value), own);
      assert.strictEqual(await after.getUsersUniqueField('alias', account.aliases[0]), own);
      assert.deepStrictEqual(await rotateAccountRows(db, hashers(), account, CORE, false), emptyRotation());
    } finally {
      await removeRows(seeded);
    }
  });

  it('[PRKE3] a wrong outgoing pepper finds nothing and writes nothing', async function () {
    const seeded = await seed();
    const { account } = seeded;
    try {
      const wrong = { oldHasher: new PiiHasher(crypto.randomBytes(PEPPER_BYTES).toString('base64')), newHasher: new PiiHasher(NEW) };
      assert.strictEqual(await accountRowsFound(db, wrong, account.username), false);
      const counts = await rotateAccountRows(db, wrong, account, CORE, false);
      assert.deepStrictEqual(counts, { ...emptyRotation(), userCoreMissing: 1 });
      assert.strictEqual(await platformWith(NEW).getUserCore(account.username), null, 'no name -> core row under the new pepper');
      assert.strictEqual((await db.getAllForUser(platformWith(OLD).hashFor('username', account.username))).length, 6);
    } finally {
      await removeRows(seeded);
    }
  });
});
