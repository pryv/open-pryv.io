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
const { rotateAccountRows, accountRowsFound, emptyRotation } = require('../../src/piiRotation.ts');
const { rotateAccessIndexOwners, putAccessIndex, getAccessIndex, deleteAccessIndexForUser } = require('../../src/accessIndex.ts');

/**
 * A pepper rotation re-keys every platform row an account owns, not only the
 * fields of the account object: the addresses of its emails container, its
 * aliases (with their name -> core rows), its breach-scope index rows. After
 * it, the platform under the new pepper finds each of them for the account,
 * refuses them to another account, and an erasure removes them.
 */

const OLD = crypto.randomBytes(PEPPER_BYTES).toString('base64');
const NEW = crypto.randomBytes(PEPPER_BYTES).toString('base64');
const CORE = 'core-a';

/** In-memory PlatformDB with the key layout of the engines. */
function makeDB () {
  const kv = new Map();
  const uKey = (field, value) => 'user-unique/' + field + '/' + value;
  const iKey = (username, field) => 'user-indexed/' + field + '/' + username;
  return {
    kv,
    async getAllForUser (username) {
      const out = [];
      for (const [k, v] of kv) {
        if (k.startsWith('user-unique/') && v === username) {
          const [, field, value] = k.split('/');
          out.push({ isUnique: true, field, value, username });
        } else if (k.startsWith('user-indexed/') && k.endsWith('/' + username)) {
          out.push({ isUnique: false, field: k.split('/')[1], value: v, username });
        }
      }
      return out;
    },
    async getUsersUniqueField (field, value) { return kv.get(uKey(field, value)) ?? null; },
    async setUserUniqueField (username, field, value) { kv.set(uKey(field, value), username); },
    async setUserUniqueFieldIfNotExists (username, field, value) {
      if (!kv.has(uKey(field, value))) kv.set(uKey(field, value), username);
      return kv.get(uKey(field, value)) === username;
    },
    async deleteUserUniqueField (field, value) { kv.delete(uKey(field, value)); },
    async setUserIndexedField (username, field, value) { kv.set(iKey(username, field), value); },
    async getUserIndexedField (username, field) { return kv.get(iKey(username, field)) ?? null; },
    async deleteUserIndexedField (username, field) { kv.delete(iKey(username, field)); },
    async getUserCore (username) { return kv.get('user-core/' + username) ?? null; },
    async setUserCore (username, coreId) { kv.set('user-core/' + username, coreId); },
    async setUserCoreIfNotExists (username, coreId) {
      if (!kv.has('user-core/' + username)) kv.set('user-core/' + username, coreId);
      return kv.get('user-core/' + username) === coreId;
    },
    async deleteUserCore (username) { kv.delete('user-core/' + username); },
    async setPlatformKv (key, value) { kv.set(key, value); },
    async getPlatformKv (key) { return kv.get(key) ?? null; },
    async deletePlatformKv (key) { kv.delete(key); },
    async listPlatformKvKeys (prefix) { return [...kv.keys()].filter((k) => k.startsWith(prefix)); },
    async listPlatformKvEntries (prefix) { return [...kv].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); },
    async replacePlatformKvIfValue (key, expected, next) {
      if (kv.get(key) !== expected) return false;
      if (next == null) kv.delete(key); else kv.set(key, next);
      return true;
    }
  };
}

/** The platform as the cores see it, over `db`, with `pepper`. */
function platformWith (db, pepper) {
  const platform = new Platform();
  platform._setDependenciesForTests(db, new PiiHasher(pepper));
  return platform;
}

/**
 * Alice, as a hashed-mode core wrote her under the old pepper: name -> core
 * row, primary address and a second one from the emails container, a former
 * username kept as an alias and a minted access alias (each with its name ->
 * core row), an indexed field, a sign-in binding, an access index row.
 */
async function seedAlice (db) {
  const before = platformWith(db, OLD);
  await before.setUserCore('alice', CORE);
  await before.setUserUniqueField('alice', 'email', 'alice@x.test');
  await before.setUserUniqueField('alice', 'email', 'second@x.test');
  await before.setUserUniqueField('alice', 'alias', 'alice-before');
  await before.setUserCore('alice-before', CORE);
  await before.setUserUniqueField('alice', 'alias', 'r-abcd1234');
  await before.setUserCore('r-abcd1234', CORE);
  await before.setUserIndexedField('alice', 'language', 'fr');
  await before.setUserUniqueField('alice', 'sso-idp', 'subject-1');
  await putAccessIndex(before, 'alice', { id: 'acc-1', type: 'app', created: 1 });
  return before;
}

const ALICE = {
  username: 'alice',
  uniqueValues: [{ field: 'email', value: 'alice@x.test' }, { field: 'email', value: 'second@x.test' }],
  aliases: ['alice-before', 'r-abcd1234']
};
const hashers = () => ({ oldHasher: new PiiHasher(OLD), newHasher: new PiiHasher(NEW) });

describe('[PRKY] pepper rotation of every platform row of an account', () => {
  it('[PRKY1] re-keys name -> core rows, every address, aliases and indexed rows, and deletes the sign-in binding', async () => {
    const db = makeDB();
    await seedAlice(db);
    const counts = await rotateAccountRows(db, hashers(), ALICE, CORE, false);
    assert.deepEqual(counts, { userCore: 1, aliasUserCore: 2, unique: 2, aliases: 2, indexed: 1, signInBindings: 1, keptAsIs: 0, conflicts: 0, userCoreMissing: 0 });

    const after = platformWith(db, NEW);
    const own = after.hashFor('username', 'alice');
    assert.equal(await after.getUserCore('alice'), CORE);
    assert.equal(await after.getUserCore('alice-before'), CORE);
    assert.equal(await after.getUserCore('r-abcd1234'), CORE);
    assert.equal(await after.getUsersUniqueField('email', 'alice@x.test'), own);
    assert.equal(await after.getUsersUniqueField('email', 'second@x.test'), own);
    assert.equal(await after.getUsersUniqueField('alias', 'alice-before'), own);
    assert.equal(await after.getUserIndexedField('alice', 'language'), 'fr');
    // nothing left under the old pepper
    assert.deepEqual(await db.getAllForUser(new PiiHasher(OLD).hashFor('username', 'alice')), []);
    assert.equal(await platformWith(db, OLD).getUserCore('alice-before'), null);
    assert.equal(await after.getUsersUniqueField('sso-idp', 'subject-1'), null);
  });

  it('[PRKY2] after it, a former name and a second address cannot be claimed by another account', async () => {
    const db = makeDB();
    await seedAlice(db);
    await rotateAccountRows(db, hashers(), ALICE, CORE, false);
    const after = platformWith(db, NEW);
    assert.equal(await after.setUserUniqueFieldIfNotExists('mallory', 'alias', 'alice-before'), false);
    assert.equal(await after.setUserUniqueFieldIfNotExists('mallory', 'email', 'second@x.test'), false);
    assert.equal(await after.setUserCoreIfNotExists('alice-before', 'core-b'), false);
  });

  it('[PRKY3] a dry run writes nothing and counts the same; a second run finds nothing left', async () => {
    const db = makeDB();
    await seedAlice(db);
    const snapshot = JSON.stringify([...db.kv]);
    const dry = await rotateAccountRows(db, hashers(), ALICE, CORE, true);
    assert.equal(JSON.stringify([...db.kv]), snapshot);
    const done = await rotateAccountRows(db, hashers(), ALICE, CORE, false);
    assert.deepEqual(dry, done);
    const again = await rotateAccountRows(db, hashers(), ALICE, CORE, false);
    assert.deepEqual(again, emptyRotation());
  });

  it('[PRKY6] a wrong outgoing pepper: the account is not found and nothing is written', async () => {
    const db = makeDB();
    await seedAlice(db);
    const snapshot = JSON.stringify([...db.kv]);
    const wrong = { oldHasher: new PiiHasher(crypto.randomBytes(PEPPER_BYTES).toString('base64')), newHasher: new PiiHasher(NEW) };
    assert.equal(await accountRowsFound(db, wrong, 'alice'), false);
    assert.equal(await accountRowsFound(db, hashers(), 'alice'), true);
    const counts = await rotateAccountRows(db, wrong, ALICE, CORE, false);
    assert.deepEqual(counts, { ...emptyRotation(), userCoreMissing: 1 });
    assert.equal(JSON.stringify([...db.kv]), snapshot, 'no name -> core row written under the new pepper');
    // after a finished rotation, the account is found under the new pepper
    await rotateAccountRows(db, hashers(), ALICE, CORE, false);
    assert.equal(await accountRowsFound(db, wrong, 'alice'), true);
  });

  it('[PRKY7] after a crash between "new row written" and "old row deleted", a re-run finishes: no conflict, old rows gone', async () => {
    const db = makeDB();
    await seedAlice(db);
    const after = platformWith(db, NEW);
    // the state a crash leaves: new rows written, old ones still there
    await after.setUserCore('alice', CORE);
    await after.setUserUniqueField('alice', 'email', 'alice@x.test');
    await after.setUserIndexedField('alice', 'language', 'fr');
    const counts = await rotateAccountRows(db, hashers(), ALICE, CORE, false);
    assert.equal(counts.conflicts, 0);
    assert.equal(counts.userCore, 1);
    assert.equal(counts.unique, 2);
    assert.equal(counts.indexed, 1);
    const oldOwn = new PiiHasher(OLD).hashFor('username', 'alice');
    assert.deepEqual(await db.getAllForUser(oldOwn), []);
    assert.equal(await platformWith(db, OLD).getUserCore('alice'), null);
    assert.equal(await after.getUsersUniqueField('email', 'alice@x.test'), after.hashFor('username', 'alice'));
    assert.equal(await after.getUserIndexedField('alice', 'language'), 'fr');
    assert.deepEqual(await rotateAccountRows(db, hashers(), ALICE, CORE, false), emptyRotation());
  });

  it('[PRKY4] a unique row with no value in clear moves to the new owner as is; a value held by another account keeps its old row', async () => {
    const db = makeDB();
    await seedAlice(db);
    const before = platformWith(db, OLD);
    await before.setUserUniqueField('alice', 'email', 'gone@x.test'); // no longer in the container
    await before.setUserUniqueField('alice', 'email', 'taken@x.test');
    // another account already holds taken@x.test under the new pepper
    await platformWith(db, NEW).setUserUniqueField('bob', 'email', 'taken@x.test');
    const account = { ...ALICE, uniqueValues: [...ALICE.uniqueValues, { field: 'email', value: 'taken@x.test' }] };
    const counts = await rotateAccountRows(db, hashers(), account, CORE, false);
    assert.equal(counts.keptAsIs, 1);
    assert.equal(counts.conflicts, 1);
    const newOwn = new PiiHasher(NEW).hashFor('username', 'alice');
    assert.equal(await db.getUsersUniqueField('email', new PiiHasher(OLD).hashFor('email', 'gone@x.test')), newOwn);
    assert.equal(await before.getUsersUniqueField('email', 'taken@x.test'), new PiiHasher(OLD).hashFor('username', 'alice'));
    assert.equal(await platformWith(db, NEW).getUsersUniqueField('email', 'taken@x.test'), new PiiHasher(NEW).hashFor('username', 'bob'));
  });

  it('[PRKY5] access index rows move to the new token: lookups and erasure find them; others are left alone', async () => {
    const db = makeDB();
    const before = await seedAlice(db);
    await putAccessIndex(before, 'carol', { id: 'acc-2', type: 'app', created: 1 }); // hosted elsewhere
    await before.setPlatformKv('access-index/acc-3', JSON.stringify({ accessId: 'acc-3', type: 'app', created: 1, lastModified: 1, userDeleted: true }));
    const { oldHasher, newHasher } = hashers();
    const rekeys = new Map([[oldHasher.hashFor('username', 'alice'), newHasher.hashFor('username', 'alice')]]);

    const snapshot = JSON.stringify([...db.kv]);
    assert.deepEqual(await rotateAccessIndexOwners(db, rekeys, true), { rows: 1, accounts: 1 });
    assert.equal(JSON.stringify([...db.kv]), snapshot);
    assert.deepEqual(await rotateAccessIndexOwners(db, rekeys, false), { rows: 1, accounts: 1 });
    assert.deepEqual(await rotateAccessIndexOwners(db, rekeys, false), { rows: 0, accounts: 0 });

    const after = platformWith(db, NEW);
    assert.equal((await getAccessIndex(after, 'acc-1')).usernameToken, after.hashFor('username', 'alice'));
    assert.equal((await getAccessIndex(after, 'acc-2')).usernameToken, oldHasher.hashFor('username', 'carol'));
    assert.equal((await getAccessIndex(after, 'acc-3')).usernameToken, undefined);
    // the erasure of alice under the new pepper removes her row
    assert.equal(await deleteAccessIndexForUser(after, 'alice'), 1);
    assert.equal(await getAccessIndex(after, 'acc-1'), null);
  });
});
