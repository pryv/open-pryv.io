/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Registration email challenge, business layer (Pattern C).
 *
 * The challenge proves control of an address before any account exists, so it
 * lives in the cluster-wide PlatformDB TTL store rather than on an event. These
 * tests drive the module directly and read the raw rows back, so they can assert
 * what is actually persisted: hashes, never the plaintext code or proof.
 *
 * The code is short enough to retype, so the security argument rests on the
 * attempt budgets rather than on entropy. Several cases below exist only to pin
 * those budgets, including the concurrent one.
 */

/* global initTests, initCore, assert, cuid, config */

const challenge = require('business/src/emails/challenge.ts');
const { hashToken } = require('business/src/emails/tokens.ts');
const { storeKeyHash } = require('business/src/auth/storeKeyHash.ts');
const { injectTestConfigSnapshot } = require('test-helpers');

const CFG = {
  maxAge: 'account:emailVerification:registrationCodeMaxAgeMs',
  attempts: 'account:emailVerification:registrationCodeMaxAttempts',
  cooldown: 'account:emailVerification:registrationCodeResendCooldownMs',
  daily: 'account:emailVerification:registrationCodeDailyLimit',
  fails: 'account:emailVerification:registrationCodeFailuresPerDay',
  proofAge: 'account:emailVerification:registrationProofMaxAgeMs'
};

describe('[EMCH] registration email challenge', function () {
  this.timeout(30000);
  let platformDB;
  let restoreSuite;
  const caseRestores = [];

  // Settings go through the test config scope and are restored: a
  // config.set() value, even a restored one, would outrank every later
  // injection for the rest of the run.
  function scoped (key, value) {
    return key.split(':').reduceRight((inner, k) => ({ [k]: inner }), value);
  }
  /** Override a setting for the current case only. */
  function setForCase (key, value) {
    caseRestores.push(injectTestConfigSnapshot(scoped(key, value)));
  }

  before(async function () {
    await initTests();
    await initCore();
    platformDB = require('storages').platformDB;
    // Most cases are not about the cooldown; the ones that are set it themselves.
    restoreSuite = injectTestConfigSnapshot(scoped(CFG.cooldown, 0));
  });

  after(function () {
    if (restoreSuite != null) restoreSuite();
  });

  afterEach(function () {
    while (caseRestores.length > 0) caseRestores.pop()();
  });

  /** A fresh address per case, so the per-address budgets never interfere. */
  function anEmail () {
    return cuid() + '@ch.example.com';
  }

  async function rawRow (email) {
    return await platformDB.getAccessState(challenge.challengeKey(email));
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  it('[EMCH1] mints a code from the unambiguous alphabet and stores only its hash', async function () {
    const email = anEmail();
    const before = Date.now();
    const out = await challenge.createChallenge(email);
    assert.strictEqual(out.ok, true);
    assert.match(out.code, /^[A-Z2-9]{10}$/);
    assert.match(challenge.formatCode(out.code), /^[A-Z2-9]{5}-[A-Z2-9]{5}$/, 'shown as two groups of five');
    for (const c of out.code) {
      assert.ok(challenge.CODE_ALPHABET.includes(c), `${c} is not in the alphabet`);
    }
    const row = await rawRow(email);
    assert.strictEqual(row.value.kind, 'challenge');
    assert.strictEqual(row.value.codeHash, hashToken(out.code));
    assert.strictEqual(row.value.attempts, 0);
    assert.ok(!JSON.stringify(row).includes(out.code), 'the plaintext code must never be persisted');
    const expected = before + config.get(CFG.maxAge);
    assert.ok(Math.abs(row.expiresAt - expected) < 2000, 'expiry follows the configured max age');
  });

  it('[EMCH2] a correct code turns the row into a proof row and drops the code hash', async function () {
    const email = anEmail();
    const created = await challenge.createChallenge(email);
    const before = Date.now();
    const out = await challenge.verifyChallenge(email, created.code);
    assert.strictEqual(out.ok, true);
    assert.ok(out.proof.length > 30);
    const row = await rawRow(email);
    assert.strictEqual(row.value.kind, 'proof');
    assert.strictEqual(row.value.proofHash, hashToken(out.proof));
    assert.strictEqual(row.value.codeHash, undefined, 'a proof row holds no code hash');
    assert.ok(!JSON.stringify(row).includes(out.proof), 'the plaintext proof must never be persisted');
    const expected = before + config.get(CFG.proofAge);
    assert.ok(Math.abs(row.expiresAt - expected) < 2000, 'expiry follows the proof max age');
  });

  it('[EMCH3] wrong codes count down and the code is spent when they run out', async function () {
    setForCase(CFG.attempts, 3);
    const email = anEmail();
    const created = await challenge.createChallenge(email);
    assert.deepStrictEqual(await challenge.verifyChallenge(email, 'AAAAAAAA'),
      { ok: false, reason: 'wrong-code', attemptsRemaining: 2 });
    assert.deepStrictEqual(await challenge.verifyChallenge(email, 'AAAAAAAA'),
      { ok: false, reason: 'wrong-code', attemptsRemaining: 1 });
    assert.deepStrictEqual(await challenge.verifyChallenge(email, 'AAAAAAAA'),
      { ok: false, reason: 'exhausted', attemptsRemaining: 0 });
    // Even the RIGHT code no longer works: the holder must request another.
    assert.deepStrictEqual(await challenge.verifyChallenge(email, created.code),
      { ok: false, reason: 'no-challenge', attemptsRemaining: 0 });
  });

  it('[EMCH4] concurrent guesses are counted exactly, never over- or under-counted', async function () {
    // Why verify CONSUMES the row before checking the code: a get-then-set
    // implementation lets N concurrent wrong guesses all read attempts=0 and
    // burn one attempt between them. Consuming makes the row the lock, so
    // exactly one caller of each racing batch is evaluated and the losers get
    // nothing back. Firing guesses in parallel therefore gains an attacker
    // nothing: it costs them guesses rather than saving them.
    setForCase(CFG.attempts, 5);
    const email = anEmail();
    await challenge.createChallenge(email);

    const results = await Promise.all(
      Array.from({ length: 20 }, () => challenge.verifyChallenge(email, 'AAAAAAAA'))
    );
    const counted = results.filter((r) => r.reason === 'wrong-code' || r.reason === 'exhausted');
    const lost = results.filter((r) => r.reason === 'no-challenge');
    assert.strictEqual(counted.length + lost.length, 20, 'every call returns one of the two shapes');
    assert.ok(counted.length >= 1, 'at least one guess is evaluated');
    assert.ok(counted.length <= 5, `never more than maxAttempts, got ${counted.length}`);

    // Exactness: the row records precisely the guesses that were evaluated.
    const row = await rawRow(email);
    if (row != null) {
      assert.strictEqual(row.value.attempts, counted.length,
        'the persisted attempt count equals the number of evaluated guesses');
    } else {
      assert.strictEqual(counted.length, 5, 'the row is only discarded once the budget is spent');
    }

    // And the budget really does end the code, sequentially this time.
    for (let i = 0; i < 5; i++) await challenge.verifyChallenge(email, 'AAAAAAAA');
    assert.strictEqual(await rawRow(email), null, 'the row is gone once the budget is spent');
  });

  it('[EMCH5] the pasted code is accepted in any case, with or without the separator', async function () {
    const email = anEmail();
    const created = await challenge.createChallenge(email);
    const pasted = challenge.formatCode(created.code).toLowerCase();
    const out = await challenge.verifyChallenge(email, pasted);
    assert.strictEqual(out.ok, true);
  });

  it('[EMCH20] a shorter code mailed before the upgrade still verifies (its hash is stored as is)', async function () {
    const email = anEmail();
    await challenge.createChallenge(email);
    // The row a release with 8-symbol codes wrote: the hash of the normalised code.
    const legacy = 'ABCD2345';
    await platformDB.setAccessState(challenge.challengeKey(email),
      { kind: 'challenge', codeHash: hashToken(legacy), attempts: 0, createdAt: Date.now() }, Date.now() + 60000);
    const out = await challenge.verifyChallenge(email, 'abcd-2345');
    assert.strictEqual(out.ok, true, JSON.stringify(out));
  });

  it('[EMCH6] an expired code is gone', async function () {
    setForCase(CFG.maxAge, 1);
    const email = anEmail();
    const created = await challenge.createChallenge(email);
    await sleep(20);
    assert.deepStrictEqual(await challenge.verifyChallenge(email, created.code),
      { ok: false, reason: 'no-challenge', attemptsRemaining: 0 });
  });

  it('[EMCH7] requesting a second code invalidates the first', async function () {
    const email = anEmail();
    const first = await challenge.createChallenge(email);
    const second = await challenge.createChallenge(email);
    const outFirst = await challenge.verifyChallenge(email, first.code);
    assert.strictEqual(outFirst.ok, false, 'the superseded code must not verify');
    const outSecond = await challenge.verifyChallenge(email, second.code);
    assert.strictEqual(outSecond.ok, true);
  });

  it('[EMCH8] a second code within the cooldown is refused', async function () {
    setForCase(CFG.cooldown, 60000);
    const email = anEmail();
    assert.strictEqual((await challenge.createChallenge(email)).ok, true);
    assert.deepStrictEqual(await challenge.createChallenge(email),
      { ok: false, reason: 'cooldown', retryAfterSeconds: 60 });
  });

  it('[EMCH9] the daily cap stops bulk requests for one address', async function () {
    setForCase(CFG.daily, 2);
    const email = anEmail();
    assert.strictEqual((await challenge.createChallenge(email)).ok, true);
    assert.strictEqual((await challenge.createChallenge(email)).ok, true);
    const third = await challenge.createChallenge(email);
    assert.strictEqual(third.ok, false);
    assert.strictEqual(third.reason, 'daily-limit');
    assert.ok(third.retryAfterSeconds > 0);
  });

  it('[EMCH10] the daily failure budget blocks NEW codes, so guessing cannot reset the counter', async function () {
    setForCase(CFG.fails, 2);
    setForCase(CFG.attempts, 5);
    const email = anEmail();
    await challenge.createChallenge(email);
    await challenge.verifyChallenge(email, 'AAAAAAAA');
    await challenge.verifyChallenge(email, 'AAAAAAAA');
    const out = await challenge.createChallenge(email);
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.reason, 'failure-budget');
  });

  it('[EMCH11] the proof is checkable without consuming it, and single-use once consumed', async function () {
    const email = anEmail();
    const created = await challenge.createChallenge(email);
    const verified = await challenge.verifyChallenge(email, created.code);
    assert.strictEqual(await challenge.checkProof(email, verified.proof), true);
    assert.strictEqual(await challenge.checkProof(email, verified.proof), true, 'check must not consume');
    assert.strictEqual(await challenge.checkProof(email, 'not-the-proof'), false);
    await challenge.consumeProof(email);
    assert.strictEqual(await challenge.checkProof(email, verified.proof), false);
  });

  // Mutation caught: the proof row put back with setAccessState overwrote a
  // challenge created while it was out.
  it('[EMCH14] verifying twice puts the proof back only where no new challenge was created meanwhile', async function () {
    const email = anEmail();
    const first = await challenge.createChallenge(email);
    assert.strictEqual((await challenge.verifyChallenge(email, first.code)).ok, true);
    const original = platformDB.consumeAccessState;
    let second;
    platformDB.consumeAccessState = async function (key) {
      platformDB.consumeAccessState = original;
      const row = await original.call(platformDB, key);
      second = await challenge.createChallenge(email); // the race
      return row;
    };
    try {
      assert.deepStrictEqual(await challenge.verifyChallenge(email, first.code), { ok: false, reason: 'no-challenge', attemptsRemaining: 0 });
    } finally {
      platformDB.consumeAccessState = original;
    }
    assert.strictEqual(second.ok, true);
    assert.strictEqual((await rawRow(email)).value.kind, 'challenge', 'the new challenge is kept');
    assert.strictEqual((await challenge.verifyChallenge(email, second.code)).ok, true);
  });

  it('[EMCH12] the row key is a keyed hash of the normalised address, never the address', async function () {
    const key = challenge.challengeKey('Alice@Example.com');
    assert.strictEqual(key, 'email-challenge/' + storeKeyHash('alice@example.com'));
    assert.notStrictEqual(key, 'email-challenge/' + hashToken('alice@example.com'), 'not a plain, dictionary-reversible sha256');
    assert.match(key, /^email-challenge\/[0-9a-f]{64}$/);
    assert.ok(!key.includes('Alice'), 'no cleartext address in a cluster-wide key');
  });

  it('[EMCH13] discarding a challenge frees the cooldown, so a failed send is not a lockout', async function () {
    setForCase(CFG.cooldown, 60000);
    const email = anEmail();
    assert.strictEqual((await challenge.createChallenge(email)).ok, true);
    await challenge.discardChallenge(email);
    assert.strictEqual((await challenge.createChallenge(email)).ok, true, 'a discarded send must not burn the cooldown');
  });
});
