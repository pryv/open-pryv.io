/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Multiple emails per account (Pattern C).
 *
 * Covers account.get with the synthesize fallback, the account.update emails
 * operations object (add / remove / setPrimary), legacy account.update {email}
 * container sync, registration seeding, and the events-API mutation guards on
 * the reserved container stream.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, config */

const container = require('business/src/emails/container.ts');
const operations = require('business/src/emails/operations.ts');
const { getUsersRepository, User } = require('business/src/users/index.ts');
const { ErrorIds } = require('errors/src/index.ts');
const { getPlatform } = require('platform');
const errors = require('errors').factory;
const { withInjectedConfig } = require('test-helpers');

const CONTAINER = ':_emails:';

describe('[EMLS] account emails (multiple)', function () {
  this.timeout(30000);
  let fixtures;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
  });

  after(async function () {
    await fixtures.clean();
  });

  // Create a personal-token user with a known primary email.
  async function makeUser (primaryEmail) {
    const username = 'eml' + cuid().toLowerCase().slice(1, 12);
    const token = cuid();
    const user = await fixtures.user(username, { email: primaryEmail });
    await user.access({ token, type: 'personal' });
    await user.session(token);
    const usersRepository = await getUsersRepository();
    const userId = await usersRepository.getUserIdForUsername(username);
    return { username, token, userId };
  }

  function accountPath (username) { return '/' + username + '/account'; }
  function eventsPath (username) { return '/' + username + '/events'; }

  // Add pending emails through the business layer (the mail transport is off
  // in tests) and return the minted { value, token } pairs.
  async function addPending (u, values) {
    const usersRepository = await getUsersRepository();
    const legacyEmail = await usersRepository.getOnePropertyValue(u.userId, 'email');
    return await operations.addEmails({ errors, usersRepository },
      { userId: u.userId, username: u.username, user: null, accessId: 'system', legacyEmail }, values);
  }

  async function rowOwner (value) {
    const platform = await getPlatform();
    return await platform.getUsersUniqueField('email', value);
  }

  async function usernameToken (username) {
    const platform = await getPlatform();
    return platform.hashFor('username', username);
  }

  async function getAccount (u) {
    const res = await coreRequest.get(accountPath(u.username)).set('Authorization', u.token);
    return res;
  }
  async function updateAccount (u, update) {
    // The route wraps the request body into { update: body }, so the body IS
    // the update object (email, language, emails), not a wrapper around it.
    return await coreRequest.put(accountPath(u.username)).set('Authorization', u.token).send(update);
  }

  describe('[EML1] account.get', function () {
    it('[EML11] synthesizes the emails array from the legacy field when the container is empty', async function () {
      const email = cuid() + '@get-fallback.example.com';
      const u = await makeUser(email);
      // The fixture user was created via the repository, not registration, so
      // the container has not been seeded.
      const raw = await container.getRawEvents(u.userId);
      assert.strictEqual(raw.length, 0, 'container should be empty for a fixture user');

      const res = await getAccount(u);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.account.email, email);
      assert.ok(Array.isArray(res.body.account.emails));
      assert.strictEqual(res.body.account.emails.length, 1);
      const only = res.body.account.emails[0];
      assert.strictEqual(only.value, email);
      assert.strictEqual(only.primary, true);
      assert.strictEqual(only.status, 'verified');
      assert.strictEqual(only.verifiedAt, null);
      assert.strictEqual(only.verificationMethod, 'registration');
    });
  });

  describe('[EMCD] the resend cooldown in account.get', function () {
    const COOLDOWN = { account: { emailVerification: { resendCooldownMs: 120000 } } };
    const entryOf = (res, value) => res.body.account.emails.find((e) => e.value === value);

    it('[EMCD1] an address mailed less than the cooldown ago carries the time until which a resend is refused', async function () {
      const u = await makeUser(cuid() + '@cd-main.example.com');
      const x = cuid() + '@cd-pending.example.com';
      await withInjectedConfig(COOLDOWN, async () => {
        await addPending(u, [x]);
        const sentAt = (await container.findRawByValue(u.userId, x)).content.verificationSentAt;
        assert.strictEqual(typeof sentAt, 'number');

        const res = await getAccount(u);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        const until = entryOf(res, x).verificationCooldownUntil;
        assert.strictEqual(until, sentAt + 120, 'send time + cooldown, in seconds');
        assert.strictEqual(res.body.account.emails.find((e) => e.primary).verificationCooldownUntil, null, 'nothing was mailed to the primary');

        // The same answer the refused resend gives.
        const resend = await updateAccount(u, { emails: { resend: [x] } });
        assert.strictEqual(resend.status, 400, JSON.stringify(resend.body));
        const retry = resend.body.error.data.retryAfterSeconds;
        const expected = Math.ceil(until - Date.now() / 1000);
        assert.ok(Math.abs(retry - expected) <= 1, 'retryAfterSeconds ' + retry + ' matches the field (' + expected + ')');
      });
    });

    it('[EMCD2] the field is null once the cooldown is over, when it is off, and for a proved address', async function () {
      const u = await makeUser(cuid() + '@cd-null.example.com');
      const x = cuid() + '@cd-elapsed.example.com';
      const y = cuid() + '@cd-proved.example.com';
      await withInjectedConfig(COOLDOWN, async () => {
        const minted = await addPending(u, [x, y]);
        const ev = await container.findRawByValue(u.userId, x);
        await container.setContent(u.userId, ev, { verificationSentAt: Date.now() / 1000 - 121 });
        assert.strictEqual(await operations.verifyToken(u.userId, minted.find((m) => m.value === y).token, u.username), y);

        const res = await getAccount(u);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(entryOf(res, x).verificationCooldownUntil, null, 'elapsed');
        assert.strictEqual(entryOf(res, y).verificationCooldownUntil, null, 'proved');
        // The resend is accepted again (the mail itself is off in tests).
        const resend = await updateAccount(u, { emails: { resend: [x] } });
        assert.strictEqual(resend.status, 200, JSON.stringify(resend.body));
        assert.strictEqual(typeof entryOf(resend, x).verificationCooldownUntil, 'number', 'the resend starts a new cooldown, returned by account.update');
      });
      await withInjectedConfig({ account: { emailVerification: { resendCooldownMs: 0 } } }, async () => {
        const res = await getAccount(u);
        assert.strictEqual(entryOf(res, x).verificationCooldownUntil, null, 'cooldown off');
      });
    });
  });

  describe('[EML2] add', function () {
    it('[EML21] adds pending, non-primary emails and reflects them in account.get', async function () {
      const u = await makeUser(cuid() + '@add.example.com');
      const newEmail = cuid() + '@added.example.com';
      const res = await updateAccount(u, { emails: { add: [newEmail] } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const added = res.body.account.emails.find((e) => e.value === newEmail);
      assert.ok(added, 'added email present');
      assert.strictEqual(added.primary, false);
      assert.strictEqual(added.status, 'pending');
      assert.strictEqual(added.verifiedAt, null);
      // The primary (seeded on first mutation) remains.
      assert.ok(res.body.account.emails.some((e) => e.primary === true && e.status === 'verified'));
    });

    it('[SWS3] an added email\'s record carries created and modified, and modifiedSince returns it', async function () {
      const u = await makeUser(cuid() + '@stamp.example.com');
      const newEmail = cuid() + '@stamped.example.com';
      const tBefore = Date.now() / 1000;
      const res = await updateAccount(u, { emails: { add: [newEmail] } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const synced = await coreRequest.get(eventsPath(u.username)).set('Authorization', u.token)
        .query({ streams: JSON.stringify([CONTAINER]), modifiedSince: tBefore });
      assert.strictEqual(synced.status, 200, JSON.stringify(synced.body));
      const record = synced.body.events.find((e) => e.content?.value === newEmail);
      assert.ok(record != null, 'the pending record is returned by a sync from before the add: ' + JSON.stringify(synced.body.events));
      assert.strictEqual(typeof record.created, 'number');
      assert.ok(record.created >= tBefore, 'created is the write time');
      assert.ok(record.modified >= record.created, 'modified is set, not before created');
      assert.strictEqual(typeof record.createdBy, 'string');
      assert.strictEqual(typeof record.modifiedBy, 'string');
    });

    it('[EML22] rejects an email another account registered or proved, accepts one merely pending there', async function () {
      const taken = cuid() + '@taken.example.com';
      await makeUser(taken); // user B registered `taken`
      const u = await makeUser(cuid() + '@adder.example.com');
      const res = await updateAccount(u, { emails: { add: [taken] } });
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'item-already-exists');

      const proved = cuid() + '@proved.example.com';
      const prover = await makeUser(cuid() + '@prover.example.com');
      const [{ token }] = await addPending(prover, [proved]);
      assert.strictEqual(await operations.verifyToken(prover.userId, token, prover.username), proved);
      const provedRes = await updateAccount(u, { emails: { add: [proved] } });
      assert.strictEqual(provedRes.status, 409, JSON.stringify(provedRes.body));
      assert.strictEqual(provedRes.body.error.id, 'item-already-exists');

      const pending = cuid() + '@pending-elsewhere.example.com';
      await addPending(prover, [pending]);
      const pendingRes = await updateAccount(u, { emails: { add: [pending] } });
      assert.strictEqual(pendingRes.status, 200, JSON.stringify(pendingRes.body));
    });

    it('[EML23] enforces the maxEmails cap', async function () {
      const max = config.get('account:maxEmails') || 5;
      const u = await makeUser(cuid() + '@cap.example.com');
      const fill = [];
      for (let i = 0; i < max - 1; i++) fill.push(cuid() + `.f${i}@cap.example.com`);
      const okRes = await updateAccount(u, { emails: { add: fill } });
      assert.strictEqual(okRes.status, 200, JSON.stringify(okRes.body));
      assert.strictEqual(okRes.body.account.emails.length, max);
      const overRes = await updateAccount(u, { emails: { add: [cuid() + '.over@cap.example.com'] } });
      assert.strictEqual(overRes.status, 400, JSON.stringify(overRes.body));
    });
  });

  describe('[EML3] remove', function () {
    it('[EML31] removes a non-primary email and releases its platform row', async function () {
      const u = await makeUser(cuid() + '@rm.example.com');
      const extra = cuid() + '@removable.example.com';
      await updateAccount(u, { emails: { add: [extra] } });
      const res = await updateAccount(u, { emails: { remove: [extra] } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(!res.body.account.emails.some((e) => e.value === extra));
      // The row is free again: another user can now claim it.
      const other = await makeUser(cuid() + '@rm-other.example.com');
      const claim = await updateAccount(other, { emails: { add: [extra] } });
      assert.strictEqual(claim.status, 200, JSON.stringify(claim.body));
    });

    it('[EML32] refuses to remove the primary email', async function () {
      const primary = cuid() + '@rm-primary.example.com';
      const u = await makeUser(primary);
      await updateAccount(u, { emails: { add: [cuid() + '@seed.example.com'] } }); // seed container
      const res = await updateAccount(u, { emails: { remove: [primary] } });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'invalid-operation');
    });
  });

  describe('[EML4] setPrimary', function () {
    it('[EML41] refuses to set a pending email as primary', async function () {
      const u = await makeUser(cuid() + '@sp.example.com');
      const pending = cuid() + '@pending.example.com';
      await updateAccount(u, { emails: { add: [pending] } });
      const res = await updateAccount(u, { emails: { setPrimary: pending } });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'invalid-operation');
    });

    it('[EML42] swaps primary for a verified email: legacy field, flags and rows', async function () {
      const oldPrimary = cuid() + '@old-primary.example.com';
      const u = await makeUser(oldPrimary);
      const next = cuid() + '@new-primary.example.com';
      await updateAccount(u, { emails: { add: [next] } });
      // Internal seam: make it verified (no public API can forge this).
      const ok = await container.markVerified(u.userId, next, 'operator');
      assert.strictEqual(ok, true);

      const res = await updateAccount(u, { emails: { setPrimary: next } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      // Legacy scalar now points to the new value.
      assert.strictEqual(res.body.account.email, next);
      const newView = res.body.account.emails.find((e) => e.value === next);
      const oldView = res.body.account.emails.find((e) => e.value === oldPrimary);
      assert.strictEqual(newView.primary, true);
      assert.strictEqual(newView.status, 'verified');
      assert.ok(oldView, 'old primary stays in the container');
      assert.strictEqual(oldView.primary, false);
      assert.strictEqual(oldView.status, 'verified');

      // account.get agrees (legacy field authoritative).
      const getRes = await getAccount(u);
      assert.strictEqual(getRes.body.account.email, next);

      // Old primary value still belongs to the user: another user cannot claim it.
      const other = await makeUser(cuid() + '@sp-other.example.com');
      const claim = await updateAccount(other, { emails: { add: [oldPrimary] } });
      assert.strictEqual(claim.status, 409, JSON.stringify(claim.body));
    });

    it('[EML43] the swap records the calling access as the modifier of both entries', async function () {
      const oldPrimary = cuid() + '@by-old.example.com';
      const u = await makeUser(oldPrimary);
      const next = cuid() + '@by-new.example.com';
      await updateAccount(u, { emails: { add: [next] } });
      assert.strictEqual(await container.markVerified(u.userId, next, 'operator'), true);
      const records = async () => (await coreRequest.get(eventsPath(u.username)).set('Authorization', u.token)
        .query({ streams: JSON.stringify([CONTAINER]) })).body.events;
      const accessId = (await records()).find((e) => e.content?.value === next).createdBy;
      assert.ok(accessId != null && accessId !== 'system', 'the add was made by the calling access: ' + accessId);

      const res = await updateAccount(u, { emails: { setPrimary: next } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const after = await records();
      assert.strictEqual(after.find((e) => e.content?.value === next).modifiedBy, accessId);
      assert.strictEqual(after.find((e) => e.content?.value === oldPrimary).modifiedBy, accessId);
    });
  });

  describe('[EML5] legacy account.update {email} compatibility', function () {
    it('[EML51] a brand-new value becomes primary+verified and the old primary is kept', async function () {
      const oldPrimary = cuid() + '@legacy-old.example.com';
      const u = await makeUser(oldPrimary);
      await updateAccount(u, { emails: { add: [cuid() + '@legacy-seed.example.com'] } }); // seed
      const brandNew = cuid() + '@legacy-new.example.com';
      const res = await updateAccount(u, { email: brandNew });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.account.email, brandNew);
      const newView = res.body.account.emails.find((e) => e.value === brandNew);
      const oldView = res.body.account.emails.find((e) => e.value === oldPrimary);
      assert.strictEqual(newView.primary, true);
      assert.strictEqual(newView.status, 'verified');
      assert.strictEqual(newView.verificationMethod, 'legacy');
      assert.strictEqual(newView.verifiedAt, null, 'a legacy assertion is not a real verification');
      assert.ok(oldView, 'old primary kept as verified non-primary');
      assert.strictEqual(oldView.primary, false);
      assert.strictEqual(oldView.status, 'verified');
    });

    it('[EML52] an existing pending value is promoted and marked verified (method null)', async function () {
      const oldPrimary = cuid() + '@legacy-p-old.example.com';
      const u = await makeUser(oldPrimary);
      const pending = cuid() + '@legacy-pending.example.com';
      await updateAccount(u, { emails: { add: [pending] } });
      const res = await updateAccount(u, { email: pending });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.account.email, pending);
      const promoted = res.body.account.emails.find((e) => e.value === pending);
      assert.strictEqual(promoted.primary, true);
      assert.strictEqual(promoted.status, 'verified');
      assert.strictEqual(promoted.verificationMethod, 'legacy');
    });

    it('[EML53] an existing verified value is promoted', async function () {
      const oldPrimary = cuid() + '@legacy-v-old.example.com';
      const u = await makeUser(oldPrimary);
      const verified = cuid() + '@legacy-verified.example.com';
      await updateAccount(u, { emails: { add: [verified] } });
      await container.markVerified(u.userId, verified, 'operator');
      const res = await updateAccount(u, { email: verified });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const promoted = res.body.account.emails.find((e) => e.value === verified);
      assert.strictEqual(promoted.primary, true);
      assert.strictEqual(promoted.status, 'verified');
    });
  });

  describe('[EML6] registration seeding', function () {
    it('[EML61] a registered user gets a primary verified container event', async function () {
      const savedIntegrity = process.env.DISABLE_INTEGRITY_CHECK;
      process.env.DISABLE_INTEGRITY_CHECK = '1';
      try {
        const username = 'reg' + cuid().toLowerCase().slice(1, 12);
        const email = username + '@registration.example.com';
        const regRes = await coreRequest.post('/users').send({
          appId: 'test-emails',
          username,
          password: 'testpassw0rd',
          email,
          insurancenumber: String(Math.floor(Math.random() * 90000) + 10000),
          language: 'en'
        });
        assert.ok(regRes.status === 201 || regRes.status === 200,
          `Registration failed: ${regRes.status} ${JSON.stringify(regRes.body)}`);
        const usersRepository = await getUsersRepository();
        const userId = await usersRepository.getUserIdForUsername(username);
        const raw = await container.getRawEvents(userId);
        assert.strictEqual(raw.length, 1, 'exactly one seeded container event');
        assert.strictEqual(raw[0].content.value, email);
        assert.strictEqual(raw[0].content.primary, true);
        assert.strictEqual(raw[0].content.status, 'verified');
        assert.strictEqual(raw[0].content.verificationMethod, 'registration');
        await usersRepository.deleteOne(userId, username);
      } finally {
        if (savedIntegrity != null) process.env.DISABLE_INTEGRITY_CHECK = savedIntegrity;
        else delete process.env.DISABLE_INTEGRITY_CHECK;
      }
    });
  });

  describe('[EML8] a pending email claims no address', function () {
    it('[EML81] an address pending on one account stays open to registration; its link then fails', async function () {
      const savedIntegrity = process.env.DISABLE_INTEGRITY_CHECK;
      process.env.DISABLE_INTEGRITY_CHECK = '1';
      try {
        const a = await makeUser(cuid() + '@pend-a.example.com');
        const x = cuid() + '@pend-claimed.example.com';
        const [{ token }] = await addPending(a, [x]);
        assert.strictEqual(await rowOwner(x), null, 'a pending address holds no row');

        const username = 'reg' + cuid().toLowerCase().slice(1, 12);
        const regRes = await coreRequest.post('/users').send({
          appId: 'test-emails',
          username,
          password: 'testpassw0rd',
          email: x,
          insurancenumber: String(Math.floor(Math.random() * 90000) + 10000),
          language: 'en'
        });
        assert.strictEqual(regRes.status, 201, JSON.stringify(regRes.body));
        assert.strictEqual(await rowOwner(x), await usernameToken(username));

        const pendingEntry = await container.findRawByValue(a.userId, x);
        assert.strictEqual(pendingEntry.content.status, 'pending');
        assert.strictEqual(await operations.verifyToken(a.userId, token, a.username), null,
          'the link of an address another account now holds fails uniformly');
        assert.strictEqual((await container.findRawByValue(a.userId, x)).content.status, 'pending');
        assert.strictEqual(await rowOwner(x), await usernameToken(username), 'the registrant keeps the row');

        const usersRepository = await getUsersRepository();
        await usersRepository.deleteOne(await usersRepository.getUserIdForUsername(username), username);
      } finally {
        if (savedIntegrity != null) process.env.DISABLE_INTEGRITY_CHECK = savedIntegrity;
        else delete process.env.DISABLE_INTEGRITY_CHECK;
      }
    });

    it('[EML82] two accounts pending on one address: the first proof takes the row, the second fails', async function () {
      const a = await makeUser(cuid() + '@race-a.example.com');
      const b = await makeUser(cuid() + '@race-b.example.com');
      const x = cuid() + '@race-shared.example.com';
      const [{ token: tokenA }] = await addPending(a, [x]);
      const [{ token: tokenB }] = await addPending(b, [x]);

      assert.strictEqual(await operations.verifyToken(a.userId, tokenA, a.username), x);
      assert.strictEqual(await rowOwner(x), await usernameToken(a.username));

      assert.strictEqual(await operations.verifyToken(b.userId, tokenB, b.username), null);
      assert.strictEqual(await rowOwner(x), await usernameToken(a.username), 'the row stays with the first prover');
      const entryB = await container.findRawByValue(b.userId, x);
      assert.strictEqual(entryB.content.status, 'pending', 'the second account is not verified');
      assert.strictEqual(entryB.content.verificationMethod, null);
    });

    it('[EMRV1] no verification mail is resent for an address another account has proved since', async function () {
      const a = await makeUser(cuid() + '@resend-a.example.com');
      const b = await makeUser(cuid() + '@resend-b.example.com');
      const x = cuid() + '@resend-shared.example.com';
      const free = cuid() + '@resend-free.example.com';
      await addPending(b, [x, free]);
      const [{ token }] = await addPending(a, [x]);
      assert.strictEqual(await operations.verifyToken(a.userId, token, a.username), x);
      const usersRepository = await getUsersRepository();
      const ctxB = { userId: b.userId, username: b.username, user: null, accessId: 'system', legacyEmail: await usersRepository.getOnePropertyValue(b.userId, 'email') };
      const before = (await container.findRawByValue(b.userId, x)).content.verificationTokenHash;
      await withInjectedConfig({ account: { emailVerification: { resendCooldownMs: 0 } } }, async () => {
        await assert.rejects(operations.resendVerification({ errors, usersRepository }, ctxB, x),
          (err) => err.id === ErrorIds.ItemAlreadyExists);
        // an address nobody holds is still resent
        const minted = await operations.resendVerification({ errors, usersRepository }, ctxB, free);
        assert.strictEqual(minted.value, free);
      });
      assert.strictEqual((await container.findRawByValue(b.userId, x)).content.verificationTokenHash, before, 'no new link was minted');
    });

    it('[EML83] removing a pending address never touches the row another account holds', async function () {
      const a = await makeUser(cuid() + '@rm-pend-a.example.com');
      const b = await makeUser(cuid() + '@rm-pend-b.example.com');
      const x = cuid() + '@rm-pend-shared.example.com';
      await addPending(b, [x]);
      const [{ token }] = await addPending(a, [x]);
      assert.strictEqual(await operations.verifyToken(a.userId, token, a.username), x);

      const res = await updateAccount(b, { emails: { remove: [x] } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(!res.body.account.emails.some((e) => e.value === x));
      assert.strictEqual(await rowOwner(x), await usernameToken(a.username), 'the holder keeps its row');
    });
  });

  describe('[EML9] concurrent legacy email updates', function () {
    it('[EML84] a failed same-name registration releases only its own address, never the winner\'s rows', async function () {
      const username = 'reg' + cuid().toLowerCase().slice(1, 12);
      const winnerEmail = cuid() + '@rb-winner.example.com';
      const loserEmail = cuid() + '@rb-loser.example.com';
      const regRes = await coreRequest.post('/users').send({
        appId: 'test-emails',
        username,
        password: 'testpassw0rd',
        email: winnerEmail,
        insurancenumber: String(Math.floor(Math.random() * 90000) + 10000),
        language: 'en'
      });
      assert.strictEqual(regRes.status, 201, JSON.stringify(regRes.body));
      const usersRepository = await getUsersRepository();
      const platform = await getPlatform();
      try {
        // A concurrent registration of the same name reserved its own address
        // under the same name, then lost the local insert to the winner.
        assert.strictEqual(await platform.reserveUserUniqueValue(username, 'email', loserEmail), true);
        await usersRepository.compensateFailedInsert({ id: cuid(), username, email: loserEmail, language: 'en' });
        assert.strictEqual(await rowOwner(loserEmail), null, 'the failed attempt releases its own address');
        assert.strictEqual(await rowOwner(winnerEmail), await usernameToken(username), 'the winner keeps its address');
        assert.notStrictEqual(await platform.getUserCore(username), null, 'the winner keeps its name claim');
        assert.strictEqual(await platform.getUserIndexedField(username, 'language'), 'en', 'the winner keeps its indexed fields');
      } finally {
        await usersRepository.deleteOne(await usersRepository.getUserIdForUsername(username), username);
      }
    });

    async function registerWinner (email) {
      const username = 'reg' + cuid().toLowerCase().slice(1, 12);
      const regRes = await coreRequest.post('/users').send({
        appId: 'test-emails',
        username,
        password: 'testpassw0rd',
        email,
        insurancenumber: String(Math.floor(Math.random() * 90000) + 10000),
        language: 'en'
      });
      assert.strictEqual(regRes.status, 201, JSON.stringify(regRes.body));
      return username;
    }

    it('[EML85] a failed double submit of the same registration keeps the winner\'s own address', async function () {
      const email = cuid() + '@rb-double.example.com';
      const username = await registerWinner(email);
      const usersRepository = await getUsersRepository();
      try {
        await usersRepository.compensateFailedInsert({ id: cuid(), username, email, language: 'en' });
        assert.strictEqual(await rowOwner(email), await usernameToken(username), 'the winner keeps its address');
      } finally {
        await usersRepository.deleteOne(await usersRepository.getUserIdForUsername(username), username);
      }
    });

    it('[EML86] a user insert refused because its name is taken gives back only its own reserved address', async function () {
      const winnerEmail = cuid() + '@rb-taken-winner.example.com';
      const loserEmail = cuid() + '@rb-taken-loser.example.com';
      const username = await registerWinner(winnerEmail);
      const usersRepository = await getUsersRepository();
      const platform = await getPlatform();
      const winnerId = await usersRepository.getUserIdForUsername(username);
      try {
        assert.strictEqual(await platform.reserveUserUniqueValue(username, 'email', loserEmail), true);
        const loser = new User({ id: cuid(), username, password: 'testpassw0rd', email: loserEmail, insurancenumber: '12345', language: 'en' });
        await assert.rejects(() => usersRepository.insertOne(loser), (err) => err.id === ErrorIds.ItemAlreadyExists);
        assert.strictEqual(await rowOwner(loserEmail), null, 'the refused attempt gives its address back');
        assert.strictEqual(await rowOwner(winnerEmail), await usernameToken(username), 'the winner keeps its address');

        // Same refusal for an insert that carries the winner's own id and values: nothing is undone.
        const replay = new User({ id: winnerId, username, password: 'testpassw0rd', email: winnerEmail, insurancenumber: '12345', language: 'en' });
        await assert.rejects(() => usersRepository.insertOne(replay), (err) => err.id === ErrorIds.ItemAlreadyExists);
        assert.strictEqual(await usersRepository.getUserIdForUsername(username), winnerId, 'the account is left intact');
        assert.strictEqual(await rowOwner(winnerEmail), await usernameToken(username));
        const login = await coreRequest.post('/' + username + '/auth/login').set('Origin', 'http://test.pryv.local')
          .send({ username, password: 'testpassw0rd', appId: 'pryv-test' });
        assert.strictEqual(login.status, 200, JSON.stringify(login.body));
      } finally {
        await usersRepository.deleteOne(winnerId, username);
      }
    });

    it('[EML87] a user insert refused because its name is taken keeps the winner\'s verified secondary address', async function () {
      const username = await registerWinner(cuid() + '@rb-sec-winner.example.com');
      const usersRepository = await getUsersRepository();
      const winnerId = await usersRepository.getUserIdForUsername(username);
      try {
        const secondary = cuid() + '@rb-sec-proved.example.com';
        const [{ token }] = await addPending({ userId: winnerId, username }, [secondary]);
        assert.strictEqual(await operations.verifyToken(winnerId, token, username), secondary);
        assert.strictEqual(await rowOwner(secondary), await usernameToken(username), 'the proof claimed the row');

        const attempt = new User({ id: cuid(), username, password: 'testpassw0rd', email: secondary, insurancenumber: '12345', language: 'en' });
        await assert.rejects(() => usersRepository.insertOne(attempt), (err) => err.id === ErrorIds.ItemAlreadyExists);
        assert.strictEqual(await rowOwner(secondary), await usernameToken(username), 'the winner keeps its verified secondary address');
      } finally {
        await usersRepository.deleteOne(winnerId, username);
      }
    });

    it('[EML88] a failed same-name attempt gives back a value the winner does not hold, even the literal "null"', async function () {
      const usersRepository = await getUsersRepository();
      const platform = await getPlatform();
      // A winner holding no email at all: only its index entry exists.
      const username = 'reg' + cuid().toLowerCase().slice(1, 12);
      const winnerId = cuid();
      await usersRepository.usersIndex.addUser(username, winnerId);
      try {
        assert.strictEqual(await usersRepository.getOnePropertyValue(winnerId, 'email'), null, 'the winner holds no email');
        assert.strictEqual(await platform.reserveUserUniqueValue(username, 'email', 'null'), true);
        await usersRepository.compensateFailedInsert({ id: cuid(), username, email: 'null', language: 'en' });
        assert.strictEqual(await rowOwner('null'), null, 'the attempt\'s row is released');
      } finally {
        await platform.releaseUserUniqueValue(username, 'email', 'null');
        await usersRepository.usersIndex.deleteById(winnerId);
        await platform.deleteUserCore(username);
      }
    });

    it('[EML91] two accounts updating to the same address at once: one wins, the other keeps its address', async function () {
      this.timeout(180000);
      const usersRepository = await getUsersRepository();
      const users = [];
      for (const tag of ['ra', 'rb']) {
        const email = cuid() + `@race-${tag}.example.com`;
        const u = await makeUser(email);
        u.email = email;
        users.push(u);
      }
      const lookupBudget = require('../src/routes/reg/emailLookupBudget.ts');
      for (let i = 0; i < 50; i++) {
        // each address tried counts on the account's lookup budget
        await lookupBudget.clear();
        const x = cuid() + `.${i}@race-legacy.example.com`;
        const results = await Promise.all(users.map((u) => updateAccount(u, { email: x })));
        const statuses = results.map((r) => r.status);
        assert.deepStrictEqual([...statuses].sort(), [200, 409], `iteration ${i}: ${JSON.stringify(results.map((r) => r.body))}`);
        const winner = users[statuses.indexOf(200)];
        const loser = users[statuses.indexOf(409)];
        assert.strictEqual(await rowOwner(x), await usernameToken(winner.username), `iteration ${i}: row owner`);
        assert.strictEqual(await usersRepository.getOnePropertyValue(loser.userId, 'email'), loser.email,
          `iteration ${i}: the refused account keeps its email`);
        assert.strictEqual(await rowOwner(loser.email), await usernameToken(loser.username),
          `iteration ${i}: the refused account keeps its row`);
        winner.email = x;
      }
    });
  });

  describe('[EML7] events-API mutation guards on the container', function () {
    async function seededUser () {
      const u = await makeUser(cuid() + '@guard.example.com');
      // Seed the container + one extra so a target event exists.
      await updateAccount(u, { emails: { add: [cuid() + '@guard-extra.example.com'] } });
      const raw = await container.getRawEvents(u.userId);
      return { u, raw };
    }

    it('[EML71] refuses events.create into the container (personal token)', async function () {
      const { u } = await seededUser();
      const res = await coreRequest.post(eventsPath(u.username)).set('Authorization', u.token)
        .send({ streamIds: [CONTAINER], type: 'note/txt', content: 'forged' });
      assert.ok(res.status >= 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'emails-reserved-stream');
    });

    it('[EML72] refuses events.update on a container event (personal token)', async function () {
      const { u, raw } = await seededUser();
      const target = raw[0];
      const res = await coreRequest.put(eventsPath(u.username) + '/' + target.id).set('Authorization', u.token)
        .send({ content: { ...target.content, status: 'verified' } });
      assert.ok(res.status >= 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'emails-reserved-stream');
    });

    it('[EML73] refuses events.delete on a container event (personal token)', async function () {
      const { u, raw } = await seededUser();
      const target = raw[0];
      const res = await coreRequest.delete(eventsPath(u.username) + '/' + target.id).set('Authorization', u.token);
      assert.ok(res.status >= 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'emails-reserved-stream');
    });

    it('[EML75] refuses moving an ordinary event INTO the container via events.update', async function () {
      const { u } = await seededUser();
      const stream = await coreRequest.post('/' + u.username + '/streams').set('Authorization', u.token)
        .send({ id: 'diary', name: 'Diary' });
      assert.strictEqual(stream.status, 201, JSON.stringify(stream.body));
      const plain = await coreRequest.post(eventsPath(u.username)).set('Authorization', u.token)
        .send({ streamIds: ['diary'], type: 'note/txt', content: 'plain' });
      assert.strictEqual(plain.status, 201, JSON.stringify(plain.body));
      const moved = await coreRequest.put(eventsPath(u.username) + '/' + plain.body.event.id)
        .set('Authorization', u.token)
        .send({ streamIds: [CONTAINER] });
      assert.ok(moved.status >= 400, 'must not move an event into the container: ' + JSON.stringify(moved.body));
      assert.strictEqual(moved.body?.error?.data?.id, 'emails-reserved-stream');
    });

    it('[EML74] excludes the container from a wildcard events.get but returns it when named', async function () {
      const { u } = await seededUser();
      const wildcard = await coreRequest.get(eventsPath(u.username)).set('Authorization', u.token)
        .query({ streams: JSON.stringify(['*']) });
      assert.strictEqual(wildcard.status, 200);
      assert.ok(!wildcard.body.events.some((e) => (e.streamIds || []).includes(CONTAINER)),
        'wildcard must not surface container events');

      const named = await coreRequest.get(eventsPath(u.username)).set('Authorization', u.token)
        .query({ streams: JSON.stringify([CONTAINER]) });
      assert.strictEqual(named.status, 200, JSON.stringify(named.body));
      assert.ok(named.body.events.length >= 1, 'named query surfaces container events');
      assert.ok(named.body.events.every((e) => (e.streamIds || []).includes(CONTAINER)));
    });

    function streamsPath (username) { return '/' + username + '/streams'; }

    it('[EML76] refuses streams.create under the container (personal token)', async function () {
      const { u } = await seededUser();
      const res = await coreRequest.post(streamsPath(u.username)).set('Authorization', u.token)
        .send({ id: 'forged-child', parentId: CONTAINER, name: 'Forged' });
      assert.ok(res.status >= 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'emails-reserved-stream');
    });

    it('[EML77] refuses streams.update on the container (personal token)', async function () {
      const { u } = await seededUser();
      const res = await coreRequest.put(streamsPath(u.username) + '/' + encodeURIComponent(CONTAINER))
        .set('Authorization', u.token).send({ name: 'Renamed' });
      assert.ok(res.status >= 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'emails-reserved-stream');
    });

    it('[EML78] refuses streams.delete of the container (personal token)', async function () {
      const { u } = await seededUser();
      const res = await coreRequest.delete(streamsPath(u.username) + '/' + encodeURIComponent(CONTAINER))
        .set('Authorization', u.token);
      assert.ok(res.status >= 400, JSON.stringify(res.body));
      assert.strictEqual(res.body?.error?.data?.id, 'emails-reserved-stream');
    });

    it('[EML79] a non-personal token with star read cannot read the container by naming it', async function () {
      const username = 'eml' + cuid().toLowerCase().slice(1, 12);
      const personal = cuid();
      const appToken = cuid();
      const user = await fixtures.user(username, { email: cuid() + '@e79.example.com' });
      await user.access({ token: personal, type: 'personal' });
      await user.session(personal);
      await user.access({ token: appToken, type: 'app', permissions: [{ streamId: '*', level: 'read' }] });
      // Seed the container with a personal add.
      await coreRequest.put('/' + username + '/account').set('Authorization', personal)
        .send({ emails: { add: [cuid() + '@e79-extra.example.com'] } });
      // The app token names the container explicitly — it must still get nothing
      // (the container is account PII, blocked for non-personal tokens).
      const named = await coreRequest.get(eventsPath(username)).set('Authorization', appToken)
        .query({ streams: JSON.stringify([CONTAINER]) });
      assert.strictEqual(named.status, 200, JSON.stringify(named.body));
      assert.ok(!named.body.events.some((e) => (e.streamIds || []).includes(CONTAINER)),
        'a non-personal token must not read the emails container even when naming it');
    });
  });
});
