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
const cuid = require('cuid');

const helpers = require('../../../test/helpers');
const { _internals } = require('../src/_internals.ts');
const { DatabasePG } = require('../src/DatabasePG.ts');
const { createManagedDataStore, MANAGED_TABLES } = require('../src/dataStore/managedDataStorePG.ts');
const { userEvents, LOCAL_EVENT_TABLES } = require('../src/dataStore/localUserEventsPG.ts');
const { TRIGGER_NAME } = require('../src/unindexedWritesGuard.ts');

const INIT_PARAMS = { settings: {}, integrity: { setOnEvent: () => {} } };

describe('[MGEP] PostgreSQL managed store', function () {
  const saved = {};
  let ownDb = null;
  const stores = [];

  before(async function () {
    if ((process.env.STORAGE_ENGINE || '') !== 'postgresql') return this.skip();
    for (const name of ['config', 'cache', 'databasePG']) saved[name] = _internals[name];
    if (_internals.config == null) _internals.set('config', helpers.state.config);
    if (_internals.cache == null) _internals.set('cache', { unsetUserData () {}, unsetStreams () {}, streamsWriteStarted () { return () => {}; } });
    if (_internals.databasePG == null) {
      ownDb = new DatabasePG(helpers.state.config);
      await ownDb.ensureConnect();
      _internals.set('databasePG', ownDb);
    }
  });

  after(async function () {
    for (const store of stores) await store.close();
    for (const [name, value] of Object.entries(saved)) _internals.set(name, value);
    if (ownDb != null) await ownDb.close();
  });

  async function newStore (config = {}) {
    const store = createManagedDataStore({ config });
    stores.push(store);
    await store.initStorage();
    await store.init(INIT_PARAMS);
    return store;
  }

  conformanceTests(() => newStore(), () => cuid(), 'MGEP');

  describe('engine specifics', function () {
    it('[MGEP20] keeps its tables apart, with no users-index guard on them', async () => {
      const db = _internals.databasePG;
      const tables = (await db.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'managed\\_%'"
      )).rows.map((r) => r.table_name).sort();
      assert.deepStrictEqual(tables, ['managed_event_streams', 'managed_events', 'managed_meta', 'managed_retained', 'managed_streams']);
      assert.deepStrictEqual(Object.values(MANAGED_TABLES).sort(), tables);
      const guarded = (await db.query(
        "SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = $1 AND c.relname LIKE 'managed\\_%'",
        [TRIGGER_NAME]
      )).rows;
      assert.deepStrictEqual(guarded, []);
    });

    it('[MGEP21] the local store keeps its own tables', () => {
      assert.deepStrictEqual(userEvents.t, LOCAL_EVENT_TABLES);
      assert.deepStrictEqual(LOCAL_EVENT_TABLES, { events: 'events', eventStreams: 'event_streams', streams: 'streams' });
    });

    it('[MGEP22] a pool of its own (storages.managed.postgresql) reaches the same tables', async () => {
      const userId = cuid();
      const shared = await newStore();
      const own = await newStore({ postgresql: { max: 2 } });
      const now = Date.now() / 1000;
      await own.streams.create(userId, { id: 'own-pool', name: 'Own pool', parentId: null, created: now, createdBy: 't', modified: now, modifiedBy: 't', deleted: null });
      assert.ok(await shared.streams.getOne(userId, 'own-pool', {}));
      await own.purgeUser(userId);
      assert.strictEqual(await shared.streams.getOne(userId, 'own-pool', {}), null);
    });

    it('[MGEP23] the tables are stamped with the core id on first mount; another core refuses to mount them, with a clear error', async () => {
      const db = _internals.databasePG;
      // The test database's stamp (a test core's) is put back afterwards.
      const saved = (await db.query("SELECT value FROM managed_meta WHERE key = 'coreId'")).rows[0]?.value ?? null;
      const open = async (coreId) => {
        const store = createManagedDataStore({ config: {}, coreId });
        stores.push(store);
        await store.initStorage();
        return store;
      };
      try {
        await db.query("DELETE FROM managed_meta WHERE key = 'coreId'");
        await open('mgep-core-a');
        assert.strictEqual((await db.query("SELECT value FROM managed_meta WHERE key = 'coreId'")).rows[0].value, 'mgep-core-a');
        await open('mgep-core-a');
        await assert.rejects(open('mgep-core-b'), (err) => {
          assert.match(err.message, /^storages\.managed: the managed store at database ".*" \(tables managed_\*\) belongs to core "mgep-core-a", not to this core \("mgep-core-b"\)/);
          assert.match(err.message, /DELETE FROM managed_meta/);
          return true;
        });
        // a store built without a core id (tools) reads no stamp
        await open(null);
      } finally {
        await db.query("DELETE FROM managed_meta WHERE key = 'coreId'");
        if (saved != null) await db.query("INSERT INTO managed_meta (key, value) VALUES ('coreId', $1)", [saved]);
      }
    });
  });
});
