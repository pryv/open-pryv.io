/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import conformanceTests from '../../../interfaces/managedStorage/conformance/ManagedStorage.test.js';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cuid = require('cuid');

const { _internals } = require('../src/_internals.ts');
const { createManagedDataStore, MANAGED_DEFAULT_ROOT } = require('../src/dataStore/managedDataStoreSQLite.ts');

const INIT_PARAMS = { settings: {}, integrity: { setOnEvent: () => {} } };

describe('[MGES] SQLite managed store', function () {
  let root;
  const stores = [];

  before(function () {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-users-'));
  });

  after(async function () {
    for (const store of stores) await store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function newStore (sqlite = { path: root }) {
    const store = createManagedDataStore({ config: { sqlite } });
    stores.push(store);
    await store.initStorage();
    await store.init(INIT_PARAMS);
    return store;
  }

  conformanceTests(() => newStore(), () => cuid(), 'MGES');

  describe('engine specifics', function () {
    it('[MGES20] keeps one file per account under its root, events and streams together', async () => {
      const store = await newStore();
      const userId = cuid();
      const now = Date.now() / 1000;
      await store.streams.create(userId, { id: 's1', name: 'S1', parentId: null, created: now, createdBy: 't', modified: now, modifiedBy: 't', deleted: null });
      const files = fs.readdirSync(path.join(root, userId));
      assert.ok(files.includes('managed-1.0.0.sqlite'), 'files: ' + files.join(', '));
      assert.ok(!files.some((f) => f.startsWith('baseStorage') || f.startsWith('local-')), 'no file of the users directory layout: ' + files.join(', '));
      await store.retainUser(userId, { deletedAt: 1 });
      assert.ok(fs.existsSync(path.join(root, userId, 'retained.json')));
      await store.purgeUser(userId);
      assert.ok(!fs.existsSync(path.join(root, userId)));
    });

    it('[MGES21] reads never create a file for an account without managed data', async () => {
      const store = await newStore();
      const userId = cuid();
      assert.deepStrictEqual(await store.countUserData(userId), { streams: 0, events: 0 });
      assert.deepStrictEqual(await store.getRetainedStreams(userId), []);
      assert.ok(!fs.existsSync(path.join(root, userId)));
    });

    it('[MGES22] refuses a root inside the users directory, or containing it', async function () {
      let usersBase = null;
      try { usersBase = _internals.userLocalDirectory?.getBasePath?.(); } catch (e) { /* not initialised */ }
      if (usersBase == null) return this.skip();
      await assert.rejects(newStore({ path: path.join(usersBase, 'managed') }), /must not be inside the users directory/);
      await assert.rejects(newStore({ path: path.dirname(path.resolve(usersBase)) }), /must not be inside the users directory/);
    });

    it('[MGES23] defaults to var-pryv/managed-users, beside the users directory', () => {
      assert.ok(MANAGED_DEFAULT_ROOT.endsWith(path.join('var-pryv', 'managed-users')));
    });

    it('[MGES24] refuses an account id that is not one directory name', async () => {
      const store = await newStore();
      await assert.rejects(store.getRetained('../x'), /Invalid userId/);
      await assert.rejects(store.retainUser('a/b/c', { deletedAt: 1 }), /Invalid userId/);
    });
  });
});
