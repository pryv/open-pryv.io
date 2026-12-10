/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [OAUTH-CS] OAuth2 — client_secret helpers (mint + verify).
 */

const assert = require('node:assert/strict');
const { mintSecret, verifySecret, authenticateClient } = require('../src/clientSecret.ts');
const cache = require('../src/clientSecretCache.ts');
const { encryption, concurrencyLimit } = require('utils');

/** Holds the only password-check slot until `release()`. */
function holdSlot () {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const held = encryption.withBcryptSlot(() => gate);
  return { release: () => { release(); return held; } };
}

/**
 * Runs `body` while the only password-check slot is held, with no queue: a
 * bcrypt comparison is refused for capacity, so a call that passes ran none.
 */
async function withoutBcrypt (body) {
  encryption.configureBcryptLimit({ concurrency: 1, queue: 0 });
  const slot = holdSlot();
  try {
    return await body();
  } finally {
    await slot.release();
    encryption.configureBcryptLimit(null);
  }
}

const isCapacityRefusal = (err) => concurrencyLimit.isCapacityRefusal(err);
const secretClient = (hash, extra = {}) => ({ tokenEndpointAuthMethod: 'client_secret_basic', clientSecretHash: hash, ...extra });
const check = (client, presentedSecret, { clientId = 'rs-one', now } = {}) => authenticateClient({ client, clientId, presentedSecret, now });

describe('[OAUTH-CS] client_secret helpers', () => {
  it('[OCS1] mintSecret returns plaintext + hash; round-trip verifies', async () => {
    const { plaintext, hash } = await mintSecret();
    assert.equal(typeof plaintext, 'string');
    assert.equal(typeof hash, 'string');
    assert.ok(plaintext.length >= 32, 'plaintext should be at least 32 base64url chars (~256 bits)');
    assert.match(plaintext, /^[A-Za-z0-9_-]+$/, 'plaintext should be base64url-safe');
    assert.equal(await verifySecret(plaintext, hash), true);
  });

  it('[OCS2] verifySecret rejects a wrong plaintext', async () => {
    const { plaintext, hash } = await mintSecret();
    assert.equal(await verifySecret(plaintext + 'x', hash), false);
  });

  it('[OCS3] verifySecret returns false (never throws) on empty inputs', async () => {
    const { hash } = await mintSecret();
    assert.equal(await verifySecret('', hash), false);
    assert.equal(await verifySecret('any', ''), false);
    assert.equal(await verifySecret(null, hash), false);
    assert.equal(await verifySecret('any', null), false);
  });

  it('[OCS4] verifySecret returns false on a malformed hash (bcrypt throws internally → swallowed)', async () => {
    assert.equal(await verifySecret('anything', 'not-a-real-bcrypt-hash'), false);
  });

  it('[OCS5] two mints produce different plaintexts (random)', async () => {
    const a = await mintSecret();
    const b = await mintSecret();
    assert.notEqual(a.plaintext, b.plaintext);
    assert.notEqual(a.hash, b.hash);
  });
});

describe('[OSK] successful client-secret checks remembered per process', function () {
  this.timeout(20000);
  let a, b;
  before(async () => {
    a = await mintSecret();
    b = await mintSecret();
  });
  beforeEach(() => cache._resetClientSecretCacheForTests());
  after(() => cache._resetClientSecretCacheForTests());

  it('[OSK1] the second check of the same valid secret runs no bcrypt comparison; the first does', async () => {
    const client = secretClient(a.hash);
    await assert.rejects(withoutBcrypt(() => check(client, a.plaintext)), isCapacityRefusal, 'a cold check needs bcrypt');
    assert.equal((await check(client, a.plaintext)).ok, true);
    assert.deepEqual(cache.clientSecretCacheStats(), { entries: 1, hits: 0, misses: 2, ttlSeconds: 300, maxEntries: 1000 });
    assert.equal((await withoutBcrypt(() => check(client, a.plaintext))).ok, true, 'answered without a slot');
    assert.equal(cache.clientSecretCacheStats().hits, 1);
  });

  it('[OSK2] a rotation without a window: the old secret is refused at the very next check, the new one accepted and remembered', async () => {
    assert.equal((await check(secretClient(a.hash), a.plaintext)).ok, true);
    const rotated = secretClient(b.hash);
    await assert.rejects(withoutBcrypt(() => check(rotated, a.plaintext)), isCapacityRefusal, 'not answered from the old entry');
    assert.deepEqual(await check(rotated, a.plaintext), { ok: false, status: 401, error: 'invalid_client', description: 'client authentication failed' });
    assert.equal((await check(rotated, b.plaintext)).ok, true);
    assert.equal((await withoutBcrypt(() => check(rotated, b.plaintext))).ok, true);
  });

  it('[OSK3] a rotation with a window: the old secret is accepted until the window ends, refused right after although its entry lives on', async () => {
    const t0 = Date.now();
    // Remembered while it was the current secret: its entry lives 300 s.
    assert.equal((await check(secretClient(a.hash), a.plaintext, { now: t0 })).ok, true);
    const rotated = secretClient(b.hash, { previousSecretHash: a.hash, previousSecretExpiresAt: t0 + 60e3 });
    assert.equal((await withoutBcrypt(() => check(rotated, a.plaintext, { now: t0 + 30e3 }))).ok, true, 'inside the window: remembered');
    await assert.rejects(withoutBcrypt(() => check(rotated, a.plaintext, { now: t0 + 60e3 })), isCapacityRefusal, 'window over: not from the entry');
    assert.equal((await check(rotated, a.plaintext, { now: t0 + 60e3 })).ok, false);
    // Checked through the window: remembered no longer than the window.
    cache._resetClientSecretCacheForTests();
    assert.equal((await check(rotated, a.plaintext, { now: t0 + 50e3 })).ok, true);
    assert.equal((await withoutBcrypt(() => check(rotated, a.plaintext, { now: t0 + 59e3 }))).ok, true);
    const longer = secretClient(b.hash, { previousSecretHash: a.hash, previousSecretExpiresAt: t0 + 3600e3 });
    await assert.rejects(withoutBcrypt(() => check(longer, a.plaintext, { now: t0 + 61e3 })), isCapacityRefusal, 'the entry ended with the window it was made in');
  });

  it('[OSK4] a wrong secret is never answered from the cache: each one runs bcrypt, also after a remembered right one', async () => {
    const client = secretClient(a.hash);
    assert.equal((await check(client, a.plaintext)).ok, true);
    await assert.rejects(withoutBcrypt(() => check(client, a.plaintext + 'x')), isCapacityRefusal);
    const start = cache.clientSecretCacheStats();
    for (let i = 0; i < 3; i++) assert.equal((await check(client, 'wrong-' + i)).ok, false);
    const end = cache.clientSecretCacheStats();
    assert.equal(end.misses - start.misses, 3, 'three wrong checks, three comparisons');
    assert.equal(end.hits, start.hits);
    assert.equal(end.entries, 1, 'no failure is remembered');
    assert.equal((await withoutBcrypt(() => check(client, a.plaintext))).ok, true, 'the right one still remembered');
  });

  it('[OSK5] the same secret presented under another client id is not found', async () => {
    const client = secretClient(a.hash);
    assert.equal((await check(client, a.plaintext, { clientId: 'rs-one' })).ok, true);
    await assert.rejects(withoutBcrypt(() => check(client, a.plaintext, { clientId: 'rs-two' })), isCapacityRefusal);
  });

  it('[OSK6] an entry lives the configured time from its check, not sliding', async () => {
    const client = secretClient(a.hash);
    const t0 = Date.now();
    assert.equal((await check(client, a.plaintext, { now: t0 })).ok, true);
    assert.equal((await withoutBcrypt(() => check(client, a.plaintext, { now: t0 + 299e3 }))).ok, true);
    await assert.rejects(withoutBcrypt(() => check(client, a.plaintext, { now: t0 + 300e3 })), isCapacityRefusal, 'a hit did not extend it');
    cache.configureClientSecretCache(10);
    assert.equal((await check(client, a.plaintext, { now: t0 })).ok, true);
    await assert.rejects(withoutBcrypt(() => check(client, a.plaintext, { now: t0 + 10e3 })), isCapacityRefusal);
  });

  it('[OSK7] at most 1000 entries, the oldest dropped first', () => {
    const now = Date.now();
    for (let i = 0; i <= 1000; i++) cache.rememberSecretCheck('client-' + i, a.hash, a.plaintext, now);
    assert.equal(cache.clientSecretCacheStats().entries, 1000);
    assert.equal(cache.cachedSecretCheck('client-0', [a.hash], a.plaintext, now), false, 'the oldest dropped');
    assert.equal(cache.cachedSecretCheck('client-1', [a.hash], a.plaintext, now), true);
    assert.equal(cache.cachedSecretCheck('client-1000', [a.hash], a.plaintext, now), true);
  });

  it('[OSK8] 0 turns it off (and empties it): every check runs bcrypt', async () => {
    const client = secretClient(a.hash);
    assert.equal((await check(client, a.plaintext)).ok, true);
    cache.configureClientSecretCache(0);
    assert.equal(cache.clientSecretCacheStats().entries, 0);
    assert.equal((await check(client, a.plaintext)).ok, true);
    await assert.rejects(withoutBcrypt(() => check(client, a.plaintext)), isCapacityRefusal);
    assert.deepEqual(cache.clientSecretCacheStats(), { entries: 0, hits: 0, misses: 1, ttlSeconds: 0, maxEntries: 1000 });
    cache.configureClientSecretCache('0');
    assert.equal(cache.clientSecretCacheStats().ttlSeconds, 0, 'a string of digits, as from an environment variable');
  });

  it('[OSK9] a capacity refusal on a miss is thrown as is: neither remembered nor taken for a wrong secret', async () => {
    const client = secretClient(a.hash);
    await assert.rejects(withoutBcrypt(() => check(client, a.plaintext)), isCapacityRefusal);
    assert.equal(cache.clientSecretCacheStats().entries, 0);
    assert.equal((await check(client, a.plaintext)).ok, true, 'the same secret, slots free: accepted');
  });

  it('[OSK10] the configuration: absent is 300 s; an integer from 0 to 3600 (digits as a string too); anything else is a problem', () => {
    assert.equal(cache.parseClientSecretCacheSeconds(undefined), 300);
    assert.equal(cache.parseClientSecretCacheSeconds(null), 300);
    for (const [value, parsed] of [[0, 0], [1, 1], [300, 300], [3600, 3600], ['300', 300], [' 60 ', 60]]) {
      assert.equal(cache.parseClientSecretCacheSeconds(value), parsed, JSON.stringify(value));
      assert.equal(cache.clientSecretCacheProblem(value), null, JSON.stringify(value));
    }
    for (const value of [-1, 3601, 1.5, 'abc', '', '-5', true, {}, []]) {
      assert.equal(cache.parseClientSecretCacheSeconds(value), null, JSON.stringify(value));
      assert.match(cache.clientSecretCacheProblem(value), /oauth\.clientSecretCacheSeconds must be an integer/, JSON.stringify(value));
      assert.throws(() => cache.configureClientSecretCache(value), /clientSecretCacheSeconds/);
    }
  });

  it('[OSK11] nothing the cache shows names a secret: counts only', async () => {
    assert.equal((await check(secretClient(a.hash), a.plaintext)).ok, true);
    const shown = JSON.stringify(cache.clientSecretCacheStats());
    assert.ok(!shown.includes(a.plaintext) && !shown.includes(a.hash), shown);
  });
});
