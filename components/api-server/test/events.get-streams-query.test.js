/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const streamsQueryUtils = require('../src/methods/helpers/streamsQueryUtils.ts');
const { storeDataUtils, getMall } = require('mall');
const { getUsersRepository } = require('business/src/users/index.ts');
const cmc = require('cmc');

/**
 * Structures
 * A-----ad-a
 *  |-B--be-b
 *  |-C--fc-c
 *
 * D-----ad-d
 *  |-E--be-e
 *  |-F--fc-f
 *
 * T--t (trashed stream)
 *
 * .account
 *  |.account-email
 *
 * A,D => ad, be, fc, a, b, c, d, e, f
 * A,E => ad, be, fc, a, b, c, e
 * A,&B => be, b
 * A,&E => be
 * T => t
 */

const STREAMS = {
  A: {},
  B: { parentId: 'A' },
  C: { parentId: 'A' },
  D: {},
  E: { parentId: 'D' },
  F: { parentId: 'D' },
  T: { trashed: true },
  '.account': {},
  '.account-email': { parentId: '.account' }
};
const EVENTS = {
  ad: { streamIds: ['A', 'D'] },
  be: { streamIds: ['B', 'E'] },
  fc: { streamIds: ['F', 'C'] },
  a: { streamIds: ['A'] },
  b: { streamIds: ['B'] },
  c: { streamIds: ['C'] },
  d: { streamIds: ['D'] },
  e: { streamIds: ['E'] },
  f: { streamIds: ['F'] },
  t: { streamIds: ['T'] }
};
// Note: EVENT4ID is created per-test in describe block to avoid parallel conflicts

const ALL_ACCESSIBLE_STREAMS_LOCAL = [];
const ALL_ACCESSIBLE_ROOT_STREAMS_LOCAL = [];
const ALL_AUTHORIZED_STREAMS = Object.keys(STREAMS);

// add childrens to STREAMS, fill ALL_ACCESSIBLE_STREAMS;
ALL_AUTHORIZED_STREAMS.forEach((streamId) => {
  const parentId = STREAMS[streamId].parentId;
  if (parentId) {
    if (!STREAMS[parentId].childrens) STREAMS[parentId].childrens = [];
    STREAMS[parentId].childrens.push(streamId);
  }
  if (STREAMS[streamId].trashed !== true) {
    if (storeDataUtils.parseStoreIdAndStoreItemId(streamId)[0] === 'local') {
      ALL_ACCESSIBLE_STREAMS_LOCAL.push(streamId);
      if (STREAMS[streamId].parentId == null) { ALL_ACCESSIBLE_ROOT_STREAMS_LOCAL.push(streamId); }
    }
  }
});

// The streams of each store, as the expansion callback sees them (ids without
// their store prefix).
const STREAMS_BY_STORE = {
  local: STREAMS,
  _audit: { test: {} }
};

/**
 * Mimics treeUtils.expandIds()
 * Different because we store STREAMS in a different format here
 * @param storeId  the store the stream belongs to
 * @param excludedIds  children of excludedIds should be excludded too
 */
function customExpand (streamId, storeId = 'local', excludedIds = []) {
  const streams = STREAMS_BY_STORE[storeId];
  if (streams == null) return [];
  const res = [];
  if (streamId === '*') {
    const rootIds = storeId === 'local' ? ALL_ACCESSIBLE_ROOT_STREAMS_LOCAL : Object.keys(streams);
    for (const sId of rootIds) {
      if (!excludedIds.includes(sId)) {
        const expanded = customExpand(sId, storeId, excludedIds);
        res.push(...expanded);
      }
    }
    return res;
  }
  if (!streams[streamId]) return [];
  res.push(streamId);
  if (streams[streamId].childrens && (!excludedIds.includes(streamId))) { // eventually exclude childrens
    streams[streamId].childrens.forEach((childId) => {
      const expanded = customExpand(childId, storeId, excludedIds);
      res.push(...expanded);
    });
  }
  return res;
}

describe('[EGSQ] events.get streams query', function () {
  describe('[EQ01] Internal query helpers', function () {
    async function validateQuery (query) {
      if (!Array.isArray(query)) query = [query];
      query = streamsQueryUtils.transformArrayOfStringsToStreamsQuery(query);
      streamsQueryUtils.validateStreamsQueriesAndSetStore(query);
      const expandedQuery = await streamsQueryUtils.expandAndTransformStreamQueries(query, customExpand);
      return expandedQuery;
    }

    describe('[EQ02] when transforming streams parameters', function () {
      it('[D2B5] must convert strings array to expanded array inside [{any: []}]', async function () {
        const res = await validateQuery(['A', 'B']);
        assert.deepStrictEqual(res, [{ any: ['A', 'B', 'C'], storeId: 'local' }]);
      });

      it('[JZWE] must convert single string "B" to [{any: ["B"]}]', async function () {
        const res = await validateQuery('B');
        assert.deepStrictEqual(res, [{ any: ['B'], storeId: 'local' }]);
      });

      it('[8VV4] must convert streams query with only "any" property to expanded streams query inside array [{any: []}])', async function () {
        const res = await validateQuery({ any: ['A', 'B'] });
        assert.deepStrictEqual(res, [{ any: ['A', 'B', 'C'], storeId: 'local' }]);
      });

      it('[HFT2] must convert streams query property "all" to "and: [{any..}, {any..}]) with each containing expanded streamIds', async function () {
        const res = await validateQuery({ any: ['A'], all: ['D', 'F'] });
        assert.deepStrictEqual(res, [
          {
            any: ['A', 'B', 'C'],
            and: [
              { any: ['D', 'E', 'F'] },
              { any: ['F'] }
            ],
            storeId: 'local'
          }]);
      });

      it('[PLMO] must convert streams query property "all" to "and: [{any..}]) with each containing expanded streamIds', async function () {
        const res = await validateQuery({ any: ['A'], all: ['F'] });
        assert.deepStrictEqual(res, [
          {
            any: ['A', 'B', 'C'],
            and: [
              { any: ['F'] }
            ],
            storeId: 'local'
          }]);
      });

      it('[JYUR] must convert streams query property "all" and "not" to "and: [{any..}] not:) with each containing expanded streamIds', async function () {
        const res = await validateQuery({ any: ['A'], all: ['F'], not: ['D', 'E'] });
        assert.deepStrictEqual(res, [
          {
            storeId: 'local',
            any: ['A', 'B', 'C'],
            and: [{ any: ['F'] }, { not: ['D', 'E', 'F'] }]
          }]);
      });

      it('[2W2K] must accept two streams queries expanding them', async function () {
        const res = await validateQuery([{ any: ['A'] }, { any: ['D'] }]);
        assert.deepStrictEqual(res, [{ any: ['A', 'B', 'C'], storeId: 'local' }, { any: ['D', 'E', 'F'], storeId: 'local' }]);
      });

      it('[2EF9] must convert streams query {any: ["*"]} to [{any: [all accessible streams]}]', async function () {
        const res = await validateQuery({ any: ['*'] });
        assert.deepStrictEqual(res, [{ any: ['A', 'B', 'C', 'D', 'E', 'F', '.account', '.account-email'], storeId: 'local' }]);
      });

      it('[TUZT] must convert streams query {any: [*], not: ["A"]} to [{any: [all accessible streams], [expanded "A"]}]', async function () {
        const res = await validateQuery({ any: ['*'], not: ['A'] });
        assert.deepStrictEqual(res, [{ any: ['D', 'E', 'F', '.account', '.account-email'], and: [{ not: ['A', 'B', 'C'] }], storeId: 'local' }]);
      });

      it('[NHGF] not accept any: "*" query mixed with "all" query. like: {any: [*], all: ["D"], not: ["A"]}', async function () {
        try {
          await validateQuery({ any: ['*'], all: ['D'], not: ['A'] });
          assert(false);
        } catch (e) {
          assert.ok(e.message.includes('\'*\'} cannot be mixed with \'all\''));
        }
      });

      it('[U0FA] not accept any: "*", "B" mix. like: {any: ["*2, "D"], not: ["A"]}', async function () {
        try {
          await validateQuery({ any: ['*', 'D'], not: ['A'] });
          assert(false);
        } catch (e) {
          assert.ok(e.message.includes('\'*\' cannot be mixed with other streamIds in \'any\''));
        }
      });

      it('[N3Q6] must convert {any: "*", not: ["A"]} to [{any: [all accessible streams], not: [expanded "A"]}]', async function () {
        const res = await validateQuery({ any: ['*'], not: ['A'] });
        assert.deepStrictEqual(res, [{ any: ['D', 'E', 'F', '.account', '.account-email'], and: [{ not: ['A', 'B', 'C'] }], storeId: 'local' }]);
      });

      describe('[EQ03] with multiple stores', function () {
        it('[U6GS] group query streamIds per store', async function () {
          const res = streamsQueryUtils.transformArrayOfStringsToStreamsQuery(['A', ':_audit:test']);
          assert.deepStrictEqual(res, [{ any: ['A'] }, { any: [':_audit:test'] }]);
        });

        it('[I7GF] should throw an error if two different store are mixed in a query item', async function () {
          try {
            await validateQuery([{ any: ['A', ':_audit:test'] }]);
            assert(false);
          } catch (e) {
            assert.ok(e.message.includes('queries must be grouped by store'));
          }
        });

        it('[ZUTR] should expand query items of different stores, each in its own store', async function () {
          const res = await validateQuery([{ any: ['A'] }, { any: [':_audit:test'] }]);
          assert.deepStrictEqual(res, [
            { any: ['A', 'B', 'C'], storeId: 'local' },
            { any: ['test'], storeId: '_audit' }
          ]);
        });
      });
    });

    describe('[EQ04] exception and errors', function () {
      it('[IOLA] must throw on malformed expressions', async function () {
        const malformed = {
          'streams queries and streamIds cannot be mixed': [
            ['A', { any: ['A', 'B'] }]
          ],
          'must contain at least one of \'any\'': [
            { not: ['A', 'B'] }
          ],
          'unknown property': [
            { any: ['A', 'B'], zz: ['A'] }
          ],
          'must be an array': [
            // only array strings (streamIds)
            { any: { all: 'B' } },
            { any: true },
            { any: '*', not: 'B' }
          ],
          'must be streamIds': [
            // only array strings (streamIds)
            { any: ['A', 'B', { all: 'Z' }] },
            { any: ['A', 'B', true] },
            { any: ['*'], not: ['A', 'B', ['A']] }
          ]
        };

        for (const [error, streamsQueries] of Object.entries(malformed)) {
          await Promise.all(streamsQueries.map(async (streamsQuery) => {
            let hasThrown = false;
            try {
              await validateQuery(streamsQuery);
            } catch (e) {
              hasThrown = true;
              assert.ok(e.message.includes(error));
            }
            if (!hasThrown) throw new Error('checkPermissionsAndApplyToScope was expected to throw [' + error + '] with query: <<' + JSON.stringify(streamsQuery) + '>>');
          }));
        }
      });
    });
  });

  describe('[EQ06] GET /events with streams queries', function () {
    let fixtures;
    // EVENT4ID maps event IDs to their keys - must be per-test-run for parallel safety
    const EVENT4ID = {};

    before(async function () {
      await initTests();
      await initCore();
      fixtures = getNewFixture();
    });
    after(async () => {
      await fixtures.clean();
    });

    let user,
      username,
      tokenRead,
      basePathEvent,
      basePath;

    before(async function () {
      username = cuid();
      tokenRead = cuid();
      basePath = `/${username}`;
      basePathEvent = `${basePath}/events/`;

      user = await fixtures.user(username, {});

      for (const [streamId, streamData] of Object.entries(STREAMS)) {
        const stream = {
          id: streamId,
          name: 'stream ' + streamId,
          parentId: streamData.parentId,
          trashed: streamData.trashed
        };
        await user.stream(stream);
      }

      await user.access({
        type: 'app',
        token: tokenRead,
        permissions: [
          {
            streamId: '*',
            level: 'read'
          }
        ]
      });
      for (const [key, eventTemplate] of Object.entries(EVENTS)) {
        // Create a copy to avoid modifying shared EVENTS object
        const event = {
          ...eventTemplate,
          type: 'note/txt',
          content: key,
          id: cuid()
        };
        EVENT4ID[event.id] = key;
        await user.event(event);
      }
    });

    it('[NKH8] must accept a simple string', async function () {
      const res = await coreRequest
        .get(basePathEvent)
        .set('Authorization', tokenRead)
        .query({ streams: ['A'] });

      assert.ok(res.body.events);
      const events = res.body.events;
      assert.strictEqual(events.length, 6);
      events.forEach(e => {
        let isFound = false;
        customExpand('A').forEach(streamId => {
          if (e.streamIds.includes(streamId)) isFound = true;
        });
        assert.strictEqual(isFound, true);
      });
    });

    it('[BW6Z] must accept array of strings', async function () {
      const res = await coreRequest
        .get(basePathEvent)
        .set('Authorization', tokenRead)
        .query({ streams: ['A', 'D'] });
      assert.ok(res.body.events);
      const events = res.body.events;
      assert.strictEqual(events.length, 9);
      events.forEach(e => {
        let isFound = false;
        const streamIds = customExpand('A').concat(customExpand('D'));
        streamIds.forEach(streamId => {
          if (e.streamIds.includes(streamId)) isFound = true;
        });
        assert.strictEqual(isFound, true);
      });
    });

    it('[HFA2] must accept * (star) with a not without including items in trashed streams', async function () {
      const res = await coreRequest
        .get(basePathEvent)
        .set('Authorization', tokenRead)
        .query({ streams: JSON.stringify({ any: ['*'], not: ['D'] }) });
      const events = res.body.events;
      assert.strictEqual(events.length, 3);
      events.forEach(e => {
        let isFound = false;
        const streamIds = customExpand('A');
        streamIds.forEach(streamId => {
          if (e.streamIds.includes(streamId)) isFound = true;
        });
        assert.strictEqual(isFound, true);
        isFound = false;
        const badStreamIds = customExpand('D').concat('T');
        badStreamIds.forEach(streamId => {
          if (e.streamIds.includes(streamId)) isFound = true;
        });
        assert.strictEqual(isFound, false);
      });
    });

    it('[MMB0] must accept * (star) with !B && !E without including items in trashed streams', async function () {
      const res = await coreRequest
        .get(basePathEvent)
        .set('Authorization', tokenRead)
        .query({ streams: JSON.stringify({ any: ['*'], not: ['B', 'E'] }) });
      assert.ok(res.body.events);
      const events = res.body.events;
      assert.strictEqual(events.length, 6);
      events.forEach(e => {
        let isFound = false;
        const streamIds = ['A', 'C', 'D', 'F'];
        streamIds.forEach(streamId => {
          if (e.streamIds.includes(streamId)) isFound = true;
        });
        assert.strictEqual(isFound, true);
        isFound = false;
        const badStreamIds = ['B', 'E', 'T'];
        badStreamIds.forEach(streamId => {
          if (e.streamIds.includes(streamId)) isFound = true;
        });
        assert.strictEqual(isFound, false);
      });
    });

    it('[VUER] must return events in A && E', async function () {
      const res = await coreRequest
        .get(basePathEvent)
        .set('Authorization', tokenRead)
        .query({ streams: JSON.stringify({ any: ['A'], all: ['E'] }) });
      assert.ok(res.body.events);
      const events = res.body.events;
      assert.strictEqual(events.length, 1);
      events.forEach(e => {
        let isFoundA = false;
        const streamIds = customExpand('A');
        streamIds.forEach(streamId => {
          if (e.streamIds.includes(streamId)) isFoundA = true;
        });
        assert.strictEqual(isFoundA, true);
        assert.strictEqual(e.streamIds.includes('E'), true);
      });
    });

    it('[CBP2] must return events in A && !B', async function () {
      const res = await coreRequest
        .get(basePathEvent)
        .set('Authorization', tokenRead)
        .query({ streams: JSON.stringify({ any: ['A'], not: ['B'] }) });

      assert.ok(res.body.events);
      const events = res.body.events;
      assert.strictEqual(events.length, 4);
      events.forEach(e => {
        let isFound = false;
        const streamIds = ['A', 'C'];
        streamIds.forEach(streamId => {
          if (e.streamIds.includes(streamId)) isFound = true;
        });
        assert.strictEqual(isFound, true);
        assert.strictEqual(e.streamIds.includes('B'), false);
      });
    });

    it('[I19H] must return events in A && !D', async function () {
      const res = await coreRequest
        .get(basePathEvent)
        .set('Authorization', tokenRead)
        .query({ streams: JSON.stringify({ any: ['A'], not: ['D'] }) });

      assert.ok(res.body.events);
      const events = res.body.events;
      const expectedEvents = ['b', 'a', 'c'];
      assert.strictEqual(events.length, expectedEvents.length);
      events.forEach((e) => {
        assert.ok(EVENT4ID[e.id]);
        assert.ok(expectedEvents.includes(EVENT4ID[e.id]));
      });
    });

    it('[55HB] must return events in A && NOT-EQUAL D', async function () {
      const res = await coreRequest
        .get(basePathEvent)
        .set('Authorization', tokenRead)
        .query({ streams: JSON.stringify({ any: ['A'], not: ['D!'] }) });
      assert.ok(res.body.events);
      const events = res.body.events;
      const expectedEvents = ['a', 'b', 'fc', 'c', 'be'];
      assert.strictEqual(events.length, expectedEvents.length);
      events.forEach(e => {
        assert.ok(EVENT4ID[e.id]);
        assert.ok(expectedEvents.includes(EVENT4ID[e.id]));
      });
    });

    it('[O4DJ] must return all events in B || (D && !E)', async function () {
      const res = await coreRequest
        .get(basePathEvent)
        .set('Authorization', tokenRead)
        .query({
          streams: JSON.stringify([{ any: ['B'] }, { any: ['D'], not: ['E'] }])
        });
      assert.ok(res.body.events);
      const events = res.body.events;

      assert.strictEqual(events.length, 6);

      events.forEach(e => {
        if (e.streamIds.includes('B')) return;

        let isFound = false;
        const streamIds = ['D', 'F'];
        streamIds.forEach(streamId => {
          if (e.streamIds.includes(streamId)) isFound = true;
        });
        assert.strictEqual(isFound, true);
        assert.strictEqual(e.streamIds.includes('E'), false);
      });
    });

    it('[UJSB] must accept an object in a batch call (instead of a stringified one)', async function () {
      const res = await coreRequest
        .post(basePath)
        .set('Authorization', tokenRead)
        .send([
          {
            method: 'events.get',
            params: {
              streams: { any: ['D'], not: ['E'] }
            }
          }
        ]);
      assert.ok(res.body.results);
      assert.ok(res.body.results[0].events);
      const events = res.body.results[0].events;
      assert.strictEqual(events.length, 4);
    });

    it('[ENFE] must accept a stringified object in a batch call', async function () {
      const res = await coreRequest
        .post(basePath)
        .set('Authorization', tokenRead)
        .send([
          {
            method: 'events.get',
            params: {
              streams: JSON.stringify({ any: ['D'], not: ['E'] })
            }
          }
        ]);
      assert.ok(res.body.results);
      assert.ok(res.body.results[0].events);
      const events = res.body.results[0].events;
      assert.strictEqual(events.length, 4);
    });

    describe('[EQ07] edge cases', () => {
      it('[X8B1] must return an error on non-existing stream', async function () {
        const res = await coreRequest
          .get(basePathEvent)
          .set('Authorization', tokenRead)
          .query({ streams: JSON.stringify({ any: ['A', 'Z', 'B'] }) });
        assert.ok(res.body.error);
        assert.strictEqual(res.body.error.id, 'unknown-referenced-resource');
      });

      it('[WRVU] must return error when there is no "any"', async function () {
        const res = await coreRequest
          .get(basePathEvent)
          .set('Authorization', tokenRead)
          .query({ streams: JSON.stringify({ all: ['A', 'Z'] }) });
        assert.ok(res.body.error);
        assert.strictEqual(res.body.error.id, 'invalid-request-structure');
      });

      it('[30NV] must return error when provided a boolean instead of a string', async function () {
        const res = await coreRequest
          .get(basePathEvent)
          .set('Authorization', tokenRead)
          .query({ streams: JSON.stringify({ any: ['A', 'Z', true] }) });
        assert.ok(res.body.error);
        assert.strictEqual(res.body.error.id, 'invalid-request-structure');
      });

      it('[YOJ9] must return error when provided a null instead of a stream query', async function () {
        const res = await coreRequest
          .get(basePathEvent)
          .set('Authorization', tokenRead)
          .query({ streams: JSON.stringify([null, { any: ['A', 'Z'] }]) });
        assert.ok(res.body.error);
        assert.strictEqual(res.body.error.id, 'invalid-request-structure');
      });

      it('[8NNP] must return an error when providing a non-stringified stream query', async function () {
        const res = await coreRequest
          .get(basePathEvent)
          .set('Authorization', tokenRead)
          .query({ streams: [{ any: ['A', 'Z'] }] });
        assert.ok(res.body.error);
        assert.strictEqual(res.body.error.id, 'invalid-request-structure');
        assert.ok(res.body.error.message.includes('should be an array of streamIds or JSON logical query'));
      });

      it('[3X9I] must return an empty list when provided a trashed streamId', async function () {
        const res = await coreRequest
          .get(basePathEvent)
          .set('Authorization', tokenRead)
          .query({ streams: ['T'] });
        assert.strictEqual(res.body.events.length, 0);
      });
    });

    // An array parameter carries more than 20 values in a GET query string,
    // repeated (`streams=a&streams=b`) or with brackets (`streams[]=a`), up to
    // the query's parameter limit; beyond it the request is refused.
    describe('[QALM] array parameters in the query string', () => {
      const MANY = 25;
      let manyIds, lastEventId;

      before(async function () {
        manyIds = [];
        for (let i = 0; i < MANY; i++) {
          const id = 'qalm-' + i;
          manyIds.push(id);
          await user.stream({ id, name: 'many ' + i });
        }
        lastEventId = cuid();
        await user.event({ id: lastEventId, streamIds: [manyIds[MANY - 1]], type: 'note/txt', content: 'last' });
      });

      it('[QAL1] must accept more than 20 repeated "streams" values', async function () {
        const res = await coreRequest
          .get(basePathEvent + '?' + manyIds.map((id) => 'streams=' + id).join('&'))
          .set('Authorization', tokenRead);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.deepStrictEqual(res.body.events.map((e) => e.id), [lastEventId]);
      });

      it('[QAL2] must accept more than 20 "streams[]" values', async function () {
        const res = await coreRequest
          .get(basePathEvent + '?' + manyIds.map((id) => 'streams[]=' + id).join('&'))
          .set('Authorization', tokenRead);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.deepStrictEqual(res.body.events.map((e) => e.id), [lastEventId]);
      });

      it('[QAL3] must refuse a query string beyond the parameter limit', async function () {
        const res = await coreRequest
          .get(basePathEvent + '?' + new Array(1001).fill('streams=A').join('&'))
          .set('Authorization', tokenRead);
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.body.error.id, 'invalid-request-structure');
        assert.ok(res.body.error.message.includes('Parameter limit exceeded'), res.body.error.message);
      });

      it('[QAL4] must refuse an array index beyond the limit', async function () {
        const res = await coreRequest
          .get(basePathEvent + '?streams[1000]=A')
          .set('Authorization', tokenRead);
        assert.strictEqual(res.status, 400);
        assert.strictEqual(res.body.error.id, 'invalid-request-structure');
        assert.ok(res.body.error.message.includes('Array limit exceeded'), res.body.error.message);
      });
    });
  });

  // An exclusion names a stream and every descendant of it. The query must
  // keep working when a subtree holds hundreds of streams, whether the caller
  // excluded it or the server did (the plugin-internal subtree is left out of
  // every read, and grows with the account's activity).
  describe('[FTSD] GET /events excluding large subtrees', function () {
    this.timeout(120_000);
    const SUBTREE_SIZE = 300;
    let fixtures, mall, username, userId, tokenRead, keepId, bigChildId, internalId;

    before(async function () {
      await initTests();
      await initCore();
      fixtures = getNewFixture();
      mall = await getMall();
      username = 'ftsd' + cuid().toLowerCase().slice(-10);
      tokenRead = cuid();
      const user = await fixtures.user(username);
      userId = await (await getUsersRepository()).getUserIdForUsername(username);
      await cmc.provisionUserStreams({ mall, userId, logger: { info () {}, warn () {}, debug () {}, error () {} } });
      await mall.streams.create(userId, { id: 'ftsd-keep', name: 'keep' });
      await mall.streams.create(userId, { id: 'ftsd-big', name: 'big' });
      for (let i = 0; i < SUBTREE_SIZE; i++) {
        await mall.streams.create(userId, { id: 'ftsd-big-' + i, parentId: 'ftsd-big', name: 'big ' + i });
        const internal = cmc.constants.responsesStreamIdFor('ftsdcap' + i);
        await mall.streams.create(userId, { id: internal, parentId: cmc.constants.NS_INTERNAL, name: internal });
      }
      await user.access({ type: 'app', token: tokenRead, permissions: [{ streamId: '*', level: 'read' }] });
      keepId = (await mall.events.create(userId, { streamIds: ['ftsd-keep'], type: 'note/txt', content: 'keep' })).id;
      bigChildId = (await mall.events.create(userId, { streamIds: ['ftsd-big-7'], type: 'note/txt', content: 'big' })).id;
      internalId = (await mall.events.create(userId, {
        streamIds: [cmc.constants.responsesStreamIdFor('ftsdcap7')], type: 'note/txt', content: 'internal'
      })).id;
    });

    after(async function () {
      if (fixtures != null) {
        try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
      }
    });

    it('[FTSD1] an app token reads its events when the plugin-internal subtree is large', async function () {
      const res = await coreRequest
        .get('/' + username + '/events')
        .set('Authorization', tokenRead)
        .query({ limit: 1000 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const ids = res.body.events.map((e) => e.id);
      assert.ok(ids.includes(keepId), 'missing the regular event');
      assert.ok(ids.includes(bigChildId), 'missing the event of a regular subtree');
      assert.ok(!ids.includes(internalId), 'an internal event leaked');
    });

    it('[FTSD2] a query excluding a large subtree leaves out every stream of it', async function () {
      const res = await coreRequest
        .get('/' + username + '/events')
        .set('Authorization', tokenRead)
        .query({ streams: JSON.stringify({ any: ['*'], not: ['ftsd-big'] }), limit: 1000 });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const ids = res.body.events.map((e) => e.id);
      assert.ok(ids.includes(keepId), 'missing the regular event');
      assert.ok(!ids.includes(bigChildId), 'an event of the excluded subtree was returned');
      assert.ok(!ids.includes(internalId), 'an internal event leaked');
    });
  });
});
