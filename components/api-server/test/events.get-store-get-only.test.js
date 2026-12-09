/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const ds = require('@pryv/datastore');
const { getMall } = require('mall');

/**
 * [GSFE] events.get over the local store and a custom data store that
 * implements `get` only (no `getStreamed`), whose events come back in no
 * particular order: the core streams them sorted by time, so the two stores
 * merge into one list sorted by time, skip and limit applied to that list.
 */
describe('[GSFE] events.get with a custom store implementing only `get`', function () {
  this.timeout(30000);
  const STORE_STREAM = ':dummy:mariana';
  let fixtures, username, token, localStreamId, storeEvents, ownMethods;
  const now = Math.floor(Date.now() / 1000);
  // Times of the local events and of the store's events, interleaved, one tie (now - 300).
  const LOCAL_TIMES = [now - 500, now - 300, now - 100];
  const STORE_TIMES = [now - 600, now - 400, now - 300, now - 200, now - 50];
  const storeCalls = [];

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = 'gsfe-' + cuid().slice(-8);
    localStreamId = 'gsfe-' + cuid();
    token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    await user.stream({ id: localStreamId, name: 'gsfe' });
    for (const time of LOCAL_TIMES) {
      const res = await coreRequest.post(`/${username}/events`).set('Authorization', token)
        .send({ streamIds: [localStreamId], type: 'note/txt', content: 'local ' + time, time });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }

    // The test store's events object: `getStreamed` removed (the SDK default is
    // left), `get` replaced by one honouring sort, skip and limit, then giving
    // the selected events back scrambled.
    const mall = await getMall();
    storeEvents = mall.events.eventsStores.get('dummy');
    ownMethods = {};
    for (const m of ['get', 'getStreamed']) {
      ownMethods[m] = Object.prototype.hasOwnProperty.call(storeEvents, m) ? storeEvents[m] : undefined;
    }
    delete storeEvents.getStreamed;
    storeEvents.get = async function (userId, query, options) {
      storeCalls.push(options);
      const events = STORE_TIMES.map((time, i) => ({
        id: 'gsfe' + i, type: 'note/txt', streamIds: ['mariana'], content: 'store ' + time, time
      }));
      ds.defaults.applyOnEvents(events);
      const dir = options?.sortAscending ? 1 : -1;
      events.sort((a, b) => dir * (a.time - b.time));
      const skip = options?.skip ?? 0;
      const page = events.slice(skip, options?.limit == null ? undefined : skip + options.limit);
      // scrambled: reversed, then the first one moved to the end
      page.reverse();
      if (page.length > 1) page.push(page.shift());
      return page;
    };
    assert.strictEqual(storeEvents.getStreamed, Object.getPrototypeOf(ds.createUserEvents({})).getStreamed,
      'the store has no getStreamed of its own');
  });

  after(async function () {
    if (storeEvents != null) {
      for (const [m, fn] of Object.entries(ownMethods)) {
        if (fn === undefined) delete storeEvents[m];
        else storeEvents[m] = fn;
      }
    }
    await fixtures?.clean();
  });

  async function getEvents (query) {
    const q = Object.assign({ streams: JSON.stringify([{ any: [localStreamId] }, { any: [STORE_STREAM] }]) }, query);
    const res = await coreRequest.get(`/${username}/events`).set('Authorization', token).query(q);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events;
  }

  // The expected list: every event by time in `dir`, the local event first on the tie.
  function expected (dir, skip = 0, limit = null) {
    const all = [
      ...LOCAL_TIMES.map((time) => ({ time, content: 'local ' + time, store: 0 })),
      ...STORE_TIMES.map((time) => ({ time, content: 'store ' + time, store: 1 }))
    ];
    all.sort((a, b) => dir * (a.time - b.time) || a.store - b.store);
    return all.slice(skip, limit == null ? undefined : skip + limit).map((e) => e.content);
  }

  function summary (events) {
    for (const e of events) {
      if (e.content.startsWith('store ')) {
        assert.ok(e.id.startsWith(':dummy:gsfe'), e.id);
        assert.deepStrictEqual(e.streamIds, [STORE_STREAM]);
      } else {
        assert.deepStrictEqual(e.streamIds, [localStreamId]);
      }
    }
    return events.map((e) => e.content);
  }

  it('[GSFE1] both stores in one list sorted by time, descending by default', async function () {
    assert.deepStrictEqual(summary(await getEvents({})), expected(-1));
  });

  it('[GSFE2] ascending with sortAscending', async function () {
    assert.deepStrictEqual(summary(await getEvents({ sortAscending: true })), expected(1));
  });

  it('[GSFE3] skip and limit apply to the merged list, in both directions', async function () {
    storeCalls.length = 0;
    assert.deepStrictEqual(summary(await getEvents({ limit: 3 })), expected(-1, 0, 3));
    assert.deepStrictEqual(summary(await getEvents({ skip: 2, limit: 3 })), expected(-1, 2, 3));
    assert.deepStrictEqual(summary(await getEvents({ sortAscending: true, limit: 4 })), expected(1, 0, 4));
    assert.deepStrictEqual(summary(await getEvents({ sortAscending: true, skip: 3, limit: 2 })), expected(1, 3, 2));
    // the store is asked for the first skip + limit events, from offset 0
    assert.deepStrictEqual(storeCalls.map((o) => [o.skip, o.limit]), [[0, 3], [0, 5], [0, 4], [0, 5]]);
  });

  it('[GSFE4] the store read alone is sorted too', async function () {
    const res = await coreRequest.get(`/${username}/events`).set('Authorization', token)
      .query({ streams: JSON.stringify([STORE_STREAM]), sortAscending: true, skip: 1, limit: 3 });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(res.body.events.map((e) => e.time), STORE_TIMES.slice(1, 4));
  });
});
