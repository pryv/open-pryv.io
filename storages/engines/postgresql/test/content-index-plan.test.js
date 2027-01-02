/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [PGCQ] Reads by a content or clientData key on a declared path
 * (`storages.contentIndexes`) use the path's indexes, whatever the account
 * holds of other events; values too large for an index are written and found
 * all the same. The plan shape is asserted, not a timing, and the events read
 * are checked against the reference matcher.
 */

import assert from 'node:assert';
import { createHash } from 'node:crypto';
import * as helpers from '../../../test/helpers/index.js';
import { DatabasePG } from '../src/DatabasePG.ts';
import { userEvents, createUserEventsPG } from '../src/dataStore/localUserEventsPG.ts';
import { reconcileContentIndexes, buildIndexStatements } from '../src/contentIndexReconciler.ts';
import { setDeclaredPaths } from '../src/contentIndexShape.ts';
import { validateAndNormalizeConditions, matchesConditions } from '../../../shared/contentQueryConditions.ts';
import { FIXTURES, CONDITION_CATALOGUE } from '../../../test/fixtures/content-query-fixtures.js';

const FILES = { removeAllForUser: async () => {}, removeAllForEvent: async () => {}, getFileStorageInfos: async () => 0 };
const noopLogger = { debug () {}, info () {}, warn () {}, error () {} };

// Per account: event i has the time 1e9 + i, the type `cq/heavy` (even i) or
// `cq/other`, and a `sourceKey` and the number `n` = i unless i % 5 === 4.
const SEEDED = 5000;
const SOURCE_KEY = { field: 'clientData', path: 'sourceKey' };
const NUMBER = { field: 'clientData', path: 'n' };
const ROOT_CONTENT = { field: 'content', path: '$' };
const md5 = (s) => createHash('md5').update(s).digest('hex');

describe('[PGCQ] PostgreSQL reads by key on a declared content path', function () {
  this.timeout(60000);
  let db, userId, otherId, store, statements, base;

  const keyOf = (user, i) => 'imp-' + md5(user + '-' + i);
  const hasKey = (i) => i % 5 !== 4;
  const isHeavy = (i) => i % 2 === 0;
  // Large and poorly compressible: past what a B-tree entry holds.
  const BIG = Array.from({ length: 320 }, (_, k) => md5('big-' + k)).join('');

  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
    await helpers.dependencies.init();
    db = new DatabasePG(helpers.state.config);
    await db.waitForConnection();
    await db.initSchema();
    userId = 'pgcq-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    otherId = userId + '-b';
    for (const user of [userId, otherId]) {
      await db.query('INSERT INTO users_index (username, user_id) VALUES ($1, $1)', [user]);
      await db.query(
        'INSERT INTO events (user_id, id, stream_ids, time, end_time, type, client_data, trashed, created, created_by, modified, modified_by) ' +
        "SELECT $1, 'pgcq-' || i, '[\"cq\"]'::jsonb, 1e9 + i, 1e9 + i, CASE WHEN i % 2 = 0 THEN 'cq/heavy' ELSE 'cq/other' END, " +
        "CASE WHEN i % 5 = 4 THEN NULL ELSE jsonb_build_object('sourceKey', 'imp-' || md5($1 || '-' || i), 'n', i) END, " +
        "false, 1, 'a', 1, 'a' FROM generate_series(1, $2::int) i",
        [user, SEEDED]);
      await db.query("INSERT INTO event_streams (user_id, event_id, stream_id) SELECT $1, 'pgcq-' || i, 'cq' FROM generate_series(1, $2::int) i", [user, SEEDED]);
    }
    await reconcileContentIndexes(db, [SOURCE_KEY, ROOT_CONTENT], noopLogger);
    base = buildIndexStatements(SOURCE_KEY)[0].name.slice(0, -3);
    statements = [];
    store = Object.create(userEvents);
    store.init(spyOn(statements), FILES, {}, () => {}, {});
  });

  after(async function () {
    if (db == null || userId == null) return;
    await reconcileContentIndexes(db, [], noopLogger);
    for (const user of [userId, otherId, userId + '-p']) {
      await db.query('DELETE FROM event_streams WHERE user_id = $1', [user]);
      await db.query('DELETE FROM events WHERE user_id = $1', [user]);
      await db.query('DELETE FROM users_index WHERE user_id = $1', [user]);
    }
    await db.close();
  });

  /** A database handle recording the statements sent through it. */
  function spyOn (sent) {
    return {
      query: (sql, params) => { sent.push({ sql, params }); return db.query(sql, params); },
      queryIterable: (sql, params, batch) => { sent.push({ sql, params }); return db.queryIterable(sql, params, batch); },
      withTransaction: (fn) => db.withTransaction((client) => fn({
        query: (sql, params) => { sent.push({ sql, params }); return client.query(sql, params); }
      }))
    };
  }

  /** The events read (through `get` and through the cursor of `getStreamed`) and the read statement. */
  async function read (user, { types, ...query }, options = { sortAscending: true, skip: 0, limit: 1000 }) {
    if (types != null) query.types = types;
    statements.length = 0;
    const ids = (await store.get(user, { state: 'default', ...query }, options)).map((e) => e.id);
    const main = statements.filter((s) => s.sql.startsWith('SELECT e.* ')).pop();
    const viaCursor = [];
    for await (const e of await store.getStreamed(user, { state: 'default', ...query }, options)) viaCursor.push(e.id);
    assert.deepStrictEqual(viaCursor, ids, 'the cursor reads the same events');
    return { ids, main };
  }

  /**
   * The indexes the plan of a statement reads, each with the JSON value it
   * searches on (`#>`, `#>>` or the prefix key in its index condition), for
   * instance `pryv_cq_<hash>_ju searching`; an index read for the account alone
   * is listed without it. A 100-value `in` on an account of a few thousand
   * entries reads them all and checks the values on each (fewer pages than a
   * hundred searches); on a larger one it searches each value. Either reads
   * the account's entries of the path only.
   */
  async function indexesOf ({ sql, params }) {
    const plan = (await db.query('EXPLAIN (FORMAT JSON) ' + sql, params)).rows[0]['QUERY PLAN'][0].Plan;
    const names = [];
    (function walk (node) {
      if (node['Index Name'] != null) {
        names.push(node['Index Name'] + (/#>|left\(/.test(node['Index Cond'] ?? '') ? ' searching' : ''));
      }
      for (const child of node.Plans ?? []) walk(child);
    })(plan);
    return names;
  }

  /**
   * The patterns of a prefix read: the one on the value, then the one on the
   * prefix index key, and whether that one is a parameter of its own.
   */
  function likeParameters ({ sql, params }) {
    const [value, key] = [...sql.matchAll(/LIKE \$(\d+) ESCAPE/g)].map((m) => Number(m[1]));
    assert.ok(/left\(.*, 256\) LIKE \$\d+ ESCAPE/.test(sql) && key != null, sql);
    return [params[value - 1], { value: params[key - 1], own: key !== value }];
  }

  const cd = (op, value, path = ['sourceKey']) => [{ field: 'clientData', path, op, value }];
  const seededIds = (accept) => Array.from({ length: SEEDED }, (_, k) => k + 1).filter(accept).map((i) => 'pgcq-' + i);

  it('[PGCQ1] eq with a types filter reads the value index of the account, not the type index', async () => {
    const { ids, main } = await read(userId, { types: ['cq/heavy'], clientData: cd('eq', keyOf(userId, 10)) });
    assert.deepStrictEqual(ids, ['pgcq-10']);
    const used = await indexesOf(main);
    assert.ok(used.includes(base + '_ju searching'), 'plan: ' + used);
    assert.ok(!used.includes('idx_event_type'), 'plan: ' + used);
  });

  it('[PGCQ2] in with 100 values (half of them present) with a types filter: the value index', async () => {
    const present = Array.from({ length: 50 }, (_, k) => 10 * (k + 1)); // heavy, with a key
    const values = [
      ...present.map((i) => keyOf(userId, i)),
      ...present.slice(0, 25).map((i) => keyOf(otherId, i)), // another account's keys
      ...Array.from({ length: 25 }, (_, k) => 'imp-missing-' + k)
    ];
    const { ids, main } = await read(userId, { types: ['cq/heavy'], clientData: cd('in', values) });
    assert.deepStrictEqual(ids, present.map((i) => 'pgcq-' + i));
    const used = await indexesOf(main);
    assert.ok(used.some((n) => n.startsWith(base + '_ju')), 'plan: ' + used);
    assert.ok(!used.includes('idx_event_type'), 'plan: ' + used);
  });

  it('[PGCQ3] in without types: the value index, not the time index', async () => {
    const wanted = seededIds((i) => hasKey(i) && i % 37 === 1).slice(0, 100);
    const values = wanted.map((id) => keyOf(userId, Number(id.slice(5))));
    const { ids, main } = await read(userId, { clientData: cd('in', values) });
    assert.deepStrictEqual(ids, wanted);
    const used = await indexesOf(main);
    assert.ok(used.some((n) => n.startsWith(base + '_ju')), 'plan: ' + used);
    assert.ok(!used.includes('idx_event_time_id'), 'plan: ' + used);
  });

  it('[PGCQ4] prefix, with and without types: the prefix index of the account', async () => {
    const prefix = keyOf(userId, 10).slice(0, 12);
    for (const types of [['cq/heavy'], undefined]) {
      const { ids, main } = await read(userId, { types, clientData: cd('prefix', prefix) });
      assert.deepStrictEqual(ids, seededIds((i) => hasKey(i) && (types == null || isHeavy(i)) && keyOf(userId, i).startsWith(prefix)));
      assert.ok(ids.includes('pgcq-10'));
      const used = await indexesOf(main);
      assert.ok(used.includes(base + '_tp searching'), 'plan: ' + used);
    }
  });

  it('[PGCQ5] a value too large for an index is written, and found by the same conditions', async () => {
    const at = 2e9;
    // Rejected by a B-tree on the whole value ("index row requires ... bytes").
    await db.query(
      'INSERT INTO events (user_id, id, stream_ids, time, end_time, type, content, client_data, trashed, created, created_by, modified, modified_by) ' +
      "VALUES ($1, 'pgcq-big', '[\"cq\"]'::jsonb, $2, $2, 'cq/heavy', to_jsonb($3::text), jsonb_build_object('sourceKey', $3::text), false, 1, 'a', 1, 'a')",
      [userId, at, BIG]);
    await db.query("INSERT INTO event_streams (user_id, event_id, stream_id) VALUES ($1, 'pgcq-big', 'cq')", [userId]);
    try {
      for (const types of [['cq/heavy'], undefined]) {
        assert.deepStrictEqual((await read(userId, { types, clientData: cd('eq', BIG) })).ids, ['pgcq-big']);
        assert.deepStrictEqual((await read(userId, { types, clientData: cd('in', [keyOf(userId, 10), BIG]) })).ids, ['pgcq-10', 'pgcq-big']);
        assert.deepStrictEqual((await read(userId, { types, content: [{ field: 'content', path: null, op: 'eq', value: BIG }] })).ids, ['pgcq-big']);
        // A prefix the prefix index key holds: served by it, large value included.
        const short = await read(userId, { types, clientData: cd('prefix', BIG.slice(0, 40)) });
        assert.deepStrictEqual(short.ids, ['pgcq-big']);
        assert.ok((await indexesOf(short.main)).includes(base + '_tp searching'));
        // Up to the key's 256 characters the key is matched with the
        // condition's own pattern; past them, with the prefix's first 256
        // characters. Found and served by the prefix index either way.
        for (const length of [256, 257, 300]) {
          const byPrefix = await read(userId, { types, clientData: cd('prefix', BIG.slice(0, length)) });
          assert.deepStrictEqual(byPrefix.ids, ['pgcq-big'], `prefix of ${length}`);
          assert.ok((await indexesOf(byPrefix.main)).includes(base + '_tp searching'), `prefix of ${length}`);
          const [onValue, onKey] = likeParameters(byPrefix.main);
          assert.strictEqual(onValue, BIG.slice(0, length) + '%');
          assert.strictEqual(onKey.value, BIG.slice(0, 256) + '%', `prefix of ${length}`);
          assert.strictEqual(onKey.own, length > 256, `prefix of ${length}: a pattern of its own past the key`);
        }
        const rootPrefix = await read(userId, { types, content: [{ field: 'content', path: null, op: 'prefix', value: BIG.slice(0, 300) }] });
        assert.deepStrictEqual(rootPrefix.ids, ['pgcq-big']);
      }
      // Short keys keep the index.
      const { main } = await read(userId, { types: ['cq/heavy'], clientData: cd('eq', keyOf(userId, 10)) });
      assert.ok((await indexesOf(main)).includes(base + '_ju searching'));

      // The bound counts characters: 512 four-byte characters (2 kB) are
      // indexed and searched, 513 are left to the scan; both are found.
      const wide = (n) => Array.from({ length: n }, (_, k) => String.fromCodePoint(0x20000 + parseInt(md5('w' + k).slice(0, 4), 16))).join('');
      for (const [id, value, indexed] of [['pgcq-w512', wide(512), true], ['pgcq-w513', wide(513), false]]) {
        await db.query(
          'INSERT INTO events (user_id, id, stream_ids, time, end_time, type, client_data, trashed, created, created_by, modified, modified_by) ' +
          "VALUES ($1, $2, '[\"cq\"]'::jsonb, $3, $3, 'cq/heavy', jsonb_build_object('sourceKey', $4::text), false, 1, 'a', 1, 'a')",
          [userId, id, at + (indexed ? 1 : 2), value]);
        const found = await read(userId, { types: ['cq/heavy'], clientData: cd('eq', value) });
        assert.deepStrictEqual(found.ids, [id]);
        assert.strictEqual((await indexesOf(found.main)).includes(base + '_ju searching'), indexed, id);
      }
    } finally {
      await db.query("DELETE FROM event_streams WHERE user_id = $1 AND event_id = 'pgcq-big'", [userId]);
      await db.query("DELETE FROM events WHERE user_id = $1 AND id IN ('pgcq-big', 'pgcq-w512', 'pgcq-w513')", [userId]);
    }
  });

  it('[PGCQ6] reads with and without the indexes conform to the reference matcher', async function () {
    const parity = userId + '-p';
    await db.query('INSERT INTO users_index (username, user_id) VALUES ($1, $1)', [parity]);
    for (const [i, fixture] of FIXTURES.entries()) {
      const json = fixture === undefined ? null : JSON.stringify(fixture);
      await db.query(
        'INSERT INTO events (user_id, id, stream_ids, time, end_time, type, content, client_data, trashed, created, created_by, modified, modified_by) ' +
        "VALUES ($1, $2, '[\"cq\"]'::jsonb, $3, $3, 'cq/fixture', $4::jsonb, $4::jsonb, false, 1, 'a', 1, 'a')",
        [parity, 'pgcq-p-' + String(i).padStart(2, '0'), 1e9 + i, json]);
    }
    const paths = [...new Set(CONDITION_CATALOGUE.map((c) => c.path))];
    const declarations = ['content', 'clientData'].flatMap((field) => paths.map((path) => ({ field, path })));

    async function check (declared) {
      let withClause = 0;
      for (const rawCondition of CONDITION_CATALOGUE) {
        for (const field of ['content', 'clientData']) {
          const conditions = validateAndNormalizeConditions([rawCondition], field);
          const { ids, main } = await read(parity, { [field]: conditions });
          const expected = FIXTURES
            .map((fixture, i) => ({ fixture, id: 'pgcq-p-' + String(i).padStart(2, '0') }))
            .filter(({ fixture }) => matchesConditions({ [field]: fixture }, conditions))
            .map(({ id }) => id);
          assert.deepStrictEqual(ids, expected, `${declared ? 'declared' : 'undeclared'} ${field} ${JSON.stringify(rawCondition)}: ${main.sql}`);
          if (/AND length\(|left\(/.test(main.sql)) withClause++;
        }
      }
      return withClause;
    }
    try {
      await reconcileContentIndexes(db, [SOURCE_KEY, ROOT_CONTENT, ...declarations], noopLogger);
      // eq / in / prefix on both fields carry the clause of their index
      assert.strictEqual(await check(true), 2 * CONDITION_CATALOGUE.filter((c) => c.eq != null || c.in != null || c.prefix != null).length);
      await reconcileContentIndexes(db, [SOURCE_KEY], noopLogger);
      assert.strictEqual(await check(false), 0);
    } finally {
      await reconcileContentIndexes(db, [SOURCE_KEY, ROOT_CONTENT], noopLogger);
    }
  });

  it('[PGCQ7] a key lookup with a value too large for the index is planned apart from the others', async function () {
    const sent = [];
    const own = Object.create(userEvents);
    own.init(spyOn(sent), FILES, {}, () => {}, {});
    const probes = () => sent.filter(({ sql }) => !sql.startsWith('SELECT e.* ') && !sql.startsWith('SET LOCAL')).length;
    const lookup = (value) => own.get(userId, { state: 'all', streams: [[{ any: ['cq'] }]], clientData: cd('eq', value) }, { sortAscending: false, skip: 0, limit: 1000 });
    assert.deepStrictEqual((await lookup(keyOf(userId, 10))).map((e) => e.id), ['pgcq-10']);
    const first = probes();
    assert.ok(first > 0, 'the first lookup probes');
    await lookup(keyOf(userId, 20));
    assert.strictEqual(probes(), first, 'another key of the same shape: no probe');
    assert.deepStrictEqual(await lookup(BIG), []);
    assert.ok(probes() > first, 'a key the index cannot hold is another shape');
  });

  it('[PGCQ8] a narrow range on a declared number searches its value index, with no clause added', async function () {
    const numberBase = buildIndexStatements(NUMBER)[0].name.slice(0, -3);
    try {
      await reconcileContentIndexes(db, [SOURCE_KEY, ROOT_CONTENT, NUMBER], noopLogger);
      for (const [op, value, accept] of [['gt', SEEDED - 3, (i) => i > SEEDED - 3], ['lte', 3, (i) => i <= 3]]) {
        for (const types of [['cq/heavy'], undefined]) {
          const { ids, main } = await read(userId, { types, clientData: cd(op, value, ['n']) });
          assert.deepStrictEqual(ids, seededIds((i) => hasKey(i) && (types == null || isHeavy(i)) && accept(i)), `${op} ${value}`);
          assert.doesNotMatch(main.sql, /AND length\(|left\(/);
          const used = await indexesOf(main);
          assert.ok(used.includes(numberBase + '_ju searching'), `${op} ${value} plan: ` + used);
        }
      }
    } finally {
      await reconcileContentIndexes(db, [SOURCE_KEY, ROOT_CONTENT], noopLogger);
    }
  });

  // Three more events of the account, with keys: `pgcq-s1` in a stream left out
  // of the lists, `pgcq-s2` in `cq` and in the `not` list's stream, `pgcq-s3` in
  // the stream left out and in `cq-two`.
  const EXTRA = [['pgcq-s1', ['cq-off']], ['pgcq-s2', ['cq', 'cq-not']], ['pgcq-s3', ['cq-off', 'cq-two']]];
  // A long list of streams, the account's own among them.
  const FILLERS = Array.from({ length: 236 }, (_, k) => 'cq-none-' + ((k * 97) % 236));
  const LONG_ANY = [...FILLERS.slice(0, 100), 'cq', 'cq-two', ...FILLERS.slice(100)];

  async function withExtra (fn) {
    for (const [k, [id, streams]] of EXTRA.entries()) {
      await db.query(
        'INSERT INTO events (user_id, id, stream_ids, time, end_time, type, client_data, trashed, created, created_by, modified, modified_by) ' +
        "VALUES ($1, $2, $3::jsonb, $4, $4, 'cq/heavy', jsonb_build_object('sourceKey', $2::text), false, 1, 'a', 1, 'a')",
        [userId, id, JSON.stringify(streams), 2e9 + k]);
      for (const stream of streams) await db.query('INSERT INTO event_streams (user_id, event_id, stream_id) VALUES ($1, $2, $3)', [userId, id, stream]);
    }
    try {
      return await fn();
    } finally {
      await db.query("DELETE FROM event_streams WHERE user_id = $1 AND event_id LIKE 'pgcq-s_'", [userId]);
      await db.query("DELETE FROM events WHERE user_id = $1 AND id LIKE 'pgcq-s_'", [userId]);
    }
  }

  /** The `event_streams` nodes of a statement's plan: their index condition and filter. */
  async function linkSearches ({ sql, params }) {
    const plan = (await db.query('EXPLAIN (FORMAT JSON) ' + sql, params)).rows[0]['QUERY PLAN'][0].Plan;
    const found = [];
    (function walk (node) {
      if (node['Relation Name'] === 'event_streams') found.push({ cond: node['Index Cond'] ?? '', filter: node.Filter ?? '' });
      for (const child of node.Plans ?? []) walk(child);
    })(plan);
    return found;
  }

  /** The read as `read` does, the statements it sent, and the events the same statement as a join reads. */
  async function readWithStatements (query, options) {
    const { ids, main } = await read(userId, query, options);
    const probes = statements.filter(({ sql }) => !sql.startsWith('SELECT e.* ') && !sql.startsWith('SET LOCAL')).map(({ sql }) => sql);
    const joined = (await db.query(main.sql.replaceAll(' OFFSET 0)', ')'), main.params)).rows.map((r) => r.id);
    assert.deepStrictEqual(ids, joined, 'the join reads the same events');
    return { ids, main, probes };
  }

  const COUNTED = /^SELECT count\(\*\)::int AS n FROM \(SELECT 1 FROM events e WHERE .* LIMIT 1000\) m$/;

  it('[PGCQ9] a lookup by key with long stream lists checks them per event, with a limit or without, and skips the slice', async function () {
    await withExtra(async () => {
      const values = [keyOf(userId, 10), keyOf(userId, 20), 'pgcq-s1', 'pgcq-s2', 'pgcq-s3', 'imp-missing'];
      const query = { state: 'all', streams: [[{ any: LONG_ANY }, { not: ['cq-not'] }]], clientData: cd('in', values) };
      for (const options of [{ sortAscending: false, skip: 0, limit: 1000 }, { sortAscending: false }]) {
        const { ids, main, probes } = await readWithStatements(query, options);
        assert.deepStrictEqual(ids, ['pgcq-s3', 'pgcq-20', 'pgcq-10'], JSON.stringify(options));
        assert.match(main.sql, /EXISTS \(SELECT 1 FROM event_streams es WHERE .*? = ANY\(\$\d+::text\[\]\) OFFSET 0\)/);
        assert.doesNotMatch(main.sql, /stream_id IN \(/);
        assert.ok(probes.some((sql) => COUNTED.test(sql)), 'the events found by the key were counted: ' + probes.join(' | '));
        assert.ok(!probes.some((sql) => sql.includes('AS sliced')), 'no slice: ' + probes.join(' | '));
        const searches = await linkSearches(main);
        assert.strictEqual(searches.length, 2);
        for (const { cond, filter } of searches) {
          assert.doesNotMatch(cond, /stream_id/, 'index condition: ' + cond);
          assert.match(filter, /stream_id/, 'filter: ' + filter);
        }
      }
    });
  });

  it('[PGCQ10] a lookup by key with OR-ed stream queries checks each list per event', async function () {
    await withExtra(async () => {
      const values = [keyOf(userId, 10), 'pgcq-s1', 'pgcq-s2', 'pgcq-s3'];
      const query = { state: 'all', streams: [[{ any: ['cq'] }], [{ any: ['cq-two'] }]], clientData: cd('in', values) };
      const { ids, main } = await readWithStatements(query, { sortAscending: false, skip: 0, limit: 1000 });
      assert.deepStrictEqual(ids, ['pgcq-s3', 'pgcq-s2', 'pgcq-10']);
      assert.strictEqual((main.sql.match(/OFFSET 0\)/g) ?? []).length, 2, main.sql);
    });
  });

  it('[PGCQ11] a key condition most events match is planned as any other read', async function () {
    const query = { state: 'all', streams: [[{ any: ['cq'] }]], clientData: cd('prefix', 'imp-') };
    const paged = await readWithStatements(query, { sortAscending: false, skip: 0, limit: 20 });
    assert.deepStrictEqual(paged.ids, seededIds(hasKey).reverse().slice(0, 20));
    assert.ok(paged.probes.some((sql) => COUNTED.test(sql)), 'counted');
    assert.ok(paged.probes.some((sql) => sql.includes('AS sliced')), 'then measured as a paged read: ' + paged.probes.join(' | '));
    const all = await readWithStatements(query, { sortAscending: false });
    assert.strictEqual(all.ids.length, seededIds(hasKey).length);
    assert.doesNotMatch(all.main.sql, /OFFSET 0\)/, 'a read without a limit keeps the join');
  });

  it('[PGCQ12] a store over other tables (no declared-path index there) keeps the join for the same lookup', async function () {
    const sent = [];
    const fake = {
      query: async (sql) => { sent.push(sql); return { rows: [] }; },
      queryIterable: async function * (sql) { sent.push(sql); },
      withTransaction: (fn) => fn({ query: async (sql) => { sent.push(sql); return { rows: [] }; } })
    };
    const other = createUserEventsPG({ events: 'other_events', eventStreams: 'other_event_streams', streams: 'other_streams' });
    other.init(fake, FILES, {}, () => {}, {});
    const got = await other.get(userId, { state: 'all', streams: [[{ any: LONG_ANY }]], clientData: cd('in', [keyOf(userId, 10)]) }, { sortAscending: false });
    assert.deepStrictEqual(got, []);
    assert.strictEqual(sent.length, 1, 'the read alone: ' + sent.join(' | '));
    assert.match(sent[0], /^SELECT e\.\* FROM other_events e /);
    assert.doesNotMatch(sent[0], /OFFSET 0\)/);
  });

  /** A store over its own handle (its own plan cache), and the statements it sends. */
  function freshStore () {
    const sent = [];
    const own = Object.create(userEvents);
    own.init(spyOn(sent), FILES, {}, () => {}, {});
    const counts = () => sent.filter(({ sql }) => COUNTED.test(sql)).length;
    const lastMain = () => sent.filter(({ sql }) => sql.startsWith('SELECT e.* ')).pop().sql;
    return { own, sent, counts, lastMain };
  }

  it('[PGCQ13] the count\'s answer is kept: a second identical lookup sends no count', async function () {
    const { own, counts, lastMain } = freshStore();
    const lookup = () => own.get(userId, { state: 'all', streams: [[{ any: LONG_ANY }]], clientData: cd('in', [keyOf(userId, 10), keyOf(userId, 20)]) }, { sortAscending: false });
    assert.deepStrictEqual((await lookup()).map((e) => e.id), ['pgcq-20', 'pgcq-10']);
    assert.strictEqual(counts(), 1);
    assert.match(lastMain(), /OFFSET 0\)/);
    assert.deepStrictEqual((await lookup()).map((e) => e.id), ['pgcq-20', 'pgcq-10']);
    assert.strictEqual(counts(), 1, 'no second count');
    assert.match(lastMain(), /OFFSET 0\)/, 'the kept answer still checks per event');
  });

  it('[PGCQ14] a count cut by its time limit keeps the join and is kept; a count that fails otherwise is not kept', async function () {
    for (const [code, kept] of [['57014', true], ['XX000', false]]) {
      const sent = [];
      const fake = {
        query: async (sql) => { sent.push(sql); return { rows: [] }; },
        queryIterable: async function * (sql) { sent.push(sql); },
        withTransaction: (fn) => fn({
          query: async (sql) => {
            sent.push(sql);
            if (COUNTED.test(sql)) throw Object.assign(new Error('canceling statement'), { code });
            return { rows: [] };
          }
        })
      };
      const own = Object.create(userEvents);
      own.init(fake, FILES, {}, () => {}, {});
      const lookup = () => own.get(userId, { state: 'all', streams: [[{ any: LONG_ANY }]], clientData: cd('in', [keyOf(userId, 10)]) }, { sortAscending: false });
      for (let i = 0; i < 2; i++) assert.deepStrictEqual(await lookup(), []);
      const counts = sent.filter((sql) => COUNTED.test(sql)).length;
      assert.strictEqual(counts, kept ? 1 : 2, `${code}: ${kept ? 'kept' : 'counted again'}`);
      const mains = sent.filter((sql) => sql.startsWith('SELECT e.* '));
      assert.strictEqual(mains.length, 2);
      for (const sql of mains) assert.doesNotMatch(sql, /OFFSET 0\)/, code + ': the join');
      assert.ok(sent.includes('ROLLBACK TO SAVEPOINT indexed_lookup_count'), code + ': back to the savepoint');
      const limit = sent.indexOf('SET LOCAL statement_timeout = 100');
      assert.ok(limit > sent.indexOf('SAVEPOINT indexed_lookup_count') && limit < sent.findIndex((sql) => COUNTED.test(sql)), code + ': the count has its time limit');
    }
  });

  it('[PGCQ15] the same lists as one stream query or as two OR-ed ones are counted apart', async function () {
    const { own, counts } = freshStore();
    const conditions = { state: 'all', clientData: cd('in', [keyOf(userId, 10)]) };
    await own.get(userId, { ...conditions, streams: [[{ any: ['cq'] }, { any: ['cq-two'] }]] }, { sortAscending: false });
    assert.strictEqual(counts(), 1);
    assert.deepStrictEqual((await own.get(userId, { ...conditions, streams: [[{ any: ['cq'] }], [{ any: ['cq-two'] }]] }, { sortAscending: false })).map((e) => e.id), ['pgcq-10']);
    assert.strictEqual(counts(), 2, 'the OR-ed read is counted');
  });

  it('[PGCQ16] a declaration restricted by types serves reads of those types only; a path not yet served keeps the join', async function () {
    const TYPED = { field: 'clientData', path: 'n', types: ['cq/heavy'] };
    const lookup = (own, types) => own.get(userId, { state: 'all', streams: [[{ any: LONG_ANY }]], clientData: cd('eq', 10, ['n']), ...(types == null ? {} : { types }) }, { sortAscending: false });
    try {
      await reconcileContentIndexes(db, [SOURCE_KEY, ROOT_CONTENT, TYPED], noopLogger);
      for (const types of [undefined, ['cq/*'], ['cq/heavy', 'cq/other']]) {
        const { own, counts, lastMain } = freshStore();
        assert.deepStrictEqual((await lookup(own, types)).map((e) => e.id), ['pgcq-10'], JSON.stringify(types));
        assert.strictEqual(counts(), 0, JSON.stringify(types) + ': no count');
        assert.doesNotMatch(lastMain(), /OFFSET 0\)/, JSON.stringify(types) + ': the join');
      }
      const typed = freshStore();
      assert.deepStrictEqual((await lookup(typed.own, ['cq/heavy'])).map((e) => e.id), ['pgcq-10']);
      assert.strictEqual(typed.counts(), 1);
      assert.match(typed.lastMain(), /OFFSET 0\)/, 'the declared types: per event');
      // The typed declaration's index serves the count and the read.
      const typedIndex = buildIndexStatements(TYPED)[0].name;
      for (const statement of [typed.sent.find(({ sql }) => COUNTED.test(sql)), typed.sent.filter(({ sql }) => sql.startsWith('SELECT e.* ')).pop()]) {
        const used = await indexesOf(statement);
        assert.ok(used.includes(typedIndex + ' searching'), 'plan: ' + used);
      }
      // Paths declared, the reconciliation not through yet: no index is counted on.
      setDeclaredPaths([{ field: 'clientData', segments: ['sourceKey'] }, { field: 'content', segments: null }, { field: 'clientData', segments: ['n'] }]);
      const early = freshStore();
      assert.deepStrictEqual((await lookup(early.own, ['cq/heavy'])).map((e) => e.id), ['pgcq-10']);
      assert.strictEqual(early.counts(), 0, 'not served yet: no count');
      assert.doesNotMatch(early.lastMain(), /OFFSET 0\)/);
    } finally {
      await reconcileContentIndexes(db, [SOURCE_KEY, ROOT_CONTENT], noopLogger);
    }
  });

  it('[PGCQ17] prefixes of other length classes are counted apart: a short one most events match does not plan a long one', async function () {
    const { own, counts, lastMain } = freshStore();
    const lookup = (prefix) => own.get(userId, { state: 'all', streams: [[{ any: LONG_ANY }]], clientData: cd('prefix', prefix) }, { sortAscending: false });
    assert.strictEqual((await lookup('imp-')).length, seededIds(hasKey).length);
    assert.strictEqual(counts(), 1);
    assert.doesNotMatch(lastMain(), /OFFSET 0\)/, 'most events match: the join');
    assert.deepStrictEqual((await lookup(keyOf(userId, 10))).map((e) => e.id), ['pgcq-10']);
    assert.strictEqual(counts(), 2, 'a prefix of another length class is counted');
    assert.match(lastMain(), /OFFSET 0\)/, 'one match: per event');
  });

  it('[PGCQ18] on the server, a count cut by its time limit leaves the transaction usable: the paged read is measured next, under the pool\'s limit', async function () {
    const sent = [];
    const limits = [];
    const own = Object.create(userEvents);
    own.init({
      query: (sql, params) => { sent.push(sql); return db.query(sql, params); },
      queryIterable: (sql, params, batch) => { sent.push(sql); return db.queryIterable(sql, params, batch); },
      withTransaction: (fn) => db.withTransaction((client) => fn({
        query: async (sql, params) => {
          sent.push(sql);
          // A count slower than its limit: cut by the server (57014).
          const res = await client.query(COUNTED.test(sql) ? 'SELECT pg_sleep(0.5)' : sql, COUNTED.test(sql) ? [] : params);
          if (sql.startsWith('ROLLBACK TO SAVEPOINT')) limits.push((await client.query('SHOW statement_timeout', [])).rows[0].statement_timeout);
          return res;
        }
      }))
    }, FILES, {}, () => {}, {});
    const poolLimit = (await db.query('SHOW statement_timeout', [])).rows[0].statement_timeout;
    const lookup = () => own.get(userId, { state: 'all', streams: [[{ any: ['cq'] }]], clientData: cd('in', [keyOf(userId, 10), keyOf(userId, 20)]) }, { sortAscending: false, skip: 0, limit: 20 });
    assert.deepStrictEqual((await lookup()).map((e) => e.id), ['pgcq-20', 'pgcq-10']);
    const counted = sent.findIndex((sql) => COUNTED.test(sql));
    const sliced = sent.findIndex((sql) => sql.includes('AS sliced'));
    assert.ok(counted >= 0 && sliced > counted, 'the slice is measured after the cut count: ' + sent.join(' | '));
    assert.deepStrictEqual(limits, [poolLimit], 'the count\'s limit ends with the savepoint');
    const probes = sent.length;
    assert.deepStrictEqual((await lookup()).map((e) => e.id), ['pgcq-20', 'pgcq-10']);
    assert.strictEqual(sent.length, probes + 1, 'the decision was kept (the probe did not fail): the read alone');
  });
});
