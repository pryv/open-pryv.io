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
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const ds = require('@pryv/datastore');
const { MallUserEvents } = require('../src/MallUserEvents.ts');

/**
 * [GSFB] A data store implements `get`, `getStreamed` or both: the mall reads
 * the one it implements. A stream read from `get` is sorted by time in the
 * requested direction (`events.get` merges the streams of several stores by
 * time), ties in the order `get` gave.
 */
describe('[GSFB] data store read with `get` or `getStreamed`, whichever it implements', function () {
  // Times out of order, two events of equal time (`b1` before `b2` as `get` gives them).
  const EVENTS = [
    { id: 'c', time: 30 },
    { id: 'a', time: 10 },
    { id: 'b1', time: 20 },
    { id: 'd', time: 40 },
    { id: 'b2', time: 20 }
  ].map((e) => Object.assign({ streamIds: ['s'], type: 'note/txt', content: e.id }, e));

  function mallEventsWith (events) {
    const store = { events };
    return new MallUserEvents({
      storesById: new Map([['ext', store]]),
      storeDescriptionsByStore: new Map([[store, { settings: null }]])
    });
  }

  async function streamedIds (mallEvents, params = {}) {
    const stream = await mallEvents.getStreamedWithParamsByStore('u1', { ext: params });
    assert.ok(!(stream instanceof Error), String(stream));
    const ids = [];
    for await (const event of stream) ids.push(event.id);
    return ids;
  }

  async function rejection (promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    assert.fail('expected a rejection');
  }

  it('[GSFB1] a store implementing only `get` is streamed from it, sorted by time, descending by default', async function () {
    const calls = [];
    const mallEvents = mallEventsWith(ds.createUserEvents({
      async get (userId, query, options) {
        calls.push(options);
        return structuredClone(EVENTS);
      }
    }));
    assert.deepStrictEqual(await streamedIds(mallEvents), [':ext:d', ':ext:c', ':ext:b1', ':ext:b2', ':ext:a']);
    assert.deepStrictEqual(await streamedIds(mallEvents, { sortAscending: true }), [':ext:a', ':ext:b1', ':ext:b2', ':ext:c', ':ext:d']);
    // skip and limit reach `get` as they would reach `getStreamed`
    await streamedIds(mallEvents, { skip: 1, limit: 2 });
    assert.deepStrictEqual(calls[2], { sortAscending: undefined, skip: 1, limit: 2 });
  });

  it('[GSFB2] a store implementing only `get`, built with another copy of @pryv/datastore, is streamed from it', async function () {
    const pkgDir = path.dirname(require.resolve('@pryv/datastore/package.json'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsfb-'));
    try {
      fs.cpSync(path.join(pkgDir, 'src'), path.join(tmp, 'src'), { recursive: true });
      const foreign = require(path.join(tmp, 'src', 'index.js'));
      assert.notStrictEqual(foreign.createUserEvents, ds.createUserEvents, 'a separate copy');
      const mallEvents = mallEventsWith(foreign.createUserEvents({
        async get () { return structuredClone(EVENTS); }
      }));
      assert.deepStrictEqual(await streamedIds(mallEvents, { sortAscending: true }), [':ext:a', ':ext:b1', ':ext:b2', ':ext:c', ':ext:d']);
      // and a store of that copy implementing neither answers `unsupported-operation`
      // (the message is the copy's: an older copy sets none)
      const err = await rejection(mallEventsWith(foreign.createUserEvents({})).getStreamedWithParamsByStore('u1', { ext: {} }));
      assert.strictEqual(err.id, 'unsupported-operation');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('[GSFB3] a store implementing only `getStreamed` is read whole for `get`', async function () {
    const mallEvents = mallEventsWith(ds.createUserEvents({
      async getStreamed () { return Readable.from(structuredClone(EVENTS)); }
    }));
    const events = await mallEvents.get('u1', { streams: [{ any: [':ext:s'] }] });
    assert.deepStrictEqual(events.map((e) => e.id), EVENTS.map((e) => ':ext:' + e.id));
  });

  it('[GSFB4] a store implementing both is read with each as asked, its `getStreamed` order kept', async function () {
    const mallEvents = mallEventsWith(ds.createUserEvents({
      async get () { return [Object.assign({}, EVENTS[0], { id: 'from-get' })]; },
      async getStreamed () { return Readable.from(structuredClone(EVENTS)); }
    }));
    assert.deepStrictEqual(await streamedIds(mallEvents), EVENTS.map((e) => ':ext:' + e.id));
    const events = await mallEvents.get('u1', { streams: [{ any: [':ext:s'] }] });
    assert.deepStrictEqual(events.map((e) => e.id), [':ext:from-get']);
  });

  it('[GSFB5] errors: none implemented, or an error of the store itself, are answered as they are', async function () {
    const none = mallEventsWith(ds.createUserEvents({}));
    const streamedErr = await rejection(none.getStreamedWithParamsByStore('u1', { ext: {} }));
    assert.strictEqual(streamedErr.id, 'unsupported-operation');
    assert.match(streamedErr.message, /events\.getStreamed/);
    const getErr = await rejection(none.get('u1', { streams: [{ any: [':ext:s'] }] }));
    assert.strictEqual(getErr.id, 'unsupported-operation');
    assert.match(getErr.message, /events\.get\b/);
    // a failing `getStreamed` is not replaced by `get`
    let getCalled = false;
    const failing = mallEventsWith(ds.createUserEvents({
      async get () { getCalled = true; return []; },
      async getStreamed () { throw ds.errors.invalidRequestStructure('bad query'); }
    }));
    const err = await rejection(failing.getStreamedWithParamsByStore('u1', { ext: {} }));
    assert.strictEqual(err.id, 'invalid-request-structure');
    assert.strictEqual(getCalled, false);
  });

  it('[GSFB6] a store answering `unsupported-operation` from its own `getStreamed` is read with its `get`', async function () {
    const mallEvents = mallEventsWith(ds.createUserEvents({
      async get () { return structuredClone(EVENTS); },
      async getStreamed () { throw ds.errors.unsupportedOperation('not for this query'); }
    }));
    assert.deepStrictEqual(await streamedIds(mallEvents), [':ext:d', ':ext:c', ':ext:b1', ':ext:b2', ':ext:a']);
  });
});
