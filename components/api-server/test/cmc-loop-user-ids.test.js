/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [CMLU] The account ids the CMC retry loop, the member ledger pass and the
 * expired shared secrets scrub visit: the users index is listed at most once
 * per `LOOP_ACCOUNT_IDS_TTL_MS` (both passes call it every minute), the
 * erasure records are read at each call.
 */

/* global initTests, initCore, assert, cuid */

const { getUsersRepository } = require('business/src/users/index.ts');
const { getErasuresLocal } = require('business/src/auth/erasures.ts');
const { cmcLoopUserIds, resetCmcLoopUserIds, LOOP_ACCOUNT_IDS_TTL_MS } = require('api-server/src/methods/helpers/cmcMall.ts');

describe('[CMLU] cmcLoopUserIds', function () {
  let usersRepository, store, listed, getAll;
  const ids = ['cmlu-a-' + cuid(), 'cmlu-b-' + cuid()];

  before(async function () {
    await initTests();
    await initCore();
    usersRepository = await getUsersRepository();
    store = await getErasuresLocal();
    // The listing counted and fixed: only what the users index answers matters here.
    getAll = Object.getOwnPropertyDescriptor(usersRepository, 'getAllUsersIdAndName');
    listed = 0;
    usersRepository.getAllUsersIdAndName = async () => {
      listed++;
      return ids.map((id) => ({ id, username: id }));
    };
    resetCmcLoopUserIds();
  });

  after(async function () {
    if (getAll != null) Object.defineProperty(usersRepository, 'getAllUsersIdAndName', getAll);
    else delete usersRepository.getAllUsersIdAndName;
    resetCmcLoopUserIds();
    for (const id of ids) await store.delete(id);
  });

  it('[CMLU1] the users index is listed once across calls within the TTL, again after it; a reset lists it again', async function () {
    const t0 = Date.now();
    listed = 0;
    resetCmcLoopUserIds();
    assert.deepStrictEqual(await cmcLoopUserIds({ now: t0 }), ids);
    assert.deepStrictEqual(await cmcLoopUserIds({ now: t0 + LOOP_ACCOUNT_IDS_TTL_MS - 1 }), ids);
    assert.strictEqual(listed, 1, 'one listing within the TTL');
    // Concurrent first calls share one listing.
    resetCmcLoopUserIds();
    await Promise.all([cmcLoopUserIds({ now: t0 }), cmcLoopUserIds({ now: t0 })]);
    assert.strictEqual(listed, 2, 'one listing for two concurrent calls');
    await cmcLoopUserIds({ now: t0 + LOOP_ACCOUNT_IDS_TTL_MS });
    assert.strictEqual(listed, 3, 'listed again once the TTL is over');
    resetCmcLoopUserIds();
    await cmcLoopUserIds({ now: t0 + LOOP_ACCOUNT_IDS_TTL_MS + 1 });
    assert.strictEqual(listed, 4, 'listed again after a reset');
  });

  it('[CMLU2] an account being erased is left out at once, even from a kept list; back once its record is gone', async function () {
    const t0 = Date.now();
    resetCmcLoopUserIds();
    assert.deepStrictEqual(await cmcLoopUserIds({ now: t0 }), ids, 'fixture: both listed and kept');
    const before = listed;
    const now = Date.now();
    assert.ok(await store.insertIfAbsent({ userId: ids[0], username: ids[0], trigger: 'test', startedAt: now, updatedAt: now, doneSteps: [], seriesNamespaces: null, attempts: 1, lastError: null }));
    assert.deepStrictEqual(await cmcLoopUserIds({ now: t0 + 1 }), [ids[1]], 'the erasing account is not visited');
    await store.delete(ids[0]);
    assert.deepStrictEqual(await cmcLoopUserIds({ now: t0 + 2 }), ids);
    assert.strictEqual(listed, before, 'from the kept list, the erasures read at each call');
  });
});
