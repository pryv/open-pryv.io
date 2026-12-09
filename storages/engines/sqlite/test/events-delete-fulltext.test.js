/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
const userLocalDirectory = require('../../../test/helpers').userLocalDirectory;
const { SqliteStorage: Storage } = require('storages/engines/sqlite/src/userSQLite/Storage.ts');

/**
 * `deleteEvents` with a stream query (a condition read through the full-text
 * index) runs as one statement: all the matching rows go, or none.
 */
describe('[SQDF] userSQLite deleteEvents with a stream query', function () {
  let storage;
  let userDb;
  const userId = uniqueName('sqdf-', 13);
  const byStream = { query: [{ type: 'streamsQuery', content: [[{ any: ['sqdf-del'] }]] }] };

  before(async function () {
    await userLocalDirectory.init();
    storage = new Storage(uniqueName('audit-sqdf-', 19));
    await storage.init();
    userDb = await storage.forUser(userId);
    for (let i = 1; i <= 6; i++) {
      await userDb.createEvent({
        id: 'sqdf-' + i,
        streamIds: i <= 4 ? ['sqdf-del', 'sqdf-other'] : ['sqdf-other'],
        type: 'note/txt',
        time: 1000 + i,
        created: 1000 + i,
        createdBy: 'test',
        modified: 1000 + i,
        modifiedBy: 'test'
      });
    }
  });

  after(async function () {
    try { await userLocalDirectory.deleteUserDirectory(userId); } catch (_e) { /* best-effort */ }
  });

  const ids = () => userDb.db.prepare('SELECT eventid FROM events ORDER BY eventid').all().map((r) => r.eventid);

  it('[SQDF1] a row that cannot be deleted leaves every matching row in place', async function () {
    userDb.db.exec("CREATE TEMP TRIGGER sqdf_stop BEFORE DELETE ON main.events WHEN old.eventid = 'sqdf-3' BEGIN SELECT RAISE(ABORT, 'sqdf stop'); END");
    try {
      await assert.rejects(userDb.deleteEvents(byStream), /sqdf stop/);
    } finally {
      userDb.db.exec('DROP TRIGGER temp.sqdf_stop');
    }
    assert.deepStrictEqual(ids(), ['sqdf-1', 'sqdf-2', 'sqdf-3', 'sqdf-4', 'sqdf-5', 'sqdf-6']);
  });

  it('[SQDF2] deletes exactly the matching rows and keeps the full-text index consistent', async function () {
    assert.deepStrictEqual(await userDb.deleteEvents(byStream), { changes: 4 });
    assert.deepStrictEqual(ids(), ['sqdf-5', 'sqdf-6']);
    userDb.db.exec("INSERT INTO events_fts(events_fts) VALUES('integrity-check')");
    assert.strictEqual(userDb.db.prepare("SELECT count(*) AS n FROM events_fts WHERE streamIds MATCH '\"sqdf-del\"'").get().n, 0);
    assert.strictEqual(userDb.db.prepare("SELECT count(*) AS n FROM events_fts WHERE streamIds MATCH '\"sqdf-other\"'").get().n, 2);
  });
});
