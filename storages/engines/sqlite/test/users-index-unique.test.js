/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SQLite3 = require('better-sqlite3');

const helpers = require('../../../test/helpers');
const { _internals } = require('../src/_internals.ts');
const { DBIndex } = require('../src/usersLocalIndex.ts');

// The users index is 1:1 (a user id under one username), as on PostgreSQL. A
// file written before the unique index existed may break that: the start is
// refused with the rows to fix, nothing changed; a clean file gets the index.
describe('[SQUI] SQLite users index: one username per user id', function () {
  let dir, previousConfig;

  before(async function () {
    await helpers.dependencies.init();
    previousConfig = _internals.config;
  });

  beforeEach(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squi-'));
    _internals.set('config', Object.assign({}, previousConfig, { path: dir }));
  });

  afterEach(function () {
    _internals.set('config', previousConfig);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeLegacyFile (rows) {
    const db = new SQLite3(path.join(dir, 'user-index.db'));
    db.prepare('CREATE TABLE id4name (username TEXT PRIMARY KEY, userId TEXT NOT NULL)').run();
    db.prepare('CREATE INDEX id4name_id ON id4name(userId)').run();
    for (const [username, userId] of rows) db.prepare('INSERT INTO id4name (username, userId) VALUES (?, ?)').run(username, userId);
    db.close();
  }

  it('[SQUI1] a file listing a user id under two usernames refuses the start, naming them, and is left as it was', async function () {
    writeLegacyFile([['alice', 'id-a'], ['alice-old', 'id-a'], ['bob', 'id-b']]);
    const index = new DBIndex();
    await assert.rejects(index.init(), (err) => {
      assert.match(err.message, /user id "id-a" is listed under "alice", "alice-old"/);
      assert.doesNotMatch(err.message, /id-b/);
      assert.strictEqual(err.bootFatal, true, 'one clear line at start');
      return true;
    });
    index.db.close();
    const db = new SQLite3(path.join(dir, 'user-index.db'));
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM id4name').get().n, 3);
    assert.strictEqual(db.prepare('SELECT name FROM sqlite_master WHERE name = \'id4name_userId_unique\'').get(), undefined);
    db.close();
  });

  it('[SQUI3] the command the refusal gives fixes the file: the username kept, the other an alias of the account, the next start passes', async function () {
    writeLegacyFile([['alice', 'id-a'], ['alice-old', 'id-a'], ['bob', 'id-b']]);
    const refused = new DBIndex();
    let message;
    await assert.rejects(refused.init(), (err) => { message = err.message; return true; });
    refused.db.close();
    const line = message.split('\n').find((l) => l.includes('to keep "alice":'));
    const [, file, sql] = /sqlite3 -bail '([^']+)' "(.*)"$/.exec(line);
    assert.strictEqual(file, path.join(dir, 'user-index.db'));
    const db = new SQLite3(file);
    db.exec(sql);
    db.close();
    const index = new DBIndex();
    await index.init();
    try {
      assert.strictEqual(await index.getNameForId('id-a'), 'alice');
      assert.strictEqual(await index.getIdForName('alice-old'), undefined);
      assert.strictEqual(index.queryGetIdForAlias.get('alice-old')?.userId, 'id-a');
      assert.strictEqual(index.db.prepare('SELECT name FROM sqlite_master WHERE name = \'id4name_id\'').get(), undefined, 'the non-unique index is dropped');
    } finally {
      index.db.close();
    }
  });

  it('[SQUI2] a clean file gets the unique index: a second username for a user id is refused', async function () {
    writeLegacyFile([['alice', 'id-a']]);
    const index = new DBIndex();
    await index.init();
    try {
      await assert.rejects(index.addUser('alice-2', 'id-a'), /UNIQUE/);
      assert.strictEqual(await index.getNameForId('id-a'), 'alice');
    } finally {
      index.db.close();
    }
    const again = new DBIndex(); // a second start finds the index in place
    await again.init();
    again.db.close();
  });
});
