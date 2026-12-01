/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { createId: cuid } = require('@paralleldrive/cuid2');
const { fromCallback } = require('utils');

/**
 * The restore path writes the items of a backup file through each
 * collection's `importAll`. On PostgreSQL the keys of those items become the
 * column list of an INSERT, so a crafted key must be refused before it reaches
 * the SQL text, naming the key and writing nothing. The SQLite engine binds a
 * fixed column list (the item goes in a JSON column, events through a fixed
 * mapping), so there the same key is never SQL at all and the import goes
 * through.
 *
 * The crafted key below is harmless if it ever reached the SQL text: it would
 * only make the statement a syntax error.
 */
describe('[RSCG] restore refuses item keys that are not column names', function () {
  const isPG = (process.env.STORAGE_ENGINE || 'postgresql') === 'postgresql';
  const CRAFTED = 'name) VALUES (1); SELECT 1 --';
  const LONG_CRAFTED = 'x'.repeat(30) + ' ' + 'y'.repeat(200);
  const T = 1391880600.5;
  let storageLayer, usersIndex;
  const userId = cuid();
  const username = 'rscg-' + userId.substring(0, 12);
  const user = { id: userId };

  const stream = (id, extra) => Object.assign({ id, name: 'rscg ' + id, parentId: null, created: T, createdBy: 'rscg', modified: T, modifiedBy: 'rscg' }, extra);
  const event = (id, extra) => Object.assign({ id, streamIds: ['rscg-stream'], type: 'note/txt', content: 'rscg', time: T, created: T, createdBy: 'rscg', modified: T, modifiedBy: 'rscg' }, extra);
  const access = (id, extra) => Object.assign({ id, token: cuid(), name: 'rscg ' + id, type: 'app', permissions: [{ streamId: '*', level: 'read' }], created: T, createdBy: 'rscg', modified: T, modifiedBy: 'rscg' }, extra);
  const webhook = (id, extra) => Object.assign({ id, accessId: 'rscg-access', url: 'https://rscg.example.com/' + id, state: 'active', created: T, createdBy: 'rscg', modified: T, modifiedBy: 'rscg' }, extra);
  const profile = (id, extra) => Object.assign({ id, data: { rscg: id } }, extra);

  // name -> [test code, store getter, item builder]
  const COLLECTIONS = {
    streams: ['RCG1', () => storageLayer.streams, stream],
    accesses: ['RCG2', () => storageLayer.accesses, access],
    profile: ['RCG3', () => storageLayer.profile, profile],
    webhooks: ['RCG4', () => storageLayer.webhooks, webhook],
    events: ['RCG5', () => storageLayer.events, event]
  };

  async function clearEverything () {
    for (const [, getStore] of Object.values(COLLECTIONS)) {
      const store = getStore();
      if (store?.clearAll) await fromCallback((cb) => store.clearAll(user, cb));
    }
  }

  async function exportedIds (store) {
    const items = await fromCallback((cb) => store.exportAll(user, cb));
    return items.filter((i) => i != null).map((i) => i.id).sort();
  }

  before(async function () {
    const storages = require('storages');
    storageLayer = storages.storageLayer;
    const { getUsersLocalIndex } = require('storage');
    usersIndex = await getUsersLocalIndex();
    await usersIndex.addUser(username, userId);
  });

  afterEach(clearEverything);

  after(async function () {
    await clearEverything();
    if (usersIndex) await usersIndex.deleteById(userId);
  });

  for (const [name, [code, getStore, build]] of Object.entries(COLLECTIONS)) {
    it(`[${code}] ${name}: a crafted key refuses the import, naming the key, nothing written (PostgreSQL); inert data elsewhere`, async function () {
      const store = getStore();
      const validId = 'rscg-ok-' + cuid().substring(0, 8);
      const craftedId = 'rscg-bad-' + cuid().substring(0, 8);
      // The valid item comes FIRST: the batch is checked before any write.
      const items = [build(validId), build(craftedId, { [CRAFTED]: 1 })];
      if (isPG) {
        await assert.rejects(
          fromCallback((cb) => store.importAll(user, items, cb)),
          (err) => {
            assert.strictEqual(err.code, 'invalid-column-name');
            assert.ok(err.message.includes(JSON.stringify(CRAFTED)), `the error must name the key: ${err.message}`);
            return true;
          }
        );
        assert.deepStrictEqual(await exportedIds(store), [], 'nothing of the refused batch may be written');
      } else {
        await fromCallback((cb) => store.importAll(user, items, cb));
        assert.ok((await exportedIds(store)).includes(validId), 'the import must go through');
      }
    });
  }

  it('[RCG6] the key named in the error is truncated', async function () {
    if (!isPG) this.skip();
    await assert.rejects(
      fromCallback((cb) => storageLayer.streams.importAll(user, [stream('rscg-long', { [LONG_CRAFTED]: 1 })], cb)),
      (err) => {
        assert.strictEqual(err.code, 'invalid-column-name');
        assert.ok(err.message.includes(LONG_CRAFTED.slice(0, 40) + '...'), err.message);
        assert.ok(!err.message.includes(LONG_CRAFTED.slice(0, 41)), 'the key must be cut at 40 characters');
        return true;
      }
    );
  });

  it('[RCG7] a normal import of every collection still round-trips', async function () {
    for (const [name, [, getStore, build]] of Object.entries(COLLECTIONS)) {
      const store = getStore();
      const ids = ['rscg-a-' + name, 'rscg-b-' + name].sort();
      await fromCallback((cb) => store.importAll(user, ids.map((id) => build(id)), cb));
      assert.deepStrictEqual(await exportedIds(store), ids, `${name} must import every item`);
    }
    const events = await fromCallback((cb) => storageLayer.events.exportAll(user, cb));
    const byId = Object.fromEntries(events.map((e) => [e.id, e]));
    assert.deepStrictEqual(byId['rscg-a-events'].streamIds, ['rscg-stream']);
    assert.strictEqual(byId['rscg-a-events'].createdBy, 'rscg');
  });
});
