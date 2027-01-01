/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

// A lookup by key on a declared path (`storages.contentIndexes`) through an
// app access reading many streams, without a `streams` parameter: the server
// expands the access's streams, and the read returns the events of those
// streams only, whatever the engine. On PostgreSQL the events are found by the
// path's index and each one's streams are then checked one by one.
describe('[CQAS] events.get by key on a declared path through an app access reading many streams', function () {
  this.timeout(120_000);

  const isPG = process.env.STORAGE_ENGINE === 'postgresql';
  const DECLARATIONS = [{ field: 'clientData', path: 'sourceKey' }];
  const noopLogger = { debug () {}, info () {}, warn () {}, error () {} };
  const STREAMS = 240;
  const EVENTS = 300;
  const streamId = (k) => 'cqas-s' + k;
  // Event i is in stream i % STREAMS, odd ones also in (i * 7 + 3) % STREAMS;
  // the access reads every stream but the last ten.
  const READABLE = STREAMS - 10;
  const streamsOf = (i) => [...new Set([streamId(i % STREAMS), ...(i % 2 === 1 ? [streamId((i * 7 + 3) % STREAMS)] : [])])];
  const readable = (i) => streamsOf(i).some((s) => Number(s.slice(6)) < READABLE);
  const keyOf = (i) => 'cqas-key-' + String(i).padStart(4, '0');

  let fixtures, username, personalToken, appToken;
  const idOf = new Map();

  async function reconcile (declarations) {
    if (!isPG) return;
    const { reconcileContentIndexes } = require('storages/engines/postgresql/src/contentIndexReconciler.ts');
    await reconcileContentIndexes(require('storages').databasePG, declarations, noopLogger);
  }

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = 'cqas-' + cuid().slice(-8);
    personalToken = cuid();
    appToken = cuid();
    const user = await fixtures.user(username);
    await user.access({ token: personalToken, type: 'personal' });
    await user.session(personalToken);
    for (let k = 0; k < STREAMS; k++) await user.stream({ id: streamId(k), name: streamId(k) });
    await user.access({
      token: appToken,
      type: 'app',
      name: 'cqas-app',
      permissions: Array.from({ length: READABLE }, (_, k) => ({ streamId: streamId(k), level: 'read' }))
    });
    await reconcile(DECLARATIONS);
    const calls = Array.from({ length: EVENTS }, (_, k) => ({
      method: 'events.create',
      params: { streamIds: streamsOf(k + 1), type: 'note/txt', time: 1e9 + k + 1, content: 'e' + (k + 1), clientData: { sourceKey: keyOf(k + 1) } }
    }));
    const res = await coreRequest.post('/' + username).set('Authorization', personalToken).send(calls);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body).slice(0, 500));
    res.body.results.forEach((r, k) => {
      assert.ok(r.event != null, JSON.stringify(r));
      idOf.set(k + 1, r.event.id);
    });
  });

  after(async function () {
    await reconcile([]);
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  /** The statements of the reads made by `fn`, on PostgreSQL (none on SQLite). */
  async function readStatements (fn) {
    if (!isPG) { await fn(); return []; }
    const db = require('storages').databasePG;
    const sent = [];
    // Own properties over the prototype's methods, removed after: other suites
    // patch the prototype, which an own property left behind would shadow.
    const own = { query: Object.hasOwn(db, 'query'), queryIterable: Object.hasOwn(db, 'queryIterable') };
    const { query, queryIterable } = db;
    db.query = function (sql, params) { sent.push(sql); return query.call(this, sql, params); };
    db.queryIterable = function (sql, params, batch) { sent.push(sql); return queryIterable.call(this, sql, params, batch); };
    try {
      await fn();
    } finally {
      if (own.query) db.query = query; else delete db.query;
      if (own.queryIterable) db.queryIterable = queryIterable; else delete db.queryIterable;
    }
    return sent.filter((sql) => /^(DECLARE \S+ NO SCROLL CURSOR FOR )?SELECT e\.\* FROM events e/.test(sql));
  }

  async function ids (query) {
    const res = await coreRequest.get('/' + username + '/events').set('Authorization', appToken).query(query);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events.map((e) => e.id);
  }

  const newestFirst = (numbers) => numbers.filter(readable).sort((a, b) => b - a).map((i) => idOf.get(i));

  it('[CQAS1] 100 keys, state all, limit 1000, no streams: the events of the readable streams, found per event on PostgreSQL', async function () {
    const wanted = Array.from({ length: 100 }, (_, k) => 3 * k + 1);
    const query = { state: 'all', limit: 1000, clientData: JSON.stringify([{ path: 'sourceKey', in: wanted.map(keyOf) }]) };
    let got;
    const mains = await readStatements(async () => { got = await ids(query); });
    assert.deepStrictEqual(got, newestFirst(wanted));
    assert.ok(got.length < wanted.length, 'some keys are in streams the access cannot read');
    if (isPG) {
      assert.ok(mains.length > 0);
      for (const sql of mains) assert.match(sql, /EXISTS \(SELECT 1 FROM event_streams es WHERE .*?= ANY\(\$\d+::text\[\]\) OFFSET 0\)/, sql);
    }
    // With a types filter: the same events.
    assert.deepStrictEqual(await ids({ ...query, types: ['note/txt'] }), newestFirst(wanted));
  });

  it('[CQAS2] a prefix on the key, in a time window, with a limit: the events of the readable streams', async function () {
    // keys cqas-key-01xx: events 100 to 199, in the window 1e9 + 120 .. 1e9 + 180
    const query = { state: 'all', limit: 20, fromTime: 1e9 + 120, toTime: 1e9 + 180, clientData: JSON.stringify([{ path: 'sourceKey', prefix: 'cqas-key-01' }]) };
    const window = Array.from({ length: 61 }, (_, k) => 120 + k);
    assert.deepStrictEqual(await ids(query), newestFirst(window).slice(0, 20));
  });

  it('[CQAS3] two stream queries (OR-ed) with a key lookup: the events of either', async function () {
    const wanted = Array.from({ length: 60 }, (_, k) => 5 * k + 2);
    const streams = [{ any: [streamId(2), streamId(7)] }, { any: [streamId(12), streamId(17), streamId(22)] }];
    const inStreams = (i) => streamsOf(i).some((s) => [2, 7, 12, 17, 22].map(streamId).includes(s));
    const got = await ids({ state: 'all', limit: 1000, streams: JSON.stringify(streams), clientData: JSON.stringify([{ path: 'sourceKey', in: wanted.map(keyOf) }]) });
    assert.deepStrictEqual(got, newestFirst(wanted.filter(inStreams)));
    assert.ok(got.length > 0);
  });
});
