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
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
const userLocalDirectory = require('../../../test/helpers').userLocalDirectory;
const { SqliteStorage: Storage } = require('storages/engines/sqlite/src/userSQLite/Storage.ts');

/**
 * [SQPS] One removal call of the SQLite audit engine is one synchronous
 * block of the event loop: it removes at most 500 records whatever the limit
 * asked (the caller calls again), and updates the access / action listing
 * for the records it removed only.
 */
describe('[SQPS] SQLite audit removal: one call is bounded', function () {
  this.timeout(30_000);
  let storage, userId, db;

  before(async () => {
    await userLocalDirectory.init();
    storage = new Storage(uniqueName('audit-test-', 19));
    await storage.init();
    userId = cuid();
    db = await storage.forUser(userId);
  });

  after(async () => {
    storage?.close();
    if (userId != null) await userLocalDirectory.deleteUserDirectory(userId);
  });

  it('[SQPS1] a call removes at most 500 records, whatever its limit; the next calls go on', async () => {
    for (let i = 0; i < 600; i++) {
      await db.createEvent({
        id: 'sqps-' + String(i).padStart(4, '0'),
        streamIds: ['access-sqps-' + (i % 7), 'action-events.get'],
        type: 'audit-log/pryv-api',
        time: 1765000000 + i,
        created: 1765000000 + i,
        createdBy: 'system',
        modified: 1765000000 + i,
        modifiedBy: 'system'
      });
    }
    const boundary = { time: 1765000600, id: '' };
    assert.deepStrictEqual(await db.pruneThrough(boundary, 1000), { removed: 500 });
    assert.deepStrictEqual((await db.getAllAccesses()).map((r) => r.term).sort(), [0, 1, 2, 3, 4, 5, 6].map((n) => 'access-sqps-' + n));
    assert.deepStrictEqual(await db.pruneThrough(boundary, 1000), { removed: 100 });
    assert.deepStrictEqual(await db.pruneThrough(boundary, 1000), { removed: 0 });
    assert.strictEqual(await db.countEvents(), 0);
    assert.deepStrictEqual([await db.getAllAccesses(), await db.getAllActions()], [[], []]);
  });
});
