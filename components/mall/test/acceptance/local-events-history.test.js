/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global assert, initTests, initCore, getNewFixture, charlatan, cuid */

require('test-helpers/src/api-server-tests-config.ts');
const { getMall } = require('mall');
const { integrity } = require('business');
const storages = require('storages');

/** The event with its integrity recomputed, as the mall writes it. */
function sealed (event) {
  integrity.events.set(event);
  return event;
}

/**
 * [LEVH] The local events store, on the engine under test: the history
 * versions its updates write (history kept), and the junction rows its
 * bulk removal leaves.
 */
describe('[LEVH] local events store: history of updates, bulk removal', function () {
  let mall, store, fixtures, userId, streamId, restoreConfig;

  before(async function () {
    await initTests();
    await initCore();
    mall = await getMall();
    store = mall.events.eventsStores.get('local');
    fixtures = getNewFixture();
    const user = await fixtures.user(charlatan.Lorem.characters(7), {});
    userId = user.attrs.id;
    streamId = cuid();
    await user.stream({ id: streamId, name: 'history' });
  });

  after(async function () {
    await fixtures.clean();
  });

  beforeEach(function () {
    restoreConfig = require('test-helpers').injectTestConfigSnapshot({ versioning: { forceKeepHistory: true } });
  });

  afterEach(function () {
    restoreConfig();
  });

  it('[LEVH1] an update of an event that is gone answers no update and writes no version', async function () {
    const id = cuid();
    const res = await store.update(userId, { id, type: 'note/txt', streamIds: [streamId], time: 1, content: 'x' }, null);
    assert.ok(!res, 'no update');
    assert.deepStrictEqual(await store.getHistory(userId, id), []);
  });

  async function newEvent () {
    const id = cuid();
    await mall.events.create(userId, { id, type: 'note/txt', streamIds: [streamId], time: 1000, content: 'first' });
    return await store.getOne(userId, id);
  }

  it('[LEVH2] a compare-and-set update writes a version only when it applies', async function () {
    const stored = await newEvent();
    const first = await store.update(userId, sealed({ ...stored, trashed: true }), null, { onlyIfNotTrashed: true });
    const second = await store.update(userId, sealed({ ...stored, trashed: true, description: 'lost' }), null, { onlyIfNotTrashed: true });
    assert.ok(first, 'the first one applies');
    assert.ok(!second, 'the second one loses');
    const history = await store.getHistory(userId, stored.id);
    assert.strictEqual(history.length, 1);
    assert.ok(!history[0].trashed, 'the version is the state before the update');
    const head = await store.getOne(userId, stored.id);
    assert.strictEqual(head.trashed, true);
    assert.strictEqual(head.description, undefined);

    const raced = await newEvent();
    const results = await Promise.all([1, 2, 3].map((n) =>
      store.update(userId, sealed({ ...raced, trashed: true, description: 'racer ' + n }), null, { onlyIfNotTrashed: true })));
    assert.strictEqual(results.filter((r) => r).length, 1, 'exactly one winner');
    assert.strictEqual((await store.getHistory(userId, raced.id)).length, 1);
  });

  it('[LEVH3] an update without compare-and-set still writes its version', async function () {
    const stored = await newEvent();
    assert.ok(await store.update(userId, sealed({ ...stored, content: 'second' }), null));
    assert.ok(await store.update(userId, sealed({ ...stored, content: 'third' }), null));
    // both versions carry the same `modified`: compare as a set
    assert.deepStrictEqual((await store.getHistory(userId, stored.id)).map((e) => e.content).sort(), ['first', 'second']);
  });

  it('[LEVH6] update answers a boolean on every engine: true when applied, false when the event is gone or the compare-and-set loses', async function () {
    const stored = await newEvent();
    assert.strictEqual(await store.update(userId, sealed({ ...stored, content: 'second' }), null), true);
    assert.strictEqual(await store.update(userId, sealed({ ...stored, content: 'third' }), null, { skipVersioning: true }), true);
    assert.strictEqual(await store.update(userId, sealed({ ...stored, trashed: true }), null, { onlyIfNotTrashed: true }), true);
    assert.strictEqual(await store.update(userId, sealed({ ...stored, trashed: true }), null, { onlyIfNotTrashed: true }), false);
    assert.strictEqual(await store.update(userId, sealed({ ...stored, trashed: true }), null, { onlyIfNotTrashed: true, skipVersioning: true }), false);
    const goneId = cuid();
    assert.strictEqual(await store.update(userId, { id: goneId, type: 'note/txt', streamIds: [streamId], time: 1, content: 'x' }, null), false);
    assert.strictEqual(await store.update(userId, { id: goneId, type: 'note/txt', streamIds: [streamId], time: 1, content: 'x' }, null, { skipVersioning: true }), false);
  });

  it('[LEVH4] removing the non-account events leaves no junction row of a removed event, even with a link written meanwhile', async function () {
    if (storages.pluginLoader.getEngineFor('baseStorage') !== 'postgresql') this.skip(); // the junction table is PostgreSQL's
    const stored = await newEvent();
    const realDb = store.db;
    let linked = false;
    // A concurrent write of the event's streams, landing right after the
    // first statement of the removal.
    store.db = {
      query: async (sql, params) => {
        const res = await realDb.query(sql, params);
        if (!linked) {
          linked = true;
          await store._syncEventStreams(userId, stored.id, [streamId], realDb.query.bind(realDb));
        }
        return res;
      }
    };
    try {
      await store.removeAllNonAccountEventsForUser(userId);
    } finally {
      store.db = realDb;
    }
    assert.ok(linked);
    assert.strictEqual(await store.getOne(userId, stored.id), null);
    const orphans = await realDb.query(
      `SELECT COUNT(*)::int AS n FROM ${store.t.eventStreams} es WHERE es.user_id = $1 ` +
      `AND NOT EXISTS (SELECT 1 FROM ${store.t.events} e WHERE e.user_id = $1 AND e.id = es.event_id)`, [userId]);
    assert.strictEqual(orphans.rows[0].n, 0);
  });

  it('[LEVH5] without account streams, an event created during the removal keeps its stream links', async function () {
    if (storages.pluginLoader.getEngineFor('baseStorage') !== 'postgresql') this.skip(); // the junction table is PostgreSQL's
    await newEvent();
    const realDb = store.db;
    const realAccountStreamIds = store.accountStreamIds;
    const lateId = cuid();
    // An event created right after the first statement of the removal.
    store.db = {
      query: async (sql, params) => {
        const res = await realDb.query(sql, params);
        store.db = realDb;
        await mall.events.create(userId, { id: lateId, type: 'note/txt', streamIds: [streamId], time: 1000, content: 'late' });
        return res;
      }
    };
    store.accountStreamIds = [];
    try {
      await store.removeAllNonAccountEventsForUser(userId);
    } finally {
      store.db = realDb;
      store.accountStreamIds = realAccountStreamIds;
    }
    const late = await store.getOne(userId, lateId);
    assert.ok(late, 'the late event is kept');
    const links = await realDb.query(
      `SELECT stream_id FROM ${store.t.eventStreams} WHERE user_id = $1 AND event_id = $2`, [userId, lateId]);
    assert.deepStrictEqual(links.rows.map((r) => r.stream_id), [streamId]);
  });
});
