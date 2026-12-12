/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [PGSF] A paged events read with a stream filter: the link to the streams is
 * checked event by event (walking the account's events in time order) when
 * that reads fewer events than the streams hold, and left to the planner's
 * join otherwise. The plan shape is asserted, not a timing; the events read are
 * the same either way.
 */

import assert from 'node:assert';
import * as helpers from '../../../test/helpers/index.js';
import { DatabasePG } from '../src/DatabasePG.ts';
import { userEvents } from '../src/dataStore/localUserEventsPG.ts';

const FILES = { removeAllForUser: async () => {}, removeAllForEvent: async () => {}, getFileStorageInfos: async () => 0 };

// 4 200 recent events, 2 in 7 in `sparse` and the others in `big`, plus 20
// older ones in `small`; event i has the time 1e9 + i.
const RECENT = 4200;
const streamOf = (i) => (i % 7 === 0 || i % 7 === 3) ? 'sparse' : 'big';

describe('[PGSF] PostgreSQL events read: stream filter checked per event or joined', function () {
  this.timeout(30000);
  let db, userId, store, statements;

  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
    await helpers.dependencies.init();
    db = new DatabasePG(helpers.state.config);
    await db.waitForConnection();
    await db.initSchema();
    userId = 'pgsf-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    await db.query('INSERT INTO users_index (username, user_id) VALUES ($1, $1)', [userId]);
    await db.query(
      "INSERT INTO events (user_id, id, stream_ids, time, end_time, type, trashed, created, created_by, modified, modified_by) SELECT $1, 'pgsf-' || i, " +
      "jsonb_build_array(CASE WHEN i % 7 IN (0, 3) THEN 'sparse' ELSE 'big' END), 1e9 + i, 1e9 + i, 'note/txt', false, 1, 'a', 1, 'a' FROM generate_series(1, $2::int) i",
      [userId, RECENT]);
    await db.query(
      "INSERT INTO event_streams (user_id, event_id, stream_id) SELECT $1, 'pgsf-' || i, CASE WHEN i % 7 IN (0, 3) THEN 'sparse' ELSE 'big' END FROM generate_series(1, $2::int) i",
      [userId, RECENT]);
    await db.query(
      "INSERT INTO events (user_id, id, stream_ids, time, end_time, type, trashed, created, created_by, modified, modified_by) SELECT $1, 'pgsf-small-' || i, " +
      "'[\"small\"]'::jsonb, 1e8 + i, 1e8 + i, 'note/txt', false, 1, 'a', 1, 'a' FROM generate_series(1, 20) i", [userId]);
    await db.query("INSERT INTO event_streams (user_id, event_id, stream_id) SELECT $1, 'pgsf-small-' || i, 'small' FROM generate_series(1, 20) i", [userId]);
    statements = [];
    const spy = {
      query: (sql, params) => { statements.push({ sql, params }); return db.query(sql, params); },
      queryIterable: (sql, params, batch) => { statements.push({ sql, params }); return db.queryIterable(sql, params, batch); },
      withTransaction: (fn) => db.withTransaction(fn)
    };
    store = Object.create(userEvents);
    store.init(spy, FILES, {}, () => {}, {});
  });

  after(async function () {
    if (db == null || userId == null) return;
    await db.query('DELETE FROM event_streams WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM events WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM users_index WHERE user_id = $1', [userId]);
    await db.close();
  });

  /** The events read, through `get` and through the cursor of `getStreamed`, and the last read statement. */
  async function read (streams, options) {
    const query = { state: 'default', types: ['note/txt'], streams };
    statements.length = 0;
    const viaGet = (await store.get(userId, query, options)).map((e) => e.id);
    const main = statements.filter((s) => s.sql.startsWith('SELECT e.* ')).pop();
    const viaCursor = [];
    for await (const e of await store.getStreamed(userId, query, options)) viaCursor.push(e.id);
    assert.deepStrictEqual(viaCursor, viaGet, 'the cursor reads the same events');
    return { ids: viaGet, main };
  }

  /** How the plan looks up event_streams: 'per event' (a subplan run for each event) or 'join'. */
  async function linkLookup ({ sql, params }) {
    const plan = (await db.query('EXPLAIN (FORMAT JSON) ' + sql, params)).rows[0]['QUERY PLAN'][0].Plan;
    const found = [];
    (function walk (node, inSubPlan) {
      const sub = inSubPlan || node['Parent Relationship'] === 'SubPlan';
      if (node['Relation Name'] === 'event_streams') found.push(sub ? 'per event' : 'join');
      for (const child of node.Plans ?? []) walk(child, sub);
    })(plan, false);
    assert.strictEqual(found.length, 1, 'event_streams is read once in the plan: ' + JSON.stringify(found));
    return found[0];
  }

  function expected (stream, skip, limit) {
    const ids = [];
    for (let i = RECENT; i >= 1; i--) if (streamOf(i) === stream) ids.push('pgsf-' + i);
    return ids.slice(skip, skip + limit);
  }

  it('[PGSF1] streams holding most of the account: the link is checked per event, the time order walked', async function () {
    const { ids, main } = await read([[{ any: ['big'] }]], { sortAscending: false, skip: 0, limit: 20 });
    assert.deepStrictEqual(ids, expected('big', 0, 20));
    assert.strictEqual(await linkLookup(main), 'per event');
  });

  it('[PGSF2] a stream with few links keeps the join', async function () {
    const { ids, main } = await read([[{ any: ['small'] }]], { sortAscending: false, skip: 0, limit: 20 });
    assert.deepStrictEqual(ids, Array.from({ length: 20 }, (_, k) => 'pgsf-small-' + (20 - k)));
    assert.strictEqual(await linkLookup(main), 'join');
  });

  it('[PGSF3] the same streams: walked for the first page, joined for a page deeper than the walk is worth', async function () {
    const first = await read([[{ any: ['sparse'] }]], { sortAscending: false, skip: 0, limit: 20 });
    assert.deepStrictEqual(first.ids, expected('sparse', 0, 20));
    assert.strictEqual(await linkLookup(first.main), 'per event');
    // 500 matches at 2 in 7 means reading about 1 750 events, more than the 1 200 links.
    const deep = await read([[{ any: ['sparse'] }]], { sortAscending: false, skip: 400, limit: 100 });
    assert.deepStrictEqual(deep.ids, expected('sparse', 400, 100));
    assert.strictEqual(await linkLookup(deep.main), 'join');
  });

  it('[PGSF4] reads without a limit, and OR-ed stream queries, are left to the planner', async function () {
    const all = await read([[{ any: ['big'] }]], { sortAscending: false });
    assert.strictEqual(all.ids.length, 3000);
    assert.doesNotMatch(all.main.sql, /OFFSET 0\)/);
    const either = await read([[{ any: ['big'] }], [{ any: ['small'] }]], { sortAscending: false, skip: 0, limit: 20 });
    assert.deepStrictEqual(either.ids, expected('big', 0, 20));
    assert.doesNotMatch(either.main.sql, /OFFSET 0\)/);
  });
});
