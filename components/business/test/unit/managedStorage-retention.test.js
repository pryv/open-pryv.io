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
 * [MGO] the orphan pass (`adoptOrphans`): managed data of no account,
 * record nor erasure in progress adopted into retention on its second
 * sighting, never purged for looking orphaned.
 */

import assert from 'node:assert/strict';
import {
  settleManagedData, purgeExpiredRetained, managedRetentionConfig, describeManagedRetentionConfig, adoptOrphans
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
    async purgeUser (userId) { calls.push(['purgeUser', userId]); data.delete(userId); records.delete(userId); },
    // An id with an entry in `data` holds rows (counts 0: deletion records only).
    async listUserIdsWithData ({ after = null, limit = 1000 } = {}) {
      return [...data.keys()].sort().filter((id) => after == null || id > after).slice(0, limit);
    }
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

describe('[MGO] orphan pass of the managed data', () => {
  const NOW = 1800000000;
  const LEDGER = Object.freeze({ deletedAt: 1700000000, usernameHash: 'a'.repeat(64), usernameHashKeyId: 'k7654321', coreId: 'core-b' });

  /** A store and the pass's dependencies: `live` accounts, `erasing` ids, `ledger` rows. */
  function setup ({ live = [], erasing = [], ledger = {}, liveAtRecheck = [] } = {}) {
    const store = memoryStore();
    const state = { candidates: new Set() };
    const adoptedSeen = [];
    const deps = {
      state,
      listLiveIds: async () => live,
      isLive: async (id) => live.includes(id) || liveAtRecheck.includes(id),
      erasureInProgress: async (id) => erasing.includes(id),
      ledgerFacts: async (id) => ledger[id] ?? null,
      isIdForm: (id) => /^[A-Za-z0-9_-]{3,100}$/.test(id),
      coreId: 'core-a',
      now: NOW,
      onAdopted: async (a) => { adoptedSeen.push(a); }
    };
    return { store, state, deps, adoptedSeen, pass: () => adoptOrphans(store, deps) };
  }

  it('[MGO1] adopts an orphan on its second sighting only: a record (adoption time, this core, no name hash, origin orphan), the data kept', async () => {
    const { store, state, pass, adoptedSeen } = setup();
    store.data.set('orph1', { streams: 2, events: 5 });
    let result = await pass();
    assert.deepEqual(result.firstSightings, ['orph1']);
    assert.deepEqual(result.adopted, []);
    assert.equal(store.records.size, 0, 'nothing written on the first sighting');
    assert.deepEqual([...state.candidates], ['orph1']);
    result = await pass();
    assert.deepEqual(result.adopted, [{ userId: 'orph1', deletedAt: NOW, deletedAtSource: 'adoption', streams: 2, events: 5 }]);
    assert.deepEqual(adoptedSeen, result.adopted);
    assert.deepEqual(store.records.get('orph1'), {
      userId: 'orph1', deletedAt: NOW, coreId: 'core-a', usernameHash: null, usernameHashKeyId: null, origin: 'orphan', deletedAtSource: 'adoption'
    });
    assert.deepEqual(store.data.get('orph1'), { streams: 2, events: 5 }, 'never purged');
    assert.deepEqual(store.calls, [['retainUser', 'orph1']]);
    assert.equal(state.candidates.size, 0);
    // a third pass: it has a record now, nothing more happens
    result = await pass();
    assert.deepEqual([result.adopted, result.firstSightings], [[], []]);
  });

  it('[MGO2] skips live ids, retained ids and ids with an erasure in progress, pass after pass', async () => {
    const { store, pass } = setup({ live: ['alive1'], erasing: ['erasing1'] });
    for (const id of ['alive1', 'kept1', 'erasing1']) store.data.set(id, { streams: 1, events: 1 });
    store.records.set('kept1', { userId: 'kept1', deletedAt: 5 });
    for (let i = 0; i < 3; i++) {
      const result = await pass();
      assert.deepEqual([result.adopted, result.firstSightings, result.cleaned], [[], [], []]);
    }
    assert.deepEqual(store.calls, []);
    assert.deepEqual(store.records.get('kept1'), { userId: 'kept1', deletedAt: 5 });
  });

  it('[MGO3] liveness read again before adopting: live or unreadable, skipped (and no longer a candidate)', async () => {
    const { store, state, deps, pass } = setup({ liveAtRecheck: ['back1'] });
    store.data.set('back1', { streams: 1, events: 0 });
    store.data.set('unread1', { streams: 1, events: 0 });
    await pass();
    deps.isLive = async (id) => {
      if (id === 'unread1') throw new Error('users index unreachable');
      return id === 'back1';
    };
    const result = await pass();
    assert.deepEqual(result.adopted, []);
    assert.equal(store.records.size, 0);
    assert.equal(state.candidates.size, 0);
  });

  it('[MGO4] a failed read of the accounts ends the pass: nothing written, the candidates kept', async () => {
    const { store, state, deps, pass } = setup();
    store.data.set('orph4', { streams: 1, events: 1 });
    await pass();
    deps.listLiveIds = async () => { throw new Error('users index unreachable'); };
    await assert.rejects(pass(), /users index unreachable/);
    assert.equal(store.records.size, 0);
    assert.deepEqual([...state.candidates], ['orph4']);
  });

  it('[MGO5] an erasure ledger record gives `deletedAt`, the name hash and the core', async () => {
    const { store, pass } = setup({ ledger: { orph5: LEDGER } });
    store.data.set('orph5', { streams: 1, events: 2 });
    await pass();
    const result = await pass();
    assert.equal(result.adopted[0].deletedAtSource, 'ledger');
    assert.deepEqual(store.records.get('orph5'), {
      userId: 'orph5', deletedAt: LEDGER.deletedAt, coreId: 'core-b', usernameHash: LEDGER.usernameHash, usernameHashKeyId: 'k7654321', origin: 'orphan', deletedAtSource: 'ledger'
    });
  });

  it('[MGO6] an id holding deletion records only is cleaned, no record, no trail', async () => {
    const { store, pass, adoptedSeen } = setup();
    store.data.set('empty6', { streams: 0, events: 0 });
    await pass();
    const result = await pass();
    assert.deepEqual(result.cleaned, ['empty6']);
    assert.deepEqual(store.calls, [['purgeUser', 'empty6']]);
    assert.equal(store.records.size, 0);
    assert.deepEqual(adoptedSeen, []);
  });

  it('[MGO7] a check that fails skips the id for the pass; ids of another form are never adopted; pages through the store', async () => {
    const { store, deps, pass } = setup();
    for (const id of ['p1', 'p2x', 'p3x', 'p4x', 'p5x', 'p6x']) store.data.set(id, { streams: 1, events: 1 });
    deps.pageSize = 2;
    let failErasures = true;
    let failLedger = true;
    deps.erasureInProgress = async (id) => { if (id === 'p3x' && failErasures) throw new Error('erasures unreadable'); return false; };
    deps.ledgerFacts = async (id) => { if (id === 'p4x' && failLedger) throw new Error('ledger unreadable'); return null; };
    let result = await pass();
    assert.deepEqual(result.firstSightings, ['p2x', 'p4x', 'p5x', 'p6x'], 'every page walked, `p1` (too short) never a candidate');
    assert.deepEqual(result.unchecked, ['p3x']);
    failErasures = false;
    result = await pass();
    assert.deepEqual(result.adopted.map((a) => a.userId), ['p2x', 'p5x', 'p6x']);
    assert.deepEqual(result.unchecked, ['p4x'], 'the ledger read failed: tried again next pass');
    assert.deepEqual(result.firstSightings, ['p3x']);
    failLedger = false;
    result = await pass();
    assert.deepEqual(result.adopted.map((a) => a.userId), ['p3x', 'p4x']);
    assert.ok(!store.records.has('p1'));
  });
});
