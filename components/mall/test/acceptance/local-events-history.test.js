/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global assert, initTests, initCore, getNewFixture, charlatan, cuid */

require('test-helpers/src/api-server-tests-config.ts');
const { getMall } = require('mall');

/**
 * [LEVH] The local events store, on the engine under test: the history
 * versions its updates write (history kept).
 */
describe('[LEVH] local events store: history of updates', function () {
  let mall, store, fixtures, userId, streamId, keepHistoryBefore;

  before(async function () {
    await initTests();
    await initCore();
    mall = await getMall();
    store = mall.events.eventsStores.get('local');
    fixtures = getNewFixture();
    const user = await fixtures.user(charlatan.Lorem.characters(7), {});
    userId = user.attrs.id;
    streamId = cuid();
    await user.stream({ id: streamId, name: 'history' });
  });

  after(async function () {
    await fixtures.clean();
  });

  beforeEach(function () {
    keepHistoryBefore = store.keepHistory;
    store.keepHistory = true;
  });

  afterEach(function () {
    store.keepHistory = keepHistoryBefore;
  });

  it('[LEVH1] an update of an event that is gone answers no update and writes no version', async function () {
    const id = cuid();
    const res = await store.update(userId, { id, type: 'note/txt', streamIds: [streamId], time: 1, content: 'x' }, null);
    assert.ok(!res, 'no update');
    assert.deepStrictEqual(await store.getHistory(userId, id), []);
  });
});
