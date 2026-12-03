/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * `delegations.createAccount` and the address given for the new account,
 * where registration requires a proved address
 * (`account.emailVerification.requireAtRegistration`): stored as the
 * account's email only with the proof a registration needs, else recorded as
 * pending (no platform row) with a verification link mailed to it; the link
 * makes it the account's email. Elsewhere the address is stored as given.
 * In-process integration, both engines.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const nock = require('nock');
const { useNock } = require('test-helpers/src/nockScope.ts');

const MAIL_HOST = 'https://mandrillapp.local';
const MAIL_PATH = '/api/1.0/messages/send-template.json';
// A trusted app with a wildcard origin in the test config.
const TRUSTED_APP = 'pryv-test-no-cors';

const GATE_ON = { account: { emailVerification: { requireAtRegistration: true } }, services: { email: { sendVerifyEmail: true } } };
function withoutMeta (body) {
  const { meta: _meta, ...rest } = body;
  return rest;
}

const GATE_OFF = { services: { email: { sendVerifyEmail: true } } };

describe('[DCEP] controlled-account creation and the email proof policy', function () {
  this.timeout(60_000);
  useNock();

  const { withInjectedConfig } = require('test-helpers');
  const challenge = require('business/src/emails/challenge.ts');
  const container = require('business/src/emails/container.ts');
  let fixtures, usersRepository, platform, platformDB, adminKey;
  const createdAccounts = [];
  let captured;

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    fixtures = getNewFixture();
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    platform = await require('platform').getPlatform();
    platformDB = require('storages').platformDB;
    adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
  });

  beforeEach(function () {
    captured = [];
    nock(MAIL_HOST).post(MAIL_PATH).reply(200, (uri, body) => { captured.push(body); return {}; }).persist();
  });

  afterEach(async function () {
    nock.cleanAll();
    for (const t of await platformDB.getAllInvitationTokens()) {
      if (t.description === TOKEN_DESCRIPTION) await platformDB.deleteInvitationToken(t.id);
    }
  });

  after(async function () {
    for (const username of createdAccounts) {
      try {
        const id = await usersRepository.getUserIdForUsername(username);
        if (id != null) await usersRepository.deleteOne(id, username);
      } catch (_e) { /* best-effort */ }
    }
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  const TOKEN_DESCRIPTION = 'dcep test token';

  async function makeActor (prefix) {
    const username = prefix + '-' + cuid().slice(-8);
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username, token, delegationsPath: '/' + username + '/delegations' };
  }

  function newName () {
    const name = 'kid-' + cuid().slice(-8);
    createdAccounts.push(name);
    return name;
  }

  function newEmail () {
    return 'dcep-' + cuid().slice(-10).toLowerCase() + '@example.com';
  }

  async function create (parent, body) {
    return await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send(body);
  }

  async function prove (email) {
    const created = await challenge.createChallenge(email);
    assert.ok(created.ok, JSON.stringify(created));
    const verified = await challenge.verifyChallenge(email, created.code);
    assert.ok(verified.ok, JSON.stringify(verified));
    return verified.proof;
  }

  async function nameIsFree (username) {
    return (await usersRepository.getUserIdForUsername(username)) == null &&
      !(await usersRepository.usernameExistsOnPlatform(username));
  }

  async function idOf (username) {
    return await usersRepository.getUserIdForUsername(username);
  }

  async function legacyEmailOf (username) {
    return await usersRepository.getOnePropertyValue(await idOf(username), 'email');
  }

  /** True when the address's platform row is held by some account. */
  async function rowIsHeld (email) {
    return !(await container.isRowFreeFor('nobody-' + cuid().slice(-8), email));
  }

  function mailsTo (email) {
    return captured.filter((b) => b.message.to[0].email === email);
  }

  function mergeVar (body, name) {
    return body.message.global_merge_vars.find((v) => v.name === name)?.content;
  }

  async function notifyAccessesOf (actor) {
    const res = await coreRequest.get('/' + actor.username + '/accesses').set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return (res.body.accesses || []).filter((a) => a.clientData?.delegation?.kind === 'notify');
  }

  function verifyLinkToken (kid, email) {
    const mails = mailsTo(email);
    assert.strictEqual(mails.length, 1, 'one verification mail to the address');
    assert.strictEqual(mergeVar(mails[0], 'USERNAME'), kid, 'the mail names the new account');
    return mergeVar(mails[0], 'VERIFY_TOKEN');
  }

  async function postVerify (username, body) {
    return await coreRequest.post('/' + username + '/account/verify-email').set('Origin', 'http://test.pryv.local')
      .send({ appId: TRUSTED_APP, ...body });
  }

  async function requestReset (username) {
    return await withInjectedConfig({ services: { email: { sendResetPassword: true } } }, async () =>
      await coreRequest.post('/' + username + '/account/request-password-reset').send({ appId: TRUSTED_APP }));
  }

  it('[DCEP1] where no proof is required, the address is stored as given', async function () {
    const parent = await makeActor('dcep');
    const email = newEmail();
    const kid = newName();
    const res = await withInjectedConfig(GATE_OFF, async () => await create(parent, { username: kid, email }));
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.strictEqual(res.body.emailStatus, 'asserted');
    assert.ok(!('emailVerificationSent' in res.body));
    assert.strictEqual(await legacyEmailOf(kid), email);
    assert.ok(await rowIsHeld(email));
    assert.strictEqual(captured.length, 0, 'no verification mail');
  });

  it('[DCEP2] with no email, no emailStatus', async function () {
    const parent = await makeActor('dcep');
    const res = await withInjectedConfig(GATE_ON, async () => await create(parent, { username: newName() }));
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.ok(!('emailStatus' in res.body), JSON.stringify(res.body));
  });

  it('[DCEP3] where a proof is required and none is given, the address is pending and a link is mailed', async function () {
    const parent = await makeActor('dcep');
    const email = newEmail();
    const kid = newName();
    const res = await withInjectedConfig(GATE_ON, async () => await create(parent, { username: kid, email }));
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.strictEqual(res.body.emailStatus, 'pending');
    assert.strictEqual(res.body.emailVerificationSent, true);
    const legacy = await legacyEmailOf(kid);
    assert.ok(legacy == null || legacy === '', 'no primary email: ' + legacy);
    const entries = await container.getRawEvents(await idOf(kid));
    assert.deepStrictEqual(entries.map((e) => [e.content.value, e.content.primary, e.content.status]), [[email, false, 'pending']]);
    assert.strictEqual(await rowIsHeld(email), false, 'the pending address reserves nothing');
    assert.ok(verifyLinkToken(kid, email));
    // No inbox to send a password reset to: answered as a sent one, nothing sent.
    captured.length = 0;
    const reset = await requestReset(kid);
    assert.strictEqual(reset.status, 200, JSON.stringify(reset.body));
    assert.strictEqual(captured.length, 0, 'no reset mail attempted');
  });

  it('[DCEP4] the pending address stays free for its owner; the first link then fails', async function () {
    const parent = await makeActor('dcep');
    const email = newEmail();
    const kid = newName();
    await withInjectedConfig(GATE_ON, async () => {
      assert.strictEqual((await create(parent, { username: kid, email })).status, 201);
      const owner = await makeActor('dcep');
      const proof = await prove(email);
      const other = newName();
      const ok = await create(owner, { username: other, email, emailProof: proof });
      assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
      assert.strictEqual(ok.body.emailStatus, 'proved');
      const token = verifyLinkToken(kid, email);
      const refused = await postVerify(kid, { token });
      assert.strictEqual(refused.status, 401, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error.id, 'invalid-access-token');
    });
    const entry = await container.findRawByValue(await idOf(kid), email);
    assert.strictEqual(entry.content.status, 'pending');
  });

  it('[DCEP5] the mailed link makes the address the account\'s email; the password reset then reaches it', async function () {
    const parent = await makeActor('dcep');
    const email = newEmail();
    const kid = newName();
    await withInjectedConfig(GATE_ON, async () => {
      assert.strictEqual((await create(parent, { username: kid, email })).status, 201);
      const res = await postVerify(kid, { token: verifyLinkToken(kid, email) });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.deepStrictEqual(withoutMeta(res.body), { email, primary: true });
    });
    assert.strictEqual(await legacyEmailOf(kid), email);
    assert.ok(await rowIsHeld(email));
    assert.strictEqual(await container.isRowFreeFor(kid, email), true, 'held by the kid');
    const entry = await container.findRawByValue(await idOf(kid), email);
    assert.strictEqual(entry.content.primary, true);
    assert.strictEqual(entry.content.verificationMethod, 'email-link');
    captured.length = 0;
    const reset = await requestReset(kid);
    assert.strictEqual(reset.status, 200, JSON.stringify(reset.body));
    assert.deepStrictEqual(captured.map((b) => b.message.to[0].email), [email]);
    // An account whose address is still pending answers the same (no mail).
    const unproved = newName();
    assert.strictEqual((await withInjectedConfig(GATE_ON, async () => await create(parent, { username: unproved, email: newEmail() }))).status, 201);
    captured.length = 0;
    const silent = await requestReset(unproved);
    assert.deepStrictEqual([silent.status, withoutMeta(silent.body)], [reset.status, withoutMeta(reset.body)]);
    assert.strictEqual(captured.length, 0);
  });

  it('[DCEP6] with a valid proof, the address is the account\'s email, proved by code', async function () {
    const parent = await makeActor('dcep');
    const email = newEmail();
    const kid = newName();
    const proof = await prove(email);
    const res = await withInjectedConfig(GATE_ON, async () => await create(parent, { username: kid, email, emailProof: proof }));
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.strictEqual(res.body.emailStatus, 'proved');
    assert.ok(!('emailVerificationSent' in res.body));
    assert.strictEqual(await legacyEmailOf(kid), email);
    const entry = await container.findRawByValue(await idOf(kid), email);
    assert.strictEqual(entry.content.primary, true);
    assert.strictEqual(entry.content.verificationMethod, 'email-code');
    assert.strictEqual(await challenge.checkProof(email, proof), false, 'the proof is consumed');
    assert.strictEqual(captured.length, 0, 'no verification mail');
    const again = await withInjectedConfig(GATE_ON, async () => await create(parent, { username: newName(), email, emailProof: proof }));
    assert.strictEqual(again.status, 403, 'a proof works once: ' + JSON.stringify(again.body));
  });

  it('[DCEP7] a proof that is not valid for the address is refused, and nothing is created or spent', async function () {
    const parent = await makeActor('dcep');
    const email = newEmail();
    const otherProof = await prove(newEmail());
    await withInjectedConfig({ ...GATE_ON, delegation: { accountCreation: { maxPerDay: 1 } } }, async () => {
      for (const emailProof of ['not-a-proof', otherProof]) {
        const username = newName();
        const res = await create(parent, { username, email, emailProof });
        assert.strictEqual(res.status, 403, JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'forbidden');
        assert.strictEqual(res.body.error.data?.emailVerificationRequired, true);
        assert.ok(await nameIsFree(username));
      }
      assert.deepStrictEqual(await notifyAccessesOf(parent), [], 'no notify access left on the delegate');
      // The refusals gave their count back.
      assert.strictEqual((await create(parent, { username: newName() })).status, 201);
    });
    // Where an invitation token is needed, a refused proof does not consume it.
    const [token] = (await platform.generateInvitationTokens(1, 'dcep', TOKEN_DESCRIPTION)).map((t) => t.id);
    const other = await makeActor('dcep');
    await withInjectedConfig(GATE_ON, async () => {
      const refused = await create(other, { username: newName(), email, emailProof: 'not-a-proof', invitationToken: token });
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      const ok = await create(other, { username: newName(), invitationToken: token });
      assert.strictEqual(ok.status, 201, 'the token is unused: ' + JSON.stringify(ok.body));
    });
  });

  it('[DCEP8] an address another account holds is refused, and counts against the daily limit', async function () {
    const email = newEmail();
    const holder = await makeActor('dcep');
    assert.strictEqual((await withInjectedConfig(GATE_OFF, async () => await create(holder, { username: newName(), email }))).status, 201);
    captured.length = 0;
    const parent = await makeActor('dcep');
    await withInjectedConfig({ ...GATE_ON, delegation: { accountCreation: { maxPerDay: 2 } } }, async () => {
      const username = newName();
      const res = await create(parent, { username, email });
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'item-already-exists');
      assert.deepStrictEqual(Object.keys(res.body.error.data ?? {}), ['email']);
      assert.ok(await nameIsFree(username));
      assert.strictEqual(captured.length, 0, 'no mail');
      assert.strictEqual((await create(parent, { username: newName() })).status, 201);
      assert.strictEqual((await create(parent, { username: newName() })).status, 429);
    });
  });

  it('[DCEP9] with the verification mail off, the address is pending and the answer says no mail went out', async function () {
    const parent = await makeActor('dcep');
    const email = newEmail();
    const kid = newName();
    const res = await withInjectedConfig({ ...GATE_ON, services: { email: { sendVerifyEmail: false } } },
      async () => await create(parent, { username: kid, email }));
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.strictEqual(res.body.emailStatus, 'pending');
    assert.strictEqual(res.body.emailVerificationSent, false);
    const entry = await container.findRawByValue(await idOf(kid), email);
    assert.strictEqual(entry.content.status, 'pending');
    assert.strictEqual(captured.length, 0);
  });

  it('[DCEP10] a failure to record the pending address fails the creation and gives the invitation token back', async function () {
    const [token] = (await platform.generateInvitationTokens(1, 'dcep', TOKEN_DESCRIPTION)).map((t) => t.id);
    const parent = await makeActor('dcep');
    const mall = await require('mall').getMall();
    const original = mall.events.create;
    mall.events.create = async function (userId, event, ...rest) {
      if (event?.type === 'email/multiple') throw new Error('injected email record failure');
      return original.call(this, userId, event, ...rest);
    };
    const username = newName();
    let res;
    try {
      res = await withInjectedConfig(GATE_ON, async () => await create(parent, { username, email: newEmail(), invitationToken: token }));
    } finally {
      mall.events.create = original;
    }
    assert.ok(res.status >= 500, JSON.stringify(res.body));
    assert.strictEqual(res.body.error.id, 'delegation-creation-failed');
    assert.ok(await nameIsFree(username));
    const ok = await create(parent, { username: newName(), invitationToken: token });
    assert.strictEqual(ok.status, 201, 'the token was given back: ' + JSON.stringify(ok.body));
  });

  // Between the check of the address and the write of the account, another account takes the address.
  async function takenMeanwhile (parent, emailProof) {
    const email = newEmail();
    const holder = await makeActor('dcep');
    const holderProof = await prove(email);
    const holderName = newName();
    const [token, holderToken] = (await platform.generateInvitationTokens(2, 'dcep', TOKEN_DESCRIPTION)).map((t) => t.id);
    const username = newName();
    let holderStatus = null;
    // The check is done, the row is not held yet: the invitation token is claimed next.
    const original = platform.claimInvitationToken;
    platform.claimInvitationToken = async function (...args) {
      if (args[1] === username && holderStatus == null) {
        holderStatus = (await create(holder, { username: holderName, email, emailProof: holderProof, invitationToken: holderToken })).status;
      }
      return await original.apply(this, args);
    };
    const res = await withInjectedConfig({ ...GATE_ON, delegation: { accountCreation: { maxPerDay: 2 } } }, async () => {
      try {
        return await create(parent, { username, email, invitationToken: token, ...(emailProof ? { emailProof: holderProof } : {}) });
      } finally {
        platform.claimInvitationToken = original;
      }
    });
    assert.strictEqual(holderStatus, 201, 'the other account took the address');
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
    assert.strictEqual(res.body.error.id, 'item-already-exists');
    assert.deepStrictEqual(res.body.error.data, { email });
    assert.ok(await nameIsFree(username), 'no account left');
    assert.strictEqual(captured.length, 0, 'no mail');
    assert.deepStrictEqual(await notifyAccessesOf(parent), [], 'no notify access left on the delegate');
    // The address is its holder's.
    assert.strictEqual(await legacyEmailOf(holderName), email);
    assert.strictEqual(await container.isRowFreeFor(holderName, email), true);
    assert.ok(await rowIsHeld(email));
    // The token was given back (another name can use it); the refusal counts
    // against the daily limit (2), as an address held from the start does.
    await withInjectedConfig({ ...GATE_ON, delegation: { accountCreation: { maxPerDay: 2 } } }, async () => {
      const ok = await create(parent, { username: newName(), invitationToken: token });
      assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
      assert.strictEqual((await create(parent, { username: newName() })).status, 429);
    });
  }

  it('[DCEP17] an address taken by another account after the check: refused, the account and the invitation token rolled back', async function () {
    await takenMeanwhile(await makeActor('dcep'), false);
  });

  it('[DCEP18] the same with a proof of the address', async function () {
    await takenMeanwhile(await makeActor('dcep'), true);
  });

  it('[DCEP11] the core-to-core route applies the rule of the core that creates the account', async function () {
    const parent = await makeActor('dcep');
    const post = (body) => coreRequest.post('/system/delegation/create-account').set('Authorization', adminKey)
      .send({ relId: cuid(), delegate: { username: parent.username, hostSlug: 'core-example-com' }, ...body });
    await withInjectedConfig(GATE_ON, async () => {
      const pending = await post({ username: newName(), email: newEmail() });
      assert.strictEqual(pending.status, 200, JSON.stringify(pending.body));
      assert.strictEqual(pending.body.emailStatus, 'pending');
      const username = newName();
      const refused = await post({ username, email: newEmail(), emailProof: 'not-a-proof' });
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error.id, 'forbidden');
      assert.strictEqual(refused.body.error.data?.emailVerificationRequired, true);
      assert.ok(await nameIsFree(username));
    });
  });

  it('[DCEP12] the rule holds also where account creation does not follow the registration policy', async function () {
    const parent = await makeActor('dcep');
    const res = await withInjectedConfig({ ...GATE_ON, delegation: { accountCreation: { followRegistrationPolicy: false } } },
      async () => await create(parent, { username: newName(), email: newEmail() }));
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.strictEqual(res.body.emailStatus, 'pending');
  });

  it('[DCEP14] an email, proof or language that is not a string within bounds is refused 400, on both entries', async function () {
    const parent = await makeActor('dcep');
    const email = newEmail();
    const post = (body) => coreRequest.post('/system/delegation/create-account').set('Authorization', adminKey)
      .send({ relId: cuid(), delegate: { username: parent.username, hostSlug: 'core-example-com' }, ...body });
    await withInjectedConfig(GATE_ON, async () => {
      const bodies = [
        { email: [email] }, { email: { a: 1 } }, { email: 'x'.repeat(290) + '@example.com' },
        { email, emailProof: ['p'] }, { email, language: '../x' }, { email, language: 7 }
      ];
      for (const body of bodies) {
        for (const send of [(b) => create(parent, b), post]) {
          const username = newName();
          const res = await send({ username, ...body });
          assert.strictEqual(res.status, 400, JSON.stringify(body) + ' ' + JSON.stringify(res.body));
          assert.strictEqual(res.body.error.id, 'invalid-parameters-format');
          assert.ok(await nameIsFree(username));
        }
      }
    });
    assert.strictEqual(await rowIsHeld(email), false, 'no row reserved');
    assert.strictEqual(captured.length, 0, 'no mail');
  });

  it('[DCEP15] a creation rolled back after the account was written mails nobody and keeps the proof', async function () {
    const parent = await makeActor('dcep');
    const mall = await require('mall').getMall();
    const original = mall.events.create;
    mall.events.create = async function (userId, event, ...rest) {
      if (event?.type === 'delegation/delegate') throw new Error('injected anchor failure');
      return original.call(this, userId, event, ...rest);
    };
    const pendingEmail = newEmail();
    const provedEmail = newEmail();
    const proof = await prove(provedEmail);
    const names = [newName(), newName()];
    let results;
    try {
      results = await withInjectedConfig(GATE_ON, async () => [
        await create(parent, { username: names[0], email: pendingEmail }),
        await create(parent, { username: names[1], email: provedEmail, emailProof: proof })
      ]);
    } finally {
      mall.events.create = original;
    }
    for (const res of results) assert.ok(res.status >= 500, JSON.stringify(res.body));
    for (const name of names) assert.ok(await nameIsFree(name));
    assert.strictEqual(captured.length, 0, 'no mail');
    assert.strictEqual(await challenge.checkProof(provedEmail, proof), true, 'the proof is not consumed');
    // A retry mails once.
    const retry = await withInjectedConfig(GATE_ON, async () => await create(parent, { username: newName(), email: pendingEmail }));
    assert.strictEqual(retry.status, 201, JSON.stringify(retry.body));
    assert.strictEqual(retry.body.emailVerificationSent, true);
    assert.strictEqual(mailsTo(pendingEmail).length, 1);
  });

  it('[DCEP16] creations giving the same address mail it once per resend cooldown', async function () {
    const parent = await makeActor('dcep');
    const other = await makeActor('dcep');
    const email = newEmail();
    await withInjectedConfig(GATE_ON, async () => {
      const first = await create(parent, { username: newName(), email });
      assert.strictEqual(first.body.emailVerificationSent, true, JSON.stringify(first.body));
      for (const actor of [parent, other]) {
        const again = await create(actor, { username: newName(), email });
        assert.strictEqual(again.status, 201, JSON.stringify(again.body));
        assert.deepStrictEqual([again.body.emailStatus, again.body.emailVerificationSent], ['pending', false]);
      }
    });
    assert.strictEqual(mailsTo(email).length, 1);
  });
});
