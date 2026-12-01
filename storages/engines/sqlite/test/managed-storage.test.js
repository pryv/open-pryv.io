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

    it('[MGES25] an unreadable retention record is left out of the listing (the others listed); reading it by id still fails', async () => {
      const own = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-users-'));
      try {
        const store = await newStore({ path: own });
        const ok = cuid();
        const truncated = cuid();
        const shapeless = cuid();
        for (const id of [ok, truncated, shapeless]) await store.retainUser(id, { deletedAt: 10 });
        fs.writeFileSync(path.join(own, truncated, 'retained.json'), '{"userId":"' + truncated + '","deletedAt":');
        fs.writeFileSync(path.join(own, shapeless, 'retained.json'), JSON.stringify({ userId: shapeless }));
        assert.deepStrictEqual((await store.listRetained()).map((r) => r.userId), [ok]);
        assert.deepStrictEqual((await store.listRetained({ limit: 1, skip: 0 })).map((r) => r.userId), [ok]);
        for (const id of [truncated, shapeless]) await assert.rejects(store.getRetained(id), /unreadable retention record/);
        assert.strictEqual((await store.getRetained(ok)).deletedAt, 10);
      } finally {
        fs.rmSync(own, { recursive: true, force: true });
      }
    });

    it('[MGES26] the root is stamped with the core id on first mount; another core refuses to mount it, with a clear error', async () => {
      const own = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-users-'));
      const open = async (coreId) => {
        const store = createManagedDataStore({ config: { sqlite: { path: own } }, coreId });
        stores.push(store);
        await store.initStorage();
        return store;
      };
      try {
        await open('core-a');
        assert.strictEqual(fs.readFileSync(path.join(own, '.core-id'), 'utf8').trim(), 'core-a');
        await open('core-a');
        await assert.rejects(open('core-b'), (err) => {
          assert.match(err.message, /^storages\.managed: the managed store at .* belongs to core "core-a", not to this core \("core-b"\)/);
          assert.match(err.message, /\.core-id/);
          return true;
        });
        // a store built without a core id (tools) reads no stamp
        await open(null);
        // the stamp file is never taken for an account
        const store = await open('core-a');
        assert.deepStrictEqual(await store.listUserIdsWithData(), []);
        assert.deepStrictEqual(await store.listRetained(), []);
        assert.deepStrictEqual(fs.readdirSync(own), ['.core-id'], 'no temporary file left');
      } finally {
        fs.rmSync(own, { recursive: true, force: true });
      }
    });
  });
});
