/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { promisify } = require('node:util');
const cuid = require('cuid');
const storage = require('storage');
const { indexedUserId, unindexUserIds } = require('test-helpers/src/indexedUserIds.ts');

/**
 * One live webhook per (access, url): PostgreSQL has a unique index for it,
 * SQLite checks in code, in the same write transaction as the insert, or two
 * concurrent creates both pass the check. Against the engine the run selects.
 */
describe('[WHUQ] webhooks uniqueness under concurrent inserts', function () {
  this.timeout(30000);
  let webhooks, userId;
  const call = (obj, method, ...args) => promisify(obj[method].bind(obj))(...args);

  before(async () => {
    await storage.userLocalDirectory.init();
    webhooks = (await storage.getStorageLayer()).webhooks;
    userId = await indexedUserId();
  });
  after(async () => {
    await call(webhooks, 'removeAll', userId);
    unindexUserIds();
  });

  function insert (item) {
    return new Promise((resolve) => webhooks.insertOne(userId, item, (err, res) => resolve({ err, res })));
  }

  it('[WHUQ1] two concurrent inserts with the same access and url: one succeeds, the other is a url duplicate', async () => {
    const accessId = 'whuq-access-' + cuid();
    const url = 'https://receiver.example.com/' + cuid();
    const results = await Promise.all([
      insert({ id: cuid(), accessId, url, state: 'active', runCount: 0, failCount: 0 }),
      insert({ id: cuid(), accessId, url, state: 'active', runCount: 0, failCount: 0 })
    ]);
    const failed = results.filter((r) => r.err != null);
    assert.strictEqual(failed.length, 1, JSON.stringify(results.map((r) => r.err?.message ?? 'ok')));
    assert.strictEqual(failed[0].err.isDuplicateIndex('url'), true);
    const live = await call(webhooks, 'find', userId, { accessId, deleted: null }, null);
    assert.strictEqual(live.length, 1);
  });
});
