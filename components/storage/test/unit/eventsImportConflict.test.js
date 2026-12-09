/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The events import of a restore, against the engine the run selects
 * (STORAGE_ENGINE): a restore targets an empty account, so an event id
 * already stored (or repeated in the batch) refuses the whole import, nothing
 * of it written, on every engine.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { fromCallback } = require('utils');
const { indexedUserId, unindexUserIds } = require('test-helpers/src/indexedUserIds.ts');
const storage = require('storage');

describe('[EVIM] events importAll onto a conflicting id', function () {
  let events;
  let userId;

  const event = (id, description) => ({ id, streamIds: ['evim-s'], type: 'note/txt', content: description, time: 1, created: 1, createdBy: 't', modified: 1, modifiedBy: 't' });
  const ids = async () => (await fromCallback((cb) => events.exportAll(userId, cb))).map((e) => [e.id, e.content]).sort();

  before(async function () {
    await storage.userLocalDirectory.init();
    events = (await storage.getStorageLayer()).events;
  });

  beforeEach(async function () {
    userId = await indexedUserId();
  });

  afterEach(async function () {
    await fromCallback((cb) => events.clearAll(userId, cb));
  });

  after(() => unindexUserIds());

  it('[EVIM1] an id already stored: refused, the stored event kept, nothing of the batch written', async function () {
    await fromCallback((cb) => events.importAll(userId, [event('evim-stored', 'stored')], cb));
    await assert.rejects(fromCallback((cb) => events.importAll(userId, [event('evim-new', 'new'), event('evim-stored', 'restored')], cb)));
    assert.deepStrictEqual(await ids(), [['evim-stored', 'stored']]);
  });

  it('[EVIM2] an id repeated in the batch: refused, nothing written', async function () {
    await assert.rejects(fromCallback((cb) => events.importAll(userId, [event('evim-1', 'a'), event('evim-2', 'b'), event('evim-1', 'c')], cb)));
    assert.deepStrictEqual(await ids(), []);
  });
});
