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
const { AccessesSQLite } = require('../src/user/AccessesSQLite.ts');
const tokenProtection = require('business/src/accesses/tokenProtection.ts').createTokenProtection('test-key');
const { UserBaseStorageDb } = require('../src/userBaseStorage/UserBaseStorageDb.ts');

// An accesses import (a restore, the fixtures' insertMany) checks each live
// row against the stored ones and the rows before it: the stored rows are read
// once, not once per imported row (an account with many accesses would take
// hours, the event loop blocked), and the checks still refuse every clash.
describe('[SQAI] SQLite accesses import, linear', function () {
  const userLocalDirectory = helpers.userLocalDirectory;
  let storage, userId;

  before(async function () {
    await helpers.dependencies.init();
    await userLocalDirectory.init();
    storage = new AccessesSQLite({ isActive: false, set: () => {} }, tokenProtection);
  });

  beforeEach(function () { userId = cuid(); });

  afterEach(async function () {
    UserBaseStorageDb.evict(userId);
    await userLocalDirectory.deleteUserDirectory(userId);
  });

  function importAll (items) {
    return new Promise((resolve, reject) => storage.importAll(userId, items, (err) => err ? reject(err) : resolve()));
  }

  function access (i, extra = {}) {
    return { id: cuid(), name: 'sqai-' + i, type: 'app', token: 'sqai-token-' + i + '-' + cuid.slug(), permissions: [], ...extra };
  }

  it('[SQAI1] an import of 300 accesses reads the stored live rows once and prepares its insert once', async function () {
    await importAll([access('stored')]);
    const udb = await UserBaseStorageDb.forUser(userId);
    const prepare = udb.db.prepare;
    const statements = [];
    udb.db.prepare = function (sql) { statements.push(sql); return prepare.call(this, sql); };
    try {
      await importAll(Array.from({ length: 300 }, (_, i) => access(i)));
    } finally {
      udb.db.prepare = prepare;
    }
    const reads = statements.filter((s) => /^\s*SELECT\b/i.test(s) && /\baccesses\b/.test(s));
    const inserts = statements.filter((s) => /^\s*INSERT INTO accesses\b/i.test(s));
    assert.ok(reads.length <= 5, reads.length + ' reads of the accesses table for 300 rows');
    assert.strictEqual(inserts.length, 1, 'one insert statement prepared');
  });

  it('[SQAI2] the checks still refuse a clash with a stored row and between two imported rows, nothing written', async function () {
    const stored = access('stored');
    await importAll([stored]);
    const count = async () => (await new Promise((resolve, reject) => storage.exportAll(userId, (err, res) => err ? reject(err) : resolve(res)))).length;
    await assert.rejects(importAll([access('a'), access('b', { name: stored.name })]), (err) => err.isDuplicateIndex('name'));
    await assert.rejects(importAll([access('c', { token: stored.token })]), (err) => err.isDuplicateIndex('token'));
    await assert.rejects(importAll([access('d', { name: 'same', token: 't1-' + cuid.slug() }), access('e', { name: 'same', token: 't2-' + cuid.slug() })]), (err) => err.isDuplicateIndex('name'));
    const sameToken = 'shared-' + cuid.slug();
    await assert.rejects(importAll([access('f', { token: sameToken }), access('g', { token: sameToken })]), (err) => err.isDuplicateIndex('token'));
    assert.strictEqual(await count(), 1, 'nothing of the refused imports written');
    // A deleted or history row may repeat a live row's keys.
    await importAll([access('h', { name: stored.name, deleted: 1 }), access('i', { name: stored.name, headId: stored.id })]);
    assert.strictEqual(await count(), 3);
  });
});
