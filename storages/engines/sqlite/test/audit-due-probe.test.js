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
const path = require('node:path');
const cuid = require('cuid');
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
const userLocalDirectory = require('../../../test/helpers').userLocalDirectory;
const { SqliteStorage: Storage, _setProbeOwnerUidTestOnly } = require('storages/engines/sqlite/src/userSQLite/Storage.ts');

/**
 * [SQDP] The walk of `auditTrailsDueBefore` over the SQLite audit files:
 * a file whose owner is not this process's OS user is never opened (a
 * read-only open of a WAL file leaves `-wal` and `-shm` files owned by the
 * opener next to it), and is returned apart.
 */
describe('[SQDP] SQLite audit files: the due-trail walk opens no file of another owner', function () {
  this.timeout(30_000);
  let storage, userId, dir, file;

  before(async () => {
    await userLocalDirectory.init();
    storage = new Storage(uniqueName('audit-test-', 19));
    await storage.init();
    userId = cuid();
    await (await storage.forUser(userId)).createEvent({
      id: 'sqdp-1', streamIds: ['access-sqdp', 'action-events.get'], type: 'audit-log/pryv-api', time: 100, created: 100, createdBy: 'system', modified: 100, modifiedBy: 'system'
    });
    // The last handle closed: the WAL is checkpointed, `-wal` and `-shm` removed.
    storage.closeUser(userId);
    file = storage.existingPathForUser(userId);
    dir = path.dirname(file);
  });

  after(async () => {
    _setProbeOwnerUidTestOnly(null);
    storage?.close();
    if (userId != null) await userLocalDirectory.deleteUserDirectory(userId);
  });

  it('[SQDP1] a file of another owner is returned in `notOpened` with its uid, not in `due`, and no file appears next to it', async () => {
    const listed = () => fs.readdirSync(dir).filter((f) => f.startsWith(path.basename(file))).sort();
    const beforeWalk = listed();
    assert.deepStrictEqual(beforeWalk, [path.basename(file)], 'only the database file before the walk');
    const owner = fs.statSync(file).uid;
    _setProbeOwnerUidTestOnly(owner + 1);
    const page = await storage.auditTrailsDueBefore(200, null, 1_000_000);
    _setProbeOwnerUidTestOnly(null);
    assert.ok(!page.due.includes(userId), 'not listed as due');
    assert.deepStrictEqual(page.notOpened.filter((n) => n.userId === userId), [{ userId, uid: owner }]);
    assert.deepStrictEqual(listed(), beforeWalk, 'no -wal nor -shm file created');
    // Its own owner's walk opens it.
    assert.ok((await storage.auditTrailsDueBefore(200, null, 1_000_000)).due.includes(userId));
  });

  it('[SQDP2] a file that cannot be examined (a directory in its place) is returned in `failed` and the walk goes on; an absent file is in no list', async () => {
    const broken = cuid();
    try {
      await (await storage.forUser(broken)).createEvent({
        id: 'sqdp-2', streamIds: ['access-sqdp', 'action-events.get'], type: 'audit-log/pryv-api', time: 100, created: 100, createdBy: 'system', modified: 100, modifiedBy: 'system'
      });
      storage.closeUser(broken);
      const brokenFile = storage.existingPathForUser(broken);
      for (const f of [brokenFile, brokenFile + '-wal', brokenFile + '-shm']) fs.rmSync(f, { force: true });
      fs.mkdirSync(brokenFile);
      let page = await storage.auditTrailsDueBefore(200, null, 1_000_000);
      assert.deepStrictEqual(page.failed.filter((id) => id === broken), [broken]);
      assert.ok(!page.due.includes(broken) && !page.notOpened.some((n) => n.userId === broken));
      assert.ok(page.due.includes(userId), 'the walk went on');
      fs.rmdirSync(brokenFile);
      page = await storage.auditTrailsDueBefore(200, null, 1_000_000);
      assert.ok(!page.failed.includes(broken) && !page.due.includes(broken) && !page.notOpened.some((n) => n.userId === broken), 'absent: no trail here');
      assert.ok(page.due.includes(userId));
    } finally {
      await userLocalDirectory.deleteUserDirectory(broken);
    }
  });
});
