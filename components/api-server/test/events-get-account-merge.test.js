/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { getMall } = require('mall');

/**
 * [EGAM] events.get with a personal token reads the account events next to the
 * local ones. Without a limit (a time range), the local store is streamed with
 * the account events merged in, never read into memory whole.
 */
describe('[EGAM] events.get: account and local stores merged without a limit', function () {
  let fixtures, username, token, mall, localReads;
  const localIds = [];

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    const user = await fixtures.user(username);
    await user.stream({ id: 'egam-s', name: 'S' });
    const now = Date.now() / 1000;
    for (let i = 0; i < 4; i++) {
      const id = cuid();
      localIds.push(id);
      await user.event({ id, streamIds: ['egam-s'], type: 'note/txt', content: 'egam ' + i, time: now - 3600 * (i + 1) });
    }
    token = cuid();
    await user.access({ type: 'personal', token });
    await user.session(token);
    mall = await getMall();
    const original = mall.events.getWithParamsByStore;
    localReads = [];
    mall.events.getWithParamsByStore = function (userId, paramsByStore) {
      for (const [storeId, p] of Object.entries(paramsByStore)) localReads.push({ storeId, limit: p.limit });
      return original.apply(this, arguments);
    };
    mall.events._egamOriginal = original;
  });

  after(async function () {
    if (mall?.events?._egamOriginal != null) {
      mall.events.getWithParamsByStore = mall.events._egamOriginal;
      delete mall.events._egamOriginal;
    }
    await fixtures.clean();
  });

  function get (query) {
    return coreRequest.get(`/${username}/events`).set('Authorization', token).query(query);
  }

  function assertSorted (events, dir, label) {
    for (let i = 1; i < events.length; i++) {
      assert.ok(dir * (events[i].time - events[i - 1].time) >= 0, label + ': not sorted at ' + i + ': ' + JSON.stringify(events.map((e) => e.time)));
    }
  }

  it('[EGAM1] a time range without limit: the local store is not read into memory; account and local events come merged in order, skip applies to the whole', async function () {
    localReads.length = 0;
    const all = await get({ fromTime: 0 });
    assert.strictEqual(all.status, 200, JSON.stringify(all.body));
    assert.deepStrictEqual(localReads.filter((r) => r.storeId === 'local' && r.limit == null), [], 'the local store was read whole into memory: ' + JSON.stringify(localReads));
    const events = all.body.events;
    for (const id of localIds) assert.ok(events.some((e) => e.id === id), 'local event ' + id + ' returned');
    assert.ok(events.some((e) => (e.streamIds || []).some((s) => s.startsWith(':_system:'))), 'account events returned: ' + JSON.stringify(events.map((e) => e.streamIds)));
    assertSorted(events, -1, 'descending');

    const skipped = await get({ fromTime: 0, skip: 2 });
    assert.strictEqual(skipped.status, 200, JSON.stringify(skipped.body));
    assert.deepStrictEqual(skipped.body.events.map((e) => e.id), events.slice(2).map((e) => e.id));

    const asc = await get({ fromTime: 0, sortAscending: true });
    assert.strictEqual(asc.status, 200, JSON.stringify(asc.body));
    assertSorted(asc.body.events, 1, 'ascending');
    assert.deepStrictEqual(asc.body.events.map((e) => e.id).sort(), events.map((e) => e.id).sort(), 'the same events either way');
  });

  it('[EGAM2] with a limit, the merged answer keeps the limit and the order; the local store is streamed too', async function () {
    const all = (await get({ fromTime: 0 })).body.events;
    localReads.length = 0;
    for (const [skip, limit] of [[1, 3], [0, 2], [3, 50], [all.length - 1, 5]]) {
      const limited = await get({ fromTime: 0, limit, skip });
      assert.strictEqual(limited.status, 200, JSON.stringify(limited.body));
      assert.deepStrictEqual(limited.body.events.map((e) => e.id), all.slice(skip, skip + limit).map((e) => e.id), 'skip ' + skip + ', limit ' + limit);
    }
    const byDefault = await get({});
    assert.strictEqual(byDefault.status, 200, JSON.stringify(byDefault.body));
    assert.ok(byDefault.body.events.length > 0 && byDefault.body.events.length <= 20);
    assert.deepStrictEqual(localReads.filter((r) => r.storeId === 'local'), [], 'the local store is never read into memory: ' + JSON.stringify(localReads));
  });
});
