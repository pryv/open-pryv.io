/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * `delegations.createAccount` creates accounts the way a registration does:
 * it follows the registration policy (invitation token, setup) unless the
 * platform opts out, and one account creates a bounded number of accounts a
 * day (in-process integration, both engines).
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

describe('[DCAL] controlled-account creation follows the registration policy and is rate limited (in-process integration)', function () {
  this.timeout(60_000);

  const { withInjectedConfig } = require('test-helpers');
  let fixtures, usersRepository, platform, platformDB, adminKey;
  const createdAccounts = [];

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

  afterEach(async function () {
    await deleteTestTokens();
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

  const TOKEN_DESCRIPTION = 'dcal test token';

  async function makeTokens (count) {
    return (await platform.generateInvitationTokens(count, 'dcal', TOKEN_DESCRIPTION)).map((t) => t.id);
  }

  async function deleteTestTokens () {
    for (const t of await platformDB.getAllInvitationTokens()) {
      if (t.description === TOKEN_DESCRIPTION) await platformDB.deleteInvitationToken(t.id);
    }
  }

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

  async function create (parent, body) {
    return await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send(body);
  }

  async function notifyAccessesOf (actor) {
    const res = await coreRequest.get('/' + actor.username + '/accesses').set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return (res.body.accesses || []).filter((a) => a.clientData?.delegation?.kind === 'notify');
  }

  async function nameIsFree (username) {
    return (await usersRepository.getUserIdForUsername(username)) == null &&
      !(await usersRepository.usernameExistsOnPlatform(username));
  }

  it('[DCAL1] on an open platform, no token is needed', async function () {
    const parent = await makeActor('dcal');
    const res = await create(parent, { username: newName() });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
  });

  it('[DCAL2] where registration needs a token, none or a wrong one is refused and nothing is left', async function () {
    await makeTokens(1);
    const parent = await makeActor('dcal');
    for (const body of [{}, { invitationToken: 'not-a-token' }]) {
      const username = newName();
      const res = await create(parent, { username, ...body });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'invitationToken-invalid');
      assert.ok(await nameIsFree(username), 'no account, no name claimed');
    }
    assert.deepStrictEqual(await notifyAccessesOf(parent), [], 'no notify access left on the delegate');
  });

  it('[DCAL3] a valid stored token creates the account and is consumed', async function () {
    const [token] = await makeTokens(1);
    const parent = await makeActor('dcal');
    const res = await create(parent, { username: newName(), invitationToken: token });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const again = await create(parent, { username: newName(), invitationToken: token });
    assert.strictEqual(again.status, 400, JSON.stringify(again.body));
    assert.strictEqual(again.body.error?.id, 'invitationToken-invalid');
  });

  it('[DCAL4] a creation that fails after the token was claimed gives it back', async function () {
    const [token] = await makeTokens(1);
    const parent = await makeActor('dcal');
    const mall = await require('mall').getMall();
    const original = mall.events.create;
    mall.events.create = async function (userId, event, ...rest) {
      if (event?.type === 'delegation/delegate') throw new Error('injected anchor failure');
      return original.call(this, userId, event, ...rest);
    };
    let res;
    try {
      res = await create(parent, { username: newName(), invitationToken: token });
    } finally {
      mall.events.create = original;
    }
    assert.ok(res.status >= 500, JSON.stringify(res.body));
    const ok = await create(parent, { username: newName(), invitationToken: token });
    assert.strictEqual(ok.status, 201, 'the token was given back: ' + JSON.stringify(ok.body));
  });

  it('[DUCR1] a creation whose roll-back cannot erase the account keeps its token consumed', async function () {
    const [token] = await makeTokens(1);
    const parent = await makeActor('dcal');
    const mall = await require('mall').getMall();
    const original = mall.events.create;
    const Deletion = require('business/src/auth/deletion.ts').default;
    const erase = Deletion.prototype.eraseAccount;
    mall.events.create = async function (userId, event, ...rest) {
      if (event?.type === 'delegation/delegate') throw new Error('injected anchor failure');
      return original.call(this, userId, event, ...rest);
    };
    Deletion.prototype.eraseAccount = async function () { throw new Error('injected erasure failure'); };
    const username = newName();
    let res;
    try {
      res = await create(parent, { username, invitationToken: token });
    } finally {
      mall.events.create = original;
      Deletion.prototype.eraseAccount = erase;
    }
    assert.ok(res.status >= 500, JSON.stringify(res.body));
    assert.ok(await usersRepository.getUserIdForUsername(username) != null, 'premise: the account stands');
    const again = await create(parent, { username: newName(), invitationToken: token });
    assert.strictEqual(again.status, 400, 'the token is not given back while the account stands: ' + JSON.stringify(again.body));
    assert.strictEqual(again.body.error?.id, 'invitationToken-invalid');
  });

  it('[DCAL5] registration closed to all refuses, unless the platform opts out', async function () {
    const parent = await makeActor('dcal');
    const refused = await withInjectedConfig({ invitationTokens: [] }, async () => await create(parent, { username: newName() }));
    assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.error?.id, 'invitationToken-invalid');
    const created = await withInjectedConfig({ invitationTokens: [], delegation: { accountCreation: { followRegistrationPolicy: false } } },
      async () => await create(parent, { username: newName() }));
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  });

  it('[DCAL6] past the daily limit, 429 with Retry-After; a failed creation does not count', async function () {
    const parent = await makeActor('dcal');
    const taken = await makeActor('taken');
    await withInjectedConfig({ delegation: { accountCreation: { maxPerDay: 2 } } }, async () => {
      const conflict = await create(parent, { username: taken.username });
      assert.strictEqual(conflict.status, 409, JSON.stringify(conflict.body));
      for (let i = 0; i < 2; i++) {
        const res = await create(parent, { username: newName() });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      }
      const refused = await create(parent, { username: newName() });
      assert.strictEqual(refused.status, 429, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error?.id, 'delegation-too-many-accounts-created');
      assert.strictEqual(refused.body.error?.data?.limit, 2);
      assert.ok(Number(refused.headers['retry-after']) > 0, 'Retry-After: ' + refused.headers['retry-after']);
      // Another account has its own count.
      const other = await makeActor('dcal');
      assert.strictEqual((await create(other, { username: newName() })).status, 201);
    });
  });

  it('[DCAL7] a wrong token counts', async function () {
    const [token] = await makeTokens(1);
    const parent = await makeActor('dcal');
    await withInjectedConfig({ delegation: { accountCreation: { maxPerDay: 2 } } }, async () => {
      for (let i = 0; i < 2; i++) {
        assert.strictEqual((await create(parent, { username: newName(), invitationToken: 'guess-' + i })).status, 400);
      }
      const refused = await create(parent, { username: newName(), invitationToken: token });
      assert.strictEqual(refused.status, 429, JSON.stringify(refused.body));
    });
  });

  it('[DCAL8] the core-to-core route applies the token rule of the core that creates the account', async function () {
    await makeTokens(1);
    const parent = await makeActor('dcal');
    const username = newName();
    const res = await coreRequest.post('/system/delegation/create-account').set('Authorization', adminKey).send({
      relId: cuid(),
      username,
      delegate: { username: parent.username, hostSlug: 'core-example-com' },
    });
    assert.strictEqual(res.status, 400, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'invitationToken-invalid');
    assert.ok(await nameIsFree(username));
  });

  it('[DCAL9] while the platform setup is pending, refused as a registration is, unless the platform opts out', async function () {
    const { KEYS } = require('business/src/admin/store.ts');
    const setup = require('business/src/admin/setupState.ts');
    const parent = await makeActor('dcal');
    const saved = await platformDB.getPlatformKv(KEYS.setupState);
    await platformDB.deletePlatformKv(KEYS.setupState);
    try {
      await setup.claimFreshPending(platformDB, { coreId: platform.coreId, now: Date.now() });
      const refused = await create(parent, { username: newName() });
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.strictEqual(refused.body.error?.id, 'forbidden');
      // The core that creates the account applies it too, whoever asks.
      const username = newName();
      const direct = await coreRequest.post('/system/delegation/create-account').set('Authorization', adminKey).send({
        relId: cuid(), username, delegate: { username: parent.username, hostSlug: 'core-example-com' },
      });
      assert.strictEqual(direct.status, 403, JSON.stringify(direct.body));
      assert.strictEqual(direct.body.error?.id, 'forbidden');
      assert.ok(await nameIsFree(username));
      const created = await withInjectedConfig({ delegation: { accountCreation: { followRegistrationPolicy: false } } },
        async () => await create(parent, { username: newName() }));
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    } finally {
      await platformDB.deletePlatformKv(KEYS.setupState);
      if (saved != null) await platformDB.setPlatformKv(KEYS.setupState, saved);
    }
  });

  it('[DCAL13] an email held by another account counts against the daily limit', async function () {
    const parent = await makeActor('dcal');
    const email = 'dcal-' + cuid().slice(-8) + '@example.com';
    await withInjectedConfig({ delegation: { accountCreation: { maxPerDay: 3 } } }, async () => {
      assert.strictEqual((await create(parent, { username: newName(), email })).status, 201);
      for (let i = 0; i < 2; i++) {
        const conflict = await create(parent, { username: newName(), email });
        assert.strictEqual(conflict.status, 409, JSON.stringify(conflict.body));
      }
      const refused = await create(parent, { username: newName() });
      assert.strictEqual(refused.status, 429, JSON.stringify(refused.body));
    });
  });

  it('[DCAL10] an email held by another account is answered as such, not as a taken username', async function () {
    const parent = await makeActor('dcal');
    const email = 'dcal-' + cuid().slice(-8) + '@example.com';
    const first = await create(parent, { username: newName(), email });
    assert.strictEqual(first.status, 201, JSON.stringify(first.body));
    const username = newName();
    const second = await create(parent, { username, email });
    assert.strictEqual(second.status, 409, JSON.stringify(second.body));
    assert.strictEqual(second.body.error?.id, 'item-already-exists');
    assert.deepStrictEqual(Object.keys(second.body.error?.data ?? {}), ['email']);
    assert.ok(await nameIsFree(username), 'the name is free again');
  });
});
