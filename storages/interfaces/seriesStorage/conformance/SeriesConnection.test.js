/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * SeriesConnection conformance cases shared by every series engine. Each
 * engine's test runs them with its own connection.
 *
 * Points are written with nanosecond timestamps and read back through
 * `exportDatabase`, whose `time` is in milliseconds on every engine.
 *
 * @param {Function} getConnection - function returning an initialized series connection
 * @param {Function} newNamespace - function(prefix) returning a namespace name unused so far
 */
export default function conformanceTests (getConnection, newNamespace) {
  const assert = require('node:assert');

  describe('SeriesConnection conformance', () => {
    let conn;
    const point = (value, seconds) => ({ fields: { value }, timestamp: seconds * 1e9 });
    const content = async (ns) => {
      const { measurements } = await conn.exportDatabase(ns);
      const rows = [];
      for (const { measurement, points } of measurements) {
        for (const p of points) rows.push([measurement, Number(p.time), p.value]);
      }
      return rows.sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] < b[0] ? -1 : 1));
    };

    before(() => {
      conn = getConnection();
    });

    it('[SCRN1] renameDatabase moves every point, keeps the target\'s point on a clash, and removes the source', async () => {
      const from = newNamespace('user.scrnfrom');
      const to = newNamespace('user.scrnto');
      try {
        await conn.createDatabase(from);
        await conn.writeMeasurement('event.a', [point(1, 1), point(2, 2)], { database: from });
        await conn.writeMeasurement('event.b', [point(3, 1)], { database: from });
        await conn.createDatabase(to);
        await conn.writeMeasurement('event.a', [point(20, 2), point(30, 3)], { database: to });
        await conn.renameDatabase(from, to);
        assert.deepStrictEqual(await content(to),
          [['event.a', 1000, 1], ['event.a', 2000, 20], ['event.a', 3000, 30], ['event.b', 1000, 3]]);
        assert.deepStrictEqual(await content(from), []);
        assert.ok(!(await conn.getDatabases()).includes(from), 'the source is removed');
      } finally {
        await conn.dropDatabase(from);
        await conn.dropDatabase(to);
      }
    });

    it('[SCRN2] renameDatabase into a namespace that holds nothing moves every point', async () => {
      const from = newNamespace('user.scrnfrom');
      const to = newNamespace('user.scrnto');
      try {
        await conn.createDatabase(from);
        await conn.writeMeasurement('event.a', [point(1, 1)], { database: from });
        await conn.renameDatabase(from, to);
        assert.deepStrictEqual(await content(to), [['event.a', 1000, 1]]);
        assert.ok(!(await conn.getDatabases()).includes(from), 'the source is removed');
      } finally {
        await conn.dropDatabase(from);
        await conn.dropDatabase(to);
      }
    });

    it('[SCRN3] renameDatabase from an absent or empty namespace creates nothing', async () => {
      const never = newNamespace('user.scrnnever');
      const empty = newNamespace('user.scrnempty');
      const to = newNamespace('user.scrnto');
      try {
        await conn.renameDatabase(never, to);
        await conn.createDatabase(empty);
        await conn.renameDatabase(empty, to);
        const dbs = await conn.getDatabases();
        assert.ok(!dbs.includes(to), 'no target is created');
        assert.ok(!dbs.includes(never), 'no source is created');
        assert.deepStrictEqual(await content(to), []);
      } finally {
        await conn.dropDatabase(empty);
        await conn.dropDatabase(to);
      }
    });
  });
}
