/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * The short code (`XXXX-XXXX`) of the verification mail of an account
 * address: accepted by the token-free POST /:username/account/verify-email,
 * kept only as a keyed hash in the platform TTL store, single use, with an
 * attempt budget per code and per account and address per day, one uniform
 * refusal (Pattern C).
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const nock = require('nock');
const { useNock } = require('test-helpers/src/nockScope.ts');
const { withInjectedConfig, injectTestConfigSnapshot } = require('test-helpers');
const container = require('business/src/emails/container.ts');
const operations = require('business/src/emails/operations.ts');
const { storeKeyHash } = require('business/src/auth/storeKeyHash.ts');
const { getUsersRepository } = require('business/src/users/index.ts');
const errors = require('errors').factory;
const { setTimeout } = require('node:timers/promises');

const MAIL_HOST = 'https://mandrillapp.local';
const MAIL_PATH = '/api/1.0/messages/send-template.json';
// A trusted app with a wildcard origin in the test config.
const TRUSTED_APP = 'pryv-test-no-cors';
const CODE_FORMAT = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const NO_COOLDOWN = { account: { emailVerification: { resendCooldownMs: 0 } } };

function withoutMeta (body) {
  const { meta: _meta, ...rest } = body;
  return rest;
}

/** A code of the right shape that is not `code` (first symbol changed). */
function wrongCode (code) {
  const plain = code.replace('-', '');
  const first = plain[0] === 'A' ? 'B' : 'A';
  return first + plain.slice(1, 4) + '-' + plain.slice(4);
}

describe('[VECD] account email verification code', function () {
  this.timeout(30_000);
  useNock();
  let fixtures, usersRepository, captured, restoreConfig;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    usersRepository = await getUsersRepository();
    // A code is minted only where the verification mail is live.
    restoreConfig = injectTestConfigSnapshot({ services: { email: { sendVerifyEmail: true } } });
  });

  after(function () { if (restoreConfig != null) restoreConfig(); });

  beforeEach(function () {
    captured = [];
    nock(MAIL_HOST).post(MAIL_PATH).reply(200, (uri, body) => { captured.push(body); return {}; }).persist();
  });

  afterEach(function () { nock.cleanAll(); });

  after(async function () { await fixtures.clean(); });

  async function makeUser () {
    const username = 'vcd' + cuid().toLowerCase().slice(1, 12);
    const token = cuid();
    const primaryEmail = username + '@primary.example.com';
    const user = await fixtures.user(username, { email: primaryEmail });
    await user.access({ token, type: 'personal' });
    await user.session(token);
    return { username, token, userId: await usersRepository.getUserIdForUsername(username), primaryEmail };
  }

  function ctxOf (u) {
    return { userId: u.userId, username: u.username, user: { id: u.userId, username: u.username }, accessId: 'system', legacyEmail: u.primaryEmail };
  }

  /** Add a pending address through the business layer: its `{ value, token, code }`. */
  async function addPending (u, email) {
    return (await operations.addEmails({ errors, usersRepository }, ctxOf(u), [email]))[0];
  }

  function codeKeyOf (u, email) {
    return 'email-verify-code/' + u.userId + '/' + storeKeyHash(email.trim().toLowerCase());
  }

  function newEmail () {
    return 'vcd-' + cuid().slice(-10).toLowerCase() + '@example.com';
  }

  async function verify (u, body) {
    return await coreRequest.post('/' + u.username + '/account/verify-email').set('Origin', 'http://test.pryv.local')
      .send({ appId: TRUSTED_APP, ...body });
  }

  function assertRefused (res) {
    assert.strictEqual(res.status, 401, JSON.stringify(res.body));
    assert.strictEqual(res.body.error.id, 'invalid-access-token');
    assert.strictEqual(res.body.error.message, 'The verification code is invalid or expired.');
    assert.strictEqual(res.body.error.data, undefined);
  }

  async function entryOf (u, email) {
    return (await container.findRawByValue(u.userId, email)).content;
  }

  function mergeVar (body, name) {
    return body.message.global_merge_vars.find((v) => v.name === name)?.content;
  }

  it('[VECD1] the verification mail carries the code next to the link; the email record holds no trace of it', async function () {
    const u = await makeUser();
    const email = newEmail();
    await withInjectedConfig({ services: { email: { sendVerifyEmail: true } } }, async () => {
      const res = await coreRequest.put('/' + u.username + '/account').set('Authorization', u.token).send({ emails: { add: [email] } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    });
    assert.strictEqual(captured.length, 1);
    const code = mergeVar(captured[0], 'VERIFY_CODE');
    assert.match(code, CODE_FORMAT);
    assert.ok(mergeVar(captured[0], 'VERIFY_LINK'));
    const content = await entryOf(u, email);
    const stored = JSON.stringify(content);
    assert.ok(!stored.includes(code) && !stored.includes(code.replace('-', '')), stored);
    assert.deepStrictEqual(Object.keys(content).filter((k) => /code/i.test(k)), []);
  });

  it('[VECD2] { appId, code } verifies the address with no access token', async function () {
    const u = await makeUser();
    const email = newEmail();
    const { code } = await addPending(u, email);
    const res = await verify(u, { code });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(withoutMeta(res.body), { email });
    const content = await entryOf(u, email);
    assert.strictEqual(content.status, 'verified');
    assert.strictEqual(content.verificationMethod, 'email-code');
  });

  it('[VECD3] case, spaces and the dash are ignored', async function () {
    const u = await makeUser();
    const email = newEmail();
    const { code } = await addPending(u, email);
    // The operations answer the code as stored (8 symbols); the mail prints it XXXX-XXXX.
    const typed = ' ' + code.slice(0, 4).toLowerCase() + ' ' + code.slice(4).toLowerCase() + ' ';
    const res = await verify(u, { code: typed });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  });

  it('[VECD4] a code sent as `token` is read as a code; a link token still verifies as a link', async function () {
    const u = await makeUser();
    const a = newEmail();
    const b = newEmail();
    const minted = [await addPending(u, a), await addPending(u, b)];
    const byCode = await verify(u, { token: minted[0].code });
    assert.strictEqual(byCode.status, 200, JSON.stringify(byCode.body));
    assert.strictEqual((await entryOf(u, a)).verificationMethod, 'email-code');
    const byToken = await verify(u, { token: minted[1].token });
    assert.strictEqual(byToken.status, 200, JSON.stringify(byToken.body));
    assert.strictEqual((await entryOf(u, b)).verificationMethod, 'email-link');
  });

  it('[VECD5] with `email`, only that address is tried, and only its code budget is spent', async function () {
    const u = await makeUser();
    const a = newEmail();
    const b = newEmail();
    const ma = await addPending(u, a);
    const mb = await addPending(u, b);
    await withInjectedConfig({ account: { emailVerification: { codeMaxAttempts: 1 } } }, async () => {
      // A's code against B: refused, and B's code (one attempt) is spent, not A's.
      assertRefused(await verify(u, { code: ma.code, email: b }));
      assertRefused(await verify(u, { code: mb.code, email: b }));
      const ok = await verify(u, { code: ma.code, email: a.toUpperCase() });
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      assert.strictEqual(ok.body.email, a);
    });
  });

  it('[VECD6] every refusal is the same answer', async function () {
    const u = await makeUser();
    const email = newEmail();
    const { code } = await addPending(u, email);
    assertRefused(await verify(u, { code: wrongCode(code) }));
    assertRefused(await verify(u, { code, email: newEmail() }));
    // Expired.
    const expiring = newEmail();
    let short;
    await withInjectedConfig({ account: { emailVerification: { tokenMaxAgeMs: 200 } } }, async () => {
      short = (await addPending(u, expiring)).code;
    });
    await setTimeout(400);
    assertRefused(await verify(u, { code: short, email: expiring }));
    // Already proved.
    assert.strictEqual((await verify(u, { code, email })).status, 200);
    const again = await addPending(u, newEmail());
    assertRefused(await verify(u, { code: again.code, email }));
  });

  it('[VECD7] after the wrong tries a code takes, the right code is refused; the mailed link still verifies', async function () {
    const u = await makeUser();
    const email = newEmail();
    const { code, token } = await addPending(u, email);
    for (let i = 0; i < 5; i++) assertRefused(await verify(u, { code: wrongCode(code) }));
    assertRefused(await verify(u, { code }));
    const res = await verify(u, { token });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  });

  it('[VECD8] a verification by code or by link ends both', async function () {
    const u = await makeUser();
    const a = newEmail();
    const ma = await addPending(u, a);
    assert.strictEqual((await verify(u, { code: ma.code })).status, 200);
    assertRefused(await verify(u, { code: ma.code }));
    const byLink = await verify(u, { token: ma.token });
    assert.strictEqual(byLink.status, 401, JSON.stringify(byLink.body));
    const b = newEmail();
    const mb = await addPending(u, b);
    assert.strictEqual((await verify(u, { token: mb.token })).status, 200);
    assertRefused(await verify(u, { code: mb.code, email: b }));
  });

  it('[VECD9] a resend gives a new code; the earlier one is refused', async function () {
    await withInjectedConfig(NO_COOLDOWN, async () => {
      const u = await makeUser();
      const email = newEmail();
      const first = await addPending(u, email);
      const second = await operations.resendVerification({ errors, usersRepository }, ctxOf(u), email);
      assert.match(second.code, /^[A-HJ-NP-Z2-9]{8}$/);
      assertRefused(await verify(u, { code: first.code, email }));
      const res = await verify(u, { code: second.code, email });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    });
  });

  it('[VECDA] past the day\'s wrong tries for an address, the right code is refused and new mails carry the link only', async function () {
    await withInjectedConfig({ account: { emailVerification: { codeFailuresPerDay: 3, resendCooldownMs: 0 } }, services: { email: { sendVerifyEmail: true } } }, async () => {
      const u = await makeUser();
      const email = newEmail();
      const { code } = await addPending(u, email);
      for (let i = 0; i < 3; i++) assertRefused(await verify(u, { code: wrongCode(code), email }));
      assertRefused(await verify(u, { code, email }));
      const res = await coreRequest.put('/' + u.username + '/account').set('Authorization', u.token).send({ emails: { resend: [email] } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(captured.length, 1);
      assert.ok(mergeVar(captured[0], 'VERIFY_LINK'));
      assert.strictEqual(mergeVar(captured[0], 'VERIFY_CODE'), undefined);
    });
  });

  it('[VECDB] a try that finds the code taken by a parallel one compares nothing; every compared try is counted', async function () {
    const u = await makeUser();
    const email = newEmail();
    const { code } = await addPending(u, email);
    const answers = await Promise.all(Array.from({ length: 6 }, () => verify(u, { code: wrongCode(code), email })));
    for (const res of answers) assertRefused(res);
    const platformDB = require('storages').platformDB;
    const fails = await platformDB.getAccessState('email-verify-code-fails/' + u.userId + '/' + storeKeyHash(email));
    const counted = fails?.value?.count ?? 0;
    assert.ok(counted >= 1 && counted <= 6, JSON.stringify(fails));
    // The code's own count matches the day's: dead at 5, else `attempts === counted`.
    const row = await platformDB.getAccessState(codeKeyOf(u, email));
    if (counted >= 5) assert.strictEqual(row, null);
    else assert.strictEqual(row?.value?.attempts, counted);
    const right = await verify(u, { code, email });
    assert.strictEqual(right.status === 200, counted < 5, 'counted ' + counted + ', answered ' + right.status);
  });

  it('[VECDG] with the verification mail off, no code is minted', async function () {
    const u = await makeUser();
    const email = newEmail();
    await withInjectedConfig({ services: { email: { sendVerifyEmail: false } } }, async () => {
      const minted = await addPending(u, email);
      assert.strictEqual(minted.code, null);
      const res = await coreRequest.put('/' + u.username + '/account').set('Authorization', u.token).send({ emails: { add: [newEmail()] } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    });
    assert.strictEqual(await require('storages').platformDB.getAccessState(codeKeyOf(u, email)), null);
    assert.strictEqual(captured.length, 0);
  });

  it('[VECDH] the code of a mail that is not sent (throttled re-add) dies', async function () {
    const u = await makeUser();
    const email = newEmail();
    const put = (emails) => coreRequest.put('/' + u.username + '/account').set('Authorization', u.token).send({ emails });
    assert.strictEqual((await put({ add: [email] })).status, 200);
    assert.strictEqual(captured.length, 1);
    assert.strictEqual((await put({ remove: [email] })).status, 200);
    assert.strictEqual((await put({ add: [email] })).status, 200);
    assert.strictEqual(captured.length, 1, 'the re-add mail is throttled');
    assert.strictEqual(await require('storages').platformDB.getAccessState(codeKeyOf(u, email)), null, 'no live code without a mail');
  });

  it('[VECDI] removing and adding the address again does not reset the day\'s wrong tries', async function () {
    await withInjectedConfig({ account: { emailVerification: { codeFailuresPerDay: 3, resendCooldownMs: 0 } } }, async () => {
      const u = await makeUser();
      const email = newEmail();
      const first = await addPending(u, email);
      for (let i = 0; i < 3; i++) assertRefused(await verify(u, { code: wrongCode(first.code), email }));
      await operations.removeEmails({ errors, usersRepository }, ctxOf(u), [email]);
      captured.length = 0;
      const res = await coreRequest.put('/' + u.username + '/account').set('Authorization', u.token).send({ emails: { add: [email] } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(captured.length, 1);
      assert.ok(mergeVar(captured[0], 'VERIFY_LINK'));
      assert.strictEqual(mergeVar(captured[0], 'VERIFY_CODE'), undefined);
    });
  });

  it('[VECDJ] without `email`, a wrong value costs one try on each address awaiting proof', async function () {
    const u = await makeUser();
    const a = newEmail();
    const b = newEmail();
    const ma = await addPending(u, a);
    const mb = await addPending(u, b);
    await withInjectedConfig({ account: { emailVerification: { codeMaxAttempts: 1 } } }, async () => {
      assertRefused(await verify(u, { code: 'AAAA-AAAA' }));
      assertRefused(await verify(u, { code: ma.code, email: a }));
      assertRefused(await verify(u, { code: mb.code, email: b }));
    });
  });

  it('[VECDK] the dispatch boundary: a link token with `email` verifies as a link; 17 characters in `token` are a token', async function () {
    const u = await makeUser();
    const email = newEmail();
    const { token } = await addPending(u, email);
    const res = await verify(u, { token, email: newEmail() });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual((await entryOf(u, email)).verificationMethod, 'email-link');
    const long = await verify(u, { token: 'K7QM-2XRD-ABCD-EF' }); // 17 characters
    assert.strictEqual(long.status, 401, JSON.stringify(long.body));
    assert.strictEqual(long.body.error.message, 'The verification token is invalid or expired.');
  });

  it('[VECDM] a code that cannot be discarded after a link proof does not fail the proof nor the promotion', async function () {
    const { buildSystemCreateAccountDeps } = require('api-server/src/methods/helpers/delegationAccounts.ts');
    const username = 'vcd' + cuid().toLowerCase().slice(1, 12);
    const { userId } = await (await buildSystemCreateAccountDeps()).provisionAccount({ username });
    const u = { username, userId, primaryEmail: null };
    const email = newEmail();
    const { token } = await addPending(u, email);
    const platformDB = require('storages').platformDB;
    const original = platformDB.deleteAccessState;
    platformDB.deleteAccessState = async function (key, ...rest) {
      if (String(key).startsWith('email-verify-code')) throw new Error('injected store failure');
      return original.call(this, key, ...rest);
    };
    let res;
    try {
      res = await verify(u, { token });
    } finally {
      platformDB.deleteAccessState = original;
    }
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(withoutMeta(res.body), { email, primary: true });
    await usersRepository.deleteOne(userId, username);
  });

  it('[VECDL] a code replaced by a resend never comes back, even put back into its slot', async function () {
    await withInjectedConfig(NO_COOLDOWN, async () => {
      const u = await makeUser();
      const email = newEmail();
      const platformDB = require('storages').platformDB;
      const first = await addPending(u, email);
      const firstRow = await platformDB.getAccessState(codeKeyOf(u, email));
      const second = await operations.resendVerification({ errors, usersRepository }, ctxOf(u), email);
      // What a try holding the first row while the resend wrote the second would do.
      await platformDB.setAccessState(codeKeyOf(u, email), firstRow.value, firstRow.expiresAt);
      assertRefused(await verify(u, { code: first.code, email }));
      assert.strictEqual((await entryOf(u, email)).status, 'pending');
      assert.ok(second.code);
    });
  });

  it('[VECDC] a code minted for one account is refused on another account\'s path', async function () {
    const a = await makeUser();
    const b = await makeUser();
    const email = newEmail();
    const ma = await addPending(a, email);
    await addPending(b, email);
    assertRefused(await verify(b, { code: ma.code }));
    assert.strictEqual((await entryOf(b, email)).status, 'pending');
  });

  it('[VECDD] neither or both of token and code: 400', async function () {
    const u = await makeUser();
    for (const body of [{}, { token: 'K7QM-2XRD', code: 'K7QM-2XRD' }]) {
      const res = await verify(u, body);
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'invalid-parameters-format');
    }
  });

  it('[VECDE] an address another account proved meanwhile: the right code is refused, the entry stays pending', async function () {
    const a = await makeUser();
    const b = await makeUser();
    const email = newEmail();
    const ma = await addPending(a, email);
    const mb = await addPending(b, email);
    assert.strictEqual((await verify(b, { token: mb.token })).status, 200);
    assertRefused(await verify(a, { code: ma.code }));
    assert.strictEqual((await entryOf(a, email)).status, 'pending');
  });

  it('[VECDF] an address removed then added again: the first code is refused', async function () {
    const u = await makeUser();
    const email = newEmail();
    const first = await addPending(u, email);
    await operations.removeEmails({ errors, usersRepository }, ctxOf(u), [email]);
    const second = await addPending(u, email);
    assertRefused(await verify(u, { code: first.code, email }));
    assert.strictEqual((await verify(u, { code: second.code, email })).status, 200);
  });
});
