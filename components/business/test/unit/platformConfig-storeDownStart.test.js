/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [KRSD] a master started while the platform store does not answer: the
 * state, the worker environment and the re-check of the key root
 * (platformConfig/storeDownStart.ts). The master's whole path is in
 * api-server's master-store-down-seq.test.js ([SDMS]).
 */

const assert = require('node:assert/strict');
const sds = require('business/src/platformConfig/storeDownStart.ts');

const noAnswer = () => Object.assign(new Error('rqlite query got no result'), { name: 'RqliteNoAnswerError' });
const mismatch = () => Object.assign(new Error('key root: the key root of this core is not the one this platform\'s data was written under.'), { name: 'KeyRootMismatchError' });
// No cache file: the removal of the mark has nothing to do.
const config = { get: () => undefined, getLocal: (p) => p === 'platform:configStore:cacheFile' ? false : undefined };

function recorder () {
  const lines = { info: [], warn: [], error: [] };
  return { lines, logger: { info: (m) => lines.info.push(m), warn: (m) => lines.warn.push(m), error: (m) => lines.error.push(m) } };
}

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('[KRSD] a master started without the platform store: the state and the re-check of its key root', function () {
  afterEach(() => sds.resetStoreDownStartForTests());

  it('[KRSD1] the state: entered with the KEY ROOT NOT CHECKED warning, the workers forked meanwhile told when, a worker reads it back', () => {
    assert.equal(sds.storeDownStartActive(), false);
    assert.deepEqual(sds.storeDownWorkerEnv(), { PRYV_STORE_DOWN_START: '' });
    const { lines, logger } = recorder();
    sds.beginStoreDownStart(logger, Date.parse('2026-12-23T10:00:00Z'));
    assert.equal(sds.storeDownStartActive(), true);
    assert.match(lines.warn[0], /KEY ROOT NOT CHECKED: the platform store did not answer/);
    assert.match(lines.warn[0], /key root last checked never/);
    const env = sds.storeDownWorkerEnv();
    assert.equal(env.PRYV_STORE_DOWN_START, '2026-12-23T10:00:00.000Z');
    assert.equal(sds.workerStoreDownSince(env), Date.parse('2026-12-23T10:00:00Z'));
    assert.equal(sds.workerStoreDownSince({}), null);
    assert.equal(sds.workerStoreDownSince({ PRYV_STORE_DOWN_START: 'garbage' }), null);
  });

  it('[KRSD2] no answer keeps waiting; a match ends the state once (onMatch, one info line), the timers stopped', async () => {
    sds.beginStoreDownStart(recorder().logger);
    const { lines, logger } = recorder();
    let answers = 3;
    let matched = 0;
    const recheck = sds.startRecheck({
      config,
      check: async () => { if (answers-- > 0) throw noAnswer(); return 'match'; },
      onMatch: () => { matched++; },
      onRefused: () => assert.fail('refused'),
      logger,
      intervalMs: 10
    });
    await tick(150);
    await recheck.idle();
    assert.equal(matched, 1);
    assert.equal(sds.storeDownStartActive(), false);
    assert.equal(lines.info.filter((l) => /checked against the platform store/.test(l)).length, 1);
    assert.deepEqual(lines.error, [], 'no answer is not an error');
    recheck.trigger();
    await recheck.idle();
    assert.equal(matched, 1, 'never again');
    assert.deepEqual(sds.storeDownWorkerEnv(), { PRYV_STORE_DOWN_START: '' }, 'workers forked from now on start normally');
  });

  it('[KRSD3] a refusal: the FATAL line naming the time served without the check, onRefused once, no match later', async () => {
    sds.beginStoreDownStart(recorder().logger);
    const { lines, logger } = recorder();
    let refused = 0;
    const recheck = sds.startRecheck({
      config,
      check: async () => { throw mismatch(); },
      onMatch: () => assert.fail('matched'),
      onRefused: (err) => { refused++; assert.equal(err.name, 'KeyRootMismatchError'); },
      logger,
      intervalMs: 10
    });
    await tick(80);
    await recheck.idle();
    assert.equal(refused, 1);
    assert.match(lines.error[0], /^FATAL: key root: the key root of this core is not the one .* served \d+ minute\(s\) without the check\. Stopping\.$/);
  });

  it('[KRSD5] the store answers but the root could not be compared (a row this release does not read): the state ends without a verified check, no "checked" line', async () => {
    sds.beginStoreDownStart(recorder().logger);
    const { lines, logger } = recorder();
    const calls = [];
    const recheck = sds.startRecheck({
      config,
      check: async () => 'unreadable',
      onMatch: (ran, verified) => { calls.push(verified); },
      onRefused: () => assert.fail('refused'),
      logger,
      intervalMs: 10
    });
    await tick(60);
    await recheck.idle();
    assert.deepEqual(calls, [false]);
    assert.equal(lines.info.filter((l) => /checked against the platform store/.test(l)).length, 0);
    assert.match(lines.warn.join('\n'), /could not be compared with the platform's \(unreadable\)/);
    // and a match is a verified check
    sds.beginStoreDownStart(recorder().logger);
    const verified = [];
    const again = sds.startRecheck({ config, check: async () => 'match', onMatch: (ran, v) => { verified.push(v); }, onRefused: () => {}, logger: recorder().logger, intervalMs: 10 });
    await tick(60);
    await again.idle();
    assert.deepEqual(verified, [true]);
  });

  it('[KRSD6] an error that is no verdict: the attempts back off, each runs prepare (the table) first, the error is logged again after warnEveryMs and named in the repeated warning', async () => {
    sds.beginStoreDownStart(recorder().logger);
    const { lines, logger } = recorder();
    let calls = 0;
    let prepared = 0;
    const recheck = sds.startRecheck({
      config,
      prepare: async () => { prepared++; },
      check: async () => { calls++; throw new Error('rqlite SQL error: no such table: keyValue'); },
      onMatch: () => assert.fail('matched'),
      onRefused: () => assert.fail('refused'),
      logger,
      intervalMs: 10,
      maxBackoffMs: 80,
      warnEveryMs: 120
    });
    await tick(400);
    recheck.stop();
    await recheck.idle();
    assert.equal(prepared, calls, 'prepare before each attempt');
    assert.ok(calls >= 3 && calls <= 12, 'backed off: ' + calls + ' attempts in 400 ms at a 10 ms interval');
    assert.ok(lines.error.length >= 2, 'logged again after warnEveryMs: ' + lines.error.length);
    assert.match(lines.error[0], /the platform store answers but the key-root check fails .*no such table/);
    assert.match(lines.warn.join('\n'), /The platform store answers again, but the check fails: rqlite SQL error/);
  });

  it('[KRSD4] an error that is no verdict (credentials refused): logged, the check goes on, backed off; trigger attempts at once; the warning repeats', async () => {
    sds.beginStoreDownStart(recorder().logger);
    const { lines, logger } = recorder();
    let calls = 0;
    const recheck = sds.startRecheck({
      config,
      check: async () => { calls++; throw new Error('rqlite refused the credentials (HTTP 401)'); },
      onMatch: () => assert.fail('matched'),
      onRefused: () => assert.fail('refused'),
      logger,
      intervalMs: 60000,
      warnEveryMs: 20
    });
    recheck.trigger();
    await recheck.idle();
    assert.equal(calls, 1, 'trigger attempts without waiting for the timer');
    recheck.trigger();
    await recheck.idle();
    assert.equal(calls, 1, 'backed off after an error that is no verdict');
    assert.equal(lines.error.length, 1, 'logged once (until warnEveryMs)');
    assert.equal(sds.storeDownStartActive(), true, 'still unchecked: a serving core is not stopped on such an error');
    await tick(70);
    assert.ok(lines.warn.filter((l) => /KEY ROOT NOT CHECKED/.test(l)).length >= 2, 'the warning repeats');
    recheck.stop();
  });
});
