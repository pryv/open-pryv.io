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
const migration = require('../migrations/20261209_120000_drop_stream_paths.js');

/**
 * [PGSP] the stream path columns are gone: a database created by an earlier
 * release (the columns and their indexes there, rows holding paths) loses
 * them through the migration, its rows kept; a fresh database never has them.
 */
describe('[PGSP] stream path columns dropped', function () {
  this.timeout(30000);
  let db;

  before(async function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
    await helpers.dependencies.init();
    db = new DatabasePG(helpers.state.config);
    await db.waitForConnection();
    await db.initSchema();
  });

  async function columns (table) {
    const res = await db.query('SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1', [table]);
    return res.rows.map((r) => r.column_name);
  }

  async function indexes (table) {
    const res = await db.query('SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1', [table]);
    return res.rows.map((r) => r.indexname);
  }

  it('[PGSP1] the schema of this release has no stream path column nor index', async function () {
    assert.ok(!(await columns('streams')).includes('path'));
    assert.ok(!(await columns('event_streams')).includes('stream_path'));
    assert.ok(!(await indexes('streams')).includes('idx_stream_path'));
    assert.ok(!(await indexes('event_streams')).includes('idx_es_path'));
  });

  it('[PGSP2] the migration drops the columns and indexes of an earlier release\'s database, its rows kept', async function () {
    const userId = 'pgsp-' + cuid();
    // An earlier release's tables: the columns, their indexes, rows holding paths.
    await db.query('ALTER TABLE streams ADD COLUMN IF NOT EXISTS path TEXT');
    await db.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_stream_path ON streams(user_id, path)');
    await db.query('ALTER TABLE event_streams ADD COLUMN IF NOT EXISTS stream_path TEXT');
    await db.query('CREATE INDEX IF NOT EXISTS idx_es_path ON event_streams(user_id, stream_path text_pattern_ops)');
    await db.query('INSERT INTO users_index (username, user_id) VALUES ($1, $1)', [userId]);
    try {
      await db.query('INSERT INTO streams (user_id, id, name, path) VALUES ($1, $2, $3, $4)', [userId, 'pgsp-s', 'PGSP', 'pgsp-s/']);
      await db.query('INSERT INTO events (user_id, id, stream_ids, type) VALUES ($1, $2, $3, $4)', [userId, 'pgsp-e', '["pgsp-s"]', 'note/txt']);
      await db.query('INSERT INTO event_streams (user_id, event_id, stream_id, stream_path) VALUES ($1, $2, $3, $4)', [userId, 'pgsp-e', 'pgsp-s', 'pgsp-s/']);

      await migration.up({ db });
      await migration.up({ db }); // idempotent

      assert.ok(!(await columns('streams')).includes('path'));
      assert.ok(!(await columns('event_streams')).includes('stream_path'));
      assert.ok(!(await indexes('streams')).includes('idx_stream_path'));
      assert.ok(!(await indexes('event_streams')).includes('idx_es_path'));
      const streams = await db.query('SELECT id, name FROM streams WHERE user_id = $1', [userId]);
      assert.deepStrictEqual(streams.rows, [{ id: 'pgsp-s', name: 'PGSP' }]);
      const links = await db.query('SELECT event_id, stream_id FROM event_streams WHERE user_id = $1', [userId]);
      assert.deepStrictEqual(links.rows, [{ event_id: 'pgsp-e', stream_id: 'pgsp-s' }]);
    } finally {
      await db.query('DELETE FROM event_streams WHERE user_id = $1', [userId]);
      await db.query('DELETE FROM events WHERE user_id = $1', [userId]);
      await db.query('DELETE FROM streams WHERE user_id = $1', [userId]);
      await db.query('DELETE FROM users_index WHERE user_id = $1', [userId]);
    }
  });
});
