/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * events.get drops the ids of hidden regions the query names, whatever the
 * wire form, before the query is checked (the API behaviour is pinned by
 * the hidden-regions suite).
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('./test-helper');
const assert = require('node:assert');
const { scrubHiddenStreamIds, streamQueryAddForcedAndForbiddenStreams } = require('../../src/methods/helpers/eventsGetUtils.ts');

function scrub (params) {
  let error;
  scrubHiddenStreamIds({}, params, {}, (err) => { error = err; });
  assert.strictEqual(error, undefined);
  return params;
}

describe('[HDNS] events.get scrubs the ids of hidden regions', function () {
  it('[HDS1] no streams: untouched', function () {
    const params = { sortAscending: true };
    scrub(params);
    assert.strictEqual(params.streams, undefined);
  });

  it('[HDS2] bare ids of either region are dropped, `*` and other ids kept', function () {
    const params = scrub({
      streams: ['fertility', ':_cmc:_internal:offer:abc', ':_cmc:apps:my-app', ':_cmc:_internal',
        ':_delegation:_internal:controlled', ':local::_delegation:_internal', 'health', '*']
    });
    assert.deepStrictEqual(params.streams, ['fertility', ':_cmc:apps:my-app', 'health', '*']);
  });

  it('[HDS3] object-form `streamId` queries on a hidden id are dropped', function () {
    const params = scrub({
      streams: [
        { streamId: 'fertility', and: [] },
        { streamId: ':_cmc:_internal:responses:abc' },
        { streamId: ':_delegation:_internal:delegates' },
        { streamId: ':_cmc:apps:foo' }
      ]
    });
    assert.deepStrictEqual(params.streams.map((s) => s.streamId), ['fertility', ':_cmc:apps:foo']);
  });

  it('[HDS4] hidden ids are scrubbed out of the any / not lists; a query whose `all` names one matches nothing (dropped)', function () {
    const params = scrub({
      streams: [{
        any: ['fertility', ':_cmc:_internal:offer:abc', ':_delegation:_internal:controlled'],
        all: ['diary'],
        not: ['health', ':_cmc:_internal:retries', ':_delegation:_internal']
      }, {
        any: ['fertility'],
        all: [':_cmc:_internal', 'diary']
      }]
    });
    assert.deepStrictEqual(params.streams, [{ any: ['fertility'], all: ['diary'], not: ['health'] }]);
  });

  it('[HDS5] the do-not-expand marker names the stream too; a query whose `any` named hidden ids only is dropped', function () {
    const params = scrub({
      streams: [':_cmc:_internal!', { any: [':_delegation:_internal!'] }, { any: [':_cmc:_internal:retries'], all: ['diary'] },
        { any: ['diary!', ':_cmc:_internal!'] }, { any: [] }]
    });
    assert.deepStrictEqual(params.streams, [{ any: ['diary!'] }, { any: [] }]);
  });
});

describe('[HDNQ] events.get drops hidden ids again before the expansion (fail closed)', function () {
  function context (clientData) {
    return {
      access: {
        getForcedStreamsGetEventsStreamIds: () => [],
        getForbiddenGetEventsStreamIds: () => [],
        isPersonal: () => true,
        clientData
      }
    };
  }
  function run (queries, clientData) {
    const params = { arrayOfStreamQueriesWithStoreId: queries };
    let error;
    streamQueryAddForcedAndForbiddenStreams(context(clientData), params, {}, (err) => { error = err; });
    assert.strictEqual(error, undefined);
    return params.arrayOfStreamQueriesWithStoreId;
  }

  it('[HDS6] a hidden id that reached `any` is dropped; one in `all` makes the query match nothing; other stores untouched', function () {
    const [a, b, c] = run([
      { storeId: 'local', any: ['diary', ':_cmc:_internal:retries', ':local::_delegation:_internal!'] },
      { storeId: 'local', any: ['diary'], all: [':_delegation:_internal:controlled'] },
      { storeId: 'dummy', any: [':_cmc:_internal:retries'] }
    ]);
    assert.deepStrictEqual(a.any, ['diary']);
    assert.deepStrictEqual(b.any, [], 'matches nothing');
    assert.deepStrictEqual(c.any, [':_cmc:_internal:retries'], 'another store holds no hidden region');
  });

  it('[HDS7] the read exception survives: a capability keeps its own offer in `any`', function () {
    const [q] = run([{ storeId: 'local', any: [':_cmc:_internal:offer:capA', ':_cmc:_internal:offer:capB'] }],
      { cmc: { kind: 'capability', capabilityId: 'capA' } });
    assert.deepStrictEqual(q.any, [':_cmc:_internal:offer:capA']);
  });
});
