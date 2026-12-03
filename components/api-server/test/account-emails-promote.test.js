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

  describe('[DCEW] with another change of the primary in progress', function () {
    /** An account with no email, `proved` (proved, not primary) and a pending address with its token; signed in. */
    async function accountWithChoices () {
      const username = 'dcew' + cuid().toLowerCase().slice(1, 12);
      const password = 'a-password-' + cuid();
      const { userId } = await provisionAccount({ username, password });
      created.push({ userId, username });
      const u = { userId, username, legacyEmail: null, proved: newEmail(), pending: newEmail() };
      await addPending(u, u.proved);
      assert.strictEqual(await container.reserveRow(username, u.proved), true);
      await container.markVerified(userId, u.proved, 'email-link');
      u.linkToken = await addPending(u, u.pending);
      const login = await coreRequest.post('/' + username + '/auth/login').set('Origin', 'http://test.pryv.local')
        .send({ username, password, appId: TRUSTED_APP });
      assert.strictEqual(login.status, 200, JSON.stringify(login.body));
      u.token = login.body.token;
      return u;
    }

    async function update (u, body) {
      return await coreRequest.put('/' + u.username + '/account').set('Authorization', u.token).send(body);
    }

    /** Run `second` while `first` is between its platform write and its account write. */
    async function whileWriting (first, second) {
      const original = usersRepository.updateOne;
      let reached, release;
      const atWrite = new Promise((resolve) => { reached = resolve; });
      const go = new Promise((resolve) => { release = resolve; });
      let held = false;
      usersRepository.updateOne = async function (user, values, ...rest) {
        if (!held && values.email != null) {
          held = true;
          reached();
          await go;
        }
        return await original.call(this, user, values, ...rest);
      };
      try {
        const one = first();
        await Promise.race([atWrite, one.then((res) => assert.fail('not held: ' + JSON.stringify(res.body)))]);
        const two = second();
        await new Promise((resolve) => setTimeout(resolve, 500));
        release();
        return await Promise.all([one, two]);
      } finally {
        release();
        usersRepository.updateOne = original;
      }
    }

    /** One primary, the same everywhere; every address of the account still holds its row. */
    async function assertPrimary (u, email, held) {
      const primary = (await container.getRawEvents(u.userId)).filter((e) => e.content.primary === true);
      assert.deepStrictEqual(primary.map((e) => e.content.value), [email]);
      assert.strictEqual(await usersRepository.getOnePropertyValue(u.userId, 'email'), email);
      for (const value of held) {
        assert.strictEqual(await container.isRowFreeFor('nobody-' + cuid().slice(-8), value), false, value + ' is held');
        assert.strictEqual(await container.isRowFreeFor(u.username, value), true, value + ' is held by the account');
      }
    }

    it('[DCEW1] emails.setPrimary during the promotion: applied after it', async function () {
      const u = await accountWithChoices();
      const [verified, set] = await whileWriting(() => verify(u, u.linkToken), () => update(u, { emails: { setPrimary: u.proved } }));
      assert.deepStrictEqual([verified.status, withoutMeta(verified.body)], [200, { email: u.pending, primary: true }]);
      assert.strictEqual(set.status, 200, JSON.stringify(set.body));
      await assertPrimary(u, u.proved, [u.proved, u.pending]);
    });

    it('[DCEW2] the promotion during an emails.setPrimary: the address set is kept', async function () {
      const u = await accountWithChoices();
      const [set, verified] = await whileWriting(() => update(u, { emails: { setPrimary: u.proved } }), () => verify(u, u.linkToken));
      assert.strictEqual(set.status, 200, JSON.stringify(set.body));
      assert.deepStrictEqual([verified.status, withoutMeta(verified.body)], [200, { email: u.pending }]);
      await assertPrimary(u, u.proved, [u.proved, u.pending]);
    });

    it('[DCEW3] account.update { email } during the promotion: applied after it', async function () {
      const u = await accountWithChoices();
      const email = newEmail();
      const [verified, set] = await whileWriting(() => verify(u, u.linkToken), () => update(u, { email }));
      assert.deepStrictEqual([verified.status, withoutMeta(verified.body)], [200, { email: u.pending, primary: true }]);
      assert.strictEqual(set.status, 200, JSON.stringify(set.body));
      await assertPrimary(u, email, [email, u.proved, u.pending]);
    });

    it('[DCEW4] the promotion during an account.update { email }: the email set is kept', async function () {
      const u = await accountWithChoices();
      const email = newEmail();
      const [set, verified] = await whileWriting(() => update(u, { email }), () => verify(u, u.linkToken));
      assert.strictEqual(set.status, 200, JSON.stringify(set.body));
      assert.deepStrictEqual([verified.status, withoutMeta(verified.body)], [200, { email: u.pending }]);
      await assertPrimary(u, email, [email, u.proved, u.pending]);
    });

    it('[DCEW5] emails.remove of the address being made primary is refused, and its row kept', async function () {
      const u = await accountWithChoices();
      const [verified, removed] = await whileWriting(() => verify(u, u.linkToken), () => update(u, { emails: { remove: [u.pending] } }));
      assert.strictEqual(verified.body.primary, true, JSON.stringify(verified.body));
      assert.strictEqual(removed.status, 400, JSON.stringify(removed.body));
      assert.strictEqual(removed.body.error.id, 'invalid-operation');
      await assertPrimary(u, u.pending, [u.proved, u.pending]);
    });

    it('[DCEW6] the container of an account is seeded once', async function () {
      const u = await accountWithEmail();
      const mall = await require('mall').getMall();
      const original = mall.events.create;
      mall.events.create = async function (...args) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return await original.apply(this, args);
      };
      try {
        await Promise.all([1, 2, 3].map(() => operations.ensureSeeded(u.userId, u.legacyEmail)));
      } finally {
        mall.events.create = original;
      }
      assert.deepStrictEqual((await container.getRawEvents(u.userId)).map((e) => [e.content.value, e.content.primary]), [[u.legacyEmail, true]]);
    });

    it('[DCEW7] a lock left behind delays the change until it ends; a change that waited too long is refused 429', async function () {
      const platformDB = require('storages').platformDB;
      const u = await accountWithChoices();
      const lockKey = 'email-promote/' + u.userId;
      assert.strictEqual(await platformDB.setAccessStateIfAbsent(lockKey, 1, Date.now() + 700), true);
      const res = await verify(u, u.linkToken);
      assert.deepStrictEqual([res.status, withoutMeta(res.body)], [200, { email: u.pending, primary: true }]);
      assert.strictEqual(await platformDB.getAccessState(lockKey), null, 'given back');

      const { setAccessStateIfAbsent } = platformDB;
      const realNow = Date.now;
      let ahead = 0;
      platformDB.setAccessStateIfAbsent = async function (key, ...rest) {
        if (key !== lockKey) return await setAccessStateIfAbsent.call(this, key, ...rest);
        ahead += 11_000;
        return false;
      };
      Date.now = () => realNow.call(Date) + ahead;
      let refused;
      try {
        refused = await update(u, { emails: { setPrimary: u.proved } });
      } finally {
        Date.now = realNow;
        platformDB.setAccessStateIfAbsent = setAccessStateIfAbsent;
      }
      assert.deepStrictEqual([refused.status, refused.body.error?.id], [429, 'too-many-requests'], JSON.stringify(refused.body));
      await assertPrimary(u, u.pending, [u.proved, u.pending]);
    });
  });
});
