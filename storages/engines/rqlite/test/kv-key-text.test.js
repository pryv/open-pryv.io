/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { startPrivateRqlite } from '../../../test/helpers/privateRqlite.js';
const require = createRequire(import.meta.url);
require('test-helpers/src/api-server-tests-config.ts');
const assert = require('node:assert/strict');
const { DBrqlite } = require('../src/DBrqlite.ts');

const HIGH = '\ud800';
const LOW = '\udc00';
const EMOJI = '😀';

// The store keeps a lone UTF-16 surrogate in a key as U+FFFD, so `a\uD800`,
// `a\uDC00` and `a�` would name one row: every key operation refuses
// such a key before it reaches the store.
describe('[RQKS] rqlite keyValue: a key holding a lone UTF-16 surrogate', function () {
  this.timeout(60000);
  let rqlite, db;

  before(async function () {
    rqlite = await startPrivateRqlite(this, '[RQKS] rqlite keyValue keys');
    db = new DBrqlite(rqlite.url);
    await db.init();
  });

  after(async function () {
    if (rqlite != null) await rqlite.stop();
  });

  async function refused (promise, method) {
    await assert.rejects(promise, (err) => {
      assert.ok(err.message.startsWith(method + ': the key holds a lone UTF-16 surrogate'), err.message);
      return true;
    });
  }

  async function rowsWithReplacementChar () {
    return (await db.listAllPlatformKvEntries()).filter((r) => typeof r.key === 'string' && r.key.includes('�'));
  }

  it('[RQKS1] the platform key-value operations refuse it, high or low, and write nothing', async function () {
    for (const k of ['rqks/a' + HIGH, 'rqks/' + LOW + 'b']) {
      await refused(db.setPlatformKv(k, 'v'), 'setPlatformKv');
      await refused(db.setPlatformKvIfAbsent(k, 'v'), 'setPlatformKvIfAbsent');
      await refused(db.replacePlatformKvIfValue(k, 'v', 'w'), 'replacePlatformKvIfValue');
      await refused(db.replacePlatformKvIfValue(k, 'v', null), 'replacePlatformKvIfValue');
      await refused(db.getPlatformKv(k), 'getPlatformKv');
      await refused(db.deletePlatformKv(k), 'deletePlatformKv');
      await refused(db.listPlatformKvKeys(k), 'listPlatformKvKeys');
      await refused(db.listPlatformKvEntries(k), 'listPlatformKvEntries');
    }
    assert.deepEqual(await rowsWithReplacementChar(), []);
  });

  it('[RQKS2] the access-state operations refuse it and write nothing', async function () {
    const k = 'dpop-jti/rqks/a' + HIGH;
    const until = Date.now() + 60_000;
    await refused(db.setAccessState(k, { a: 1 }, until), 'access state');
    await refused(db.setAccessStateIfAbsent(k, { a: 1 }, until), 'access state');
    await refused(db.getAccessState(k), 'access state');
    await refused(db.consumeAccessState(k), 'access state');
    await refused(db.deleteAccessState(k), 'access state');
    await refused(db.deleteAccessStateIfValue(k, 'v'), 'access state');
    await refused(db.extendAccessStateIfValue(k, 'v', until), 'access state');
    await refused(db.listExpiredAccessStates('rqks/' + LOW), 'access state');
    assert.deepEqual(await rowsWithReplacementChar(), []);
  });

  it('[RQKS3] the windowed counters refuse it', async function () {
    await refused(db.bumpWindowedCounter('rqks/' + HIGH, 3, 60_000, Date.now()), 'bumpWindowedCounter');
    await refused(db.releaseWindowedCounter('rqks/' + HIGH), 'releaseWindowedCounter');
  });

  it('[RQKS5] an expired row whose key holds U+FFFD (how the store kept a lone surrogate) is listed and swept without a throw', async function () {
    const k = 'rqks-sweep/a�';
    await db.setAccessState(k, { a: 1 }, Date.now() - 1000);
    const listed = await db.listExpiredAccessStates('rqks-sweep/');
    assert.deepEqual(listed.map((r) => r.key), [k]);
    const swept = await db.sweepExpiredAccessStates();
    assert.ok(swept.removed >= 1, JSON.stringify(swept));
    assert.deepEqual(await db.listExpiredAccessStates('rqks-sweep/'), []);
  });

  it('[RQKS4] a key with an emoji, or with U+FFFD itself, is one key of its own', async function () {
    assert.equal(await db.setPlatformKvIfAbsent('rqks/e' + EMOJI, 'emoji'), true);
    assert.equal(await db.setPlatformKvIfAbsent('rqks/e�', 'replacement'), true);
    assert.equal(await db.getPlatformKv('rqks/e' + EMOJI), 'emoji');
    assert.equal(await db.getPlatformKv('rqks/e�'), 'replacement');
    assert.equal(await db.setAccessStateIfAbsent('dpop-jti/rqks/' + EMOJI, { a: 1 }, Date.now() + 60_000), true);
    assert.equal(await db.setAccessStateIfAbsent('dpop-jti/rqks/' + EMOJI, { a: 1 }, Date.now() + 60_000), false);
    await db.deletePlatformKv('rqks/e' + EMOJI);
    await db.deletePlatformKv('rqks/e�');
    await db.deleteAccessState('dpop-jti/rqks/' + EMOJI);
  });
});
