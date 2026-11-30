/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Shared secrets: the scrub of expired items nobody retrieved.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { scrubExpiredItems, transitionItem } = require('../src/expiry.ts');
const { toPublicView } = require('../src/item.ts');

function item (id, over = {}) {
  return Object.assign({
    id,
    type: 'shared-secret/item',
    streamIds: [':_shared-secrets:acc-1'],
    time: 1000,
    duration: 300,
    trashed: false,
    content: {
      keyHash: 'a'.repeat(64),
      title: 't',
      status: 'pending',
      statusHistory: [{ status: 'pending', time: 1000 }],
      onConsumed: { message: 'gone' },
      signature: { type: 'secret', value: 'passphrase' },
      secret: { token: 'live-' + id }
    }
  }, over);
}

/** A mall over a map; `update` honours onlyIfNotTrashed (the compare-and-set). */
function fakeMall (items) {
  const events = new Map(items.map((e) => [e.id, e]));
  const calls = { get: [], updates: [] };
  return {
    streams: {
      async get (_u, params) {
        calls.streams = params;
        return items.length === 0 ? [] : [{ id: ':_shared-secrets:', children: [{ id: ':_shared-secrets:acc-1' }] }];
      }
    },
    events: {
      async get (_u, params) {
        calls.get.push(params);
        const all = [...events.values()].filter((e) => params.state !== 'default' || !e.trashed)
          .filter((e) => params.toTime == null || e.time <= params.toTime)
          .sort((a, b) => (params.sortAscending ? a.time - b.time : b.time - a.time));
        return all.slice(params.skip ?? 0, (params.skip ?? 0) + (params.limit ?? all.length));
      },
      async getOne (_u, id) { const e = events.get(id); return e == null ? null : structuredClone(e); },
      async update (_u, ev, _t, opts) {
        calls.updates.push({ ev, opts });
        const cur = events.get(ev.id);
        if (opts?.onlyIfNotTrashed && cur.trashed) return null;
        events.set(ev.id, ev);
        return ev;
      }
    },
    events_: events,
    calls
  };
}

describe('[SSXP] shared secrets: the scrub of expired items', function () {
  it('[SSXP1] an expired unread item is scrubbed as a retrieval would; a live one is untouched', async function () {
    const mall = fakeMall([item('old'), item('live', { time: 1200 })]);
    const r = await scrubExpiredItems({ mall, userId: 'u1', now: 1400, limit: 10, modifiedBy: 'system' });
    assert.deepEqual(r, { scrubbed: 1 });
    const old = mall.events_.get('old');
    assert.equal(old.trashed, true);
    assert.equal(old.content.status, 'discarded');
    assert.equal(old.content.statusHistory.at(-1).info, 'expired');
    assert.equal(old.content.statusHistory.at(-1).time, 1400);
    assert.equal(old.content.secret, undefined, 'the payload is dropped');
    assert.deepEqual(old.content.signature, { type: 'secret' }, 'the signature value too');
    assert.equal(old.modifiedBy, 'system');
    assert.deepEqual(mall.calls.updates[0].opts, { onlyIfNotTrashed: true, skipVersioning: true });
    const live = mall.events_.get('live');
    assert.equal(live.content.status, 'pending');
    assert.deepEqual(live.content.secret, { token: 'live-live' });
    // A status read after the scrub still says expired.
    assert.equal(toPublicView(old, 1500).expired, true);
    assert.equal(toPublicView(old, 1500).status, 'discarded');
  });

  it('[SSXP2] at most `limit` items per call; terminal items and items outside the namespace are left alone', async function () {
    const forged = item('forged', { streamIds: ['diary'] });
    const consumed = item('consumed');
    consumed.content.status = 'consumed';
    delete consumed.content.secret;
    const mall = fakeMall([item('a'), item('b'), item('c'), forged, consumed]);
    let r = await scrubExpiredItems({ mall, userId: 'u1', now: 5000, limit: 2, modifiedBy: 'system' });
    assert.deepEqual(r, { scrubbed: 2 });
    r = await scrubExpiredItems({ mall, userId: 'u1', now: 5000, limit: 2, modifiedBy: 'system' });
    assert.deepEqual(r, { scrubbed: 1 }, 'the rest at the next call');
    assert.equal(mall.events_.get('forged').content.status, 'pending', 'type alone is not identity');
    assert.equal(mall.events_.get('consumed').content.status, 'consumed');
    assert.deepEqual(mall.calls.streams, { id: ':_shared-secrets:', childrenDepth: 1, includeTrashed: true });
    assert.deepEqual(mall.calls.get[0], { streams: [{ any: [':_shared-secrets:', ':_shared-secrets:acc-1'] }], types: ['shared-secret/item'], state: 'default', toTime: 5000, sortAscending: true, skip: 0, limit: 100 });
    // An account without the namespace: no event read at all.
    const empty = fakeMall([]);
    assert.deepEqual(await scrubExpiredItems({ mall: empty, userId: 'u2', now: 5000, limit: 2, modifiedBy: 'system' }), { scrubbed: 0 });
    assert.equal(empty.calls.get.length, 0);
  });

  it('[SSXP4] items are read oldest first in pages; every expired one is reached across the pages, the live ones are left', async function () {
    // 250 items, one minute apart, all in the past: the first 180 expired, the last 70 live for long.
    const items = [];
    for (let i = 0; i < 250; i++) items.push(item('i' + i, { time: 1000 + i * 60, duration: i < 180 ? 1 : 1e6 }));
    const now = 1000 + 250 * 60;
    const mall = fakeMall(items);
    const r = await scrubExpiredItems({ mall, userId: 'u1', now, limit: 1000, modifiedBy: 'system' });
    assert.deepEqual(r, { scrubbed: 180 });
    for (let i = 0; i < 250; i++) assert.equal(mall.events_.get('i' + i).content.status, i < 180 ? 'discarded' : 'pending', 'i' + i);
    assert.ok(mall.calls.get.every((p) => p.sortAscending === true && p.limit === 100), 'oldest first, paged');
    assert.deepEqual(mall.calls.get.map((p) => p.skip), [0, 0, 20], 'the next page starts after the items left pending, not after the scrubbed ones');
    // A limit stops at the oldest ones.
    const mall2 = fakeMall(items.map((e) => structuredClone(e)));
    await scrubExpiredItems({ mall: mall2, userId: 'u1', now, limit: 5, modifiedBy: 'system' });
    assert.deepEqual([...mall2.events_.values()].filter((e) => e.content.status === 'discarded').map((e) => e.id), ['i0', 'i1', 'i2', 'i3', 'i4']);
  });

  it('[SSXP3] a retrieval that won the race first: the scrub writes nothing and counts nothing', async function () {
    const mall = fakeMall([item('x')]);
    // Consumed between the list and the write.
    const getOne = mall.events.getOne;
    mall.events.getOne = async (u, id) => {
      const fresh = await getOne(u, id);
      const won = structuredClone(fresh);
      won.trashed = true;
      won.content.status = 'consumed';
      mall.events_.set(id, won);
      return fresh;
    };
    const r = await scrubExpiredItems({ mall, userId: 'u1', now: 5000, limit: 10, modifiedBy: 'system' });
    assert.deepEqual(r, { scrubbed: 0 });
    assert.equal(mall.events_.get('x').content.status, 'consumed', 'a consume is never overwritten by a discard');
    mall.events.getOne = getOne;
    assert.equal(await transitionItem({ mall, userId: 'u1', eventId: 'none', status: 'discarded', now: 1, modifiedBy: 'system' }), false);
  });
});
