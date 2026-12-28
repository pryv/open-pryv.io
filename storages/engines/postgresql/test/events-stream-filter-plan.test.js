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
 * [PGPC] The probe's cost: its slice names only the columns its conditions use,
 * and its decision is kept for a minute per read shape. The [PGSF] tests share
 * one handle, so one plan cache: each of their reads differs in its key.
 */

import assert from 'node:assert';
import * as helpers from '../../../test/helpers/index.js';
import { DatabasePG } from '../src/DatabasePG.ts';
import { userEvents, STREAM_PLAN_CACHE_TTL_MS } from '../src/dataStore/localUserEventsPG.ts';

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

  /**
   * The events read, through `get` and through the cursor of `getStreamed`, and the last read
   * statement; the same statement without the per-event form (the join) reads the same events.
   */
  async function read (streams, options, extra = {}) {
    const query = { state: 'default', types: ['note/txt'], streams, ...extra };
    statements.length = 0;
    const viaGet = (await store.get(userId, query, options)).map((e) => e.id);
    const main = statements.filter((s) => s.sql.startsWith('SELECT e.* ')).pop();
    const viaCursor = [];
    for await (const e of await store.getStreamed(userId, query, options)) viaCursor.push(e.id);
    assert.deepStrictEqual(viaCursor, viaGet, 'the cursor reads the same events');
    const joined = (await db.query(main.sql.replaceAll(' OFFSET 0)', ')'), main.params)).rows.map((r) => r.id);
    assert.deepStrictEqual(viaGet, joined, 'the join reads the same events');
    return { ids: viaGet, main };
  }

  /** How the plan looks up event_streams, per reference: 'per event' (a subplan run for each event) or 'join'. */
  async function linkLookups ({ sql, params }) {
    const plan = (await db.query('EXPLAIN (FORMAT JSON) ' + sql, params)).rows[0]['QUERY PLAN'][0].Plan;
    const found = [];
    (function walk (node, inSubPlan) {
      const sub = inSubPlan || node['Parent Relationship'] === 'SubPlan';
      if (node['Relation Name'] === 'event_streams') found.push(sub ? 'per event' : 'join');
      for (const child of node.Plans ?? []) walk(child, sub);
    })(plan, false);
    return found.sort();
  }

  async function linkLookup (main) {
    const found = await linkLookups(main);
    assert.strictEqual(found.length, 1, 'event_streams is read once in the plan: ' + JSON.stringify(found));
    return found[0];
  }

  /** The ids of `stream` (or of any stream `accept` accepts) in the read's order, one page. */
  function expected (stream, skip, limit, { ascending = false, accept = (i) => streamOf(i) === stream } = {}) {
    const ids = [];
    for (let k = 1; k <= RECENT; k++) {
      const i = ascending ? k : RECENT + 1 - k;
      if (accept(i)) ids.push('pgsf-' + i);
    }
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

  it('[PGSF5] a time window holding fewer rows than the slice: checked per event', async function () {
    // 500 recent rows and the 20 older ones up to `toTime`: the slice is not full. With a full
    // slice, 4 matches would mean a walk of about 5 700 rows for 1 200 links: joined.
    const { ids, main } = await read([[{ any: ['sparse'] }]], { sortAscending: false, skip: 0, limit: 20 }, { fromTime: 1e9 + 490, toTime: 1e9 + 500 });
    assert.deepStrictEqual(ids, ['pgsf-500', 'pgsf-497', 'pgsf-493', 'pgsf-490']);
    assert.strictEqual(await linkLookup(main), 'per event');
  });

  it('[PGSF6] per event with skip, in ascending order', async function () {
    const { ids, main } = await read([[{ any: ['big'] }]], { sortAscending: true, skip: 50, limit: 20 });
    assert.deepStrictEqual(ids, expected('big', 50, 20, { ascending: true }));
    assert.strictEqual(await linkLookup(main), 'per event');
  });

  it('[PGSF7] two `any` lists (the `all` form): the large one per event, the small one joined', async function () {
    const { ids, main } = await read([[{ any: ['big', 'small'] }, { any: ['small'] }]], { sortAscending: false, skip: 0, limit: 20 });
    assert.deepStrictEqual(ids, Array.from({ length: 20 }, (_, k) => 'pgsf-small-' + (20 - k)));
    assert.deepStrictEqual(await linkLookups(main), ['join', 'per event']);
  });

  it('[PGSF8] `any` with `not`: the `any` list per event, the `not` list as before', async function () {
    const { ids, main } = await read([[{ any: ['big', 'sparse'], not: ['sparse'] }]], { sortAscending: false, skip: 10, limit: 20 });
    assert.deepStrictEqual(ids, expected('big', 10, 20));
    assert.ok((await linkLookups(main)).includes('per event'));
    assert.match(main.sql, /NOT EXISTS \(SELECT 1 FROM event_streams es WHERE .*?::text\[\]\)\)/);
  });

  /** The `event_streams` nodes of a statement's plan: their index condition and their filter. */
  async function linkSearches ({ sql, params }) {
    const plan = (await db.query('EXPLAIN (FORMAT JSON) ' + sql, params)).rows[0]['QUERY PLAN'][0].Plan;
    const found = [];
    (function walk (node) {
      if (node['Relation Name'] === 'event_streams') found.push({ cond: node['Index Cond'] ?? '', filter: node.Filter ?? '' });
      for (const child of node.Plans ?? []) walk(child);
    })(plan);
    return found;
  }

  it('[PGSF12] a list checked per event, and a `not` list, filter the event\'s links instead of entering the index search', async function () {
    // A thousand streams in no particular order, the real one among them.
    const fillers = Array.from({ length: 1000 }, (_, k) => 'pgsf-none-' + ((k * 7919) % 1000));
    const any = [...fillers.slice(0, 600), 'big', ...fillers.slice(600)];
    const not = ['sparse', ...fillers.slice(0, 400)];
    const { ids, main } = await read([[{ any, not }]], { sortAscending: false, skip: 0, limit: 20 });
    assert.deepStrictEqual(ids, expected('big', 0, 20));
    assert.ok((await linkLookups(main)).includes('per event'));
    assert.strictEqual(main.params.filter(Array.isArray).length, 2, 'one array parameter per list');
    const searches = await linkSearches(main);
    assert.strictEqual(searches.length, 2);
    for (const { cond, filter } of searches) {
      assert.doesNotMatch(cond, /stream_id/, 'index condition: ' + cond);
      assert.match(filter, /stream_id/, 'filter: ' + filter);
    }
  });

  it('[PGSF13] the probe filters the slice\'s links by the list, and cursor reads run with JIT off', async function () {
    const { own, probes } = freshStore();
    await own.get(userId, { state: 'default', types: ['note/txt'], streams: [[{ any: ['big'] }]] }, { sortAscending: false, skip: 0, limit: 20 });
    const sliced = probes().find((sql) => sql.includes('AS sliced'));
    assert.ok(sliced, 'the slice was measured');
    assert.match(sliced, /\(es\.stream_id \|\| ''\) = ANY\(\$\d+::text\[\]\)/);
    assert.doesNotMatch(sliced, /es\.stream_id = ANY/);
    const before = (await db.query('SHOW jit')).rows[0].jit;
    const seen = [];
    for await (const row of db.queryIterable("SELECT current_setting('jit') AS jit")) seen.push(row.jit);
    assert.deepStrictEqual(seen, ['off']);
    assert.strictEqual((await db.query('SHOW jit')).rows[0].jit, before, 'the setting ends with the cursor');
  });

  it('[PGSF9] a probe that fails leaves the read as it was', async function () {
    const failing = Object.create(userEvents);
    let probes = 0;
    const mains = [];
    failing.init({
      query: (sql, params) => {
        if (!sql.startsWith('SELECT e.* ')) { probes++; return Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })); }
        mains.push(sql);
        return db.query(sql, params);
      },
      queryIterable: (sql, params, batch) => { mains.push(sql); return db.queryIterable(sql, params, batch); },
      // The probe runs in its own transaction: its statements fail there.
      withTransaction: (fn) => db.withTransaction((client) => fn({
        query: (sql, params) => {
          if (sql.startsWith('SET LOCAL')) return client.query(sql, params);
          probes++;
          return Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
        }
      }))
    }, FILES, {}, () => {}, {});
    const query = { state: 'default', types: ['note/txt'], streams: [[{ any: ['big'] }]] };
    const options = { sortAscending: false, skip: 0, limit: 20 };
    const got = await failing.get(userId, query, options);
    const streamed = [];
    for await (const e of await failing.getStreamed(userId, query, options)) streamed.push(e.id);
    assert.strictEqual(probes, 2, 'one failed probe per read');
    assert.deepStrictEqual(got.map((e) => e.id), expected('big', 0, 20));
    assert.deepStrictEqual(streamed, expected('big', 0, 20));
    assert.strictEqual(mains.length, 2);
    for (const sql of mains) assert.doesNotMatch(sql, /OFFSET 0\)/, 'the read keeps the join');
  });

  it('[PGSF10] a `fromTime` window holding fewer matches than the page, in a full slice: joined', async function () {
    // Descending, no `toTime`: the slice is the 1 000 latest rows; about 8 of them are in `big`
    // and after `fromTime`. Past the window the walk would find none, so the join is kept.
    const { ids, main } = await read([[{ any: ['big'] }]], { sortAscending: false, skip: 0, limit: 20 }, { fromTime: 1e9 + 4190 });
    assert.deepStrictEqual(ids, expected('big', 0, 20, { accept: (i) => i >= 4190 && streamOf(i) === 'big' }));
    assert.ok(ids.length > 0 && ids.length < 20, 'fewer matches than the page: ' + ids.length);
    assert.strictEqual(await linkLookup(main), 'join');
  });

  it('[PGSF11] an OR-ed stream query that keeps every event (`*`) makes the whole filter keep every event', async function () {
    for (const streams of [[[{ any: ['*'] }], [{ any: ['small'] }]], [[{ any: ['small'] }], [{ any: ['*'] }]]]) {
      const { ids, main } = await read(streams, { sortAscending: false, skip: 0, limit: 20 });
      assert.deepStrictEqual(ids, expected(null, 0, 20, { accept: () => true }));
      assert.doesNotMatch(main.sql, /event_streams/);
      assert.strictEqual(main.params.length, (main.sql.match(/\$\d+/g) ?? []).length, 'no parameter left over');
    }
  });

  /**
   * A store over its own database handle (so its own plan cache), and the statements it sends
   * (those of its transactions too; `onTransactionQuery` sees each one with its client first).
   */
  function freshStore (onTransactionQuery = null) {
    const sent = [];
    const own = Object.create(userEvents);
    own.init({
      query: (sql, params) => { sent.push(sql); return db.query(sql, params); },
      queryIterable: (sql, params, batch) => { sent.push(sql); return db.queryIterable(sql, params, batch); },
      withTransaction: (fn) => db.withTransaction((client) => fn({
        query: async (sql, params) => {
          if (onTransactionQuery != null) await onTransactionQuery(client, sql);
          sent.push(sql);
          return client.query(sql, params);
        }
      }))
    }, FILES, {}, () => {}, {});
    const probes = () => sent.filter((sql) => !sql.startsWith('SELECT e.* ') && !sql.startsWith('SET LOCAL'));
    return { own, sent, probes };
  }

  it('[PGPC9] the probe runs with JIT off, and the setting does not outlive it', async function () {
    const jitOf = async (client) => (await client.query('SHOW jit', [])).rows[0].jit;
    const before = await jitOf(db);
    const seen = [];
    const { own, probes } = freshStore(async (client, sql) => {
      if (!sql.startsWith('SET LOCAL')) seen.push(await jitOf(client));
    });
    await own.get(userId, { state: 'default', types: ['note/txt'], streams: [[{ any: ['big'] }]] }, { sortAscending: false, skip: 0, limit: 20 });
    assert.ok(probes().some((sql) => sql.includes('AS sliced')), 'the slice was measured');
    assert.ok(seen.length > 0);
    assert.deepStrictEqual([...new Set(seen)], ['off']);
    // The pool's connections keep the server's setting.
    for (let i = 0; i < 4; i++) assert.strictEqual(await jitOf(db), before);
  });

  it('[PGPC1] the probe slice reads only the columns its conditions use', async function () {
    const { own, probes } = freshStore();
    const options = { sortAscending: false, skip: 0, limit: 20 };
    await own.get(userId, { state: 'default', types: ['note/txt'], streams: [[{ any: ['big'] }]] }, options);
    const plain = probes().find((sql) => sql.includes('FROM (SELECT '));
    assert.ok(plain, 'a slice was read');
    assert.doesNotMatch(plain, /SELECT \*/);
    assert.doesNotMatch(plain, /e\.content\b|e\.client_data\b/);
    const got = await own.get(userId, {
      state: 'default',
      modifiedSince: 0,
      types: ['note/txt'],
      streams: [[{ any: ['big'] }]],
      content: [{ field: 'content', path: null, op: 'exists', value: false }],
      clientData: [{ field: 'clientData', path: ['k'], op: 'exists', value: false }],
      fromTime: 1e9 + 4000,
      toTime: 1e9 + 4200
    }, options);
    assert.deepStrictEqual(got.map((e) => e.id), expected('big', 0, 20, { accept: (i) => i >= 4000 && streamOf(i) === 'big' }));
    const full = probes().filter((sql) => sql.includes('FROM (SELECT ')).pop();
    const selected = full.match(/FROM \(SELECT (.*?) FROM events e/)[1].split(', ').map((c) => c.replace(/^e\./, '')).sort();
    const outer = full.slice(0, full.indexOf('FROM (SELECT '));
    const used = [...new Set([...outer.matchAll(/\be\.([a-z_]+)/g)].map((m) => m[1]))].sort();
    assert.deepStrictEqual(selected, used, 'the slice selects the columns the outer conditions use');
    for (const column of ['content', 'client_data', 'modified', 'type', 'trashed', 'end_time', 'time', 'deleted', 'head_id']) {
      assert.ok(selected.includes(column), column + ' selected');
    }
  });

  it('[PGPC2] the plan is kept: a second identical paged read sends no probe, another read does', async function () {
    const { own, probes } = freshStore();
    const query = { state: 'default', types: ['note/txt'], streams: [[{ any: ['big'] }]] };
    await own.get(userId, query, { sortAscending: false, skip: 0, limit: 20 });
    const first = probes().length;
    assert.ok(first > 0, 'the first read probes');
    await own.get(userId, query, { sortAscending: false, skip: 0, limit: 20 });
    await own.get(userId, query, { sortAscending: false, skip: 10, limit: 20 }); // same page bucket (32)
    assert.strictEqual(probes().length, first, 'no probe for the same read');
    const ids = (await own.get(userId, query, { sortAscending: false, skip: 0, limit: 20 })).map((e) => e.id);
    assert.deepStrictEqual(ids, expected('big', 0, 20), 'the cached plan reads the same events');
    for (const [q, o] of [
      [{ ...query, streams: [[{ any: ['sparse'] }]] }, { sortAscending: false, skip: 0, limit: 20 }],
      [{ ...query, toTime: 1e9 + 3000 }, { sortAscending: false, skip: 0, limit: 20 }],
      [query, { sortAscending: false, skip: 400, limit: 100 }],
      [query, { sortAscending: true, skip: 0, limit: 20 }]
    ]) {
      const before = probes().length;
      await own.get(userId, q, o);
      assert.ok(probes().length > before, 'another read probes: ' + JSON.stringify([q, o]));
    }
  });

  it('[PGPC4] lookups by key (a clientData `in`, state all, limit 1000) share one plan per shape', async function () {
    const { own, probes } = freshStore();
    const lookup = (path, keys, op = 'in') => own.get(userId, {
      state: 'all',
      streams: [[{ any: ['big'] }]],
      clientData: [{ field: 'clientData', path, op, value: keys }]
    }, { sortAscending: false, skip: 0, limit: 1000 });
    assert.deepStrictEqual(await lookup(['sourceKey'], ['a', 'b', 'c']), []);
    const first = probes().length;
    assert.ok(first > 0, 'the first lookup probes');
    await lookup(['sourceKey'], ['d', 'e', 'f', 'g']); // other keys, same bucket (4)
    assert.strictEqual(probes().length, first, 'other keys of the same shape: no probe');
    await lookup(['otherKey'], ['a', 'b', 'c']);
    const second = probes().length;
    assert.ok(second > first, 'another path probes');
    // A single-value lookup (`eq`): its own shape, shared across values.
    assert.deepStrictEqual(await lookup(['sourceKey'], 'x', 'eq'), []);
    const third = probes().length;
    assert.ok(third > second, 'eq is another shape than in');
    await lookup(['sourceKey'], 'y', 'eq');
    assert.strictEqual(probes().length, third, 'another value of the same eq shape: no probe');
  });

  it('[PGPC5] a `fromTime` read is measured with its exact page, and its exact bound', async function () {
    // The 35 latest rows from 1e9 + 4166 hold 25 in `big`: 25 matches for a page of 20 walk per
    // event (a page rounded up to 32 would keep the join). From 1e9 + 4190, in the same minute,
    // about 8 matches: joined, as [PGSF10]; the first read's decision must not serve it.
    const { own, sent } = freshStore();
    const options = { sortAscending: false, skip: 0, limit: 20 };
    const query = (fromTime) => ({ state: 'default', types: ['note/txt'], streams: [[{ any: ['big'] }]], fromTime });
    const lastMain = () => sent.filter((sql) => sql.startsWith('SELECT e.* ')).pop();
    const near = await own.get(userId, query(1e9 + 4166), options);
    assert.deepStrictEqual(near.map((e) => e.id), expected('big', 0, 20, { accept: (i) => i >= 4166 && streamOf(i) === 'big' }));
    assert.match(lastMain(), /OFFSET 0\)/, 'walked per event');
    const far = await own.get(userId, query(1e9 + 4190), options);
    assert.deepStrictEqual(far.map((e) => e.id), expected('big', 0, 20, { accept: (i) => i >= 4190 && streamOf(i) === 'big' }));
    assert.doesNotMatch(lastMain(), /OFFSET 0\)/, 'joined');
  });

  it('[PGPC6] the upper time bound shares a plan within a minute, not across', async function () {
    const { own, probes } = freshStore();
    const options = { sortAscending: false, skip: 0, limit: 20 };
    const read = (toTime) => own.get(userId, { state: 'default', types: ['note/txt'], streams: [[{ any: ['big'] }]], toTime }, options);
    await read(1e9 + 3000); // minute 16666716
    const first = probes().length;
    await read(1e9 + 3010); // same minute
    assert.strictEqual(probes().length, first, 'same minute: no probe');
    await read(1e9 + 3040); // next minute
    assert.ok(probes().length > first, 'next minute: probed');
  });

  it('[PGPC7] identical reads at the same time share one probe', async function () {
    const query = { state: 'default', types: ['note/txt'], streams: [[{ any: ['big'] }]] };
    const options = { sortAscending: false, skip: 0, limit: 20 };
    const alone = freshStore();
    await alone.own.get(userId, query, options);
    const together = freshStore();
    const [a, b] = await Promise.all([together.own.get(userId, query, options), together.own.get(userId, query, options)]);
    assert.deepStrictEqual(a.map((e) => e.id), b.map((e) => e.id));
    assert.strictEqual(together.probes().length, alone.probes().length, 'one probe for both');
  });

  it('[PGPC8] `exists: true` and `exists: false` are two shapes', async function () {
    const { own, probes } = freshStore();
    const lookup = (value) => own.get(userId, {
      state: 'default',
      streams: [[{ any: ['big'] }]],
      clientData: [{ field: 'clientData', path: ['k'], op: 'exists', value }]
    }, { sortAscending: false, skip: 0, limit: 20 });
    await lookup(false);
    const first = probes().length;
    await lookup(true);
    assert.ok(probes().length > first, 'the other boolean probes');
  });

  it('[PGPC3] past its time to live the plan is measured again', async function () {
    const { own, probes } = freshStore();
    const query = { state: 'default', types: ['note/txt'], streams: [[{ any: ['big'] }]] };
    const options = { sortAscending: false, skip: 0, limit: 20 };
    const realNow = Date.now;
    try {
      const start = realNow();
      Date.now = () => start;
      await own.get(userId, query, options);
      const first = probes().length;
      Date.now = () => start + STREAM_PLAN_CACHE_TTL_MS - 1;
      await own.get(userId, query, options);
      assert.strictEqual(probes().length, first);
      Date.now = () => start + STREAM_PLAN_CACHE_TTL_MS;
      await own.get(userId, query, options);
      assert.ok(probes().length > first, 'probed again');
    } finally {
      Date.now = realNow;
    }
  });
});
