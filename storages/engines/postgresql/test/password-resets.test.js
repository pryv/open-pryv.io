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
const helpers = require('../../../test/helpers');
const { DatabasePG } = require('../src/DatabasePG.ts');
const { PasswordResetRequestsPG } = require('../src/PasswordResetRequestsPG.ts');

/**
 * [PGPR] password reset generation on PostgreSQL: concurrent generations for
 * different usernames never wait on each other's rows (a wait on rows taken
 * in opposite orders is a deadlock), and leave one live request each.
 */
describe('[PGPR] PostgreSQL password reset generation', function () {
  this.timeout(30000);
  let db, requests;
  const prefix = 'pgpr-' + cuid().slice(-8) + '-';

  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
    await helpers.dependencies.init();
    db = new DatabasePG(helpers.state.config);
    await db.waitForConnection();
    await db.initSchema();
    requests = new PasswordResetRequestsPG(db);
  });

  after(async function () {
    if (db != null) await db.query('DELETE FROM password_resets WHERE username LIKE $1', [prefix + '%']);
  });

  function generate (username) {
    return new Promise((resolve, reject) => requests.generate(username, (err, token) => err ? reject(err) : resolve(token)));
  }

  it('[PGPR1] a generation never waits on an expired request of another account that another transaction holds', async function () {
    const heldId = prefix + 'held-' + cuid();
    await db.query('INSERT INTO password_resets (id, username, expires) VALUES ($1, $2, $3)', [heldId, prefix + 'other', new Date(Date.now() - 60000)]);
    let release, locked;
    const gate = new Promise((resolve) => { release = resolve; });
    const isLocked = new Promise((resolve) => { locked = resolve; });
    const holder = db.withTransaction(async (client) => {
      await client.query('SELECT 1 FROM password_resets WHERE id = $1 FOR UPDATE', [heldId]);
      locked();
      await gate;
    });
    await isLocked;
    try {
      let timer;
      const waited = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('the generation waited on a row another transaction holds')), 5000); });
      const token = await Promise.race([generate(prefix + 'user'), waited]);
      clearTimeout(timer);
      assert.ok(typeof token === 'string' && token.length > 0);
    } finally {
      release();
      await holder;
    }
    // The held row was skipped, not lost: the next generation removes it.
    await generate(prefix + 'user');
    const left = await db.query('SELECT 1 FROM password_resets WHERE id = $1', [heldId]);
    assert.strictEqual(left.rows.length, 0, 'removed once no longer held');
  });

  it('[PGPR2] concurrent generations for different usernames, expired requests around: no error, one live request each', async function () {
    const names = Array.from({ length: 8 }, (_, i) => prefix + 'many-' + i);
    for (let round = 0; round < 5; round++) {
      for (const name of names) {
        await db.query('INSERT INTO password_resets (id, username, expires) VALUES ($1, $2, $3)', [prefix + cuid(), name, new Date(Date.now() - 60000)]);
      }
      await Promise.all(names.flatMap((name) => [generate(name), generate(name)]));
    }
    const live = await db.query('SELECT username, COUNT(*) AS n FROM password_resets WHERE username LIKE $1 AND expires > now() GROUP BY username', [prefix + 'many-%']);
    assert.deepStrictEqual(live.rows.map((r) => [r.username, Number(r.n)]).sort(), names.map((n) => [n, 1]).sort());
  });
});
