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
const { withInjectedConfig } = require('test-helpers');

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

  /** With the verification mail on, which the code of that mail needs (none is sent here). */
  async function addPendingWithCode (u, email) {
    return await withInjectedConfig({ services: { email: { sendVerifyEmail: true } } }, async () =>
      (await operations.addEmails({ errors, usersRepository },
        { userId: u.userId, username: u.username, user: null, accessId: 'system', legacyEmail: null }, [email]))[0]);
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
      const minted = await addPendingWithCode(u, u.pending);
      u.linkToken = minted.token;
      u.code = minted.code;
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

    /** The address is proved while its removal is between the platform write and the deletion of its entry. */
    async function provedWhileRemoved (u, prove) {
      const platform = await require('platform').getPlatform();
      const original = platform.releaseUserUniqueValue;
      let reached, go;
      const atRelease = new Promise((resolve) => { reached = resolve; });
      const released = new Promise((resolve) => { go = resolve; });
      platform.releaseUserUniqueValue = async function (username, field, value) {
        const res = await original.call(this, username, field, value);
        if (value === u.pending) {
          reached();
          await released;
        }
        return res;
      };
      try {
        const removal = update(u, { emails: { remove: [u.pending] } });
        await atRelease;
        const proof = prove();
        await new Promise((resolve) => setTimeout(resolve, 500));
        go();
        return await Promise.all([removal, proof]);
      } finally {
        go();
        platform.releaseUserUniqueValue = original;
      }
    }

    for (const how of ['link', 'code']) {
      it('[DCEW8' + how[0].toUpperCase() + '] an address removed while its ' + how + ' is used: refused as any invalid one, no row left held', async function () {
        const u = await accountWithChoices();
        const body = how === 'link' ? { token: u.linkToken } : { code: u.code, email: u.pending };
        if (how === 'code') assert.ok(u.code != null, 'a code was minted');
        const [removed, verified] = await provedWhileRemoved(u, async () =>
          await coreRequest.post('/' + u.username + '/account/verify-email').set('Origin', 'http://test.pryv.local').send({ appId: TRUSTED_APP, ...body }));
        assert.strictEqual(removed.status, 200, JSON.stringify(removed.body));
        assert.strictEqual(await container.findRawByValue(u.userId, u.pending), null, 'removed');
        assert.strictEqual(await container.isRowFreeFor('nobody-' + cuid().slice(-8), u.pending), true, 'the address is free: ' + JSON.stringify(verified.body));
        assert.deepStrictEqual([verified.status, verified.body.error?.id], [401, 'invalid-access-token'], JSON.stringify(verified.body));
      });
    }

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

    describe('[DCEL] the lock', function () {
      const { withPrimaryLock } = require('business/src/emails/primaryLock.ts');
      let platformDB;
      const restore = [];
      before(function () { platformDB = require('storages').platformDB; });
      afterEach(function () { while (restore.length > 0) restore.pop()(); });

      function stub (method, fn) {
        const own = Object.hasOwn(platformDB, method);
        const original = platformDB[method];
        platformDB[method] = fn;
        restore.push(() => { if (own) platformDB[method] = original; else delete platformDB[method]; });
        return original.bind(platformDB);
      }
      /** A clock of the test, for the calls it makes meanwhile. */
      function clock () {
        const realNow = Date.now;
        const c = { ahead: 0 };
        Date.now = () => realNow.call(Date) + c.ahead;
        restore.push(() => { Date.now = realNow; });
        return c;
      }
      /** The renewal of the lock, run by hand. */
      function holdRenewal () {
        const real = global.setInterval;
        const r = { run: null };
        global.setInterval = (fn, ms, ...rest) => {
          if (ms !== 5000 || r.run != null) return real(fn, ms, ...rest);
          r.run = fn;
          return real(() => {}, 1e6);
        };
        restore.push(() => { global.setInterval = real; });
        return r;
      }
      const keyOf = (userId) => 'email-promote/' + userId;
      const held = async (userId) => (await platformDB.getAccessState(keyOf(userId)))?.value;
      const refused = { id: 'too-many-requests' };

      it('[DCEW7] a lock left behind delays the change until it ends, and is then taken and given back', async function () {
        const u = await accountWithChoices();
        assert.strictEqual(await platformDB.setAccessStateIfAbsent(keyOf(u.userId), 1, Date.now() + 700), true);
        const res = await verify(u, u.linkToken);
        assert.deepStrictEqual([res.status, withoutMeta(res.body)], [200, { email: u.pending, primary: true }]);
        assert.strictEqual(await held(u.userId), undefined, 'given back');
      });

      it('[DCEL1] a change that waited too long is refused 429 with Retry-After, having written nothing, after few attempts', async function () {
        const u = await accountWithChoices();
        const c = clock();
        let attempts = 0;
        const real = stub('setAccessStateIfAbsent', async (key, ...rest) => {
          if (key !== keyOf(u.userId)) return await real(key, ...rest);
          attempts++;
          return false;
        });
        const platform = await require('platform').getPlatform();
        const updateUser = platform.updateUser;
        platform.updateUser = () => assert.fail('written');
        restore.push(() => { platform.updateUser = updateUser; });
        const realTimeout = global.setTimeout;
        global.setTimeout = (fn, ms, ...rest) => {
          if (ms > 500) return realTimeout(fn, ms, ...rest);
          c.ahead += ms;
          return realTimeout(fn, 0, ...rest);
        };
        restore.push(() => { global.setTimeout = realTimeout; });
        const res = await update(u, { emails: { setPrimary: u.proved } });
        assert.deepStrictEqual([res.status, res.body.error?.id], [429, 'too-many-requests'], JSON.stringify(res.body));
        assert.strictEqual(res.headers['retry-after'], '5');
        assert.ok(attempts >= 5 && attempts < 60, 'attempts: ' + attempts);
      });

      it('[DCEL2] a verification that waited too long answers its uniform 401, and the link still works', async function () {
        const u = await accountWithChoices();
        const c = clock();
        const real = stub('setAccessStateIfAbsent', async (key, ...rest) => {
          if (key !== keyOf(u.userId)) return await real(key, ...rest);
          c.ahead += 11_000;
          return false;
        });
        const res = await verify(u, u.linkToken);
        while (restore.length > 0) restore.pop()();
        assert.deepStrictEqual([res.status, res.body.error?.id], [401, 'invalid-access-token'], JSON.stringify(res.body));
        assert.strictEqual(await container.isRowFreeFor('nobody-' + cuid().slice(-8), u.pending), true, 'nothing written');
        const again = await verify(u, u.linkToken);
        assert.deepStrictEqual([again.status, withoutMeta(again.body)], [200, { email: u.pending, primary: true }]);
      });

      it('[DCEL3] each holder has its own value; the release leaves the lock of the next holder', async function () {
        const userId = cuid();
        const owners = [];
        for (let i = 0; i < 2; i++) await withPrimaryLock(userId, async () => { owners.push(await held(userId)); });
        assert.ok(owners.every((o) => typeof o === 'string' && o.length >= 16) && owners[0] !== owners[1], JSON.stringify(owners));
        assert.strictEqual(await held(userId), undefined);
        // Its entry ended and was taken over while it worked.
        await withPrimaryLock(userId, async () => {
          await platformDB.setAccessState(keyOf(userId), 'next-holder', Date.now() + 20_000);
        });
        assert.strictEqual(await held(userId), 'next-holder');
        await platformDB.deleteAccessState(keyOf(userId));
      });

      it('[DCEL4] a lock whose renewal fails holds until its margin, then no write starts', async function () {
        const userId = cuid();
        const renewal = holdRenewal();
        const c = clock();
        stub('extendAccessStateIfValue', async () => { throw new Error('injected'); });
        let at;
        await assert.rejects(withPrimaryLock(userId, async (assertHeld) => {
          assertHeld();
          for (at of [5_000, 10_000, 15_000, 19_000]) {
            c.ahead = at;
            await renewal.run();
            assertHeld();
          }
          at = c.ahead = 20_500;
          assertHeld();
        }), refused);
        assert.strictEqual(at, 20_500);
        assert.strictEqual(await held(userId), undefined, 'given back');
      });

      it('[DCEL5] a renewed lock holds past its first end, and nobody else takes it', async function () {
        const userId = cuid();
        const renewal = holdRenewal();
        const c = clock();
        await withPrimaryLock(userId, async (assertHeld) => {
          for (const at of [15_000, 30_000, 45_000, 60_000]) {
            c.ahead = at;
            await renewal.run();
            assertHeld();
            assert.strictEqual(await platformDB.setAccessStateIfAbsent(keyOf(userId), 'other', Date.now() + 1000), false);
          }
        });
        assert.strictEqual(await held(userId), undefined);
      });

      it('[DCEL6] a lock taken over is lost: no write starts, and the next holder keeps it', async function () {
        const userId = cuid();
        const renewal = holdRenewal();
        await assert.rejects(withPrimaryLock(userId, async (assertHeld) => {
          await platformDB.setAccessState(keyOf(userId), 'next-holder', Date.now() + 20_000);
          await renewal.run();
          assertHeld();
        }), refused);
        assert.strictEqual(await held(userId), 'next-holder');
        await platformDB.deleteAccessState(keyOf(userId));
      });

      it('[DCEL7] a change past the margin writes nothing (setPrimary, remove, account.update { email })', async function () {
        const u = await accountWithChoices();
        const c = clock();
        const real = stub('setAccessStateIfAbsent', async (key, value, expiresAt) => {
          const res = await real(key, value, expiresAt);
          if (key === keyOf(u.userId) && res) c.ahead += 25_000; // stalled once it has the lock
          return res;
        });
        const bodies = [{ emails: { setPrimary: u.proved } }, { emails: { remove: [u.proved] } }, { email: newEmail() }];
        for (const body of bodies) {
          const res = await update(u, body);
          assert.deepStrictEqual([res.status, res.body.error?.id], [429, 'too-many-requests'], JSON.stringify(body) + JSON.stringify(res.body));
        }
        const verified = await verify(u, u.linkToken);
        assert.deepStrictEqual([verified.status, verified.body.error?.id], [401, 'invalid-access-token'], JSON.stringify(verified.body));
        while (restore.length > 0) restore.pop()();
        assert.deepStrictEqual((await container.getRawEvents(u.userId)).map((e) => [e.content.value, e.content.primary, e.content.status]).sort(),
          [[u.proved, false, 'verified'], [u.pending, false, 'pending']].sort());
        assert.ok(!await usersRepository.getOnePropertyValue(u.userId, 'email'));
        assert.strictEqual(await container.isRowFreeFor('nobody-' + cuid().slice(-8), bodies[2].email), true);
      });

      it('[DCEL9] a promotion past the margin: the address is proved, not primary', async function () {
        const u = await accountWithChoices();
        const c = clock();
        let taken = 0;
        const real = stub('setAccessStateIfAbsent', async (key, value, expiresAt) => {
          const res = await real(key, value, expiresAt);
          if (key === keyOf(u.userId) && res && ++taken === 2) c.ahead += 25_000;
          return res;
        });
        const res = await verify(u, u.linkToken);
        while (restore.length > 0) restore.pop()();
        assert.deepStrictEqual([res.status, withoutMeta(res.body)], [200, { email: u.pending }]);
        assert.strictEqual(taken, 2);
        assert.ok(!await usersRepository.getOnePropertyValue(u.userId, 'email'));
      });

      it('[DCEL10] a work that does not end loses the lock after two minutes: no more renewal, no write starts, and others take it', async function () {
        const userId = cuid();
        const renewal = holdRenewal();
        const c = clock();
        let renewals = 0;
        const real = stub('extendAccessStateIfValue', async (...args) => { renewals++; return await real(...args); });
        let refusedAt;
        await withPrimaryLock(userId, async (assertHeld) => {
          for (let at = 10_000; at < 120_000; at += 10_000) {
            c.ahead = at;
            await renewal.run();
            assertHeld();
          }
          assert.strictEqual(renewals, 11);
          c.ahead = 120_000;
          await renewal.run();
          assert.throws(assertHeld, refused);
          refusedAt = c.ahead;
          await renewal.run();
          assert.strictEqual(renewals, 11, 'no longer renewed');
          c.ahead += 25_000; // past the end last set
          assert.strictEqual(await platformDB.setAccessStateIfAbsent(keyOf(userId), 'next-holder', Date.now() + 60_000), true);
        });
        assert.strictEqual(refusedAt, 120_000);
        assert.strictEqual(await held(userId), 'next-holder', 'kept by the release');
        await platformDB.deleteAccessState(keyOf(userId));
      });

      it('[DCEL11] one renewal at a time: a slow one is not overtaken', async function () {
        const userId = cuid();
        const renewal = holdRenewal();
        const c = clock();
        let calls = 0;
        let answer;
        const real = stub('extendAccessStateIfValue', async (...args) => {
          if (++calls === 1) await new Promise((resolve) => { answer = resolve; });
          return await real(...args);
        });
        await withPrimaryLock(userId, async (assertHeld) => {
          const slow = renewal.run(); // sets the end to +30 s
          c.ahead = 12_000;
          await renewal.run();
          assert.strictEqual(calls, 1);
          answer();
          await slow;
          c.ahead = 19_000;
          assertHeld();
          c.ahead = 21_000;
          assert.throws(assertHeld, refused, 'the end is the one of the slow renewal');
          await renewal.run();
          assertHeld();
          assert.strictEqual(calls, 2);
        });
      });

      it('[DCEL8] a failed release does not change the result; without a platform store the work runs', async function () {
        const userId = cuid();
        stub('deleteAccessStateIfValue', async () => { throw new Error('injected'); });
        assert.strictEqual(await withPrimaryLock(userId, async () => 'done'), 'done');
        while (restore.length > 0) restore.pop()();
        await platformDB.deleteAccessState(keyOf(userId));
        stub('setAccessStateIfAbsent', undefined);
        assert.strictEqual(await withPrimaryLock(userId, async (assertHeld) => { assertHeld(); return 'done'; }), 'done');
      });
    });
  });
});
