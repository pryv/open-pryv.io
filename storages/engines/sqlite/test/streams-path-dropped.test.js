/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert');
const cuid = require('cuid');

const helpers = require('../../../test/helpers');
const { StreamsSQLite } = require('../src/user/StreamsSQLite.ts');
const { UserBaseStorageDb } = require('../src/userBaseStorage/UserBaseStorageDb.ts');

// The stream `path` an earlier release kept in each row (set at insert, never
// kept up to date on a move, read by nothing) is no longer stored: new rows
// have none, and the rows of an existing database lose it at its first use.
describe('[SQSP] SQLite streams without path', function () {
  const userLocalDirectory = helpers.userLocalDirectory;
  let storage, userId;

  before(async function () {
    await helpers.dependencies.init();
    await userLocalDirectory.init();
    storage = new StreamsSQLite();
  });

  beforeEach(function () { userId = cuid(); });

  afterEach(async function () {
    UserBaseStorageDb.evict(userId);
    await userLocalDirectory.deleteUserDirectory(userId);
  });

  async function rawData (id) {
    const udb = await UserBaseStorageDb.forUser(userId);
    return JSON.parse(udb.db.prepare('SELECT data FROM streams WHERE id = ?').get(id).data);
  }

  function find () {
    return new Promise((resolve, reject) => storage.find(userId, {}, null, (err, res) => err ? reject(err) : resolve(res)));
  }

  it('[SQSP1] the rows of a database an earlier release wrote lose their path at its first use; new rows have none', async function () {
    const udb = await UserBaseStorageDb.forUser(userId);
    await udb.ensureTable('streams', { withDeleted: true, withHeadId: false });
    udb.db.prepare('INSERT INTO streams (id, deleted, data) VALUES (?, NULL, ?)').run('sqsp-a', JSON.stringify({ name: 'A', parentId: null, path: 'sqsp-a/' }));
    UserBaseStorageDb.evict(userId); // a later start: a new handle

    const tree = await find();
    assert.deepStrictEqual(tree.map((s) => [s.id, s.path]), [['sqsp-a', undefined]]);
    assert.ok(!('path' in await rawData('sqsp-a')), 'removed from the stored row');

    await new Promise((resolve, reject) => storage.insertOne(userId, { id: 'sqsp-b', name: 'B', parentId: 'sqsp-a', path: 'given/' }, (err) => err ? reject(err) : resolve()));
    await new Promise((resolve, reject) => storage.insertMany(userId, [{ id: 'sqsp-c', name: 'C', parentId: null, path: 'given/' }], (err) => err ? reject(err) : resolve()));
    assert.ok(!('path' in await rawData('sqsp-b')), 'insertOne stores none');
    assert.ok(!('path' in await rawData('sqsp-c')), 'insertMany stores none');
    assert.strictEqual((await rawData('sqsp-b')).parentId, 'sqsp-a');
  });
});
