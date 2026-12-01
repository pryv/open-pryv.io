/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { checkedColumn, INVALID_COLUMN_NAME } = require('../src/columnNames.ts');

describe('[PGCG] column names built from item keys', function () {
  it('[PGCG1] passes every plain snake_case identifier through', function () {
    for (const col of ['id', 'user_id', 'stream_ids', 'client_data', '_private', 'created_by_serial', 'token_hash']) {
      assert.strictEqual(checkedColumn(col, col, 'test'), col);
    }
  });

  it('[PGCG2] refuses anything else, naming the key, with a stable code', function () {
    for (const bad of ['name) VALUES (1); --', 'Name', 'a b', '1abc', 'a.b', 'a"b', '', 'éa', 'a-b', 'a;b']) {
      assert.throws(() => checkedColumn(bad, bad, 'streams import'), (err) => {
        assert.strictEqual(err.code, INVALID_COLUMN_NAME);
        assert.ok(err.message.startsWith('streams import: refused field ' + JSON.stringify(bad)), err.message);
        return true;
      }, `"${bad}" must be refused`);
    }
  });

  it('[PGCG3] truncates a long key in the error', function () {
    const key = 'k'.repeat(39) + ';' + 'z'.repeat(500);
    assert.throws(() => checkedColumn(key, key, 'test'), (err) => {
      assert.strictEqual(err.key, key.slice(0, 40) + '...');
      assert.ok(!err.message.includes('z'), 'the tail of the key must not be echoed');
      return true;
    });
  });
});
