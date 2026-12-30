/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [PGCE] Reads on a declared content path in a database whose encoding is
 * SQL_ASCII. There PostgreSQL stores the client's UTF-8 bytes as they come
 * and its `length` and `left` count bytes, so the index bounds hold fewer
 * characters of a non-ASCII value: every event is found all the same, and
 * the indexes still serve what they hold.
 */

import assert from 'node:assert';
import { createHash } from 'node:crypto';
import * as helpers from '../../../test/helpers/index.js';
import { DatabasePG } from '../src/DatabasePG.ts';
import { userEvents } from '../src/dataStore/localUserEventsPG.ts';
import { reconcileContentIndexes, buildIndexStatements } from '../src/contentIndexReconciler.ts';
import { setDeclaredPaths } from '../src/contentIndexShape.ts';

const FILES = { removeAllForUser: async () => {}, removeAllForEvent: async () => {}, getFileStorageInfos: async () => 0 };
const noopLogger = { debug () {}, info () {}, warn () {}, error () {} };
const SOURCE_KEY = { field: 'clientData', path: 'sourceKey' };
const md5 = (s) => createHash('md5').update(s).digest('hex');
const e = (n) => 'é'.repeat(n); // 2 bytes in UTF-8

describe('[PGCE] PostgreSQL reads by key on a declared path, SQL_ASCII database', function () {
  this.timeout(60000);
  let main, db, name, store, statements, base;
  const userId = 'pgce-user';

  // id, sourceKey: over the value bound in bytes (not in characters), at it,
  // and long non-ASCII prefixes; plus ASCII keys so that the planner reads
  // by index.
  const KEYS = [
    ['pgce-600b', e(300)],
    ['pgce-512b', e(256)],
    ['pgce-514b', e(257)],
    ['pgce-long', e(200) + 'tail'],
    ['pgce-mixed', 'a' + e(200)]
  ];

  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
    await helpers.dependencies.init();
    const settings = helpers.state.config;
    main = new DatabasePG(settings);
    await main.waitForConnection();
    name = settings.database + '-cq-ascii';
    await main.query(`DROP DATABASE IF EXISTS "${name}"`);
    await main.query(`CREATE DATABASE "${name}" ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);
    db = new DatabasePG({ ...settings, database: name, max: 4 });
    await db.waitForConnection();
    await db.initSchema();
    assert.strictEqual((await db.query('SHOW server_encoding')).rows[0].server_encoding, 'SQL_ASCII');

    await db.query('INSERT INTO users_index (username, user_id) VALUES ($1, $1)', [userId]);
    await db.query(
      'INSERT INTO events (user_id, id, stream_ids, time, end_time, type, client_data, trashed, created, created_by, modified, modified_by) ' +
      "SELECT $1, 'pgce-' || i, '[\"cq\"]'::jsonb, 1e9 + i, 1e9 + i, 'cq/heavy', jsonb_build_object('sourceKey', 'imp-' || md5(i::text)), " +
      "false, 1, 'a', 1, 'a' FROM generate_series(1, 3000) i", [userId]);
    for (const [i, [id, key]] of KEYS.entries()) {
      await db.query(
        'INSERT INTO events (user_id, id, stream_ids, time, end_time, type, client_data, trashed, created, created_by, modified, modified_by) ' +
        "VALUES ($1, $2, '[\"cq\"]'::jsonb, $3, $3, 'cq/heavy', jsonb_build_object('sourceKey', $4::text), false, 1, 'a', 1, 'a')",
        [userId, id, 2e9 + i, key]);
    }
    await db.query("INSERT INTO event_streams (user_id, event_id, stream_id) SELECT user_id, id, 'cq' FROM events WHERE user_id = $1", [userId]);
    await reconcileContentIndexes(db, [SOURCE_KEY], noopLogger);
    base = buildIndexStatements(SOURCE_KEY)[0].name.slice(0, -3);
    statements = [];
    store = Object.create(userEvents);
    store.init({
      query: (sql, params) => { statements.push({ sql, params }); return db.query(sql, params); },
      queryIterable: (sql, params, batch) => { statements.push({ sql, params }); return db.queryIterable(sql, params, batch); },
      withTransaction: (fn) => db.withTransaction(fn)
    }, FILES, {}, () => {}, {});
  });

  after(async function () {
    // The compile of this process goes back to an undeclared UTF8 database.
    setDeclaredPaths([]);
    if (db != null) await db.close();
    if (main != null) {
      await main.query(`DROP DATABASE IF EXISTS "${name}"`);
      await main.close();
    }
  });

  async function read (condition) {
    statements.length = 0;
    const ids = (await store.get(userId, { state: 'default', clientData: [{ field: 'clientData', path: ['sourceKey'], ...condition }] },
      { sortAscending: true, skip: 0, limit: 1000 })).map((ev) => ev.id);
    const { sql, params } = statements.filter((s) => s.sql.startsWith('SELECT e.* ')).pop();
    const plan = (await db.query('EXPLAIN (FORMAT JSON) ' + sql, params)).rows[0]['QUERY PLAN'][0].Plan;
    const used = [];
    (function walk (node) {
      if (node['Index Name'] != null) used.push(node['Index Name'] + (/#>|left\(/.test(node['Index Cond'] ?? '') ? ' searching' : ''));
      for (const child of node.Plans ?? []) walk(child);
    })(plan);
    return { ids, used };
  }

  it('[PGCE1] eq and in find a value over the bound in bytes, and search the value index for one at it', async () => {
    for (const [id, key] of KEYS) {
      assert.deepStrictEqual((await read({ op: 'eq', value: key })).ids, [id], id);
    }
    assert.deepStrictEqual((await read({ op: 'in', value: [e(300), 'imp-' + md5('7')] })).ids, ['pgce-7', 'pgce-600b']);
    assert.ok((await read({ op: 'eq', value: e(256) })).used.includes(base + '_ju searching'));
    assert.ok((await read({ op: 'eq', value: 'imp-' + md5('7') })).used.includes(base + '_ju searching'));
  });

  it('[PGCE2] prefix finds non-ASCII strings past the key in bytes, through the prefix index', async () => {
    for (const [prefix, expected] of [
      [e(128), ['pgce-600b', 'pgce-512b', 'pgce-514b', 'pgce-long']], // 256 bytes: the key itself
      [e(200), ['pgce-600b', 'pgce-512b', 'pgce-514b', 'pgce-long']], // 400 bytes
      [e(200) + 't', ['pgce-long']],
      ['a' + e(150), ['pgce-mixed']] // 301 bytes: the key start is cut between characters
    ]) {
      const { ids, used } = await read({ op: 'prefix', value: prefix });
      assert.deepStrictEqual(ids, expected, prefix);
      assert.ok(used.includes(base + '_tp searching'), `${prefix}: ${used}`);
    }
  });
});
