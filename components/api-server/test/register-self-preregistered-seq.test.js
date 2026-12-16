/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [RSPR] a joining core is opened to new accounts by its own start: the join
 * acknowledgement leaves its pre-registered row unavailable, and
 * `Platform.registerSelf` (run once the core's storages, so its Raft join,
 * are up) is what turns that row into a joined, available one, unless an
 * administrator closed it meanwhile.
 */

/* global initTests, initCore, assert */

describe('[RSPR] registerSelf over a pre-registered core-info row', function () {
  this.timeout(60000);
  let db, platform, coreId;

  before(async function () {
    await initTests();
    await initCore();
    db = require('storages').platformDB;
    platform = require('platform').platform;
    coreId = platform.coreId;
  });

  after(async () => {
    // This core's row as its files say.
    await db.setCoreInfo(coreId, { ...(await db.getCoreInfo(coreId)), closed: undefined });
    await platform.registerSelf();
  });

  /** The row `new-core` writes (DnsRegistration.registerNewCore), as the ack now leaves it. */
  async function preRegistered (extra = {}) {
    const own = await db.getCoreInfo(coreId);
    await db.setCoreInfo(coreId, { id: coreId, ip: own?.ip ?? null, url: own?.url ?? null, hosting: own?.hosting ?? null, available: false, ...extra });
  }

  it('[RSPR1] a pre-registered (acked, unavailable) row ends joined and available; an administrator\'s closure set on it is kept', async () => {
    await preRegistered();
    const before = await db.getCoreInfo(coreId);
    assert.equal(before.available, false);
    assert.equal(before.release, undefined, 'a pre-registered row has no release');

    await platform.registerSelf();
    const opened = await db.getCoreInfo(coreId);
    assert.equal(opened.available, true, JSON.stringify(opened));
    assert.equal(typeof opened.release, 'string', 'joined: the start wrote its release');
    assert(opened.release.length > 0);

    const closed = { at: 1, by: 'admin-key' };
    await preRegistered({ closed });
    await platform.registerSelf();
    const stillClosed = await db.getCoreInfo(coreId);
    assert.equal(stillClosed.available, false, JSON.stringify(stillClosed));
    assert.deepEqual(stillClosed.closed, closed);
    assert.equal(typeof stillClosed.release, 'string');
  });
});
