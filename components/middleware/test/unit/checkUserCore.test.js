/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { default: checkUserCore } = require('../../src/checkUserCore.ts');
const { RoutingMissBudget, readUnknownNamesPerMinute, UNKNOWN_NAMES_PER_CLIENT_PER_MINUTE_DEFAULT } = require('../../src/routingMissBudget.ts');

/**
 * [CUCB] Wrong-core check (multi-core): routing answers come from the
 * per-process routing cache, and a client whose lookups keep finding no
 * account is refused uncached lookups for the rest of the minute.
 */

function makePlatform (cores) {
  const cache = new Map();
  const platform = {
    isSingleCore: false,
    coreId: 'core-a',
    reads: 0,
    coreIdToUrl: (id) => 'https://' + id + '.example',
    async getUserCore () { throw new Error('the routing check must use the routing read'); },
    async getUserCoreForRouting (name) {
      platform.reads++;
      const core = cores[name] ?? null;
      cache.set(name, core);
      return core;
    },
    peekUserCoreForRouting (name) { return cache.has(name) ? cache.get(name) : undefined; }
  };
  return platform;
}

function request (username, ip = '198.51.100.7') {
  return { params: { username }, socket: { remoteAddress: ip }, headers: {} };
}

function response () {
  const res = { statusCode: null, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

async function run (req) {
  const res = response();
  let nextArg = 'not called';
  await checkUserCore(req, res, (arg) => { nextArg = arg; });
  return { res, nextArg };
}

describe('[CUCB] wrong-core check: routing cache and per-client miss budget', function () {
  afterEach(() => checkUserCore._resetPlatformCache());

  it('[CUCB1] uses the routing read and the cache; another core answers 421, this core or an unknown name passes on', async function () {
    const platform = makePlatform({ alice: 'core-b', bob: 'core-a' });
    checkUserCore._setPlatformForTests(platform);
    const wrong = await run(request('alice'));
    assert.equal(wrong.res.statusCode, 421);
    assert.equal(wrong.res.body.error.coreUrl, 'https://core-b.example');
    assert.equal((await run(request('bob'))).nextArg, undefined);
    assert.equal((await run(request('nobody'))).nextArg, undefined);
    assert.equal((await run(request('alice'))).res.statusCode, 421);
    assert.equal(platform.reads, 3, 'the second alice came from the cache');
  });

  it('[CUCB2] past the budget of unknown names a client gets 429 for uncached names; cached names and other clients go on', async function () {
    const platform = makePlatform({ alice: 'core-b', bob: 'core-a' });
    checkUserCore._setPlatformForTests(platform);
    await run(request('alice'));
    for (let i = 0; i < UNKNOWN_NAMES_PER_CLIENT_PER_MINUTE_DEFAULT; i++) {
      assert.equal((await run(request('random' + i))).nextArg, undefined);
    }
    const readsBefore = platform.reads;
    const refused = await run(request('random-next'));
    assert.equal(refused.nextArg?.id, 'too-many-requests', String(refused.nextArg));
    assert.equal(platform.reads, readsBefore, 'a refused lookup costs no read');
    assert.equal((await run(request('alice'))).res.statusCode, 421, 'a cached name still answers');
    assert.equal((await run(request('random0'))).nextArg, undefined, 'a cached miss still passes on');
    assert.equal((await run(request('bob', '203.0.113.9'))).nextArg, undefined, 'another client is not affected');
  });

  it('[CUCB3] an IPv6 client counts by its /64', async function () {
    const platform = makePlatform({});
    checkUserCore._setPlatformForTests(platform);
    for (let i = 0; i < UNKNOWN_NAMES_PER_CLIENT_PER_MINUTE_DEFAULT; i++) {
      await run(request('v6-' + i, '2001:db8:1:2::' + (i + 1).toString(16)));
    }
    const refused = await run(request('v6-next', '2001:db8:1:2:ffff::1'));
    assert.equal(refused.nextArg?.id, 'too-many-requests');
    assert.equal((await run(request('v6-other', '2001:db8:1:3::1'))).nextArg, undefined);
  });

  it('[CUCB4] the budget window, its bound and its defaults; 0 turns it off', function () {
    const budget = new RoutingMissBudget({ maxClients: 10 });
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) budget.countMiss('c', t);
    assert.equal(budget.retryAfter('c', 3, t + 1000), 59);
    assert.equal(budget.retryAfter('c', 4, t + 1000), null);
    assert.equal(budget.retryAfter('c', 0, t + 1000), null);
    assert.equal(budget.retryAfter('c', 3, t + 60_000), null, 'the window ended');
    for (let i = 0; i < 100; i++) budget.countMiss('client-' + i, t + i * 61_000);
    assert.ok(budget.size <= 10, String(budget.size));
    assert.equal(readUnknownNamesPerMinute(() => undefined), 60);
    assert.equal(readUnknownNamesPerMinute(() => 0), 0);
    assert.equal(readUnknownNamesPerMinute(() => -5), 60);
  });

  it('[CUCB6] another core with no usable url (none, or this core\'s own in any spelling) answers 421 without a coreUrl', async function () {
    for (const bad of ['', 'null/', 'https://core-a.example/', 'HTTPS://Core-A.Example:443', 'https://core-a.example:443/', 'https://configured.example/']) {
      const platform = makePlatform({ alice: 'core-b' });
      platform.coreUrl = 'https://Configured.example';
      platform.coreIdToUrl = (id) => id === 'core-b' ? bad : 'https://core-a.example/';
      checkUserCore._setPlatformForTests(platform);
      const { res } = await run(request('alice'));
      assert.equal(res.statusCode, 421, bad);
      assert.equal(res.body.error.id, 'wrong-core', bad);
      assert.equal('coreUrl' in res.body.error, false, bad);
    }
    const platform = makePlatform({ alice: 'core-b' });
    platform.coreIdToUrl = (id) => id === 'core-b' ? 'https://core-a.example:8443/' : 'https://core-a.example/';
    checkUserCore._setPlatformForTests(platform);
    assert.equal((await run(request('alice'))).res.body.error.coreUrl, 'https://core-a.example:8443/', 'another port is another core');
  });

  it('[CUCB5] a platform that fails to initialise once is tried again by the next request', async function () {
    require('test-helpers/src/api-server-tests-config.ts'); // the platform module logs at load
    const { platform } = require('platform');
    const working = makePlatform({ alice: 'core-b' });
    let calls = 0;
    // an own property, hiding the class method, removed below
    platform.init = async () => {
      calls++;
      if (calls === 1) throw new Error('platform store unreachable');
      return working;
    };
    try {
      checkUserCore._resetPlatformCache();
      assert.equal((await run(request('alice'))).nextArg?.message, 'platform store unreachable');
      assert.equal((await run(request('alice'))).res.statusCode, 421);
      assert.equal((await run(request('alice'))).res.statusCode, 421);
      assert.equal(calls, 2, 'a success stays cached');
    } finally {
      delete platform.init;
    }
  });
});

describe('[SDCU] wrong-core check while the platform store does not answer (a core started on its boot cache)', function () {
  afterEach(() => checkUserCore._resetPlatformCache());

  function downPlatform () {
    const platform = makePlatform({});
    platform.getUserCoreForRouting = async () => { throw Object.assign(new Error('rqlite query got no result'), { name: 'RqliteNoAnswerError' }); };
    return platform;
  }

  const START = { PRYV_STORE_DOWN_START: '2026-12-23T10:00:00.000Z' };
  let previous = null;
  let warnings = [];
  /** The fallback's inputs: the worker environment `env`, an index holding `local` (or throwing). */
  function deps (env, lookup = async (name) => name === 'local' ? 'user-id-of-local' : null) {
    warnings = [];
    const p = checkUserCore._setStoreDownFallbackForTests({ env: () => env, localUserId: lookup, warn: (m) => warnings.push(m) });
    if (previous == null) previous = p;
  }
  afterEach(() => { if (previous != null) checkUserCore._setStoreDownFallbackForTests(previous); previous = null; });

  it('[SDCU1] a worker of a start on the boot cache: an account of this core\'s users index passes on (one warning); another name gets the store error (503)', async () => {
    checkUserCore._setPlatformForTests(downPlatform());
    deps(START);
    assert.equal((await run(request('local'))).nextArg, undefined, 'served here');
    assert.equal((await run(request('local'))).nextArg, undefined);
    assert.equal(warnings.length, 1, 'one warning per worker');
    assert.match(warnings[0], /served without the placement read/);
    assert.equal((await run(request('elsewhere'))).nextArg?.name, 'RqliteNoAnswerError');
    // an error that is not a missing answer is never covered
    const platform = makePlatform({});
    platform.getUserCoreForRouting = async () => { throw new Error('rqlite SQL error'); };
    checkUserCore._resetPlatformCache();
    checkUserCore._setPlatformForTests(platform);
    assert.match((await run(request('local'))).nextArg?.message ?? '', /SQL error/);
  });

  it('[SDCU2] the gate: outside a start on the boot cache (no variable, a garbage one), or when the index lookup fails, the store error (503) for a local account too', async () => {
    for (const [what, env, lookup] of [
      ['no variable', {}, undefined],
      ['an empty variable', { PRYV_STORE_DOWN_START: '' }, undefined],
      ['a garbage variable', { PRYV_STORE_DOWN_START: 'not-a-date' }, undefined],
      ['the lookup throws', START, async () => { throw new Error('index down'); }]
    ]) {
      checkUserCore._resetPlatformCache();
      checkUserCore._setPlatformForTests(downPlatform());
      deps(env, lookup);
      assert.equal((await run(request('local'))).nextArg?.name, 'RqliteNoAnswerError', what);
    }
  });

  it('[SDCU3] the fallback ends in a worker at its first answered routing read: a later no-answer gives the store error; an answer naming another core is a 421 for a local name', async () => {
    let down = true;
    const platform = makePlatform({ local: 'core-b' });
    const answered = platform.getUserCoreForRouting;
    platform.getUserCoreForRouting = async (name) => {
      if (down) throw Object.assign(new Error('rqlite query got no result'), { name: 'RqliteNoAnswerError' });
      return await answered(name);
    };
    checkUserCore._setPlatformForTests(platform);
    deps(START);
    assert.equal((await run(request('local'))).nextArg, undefined, 'served while the store does not answer');
    down = false;
    const wrong = await run(request('local'));
    assert.equal(wrong.res.statusCode, 421, 'an answer is never overridden');
    down = true;
    checkUserCore._resetPlatformCache();
    checkUserCore._setPlatformForTests(platform);
    platform.peekUserCoreForRouting = () => undefined;
    assert.equal((await run(request('local'))).nextArg?.name, 'RqliteNoAnswerError', 'off for good in this worker');
  });

  it('[SDCU4] a name the fallback refuses counts as a miss: a flood of unknown names meets the budget (429)', async () => {
    checkUserCore._setPlatformForTests(downPlatform());
    deps(START);
    for (let i = 0; i < UNKNOWN_NAMES_PER_CLIENT_PER_MINUTE_DEFAULT; i++) {
      assert.equal((await run(request('nobody' + i))).nextArg?.name, 'RqliteNoAnswerError');
    }
    assert.equal((await run(request('nobody-next'))).nextArg?.id, 'too-many-requests');
  });
});
