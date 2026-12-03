/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Reads of an account's delegation records: by status and by relationship id,
 * paged, never "the newest N records of any status". The fake mall applies the
 * query as the stores do: content conditions, newest first with the id as
 * tie-break, skip and limit.
 */

const assert = require('node:assert/strict');
const C = require('../src/constants.ts');
const store = require('../src/store.ts');
const recordSeal = require('../src/recordSeal.ts');
const { testProtection, configureTestSeal } = require('./_seal.js');
const { fakeUpdateWithMerge } = require('./_fake-mall.cjs');

const USER = 'user-a-id';

function makeQueryMall (opts = {}) {
  const events = [];
  let gets = 0;
  function matches (e, params) {
    if (Array.isArray(params.streams)) {
      const wanted = params.streams.flatMap((q) => (typeof q === 'string' ? [q] : (q?.any || [])));
      if (!(e.streamIds || []).some((s) => wanted.includes(s))) return false;
    }
    if (Array.isArray(params.types) && !params.types.includes(e.type)) return false;
    for (const cond of params.content || []) {
      let v = e.content;
      for (const p of cond.path) v = v?.[p];
      if (cond.op !== 'eq' || v !== cond.value) return false;
    }
    return true;
  }
  return {
    _events: events,
    gets: () => gets,
    streams: { async create () { return {}; } },
    events: {
      async create (userId, params) {
        const ev = { id: params.id, streamIds: params.streamIds, type: params.type, time: params.time, content: params.content };
        events.push(ev);
        return ev;
      },
      async get (userId, params = {}) {
        gets++;
        if (opts.onGet != null) opts.onGet(gets, events);
        const dir = params.sortAscending ? 1 : -1;
        const list = events.filter((e) => matches(e, params))
          .sort((a, b) => dir * ((a.time - b.time) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
        const skip = params.skip ?? 0;
        return list.slice(skip, params.limit != null ? skip + params.limit : undefined);
      },
      async getOne (userId, id) { return events.find((e) => e.id === id) ?? null; },
      async update (userId, params) {
        const idx = events.findIndex((e) => e.id === params.id);
        if (idx >= 0) events[idx] = { ...events[idx], ...params };
        return events[idx];
      },
      async updateWithMerge (userId, eventId, merge, transaction, o) { return fakeUpdateWithMerge(this, userId, eventId, merge, transaction, o); },
      async delete (userId, params) {
        const idx = events.findIndex((e) => e.id === params.id);
        if (idx >= 0) events.splice(idx, 1);
        return {};
      },
    },
    accesses: { async get () { return []; }, async create () { return {}; } },
  };
}

/** A stored mirror written straight into the fake (no seal, ids in time order). */
function pushMirror (mall, n, time, content) {
  mall._events.push({
    id: 'm' + String(n).padStart(6, '0'),
    streamIds: [C.controlledStreamId()],
    type: C.ET_MIRROR,
    time,
    content: { status: C.STATUS.INVITE, origin: C.ORIGIN.ATTACHED, ...content },
  });
}

function floodInvites (mall, count, fromN, time) {
  for (let i = 0; i < count; i++) {
    pushMirror(mall, fromN + i, time, { relId: 'flood-' + i, controlled: { username: 'flood-' + i, hostSlug: 'h' } });
  }
}

describe('[DRDS] delegation store reads', function () {
  this.timeout(60_000);

  it('[DRDS1] a relationship-id lookup finds a record behind 1500 newer ones', async function () {
    const mall = makeQueryMall();
    pushMirror(mall, 0, 100, { relId: 'target', status: C.STATUS.ACTIVE, controlled: { username: 'bob', hostSlug: 'h' } });
    floodInvites(mall, 1500, 1, 200);
    const found = await store.findMirrorByRelId(mall, USER, 'target');
    assert.equal(found?.content.controlled.username, 'bob');
    assert.equal(await store.findMirrorByRelId(mall, USER, 'none'), null);
  });

  it('[DRDS2] a lookup by name returns the active record when a newer invite of the same name exists', async function () {
    const mall = makeQueryMall();
    pushMirror(mall, 0, 100, { relId: 'act', status: C.STATUS.ACTIVE, controlled: { username: 'Bob', hostSlug: 'h' } });
    pushMirror(mall, 1, 200, { relId: 'inv', status: C.STATUS.INVITE, controlled: { username: 'bob', hostSlug: 'h' } });
    floodInvites(mall, 1200, 2, 300);
    assert.equal((await store.findMirrorByControlled(mall, USER, 'BOB')).content.relId, 'act', 'the default order reads active first');
    assert.equal((await store.findMirrorByControlled(mall, USER, 'bob', [C.STATUS.INVITE, C.STATUS.ACTIVE])).content.relId, 'inv');
    assert.equal(await store.findMirrorByControlled(mall, USER, 'bob', [C.STATUS.STALE]), null);
  });

  it('[DRDS3] a lookup by name throws, never answers null, when a status read was cut', async function () {
    const mall = makeQueryMall();
    floodInvites(mall, C.READ_PAGE * C.READ_MAX_PAGES, 1, 200);
    await assert.rejects(store.findMirrorByControlled(mall, USER, 'nobody', [C.STATUS.INVITE]),
      (err) => err.id === 'delegation-delivery-failed' && err.httpStatus === 503);
    // A match in the part that was read is still answered.
    assert.equal((await store.findMirrorByControlled(mall, USER, 'flood-5', [C.STATUS.INVITE])).content.relId, 'flood-5');
    // Another status, read in full, answers null.
    assert.equal(await store.findMirrorByControlled(mall, USER, 'nobody', [C.STATUS.ACTIVE]), null);
  });

  it('[DRDS4] a full read pages through every record and drops the duplicate a concurrent write shifts in', async function () {
    let added = false;
    const mall = makeQueryMall({
      onGet: (n, events) => {
        // A newer record lands between the first and the second page.
        if (n === 2 && !added) {
          added = true;
          events.push({ id: 'z-new', streamIds: [C.controlledStreamId()], type: C.ET_MIRROR, time: 999, content: { relId: 'new', status: C.STATUS.INVITE, controlled: { username: 'new', hostSlug: 'h' } } });
        }
      },
    });
    floodInvites(mall, 2500, 1, 200);
    const read = await store.readAllStored('mirror', mall, USER, C.STATUS.INVITE);
    assert.equal(read.truncated, false);
    const ids = read.events.map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length, 'no record twice');
    assert.equal(ids.filter((id) => id.startsWith('m')).length, 2500, 'every record read');
    assert.equal(mall.gets(), 3);
  });

  it('[DRDS7] a walk of every record visits each one, also when the visits delete records of the account', async function () {
    const mall = makeQueryMall();
    floodInvites(mall, 2500, 1, 200);
    const visited = new Set();
    const { readError } = await store.eachStoredRecord('mirror', mall, USER, async (event) => {
      visited.add(event.id);
      await mall.events.delete(USER, { id: event.id });
    });
    assert.equal(readError, null);
    assert.equal(visited.size, 2500, 'no record skipped');
  });

  it('[DRDS5] a lookup by name opens the one record it returns, a list opens none', async function () {
    let opened = 0;
    recordSeal.configureRecordSeal({
      seal: (context, value) => testProtection.sealSecret(context, value),
      open: (context, stored) => { opened++; return testProtection.openSecret(context, stored); },
    });
    try {
      const mall = makeQueryMall();
      let t = 100;
      for (let i = 0; i < 5; i++) {
        await store.createMirror(mall, USER, {
          relId: 'r' + i,
          controlled: { username: 'user-' + i, hostSlug: 'h' },
          status: C.STATUS.INVITE,
          capabilityUrl: 'https://cap' + i + '@core.example.com/user-' + i + '/',
          requestedAt: t,
        }, () => t++);
      }
      opened = 0;
      const found = await store.findMirrorByControlled(mall, USER, 'user-2');
      assert.equal(found.content.capabilityUrl, 'https://cap2@core.example.com/user-2/');
      assert.equal(opened, 1);
      opened = 0;
      const attach = require('../src/attach.ts');
      const list = await attach.listControlled(mall, USER, t);
      assert.equal(list.controlled.length, 5);
      assert.equal(opened, 0);
    } finally {
      configureTestSeal();
    }
  });
});
