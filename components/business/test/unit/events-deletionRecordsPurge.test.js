/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { purgeEventDeletionRecords, readEventDeletionRetentionDays, eventDeletionRetentionProblems, RECORDS_PER_BATCH, RETENTION_KEY } =
  require('../../src/events/deletionRecordsPurge.ts');

const DAY = 24 * 3600;
const NOW = 1_000_000_000;

/** In-memory local store: deletion times per account, the two calls the purge makes. */
function fakeStore (deletedByUser, calls = []) {
  return {
    async usersWithLocalDeletionsBefore (ids, before) {
      calls.push(['find', ids.length]);
      return ids.filter((id) => (deletedByUser[id] || []).some((d) => d < before));
    },
    async removeLocalDeletionsBefore (userId, before, limit) {
      const all = deletedByUser[userId] || [];
      const due = all.filter((d) => d < before).sort((a, b) => a - b).slice(0, limit);
      deletedByUser[userId] = all.filter((d) => !due.includes(d));
      calls.push(['remove', userId, limit, due.length]);
      return { records: due.length, versions: due.length * 2 };
    }
  };
}

const run = (store, userIds, extra = {}) => purgeEventDeletionRecords({ store, listUserIds: async () => userIds, retentionDays: 30, now: () => NOW, ...extra });

describe('[EDRP] event deletion records purge', function () {
  it('[EDR1] removes the records past the retention only, visiting only the accounts that hold one', async function () {
    const rows = { u1: [NOW - 40 * DAY, NOW - 31 * DAY, NOW - 29 * DAY], u2: [NOW - DAY], u3: [] };
    const calls = [];
    const r = await run(fakeStore(rows, calls), ['u1', 'u2', 'u3']);
    assert.deepEqual(r, { accounts: 3, users: 1, records: 2, versions: 4, failed: 0, capped: false, unsupported: false });
    assert.deepEqual(rows.u1, [NOW - 29 * DAY]);
    assert.deepEqual(rows.u2, [NOW - DAY]);
    assert.deepEqual(calls.filter((c) => c[0] === 'remove').map((c) => c[1]), ['u1'], 'only the account holding one is visited');
  });

  it('[EDR2] the key condition: a record deleted exactly at the cutoff stays, one a second before goes', async function () {
    const cutoff = NOW - 30 * DAY;
    const rows = { u1: [cutoff, cutoff - 1] };
    const r = await run(fakeStore(rows), ['u1']);
    assert.equal(r.records, 1);
    assert.deepEqual(rows.u1, [cutoff]);
  });

  it('[EDR3] removes in batches until fewer come back; stops at the pass limit', async function () {
    const many = Array.from({ length: RECORDS_PER_BATCH * 2 + 7 }, (_, i) => NOW - 40 * DAY - i);
    const calls = [];
    const r = await run(fakeStore({ u1: [...many] }, calls), ['u1']);
    assert.equal(r.records, many.length);
    assert.deepEqual(calls.filter((c) => c[0] === 'remove').map((c) => c[3]), [RECORDS_PER_BATCH, RECORDS_PER_BATCH, 7]);
    const rows = { u1: [...many], u2: [NOW - 40 * DAY] };
    const capped = await run(fakeStore(rows), ['u1', 'u2'], { maxRecords: 600 });
    assert.deepEqual([capped.records, capped.capped, rows.u2.length], [600, true, 1], 'the rest at the next pass');
  });

  it('[EDR7] exactly the pass limit removed: capped only when a record past the retention is left', async function () {
    // the last account holds exactly the limit: nothing left, no pass after
    const calls = [];
    const rows = { u1: [NOW - 40 * DAY, NOW - 41 * DAY], u2: [NOW - DAY] };
    const exact = await run(fakeStore(rows, calls), ['u1', 'u2'], { maxRecords: 2 });
    assert.deepEqual([exact.records, exact.capped, exact.users], [2, false, 1], JSON.stringify(exact));
    assert.deepEqual(calls.filter((c) => c[0] === 'remove').length, 1, 'no empty batch asked');
    // the limit reached on an account emptied by it while another still holds one
    const more = { u1: [NOW - 40 * DAY, NOW - 41 * DAY], u2: [NOW - 40 * DAY] };
    const left = await run(fakeStore(more), ['u1', 'u2'], { maxRecords: 2 });
    assert.deepEqual([left.records, left.capped, more.u2.length], [2, true, 1], JSON.stringify(left));
    // the same account still holds one
    const same = { u1: [NOW - 40 * DAY, NOW - 41 * DAY, NOW - 42 * DAY] };
    assert.equal((await run(fakeStore(same), ['u1'], { maxRecords: 2 })).capped, true);
    // a store that cannot tell, or a lookup that fails: capped (another pass looks)
    const blind = { ...fakeStore({ u1: [NOW - 40 * DAY, NOW - 41 * DAY] }), usersWithLocalDeletionsBefore: async () => null };
    assert.equal((await run(blind, ['u1'], { maxRecords: 2 })).capped, true);
    let asked = 0;
    const flaky = fakeStore({ u1: [NOW - 40 * DAY, NOW - 41 * DAY] });
    const find = flaky.usersWithLocalDeletionsBefore;
    flaky.usersWithLocalDeletionsBefore = async (...args) => { if (asked++ > 0) throw new Error('edr7'); return find(...args); };
    assert.equal((await run(flaky, ['u1'], { maxRecords: 2 })).capped, true);
    // accounts past the first batch of a thousand are asked about too
    const ids = Array.from({ length: 1500 }, (_, i) => 'a' + i);
    const far = Object.fromEntries(ids.map((id) => [id, []]));
    far.a0 = [NOW - 40 * DAY, NOW - 41 * DAY];
    far.a1200 = [NOW - 40 * DAY];
    const r = await run(fakeStore(far), ids, { maxRecords: 2 });
    assert.deepEqual([r.records, r.capped], [2, true], JSON.stringify(r));
  });

  it('[EDR4] a store that cannot tell, or a failed lookup: every account of the batch is visited', async function () {
    const rows = { u1: [NOW - 40 * DAY], u2: [NOW - 40 * DAY] };
    const blind = { ...fakeStore(rows), usersWithLocalDeletionsBefore: async () => null };
    assert.equal((await run(blind, ['u1', 'u2'])).records, 2);
    rows.u1 = [NOW - 40 * DAY];
    const warned = [];
    const failing = { ...fakeStore(rows), usersWithLocalDeletionsBefore: async () => { throw new Error('edr4 lookup'); } };
    const r = await run(failing, ['u1', 'u2'], { logger: { warn: (m) => warned.push(m) } });
    assert.deepEqual([r.records, r.failed], [1, 0]);
    assert.equal(warned.length, 1);
  });

  it('[EDR5] a failed removal is counted and the pass goes on; a store without the removal is reported', async function () {
    const rows = { u1: [NOW - 40 * DAY], u2: [NOW - 40 * DAY] };
    const store = fakeStore(rows);
    const remove = store.removeLocalDeletionsBefore;
    store.removeLocalDeletionsBefore = async (userId, ...rest) => { if (userId === 'u1') throw new Error('edr5'); return remove(userId, ...rest); };
    const r = await run(store, ['u1', 'u2'], { logger: { warn: () => {} } });
    assert.deepEqual([r.records, r.failed, r.users], [1, 1, 1]);
    const none = { usersWithLocalDeletionsBefore: async (ids) => ids, removeLocalDeletionsBefore: async () => null };
    assert.equal((await run(none, ['u1'])).unsupported, true);
  });

  it('[EDR6] the retention setting: 0 or absent is off; a value that is not a number of days from 0 to 36500 is refused', async function () {
    const reader = (v) => ({ get: (k) => (k === RETENTION_KEY ? v : undefined) });
    for (const off of [0, null, undefined]) assert.equal(readEventDeletionRetentionDays(reader(off)), null);
    for (const on of [1, 30, 36500]) assert.equal(readEventDeletionRetentionDays(reader(on)), on);
    for (const bad of [-1, 36501, '30', true, NaN, 0.5, 1e-9]) {
      assert.throws(() => readEventDeletionRetentionDays(reader(bad)), /versioning\.deletionRecords\.retentionDays/);
      assert.equal(eventDeletionRetentionProblems(reader(bad)).length, 1);
    }
    await assert.rejects(run(fakeStore({}), [], { retentionDays: 0 }));
  });
});
