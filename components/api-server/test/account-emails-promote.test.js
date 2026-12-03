/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * An account with no primary email takes the first address it proves through
 * the mailed link as its primary email (POST /:username/account/verify-email).
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const container = require('business/src/emails/container.ts');
const operations = require('business/src/emails/operations.ts');
const errors = require('errors').factory;

// A trusted app with a wildcard origin in the test config.
const TRUSTED_APP = 'pryv-test-no-cors';

function withoutMeta (body) {
  const { meta: _meta, ...rest } = body;
  return rest;
}

describe('[DCEV] the first proved address of an account without a primary email', function () {
  this.timeout(30_000);
  let fixtures, usersRepository, provisionAccount;
  const created = [];

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    const { buildSystemCreateAccountDeps } = require('api-server/src/methods/helpers/delegationAccounts.ts');
    provisionAccount = (await buildSystemCreateAccountDeps()).provisionAccount;
  });

  after(async function () {
    for (const { userId, username } of created) {
      try { await usersRepository.deleteOne(userId, username); } catch (_e) { /* best-effort */ }
    }
    await fixtures.clean();
  });

  /** An account created with no email (as a delegate may create one). */
  async function accountWithoutEmail () {
    const username = 'dcev' + cuid().toLowerCase().slice(1, 12);
    const { userId } = await provisionAccount({ username });
    created.push({ userId, username });
    return { userId, username, legacyEmail: null };
  }

  async function accountWithEmail () {
    const username = 'dcev' + cuid().toLowerCase().slice(1, 12);
    const legacyEmail = username + '@primary.example.com';
    await fixtures.user(username, { email: legacyEmail });
    return { userId: await usersRepository.getUserIdForUsername(username), username, legacyEmail };
  }

  async function addPending (u, email) {
    const minted = await operations.addEmails({ errors, usersRepository },
      { userId: u.userId, username: u.username, user: null, accessId: 'system', legacyEmail: u.legacyEmail }, [email]);
    return minted[0].token;
  }

  async function verify (u, token) {
    return await coreRequest.post('/' + u.username + '/account/verify-email').set('Origin', 'http://test.pryv.local')
      .send({ appId: TRUSTED_APP, token });
  }

  function newEmail () {
    return 'dcev-' + cuid().slice(-10).toLowerCase() + '@example.com';
  }

  it('[DCEV1] the proved address becomes the primary email', async function () {
    const u = await accountWithoutEmail();
    const email = newEmail();
    const res = await verify(u, await addPending(u, email));
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(withoutMeta(res.body), { email, primary: true });
    assert.strictEqual(await usersRepository.getOnePropertyValue(u.userId, 'email'), email);
    assert.strictEqual((await usersRepository.getUserByUsername(u.username)).email, email);
    const views = await container.listViews(u.userId, email);
    assert.deepStrictEqual(views.map((v) => [v.value, v.primary, v.verificationMethod]), [[email, true, 'email-link']]);
    assert.strictEqual(await container.isRowFreeFor('nobody-' + cuid().slice(-8), email), false, 'the row is held');
  });

  it('[DCEV2] an account that has a primary email keeps it', async function () {
    const u = await accountWithEmail();
    const email = newEmail();
    const res = await verify(u, await addPending(u, email));
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(withoutMeta(res.body), { email });
    assert.strictEqual(await usersRepository.getOnePropertyValue(u.userId, 'email'), u.legacyEmail);
    const primary = (await container.getRawEvents(u.userId)).filter((e) => e.content.primary === true);
    assert.deepStrictEqual(primary.map((e) => e.content.value), [u.legacyEmail]);
  });

  it('[DCEV3] two addresses proved at once: exactly one becomes primary', async function () {
    const u = await accountWithoutEmail();
    const a = newEmail();
    const b = newEmail();
    const tokens = [await addPending(u, a), await addPending(u, b)];
    const answers = await Promise.all(tokens.map((t) => verify(u, t)));
    for (const res of answers) assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const promoted = answers.filter((res) => res.body.primary === true).map((res) => res.body.email);
    assert.strictEqual(promoted.length, 1, JSON.stringify(answers.map((r) => r.body)));
    const primary = (await container.getRawEvents(u.userId)).filter((e) => e.content.primary === true);
    assert.deepStrictEqual(primary.map((e) => e.content.value), promoted);
    assert.strictEqual(await usersRepository.getOnePropertyValue(u.userId, 'email'), promoted[0]);
  });

  it('[DCEV4] a promotion that fails leaves the address proved, not primary', async function () {
    const u = await accountWithoutEmail();
    const email = newEmail();
    const token = await addPending(u, email);
    const original = usersRepository.updateOne;
    usersRepository.updateOne = async function () { throw new Error('injected update failure'); };
    let res;
    try {
      res = await verify(u, token);
    } finally {
      usersRepository.updateOne = original;
    }
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(withoutMeta(res.body), { email });
    const entry = await container.findRawByValue(u.userId, email);
    assert.strictEqual(entry.content.status, 'verified');
    assert.strictEqual(entry.content.primary, false);
  });
});
