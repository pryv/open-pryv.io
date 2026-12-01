/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The fate of an erased account's managed data, on an in-memory store.
 * [MGD] the erasure step's logic (`settleManagedData`): kept under a
 * retention record, purged, nothing left for an account without any;
 * idempotent; the settings and their boot check.
 * [MGW] the retention pass (`purgeExpiredRetained`): records past the
 * period purged, live ids skipped, the rest kept.
 */

import assert from 'node:assert/strict';
import {
  settleManagedData, purgeExpiredRetained, managedRetentionConfig, describeManagedRetentionConfig
} from '../../src/managedStorage/retention.ts';

const DAY = 24 * 60 * 60;

/** A managed store keeping counts and records per user id, recording its calls. */
function memoryStore () {
  const data = new Map(); // userId -> { streams, events }
  const records = new Map(); // userId -> record
  const calls = [];
  return {
    data,
    records,
    calls,
    async countUserData (userId) { return { ...(data.get(userId) ?? { streams: 0, events: 0 }) }; },
    async retainUser (userId, record) { calls.push(['retainUser', userId]); records.set(userId, { userId, ...record }); },
    async getRetained (userId) { return records.get(userId) ?? null; },
    async listRetained () { return [...records.values()].sort((a, b) => a.deletedAt - b.deletedAt); },
    async purgeUser (userId) { calls.push(['purgeUser', userId]); data.delete(userId); records.delete(userId); }
  };
}

const FACTS = Object.freeze({ deletedAt: 1700000000.5, coreId: 'core-a', usernameHash: 'h'.repeat(64), usernameHashKeyId: 'k1234567' });

function config (values) {
  return { get: (key) => values[key] };
}

describe('[MGD] managed data at account erasure', () => {
  it('[MGD1] keep: data there is kept under a record naming the account by id and keyed name hash only', async () => {
    const store = memoryStore();
    store.data.set('u1', { streams: 2, events: 3 });
    assert.equal(await settleManagedData(store, { id: 'u1' }, { mode: 'keep', ...FACTS }), 'retained');
    assert.deepEqual(store.records.get('u1'), { userId: 'u1', ...FACTS });
    assert.deepEqual(store.data.get('u1'), { streams: 2, events: 3 }, 'the data stays');
    assert.deepEqual(store.calls, [['retainUser', 'u1']]);
  });

  it('[MGD2] keep, no managed data: nothing kept (the empty storage removed)', async () => {
    const store = memoryStore();
    assert.equal(await settleManagedData(store, { id: 'u2' }, { mode: 'keep', ...FACTS }), 'none');
    assert.equal(store.records.size, 0);
    assert.deepEqual(store.calls, [['purgeUser', 'u2']]);
  });

  it('[MGD3] keep, no data but a record of the id already there: record and data left as they are', async () => {
    const store = memoryStore();
    const earlier = { userId: 'u3', deletedAt: 1600000000, coreId: 'core-a', usernameHash: null, usernameHashKeyId: null };
    store.records.set('u3', earlier);
    assert.equal(await settleManagedData(store, { id: 'u3' }, { mode: 'keep', ...FACTS }), 'retained');
    assert.deepEqual(store.records.get('u3'), earlier);
    assert.deepEqual(store.calls, []);
  });

  it('[MGD4] erase: the data and any record go; `none` when there was nothing', async () => {
    const store = memoryStore();
    store.data.set('u4', { streams: 1, events: 0 });
    assert.equal(await settleManagedData(store, { id: 'u4' }, { mode: 'erase', ...FACTS }), 'erased');
    assert.equal(store.data.has('u4'), false);
    store.records.set('u5', { userId: 'u5', deletedAt: 1 });
    assert.equal(await settleManagedData(store, { id: 'u5' }, { mode: 'erase', ...FACTS }), 'erased', 'a record alone is data erased');
    assert.equal(store.records.has('u5'), false);
    assert.equal(await settleManagedData(store, { id: 'u6' }, { mode: 'erase', ...FACTS }), 'none');
    assert.deepEqual(store.calls.filter(([m]) => m !== 'purgeUser'), [], 'erase never writes a record');
  });

  it('[MGD5] idempotent: run again (a resumed erasure), the same record', async () => {
    const store = memoryStore();
    store.data.set('u7', { streams: 1, events: 1 });
    await settleManagedData(store, { id: 'u7' }, { mode: 'keep', ...FACTS });
    const first = store.records.get('u7');
    assert.equal(await settleManagedData(store, { id: 'u7' }, { mode: 'keep', ...FACTS }), 'retained');
    assert.deepEqual(store.records.get('u7'), first);
  });

  it('[MGD6] settings: keep and no period by default, malformed values read as the default and fail the boot check', () => {
    assert.deepEqual(managedRetentionConfig(config({})), { onUserDelete: 'keep', retentionDays: null });
    assert.deepEqual(managedRetentionConfig(config({ 'managedStorage:onUserDelete': 'erase', 'managedStorage:retentionDays': 30 })), { onUserDelete: 'erase', retentionDays: 30 });
    assert.deepEqual(managedRetentionConfig(config({ 'managedStorage:onUserDelete': 'purge', 'managedStorage:retentionDays': 0 })), { onUserDelete: 'keep', retentionDays: null });
    assert.deepEqual(describeManagedRetentionConfig(config({ 'managedStorage:onUserDelete': 'keep', 'managedStorage:retentionDays': null })).problems, []);
    const problems = describeManagedRetentionConfig(config({ 'managedStorage:onUserDelete': 'purge', 'managedStorage:retentionDays': 1.5 })).problems;
    assert.deepEqual(problems.map((p) => p.path.join('.')), ['managedStorage.onUserDelete', 'managedStorage.retentionDays']);
    for (const days of [0, -3, '30']) {
      assert.equal(describeManagedRetentionConfig(config({ 'managedStorage:retentionDays': days })).problems.length, 1, JSON.stringify(days));
    }
  });
});

describe('[MGW] retention pass of the retained managed data', () => {
  const NOW = 1800000000;

  function seeded () {
    const store = memoryStore();
    for (const [id, daysAgo] of [['old-a', 40], ['old-live', 35], ['old-b', 31], ['recent', 10]]) {
      store.records.set(id, { userId: id, deletedAt: NOW - daysAgo * DAY });
      store.data.set(id, { streams: 1, events: 2 });
    }
    return store;
  }

  it('[MGW1] purges the records older than the period, data and record; keeps the rest; skips live ids', async () => {
    const store = seeded();
    const purgedSeen = [];
    const { purged, skippedLive } = await purgeExpiredRetained(store, {
      retentionDays: 30,
      now: NOW,
      isLive: async (id) => id === 'old-live',
      onPurged: async (p) => { purgedSeen.push(p); }
    });
    assert.deepEqual(purged.map((p) => p.userId), ['old-a', 'old-b']);
    assert.deepEqual(purgedSeen, purged);
    assert.deepEqual(purged[0], { userId: 'old-a', deletedAt: NOW - 40 * DAY, streams: 1, events: 2 });
    assert.deepEqual(skippedLive, ['old-live']);
    assert.deepEqual([...store.records.keys()].sort(), ['old-live', 'recent']);
    assert.ok(store.data.has('old-live') && store.data.has('recent'));
  });

  it('[MGW2] no period (or an invalid one): nothing purged', async () => {
    for (const retentionDays of [null, 0, -1, 2.5]) {
      const store = seeded();
      const { purged } = await purgeExpiredRetained(store, { retentionDays, now: NOW, isLive: async () => false });
      assert.deepEqual(purged, [], String(retentionDays));
      assert.equal(store.records.size, 4);
    }
  });
});
