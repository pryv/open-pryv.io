/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');

/**
 * [IFRK] the copy of a rename's target the InfluxDB engine saves aside
 * (`<target>.rename-keep.<ms>`) never outlives the rename unnoticed: a copy
 * left by an interrupted rename is dropped by the next rename into that
 * target and by the drop of that target (an erasure), and a failed drop of
 * the copy is logged without replacing the copy's own error. Runs on a fake
 * driver: no influxd needed.
 */
describe('[IFRK] InfluxDB rename leftovers', function () {
  const { InfluxConnection } = require('../engines/influxdb/src/influx_connection.ts');

  function fakeConnection (databases, { failDropOf = null, failQuery = null } = {}) {
    const dbs = new Set(databases);
    const calls = [];
    const errors = [];
    const c = new InfluxConnection({ host: '127.0.0.1', port: 1 });
    c.logger = { debug () {}, info () {}, warn () {}, error (msg) { errors.push(msg); } };
    c.conn = {
      async getDatabaseNames () { return [...dbs]; },
      async createDatabase (name) { calls.push('create ' + name); dbs.add(name); },
      async dropDatabase (name) {
        calls.push('drop ' + name);
        if (failDropOf != null && name.startsWith(failDropOf)) throw new Error('drop refused');
        dbs.delete(name);
      },
      async query (q, opts) {
        if (/^SHOW MEASUREMENTS/.test(q)) return [{ name: 'm' }];
        if (failQuery != null && failQuery.test(q)) throw new Error('copy failed');
        calls.push('query ' + opts.database);
        return [];
      }
    };
    return { c, dbs, calls, errors };
  }

  it('[IFRK1] dropping a namespace drops the copies an interrupted rename into it left, nothing else', async function () {
    const { c, dbs } = fakeConnection(['user.alice', 'user.alice.rename-keep.1700000000000', 'user.alice.rename-keep.x', 'user.alicex.rename-keep.1', 'user.bob']);
    await c.dropDatabase('user.alice');
    assert.deepStrictEqual([...dbs].sort(), ['user.alice.rename-keep.x', 'user.alicex.rename-keep.1', 'user.bob']);
  });

  it('[IFRK2] a rename into a target drops a copy an earlier interrupted rename into it left', async function () {
    const { c, dbs } = fakeConnection(['user.old', 'user.new', 'user.new.rename-keep.1700000000000']);
    await c.renameDatabase('user.old', 'user.new');
    assert.deepStrictEqual([...dbs].sort(), ['user.new']);
  });

  it('[IFRK3] a copy that cannot be dropped is logged, and the copy error is the one thrown', async function () {
    const { c, errors } = fakeConnection(['user.old', 'user.new'], { failDropOf: 'user.new.rename-keep.', failQuery: /FROM "user\.old"/ });
    await assert.rejects(c.renameDatabase('user.old', 'user.new'), /copy failed/);
    assert.ok(errors.some((e) => /Could not drop user\.new\.rename-keep\.[0-9]+/.test(e)), JSON.stringify(errors));
  });
});
