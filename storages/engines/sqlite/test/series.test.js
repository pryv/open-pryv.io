/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert');
const cuid = require('cuid');

const helpers = require('../../../test/helpers');
const { SeriesConnectionSQLite } = require('../src/seriesStorage/SeriesConnectionSQLite.ts');
const { validateSeriesConnection } = require('storages/interfaces/seriesStorage/SeriesConnection.ts');
const seriesConformanceTests = require('storages/interfaces/seriesStorage/conformance/SeriesConnection.test.js').default;

describe('[SQSC] SeriesConnection conformance (SQLite)', function () {
  let conn;
  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'sqlite') return this.skip();
    await helpers.dependencies.init();
    conn = new SeriesConnectionSQLite();
  });
  seriesConformanceTests(() => conn, (prefix) => prefix + cuid.slug());
});

describe('[SQSR] SQLite series', function () {
  let conn;
  let userId;
  const eventId = 'series-evt-' + Date.now();

  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'sqlite') return this.skip();
    await helpers.dependencies.init();
    conn = new SeriesConnectionSQLite();
    validateSeriesConnection(conn);
    // Use a fresh cuid as the userId so each run gets its own file (and so
    // we can dropDatabase at teardown to clean up).
    userId = 'sqsrtest-' + cuid.slug();
  });

  after(async function () {
    if (conn) {
      await conn.dropDatabase(userId);
    }
  });

  it('[SLS01] should write a small batch of points', async function () {
    const points = [];
    for (let i = 0; i < 10; i++) {
      points.push({ fields: { value: i * 1.5 }, timestamp: 1000000 + i });
    }
    await conn.writeMeasurement(eventId, points, { database: userId });

    const rows = await conn.query(`SELECT * FROM "${eventId}"`, { database: userId });
    assert.strictEqual(rows.length, 10);
  });

  it('[SLS02] should write a large batch (1200 points) in one call', async function () {
    const eventId2 = 'series-evt-large-' + Date.now();
    const points = [];
    for (let i = 0; i < 1200; i++) {
      points.push({ fields: { value: i }, timestamp: 2000000 + i });
    }
    await conn.writeMeasurement(eventId2, points, { database: userId });

    const rows = await conn.query(`SELECT * FROM "${eventId2}"`, { database: userId });
    assert.strictEqual(rows.length, 1200);
  });

  it('[SLS03] should filter via WHERE time >= / <', async function () {
    const eventId3 = 'series-evt-filter-' + Date.now();
    const points = [];
    for (let i = 0; i < 20; i++) {
      // timestamp in nanoseconds; mimics InfluxDB convention
      points.push({ fields: { value: i }, timestamp: i * 1e9 });
    }
    await conn.writeMeasurement(eventId3, points, { database: userId });

    // SELECT with WHERE time clause — uses InfluxQL-style literal
    // 'YYYY-MM-DD HH:mm:ss.sss' that parseInfluxSelect parses to nanos.
    const rows = await conn.query(
      `SELECT * FROM "${eventId3}" WHERE time >= '1970-01-01 00:00:05.000' AND time < '1970-01-01 00:00:10.000'`,
      { database: userId }
    );
    assert.strictEqual(rows.length, 5); // i=5..9
  });

  it('[SLS04] SHOW MEASUREMENTS lists all event_ids', async function () {
    const measurements = await conn.query('SHOW MEASUREMENTS', { database: userId });
    const names = measurements.map((m) => m.name).sort();
    assert.ok(names.includes(eventId), 'event_id from SLS01 should be present');
    assert.ok(names.length >= 1);
  });

  it('[SLS05] dropMeasurement removes only the named event', async function () {
    const before = await conn.query('SHOW MEASUREMENTS', { database: userId });
    const eventToDrop = before[0]?.name;
    if (!eventToDrop) return; // nothing to drop

    await conn.dropMeasurement(eventToDrop, userId);

    const after = await conn.query('SHOW MEASUREMENTS', { database: userId });
    const afterNames = after.map((m) => m.name);
    assert.ok(!afterNames.includes(eventToDrop), 'dropped event should be gone');
  });

  it('[SLS06] exportDatabase + importDatabase round-trip', async function () {
    const eventId4 = 'series-evt-export-' + Date.now();
    const points = [];
    for (let i = 0; i < 5; i++) {
      points.push({ fields: { value: i, label: 'v' + i }, timestamp: 3000000 + i });
    }
    await conn.writeMeasurement(eventId4, points, { database: userId });

    const exported = await conn.exportDatabase(userId);
    assert.ok(exported.measurements.length >= 1);

    const targetUser = 'sqsrimport-' + cuid.slug();
    await conn.importDatabase(targetUser, exported);

    const importedRows = await conn.query(`SELECT * FROM "${eventId4}"`, { database: targetUser });
    assert.strictEqual(importedRows.length, 5);

    await conn.dropDatabase(targetUser);
  });

  // The series directory is named after the namespace (`user.<username>`): an
  // account deletion that left it behind would keep a trace of the username.
  it('[SLS07] dropDatabase leaves nothing behind, and creates nothing for an unknown namespace', async function () {
    const fs = require('node:fs');
    const path = require('node:path');
    const ns = 'user.sqsrdrop' + cuid.slug();
    await conn.writeMeasurement('event.drop', [{ fields: { value: 1 }, timestamp: 1e9 }], { database: ns });
    const dbPath = await conn.pathForUser(ns);
    const dir = path.dirname(dbPath);
    assert.ok(fs.existsSync(dbPath), 'the series file must exist before the drop');

    await conn.dropDatabase(ns);
    assert.ok(!fs.existsSync(dbPath), 'the series file must be gone');
    assert.ok(!fs.existsSync(dir), 'the namespace directory must be gone');

    const never = 'user.sqsrnever' + cuid.slug();
    await conn.dropDatabase(never);
    const neverDir = require('storage/src/userLocalDirectory.ts').getPathForUser(never);
    assert.ok(!fs.existsSync(neverDir), 'dropping a namespace that never had series must not create its directory');
  });

  it('[SLMV1] renameDatabase moves every point to the target, keeping the target\'s on a clash, and leaves no file behind', async function () {
    const fs = require('node:fs');
    const path = require('node:path');
    const from = 'user.slmvfrom' + cuid.slug();
    const to = 'user.slmvto' + cuid.slug();
    const point = (value, timestamp) => ({ fields: { value }, timestamp });
    await conn.writeMeasurement('event.a', [point(1, 1000), point(2, 2000)], { database: from });
    await conn.writeMeasurement('event.b', [point(3, 1000)], { database: from });
    await conn.writeMeasurement('event.a', [point(20, 2000), point(30, 3000)], { database: to });
    const fromPath = conn.existingPathForUser(from);
    await conn.renameDatabase(from, to);
    assert.ok(!fs.existsSync(fromPath), 'the former series file is gone');
    assert.ok(!fs.existsSync(path.dirname(fromPath)), 'the former namespace directory is gone');
    const target = await conn.forUser(to);
    const rows = target.selectRows('SELECT event_id, point_time, fields FROM series_data ORDER BY event_id, point_time', []);
    assert.deepStrictEqual(rows.map((r) => [r.event_id, r.point_time, JSON.parse(r.fields).value]),
      [['event.a', 1000, 1], ['event.a', 2000, 20], ['event.a', 3000, 30], ['event.b', 1000, 3]]);

    const never = 'user.slmvnever' + cuid.slug();
    await conn.renameDatabase(never, to);
    const neverDir = require('storage/src/userLocalDirectory.ts').getPathForUser(never);
    assert.ok(!fs.existsSync(neverDir), 'moving a namespace that never had series creates nothing');
    await conn.dropDatabase(to);
  });

  // A backup exports every namespace an account holds, most of which never
  // had series: that must neither fail nor create a namespace directory.
  it('[SLEX1] exportDatabase of a namespace that never had series is empty and creates nothing', async function () {
    const fs = require('node:fs');
    const never = 'user.slexnever' + cuid.slug();
    assert.deepStrictEqual(await conn.exportDatabase(never), { measurements: [] });
    const neverDir = require('storage/src/userLocalDirectory.ts').getPathForUser(never);
    assert.ok(!fs.existsSync(neverDir), 'exporting a namespace that never had series must not create its directory');
  });

  // A measurement is dropped under every name an account holds, most of which
  // never had series: that must not create a namespace directory for them.
  it('[SQDM] dropMeasurement creates nothing for an unknown namespace', async function () {
    const fs = require('node:fs');
    const never = 'user.sqsrnodrop' + cuid.slug();
    await conn.dropMeasurement('event.none', never);
    const neverDir = require('storage/src/userLocalDirectory.ts').getPathForUser(never);
    assert.ok(!fs.existsSync(neverDir), 'dropping a measurement in a namespace that never had series must not create its directory');
  });

  // API and HFS workers are separate processes, each with its own handle
  // cache: a drop in one (account deletion, restore) must not leave the
  // others reading the erased file or writing into it. Two connections stand
  // in for two processes.
  it('[SQXP] a drop by another process is seen by a connection holding the file open', async function () {
    const other = new SeriesConnectionSQLite();
    const ns = 'user.sqsrxproc' + cuid.slug();
    try {
      await other.writeMeasurement('event.before', [{ fields: { value: 1 }, timestamp: 1e9 }], { database: ns });

      await conn.dropDatabase(ns);
      await other.writeMeasurement('event.after', [{ fields: { value: 2 }, timestamp: 2e9 }], { database: ns });

      const seenByOther = (await other.query('SHOW MEASUREMENTS', { database: ns })).map((m) => m.name);
      assert.deepStrictEqual(seenByOther, ['event.after'], 'the erased points must not be readable');
      const rows = await conn.query('SELECT * FROM "event.after"', { database: ns });
      assert.deepStrictEqual(rows, [{ time: 2000, value: 2 }], 'the point written after the drop must be in the file on disk');
    } finally {
      await other.dropDatabase(ns);
      await conn.dropDatabase(ns);
    }
  });

  // Another process dropping a namespace (the cleanup after a username change)
  // removes its directory while it is still empty, which can fall between the
  // directory's creation and the opening of the file.
  it('[SQOR] opening survives the namespace directory removed between its creation and the open', async function () {
    const fs = require('node:fs');
    const path = require('node:path');
    const racing = new SeriesConnectionSQLite();
    const ns = 'user.sqsropen' + cuid.slug();
    const realPathForUser = racing.pathForUser.bind(racing);
    let calls = 0;
    racing.pathForUser = async (name) => {
      const dbPath = await realPathForUser(name);
      if (calls++ === 0) fs.rmdirSync(path.dirname(dbPath)); // the other process's drop
      return dbPath;
    };
    try {
      await racing.writeMeasurement('event.a', [{ fields: { value: 1 }, timestamp: 1e9 }], { database: ns });
      assert.strictEqual(calls, 2, 'the directory is created again once');
      const rows = await conn.query('SELECT * FROM "event.a"', { database: ns });
      assert.deepStrictEqual(rows, [{ time: 1000, value: 1 }], 'the point is in the file on disk');
    } finally {
      await racing.dropDatabase(ns);
      await conn.dropDatabase(ns);
    }
  });
});
