/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Delegation records of one account, bounded and read by status (in-process
 * integration, both engines).
 *
 * An account can receive delegation invites it never asked for. These tests
 * check that pending invites cannot hide the account's real relationships
 * (reads by status and by relationship id, never "the newest N records"),
 * that a delegate refuses pending invites only, and that the number of
 * pending invites an account holds or sends is bounded.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

describe('[ICAP] delegation records of one account, read by status and bounded (in-process integration)', function () {
  this.timeout(180_000);

  let fixtures;

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    await require('api-server/src/methods/auth/delete.ts').default(global.app.api);
    fixtures = getNewFixture();
  });

  // Accounts created through the API (not fixtures): removed explicitly.
  const createdAccounts = [];

  after(async function () {
    const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    for (const username of createdAccounts) {
      try {
        const id = await usersRepository.getUserIdForUsername(username);
        if (id != null) await usersRepository.deleteOne(id, username);
      } catch (_e) { /* best-effort */ }
    }
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (prefix) {
    const username = prefix + '-' + cuid().slice(-8);
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username, token, delegationsPath: '/' + username + '/delegations' };
  }

  async function invite (controlled, delegate) {
    const res = await coreRequest.post(controlled.delegationsPath + '/attach-request')
      .set('Authorization', controlled.token).send({ delegateUsername: delegate.username });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
  }

  async function attachActive (controlled, delegate) {
    await invite(controlled, delegate);
    const acc = await coreRequest.post(delegate.delegationsPath + '/controlled/' + controlled.username + '/accept')
      .set('Authorization', delegate.token).send({});
    assert.strictEqual(acc.status, 200, JSON.stringify(acc.body));
  }

  async function listControlled (actor) {
    const res = await coreRequest.get(actor.delegationsPath + '/controlled').set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  async function listDelegates (actor) {
    const res = await coreRequest.get(actor.delegationsPath + '/delegates').set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }

  async function userIdOf (username) {
    const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    return await usersRepository.getUserIdForUsername(username);
  }

  async function storedAccesses (username) {
    const userId = await userIdOf(username);
    const accessesStorage = (await require('storage').getStorageLayer()).accesses;
    return await new Promise((resolve, reject) => accessesStorage.find({ id: userId, username }, {}, null,
      (err, list) => (err != null ? reject(err) : resolve(list))));
  }

  describe('[ICAP-F] a delegate holding more than one read of pending invites', function () {
    const FLOOD = 1001;
    let alice, kid, carol, dave;

    before(async function () {
      alice = await makeActor('alice'); // the delegate, flooded below
      // An account alice created: active, with no email.
      kid = 'kid-' + cuid().slice(-8);
      createdAccounts.push(kid);
      const created = await coreRequest.post(alice.delegationsPath + '/controlled').set('Authorization', alice.token).send({ username: kid });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      // Two real invites, older than the flood.
      carol = await makeActor('carol');
      dave = await makeActor('dave');
      await invite(carol, alice);
      await invite(dave, alice);
      // The flood: invite records newer than every real one, written as the
      // invite delivery writes them.
      const delegation = require('delegation');
      const mall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
      const aliceId = await userIdOf(alice.username);
      const later = Math.floor(Date.now() / 1000) + 60;
      for (let i = 0; i < FLOOD; i++) {
        await delegation.store.createMirror(mall, aliceId, {
          relId: 'flood-' + i + '-' + cuid().slice(-6),
          controlled: { username: 'flood-' + i + '-x', hostSlug: 'nowhere-example-com' },
          status: 'invite',
          origin: 'attached',
          requestedAt: later,
        }, () => later);
      }
    });

    it('[ICAP1] the active relationship is still found and listed, with every pending invite', async function () {
      const token = await coreRequest.post(alice.delegationsPath + '/controlled/' + kid + '/token')
        .set('Authorization', alice.token).send({});
      assert.strictEqual(token.status, 200, JSON.stringify(token.body));
      const body = await listControlled(alice);
      assert.strictEqual(body.truncated, undefined);
      assert.ok(body.controlled.some((c) => c.controlled.username === kid && c.status === 'active'), 'the active relationship is listed');
      assert.strictEqual(body.controlled.length, FLOOD + 3, 'every record is listed');
    });

    it('[ICAP3] an invite behind the first read can be accepted, another refused', async function () {
      const accepted = await coreRequest.post(alice.delegationsPath + '/controlled/' + carol.username + '/accept')
        .set('Authorization', alice.token).send({});
      assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
      assert.deepStrictEqual((await listDelegates(carol)).delegates.map((d) => d.status), ['active']);
      const refused = await coreRequest.post(alice.delegationsPath + '/controlled/' + dave.username + '/refuse')
        .set('Authorization', alice.token).send({});
      assert.strictEqual(refused.status, 200, JSON.stringify(refused.body));
      assert.deepStrictEqual((await listDelegates(dave)).delegates, []);
    });

    it('[ICAP2] the deletion guard still sees the account without email, and the teardown releases it', async function () {
      const { withInjectedConfig } = require('test-helpers');
      const refused = await withInjectedConfig({ 'user-account': { delete: ['personalToken', 'adminToken'] } }, async () =>
        await coreRequest.delete('/users/' + alice.username).set('Authorization', alice.token));
      assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
      assert.deepStrictEqual(refused.body.error.data.controlledAccountsWithoutEmail, [kid]);

      const adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
      const deleted = await coreRequest.delete('/users/' + alice.username).set('Authorization', adminKey);
      assert.strictEqual(deleted.status, 200, JSON.stringify(deleted.body));
      const left = (await storedAccesses(kid)).filter((a) => a.clientData?.delegation != null);
      assert.deepStrictEqual(left.map((a) => a.clientData.delegation.kind), [], 'no delegation access remains on the controlled account');
    });
  });

  describe('[ICAP-C] pending invites are bounded', function () {
    const { withInjectedConfig } = require('test-helpers');

    it('[DCAP8] past the delegate\'s limit, the request answers 429 delegation-too-many-pending-invites (received)', async function () {
      const victim = await makeActor('victim');
      const senders = [];
      for (let i = 0; i < 4; i++) senders.push(await makeActor('sender'));
      await withInjectedConfig({ delegation: { maxPendingInvitesReceived: 3 } }, async () => {
        for (let i = 0; i < 3; i++) await invite(senders[i], victim);
        const res = await coreRequest.post(senders[3].delegationsPath + '/attach-request')
          .set('Authorization', senders[3].token).send({ delegateUsername: victim.username });
        assert.strictEqual(res.status, 429, JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.id, 'delegation-too-many-pending-invites');
        assert.strictEqual(res.body.error?.data?.side, 'received');
        assert.deepStrictEqual((await listDelegates(senders[3])).delegates, [], 'nothing left on the sender');
        assert.strictEqual((await listControlled(victim)).controlled.length, 3);
      });
    });

    it('[DCAP13] past the requester\'s own limit, the request answers 429 (sent) and nothing reaches the delegate', async function () {
      const requester = await makeActor('requester');
      const delegates = [];
      for (let i = 0; i < 3; i++) delegates.push(await makeActor('delegate'));
      await withInjectedConfig({ delegation: { maxPendingInvitesSent: 2 } }, async () => {
        for (let i = 0; i < 2; i++) await invite(requester, delegates[i]);
        const res = await coreRequest.post(requester.delegationsPath + '/attach-request')
          .set('Authorization', requester.token).send({ delegateUsername: delegates[2].username });
        assert.strictEqual(res.status, 429, JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.id, 'delegation-too-many-pending-invites');
        assert.deepStrictEqual(res.body.error?.data, { side: 'sent', limit: 2 });
        assert.deepStrictEqual((await listControlled(delegates[2])).controlled, [], 'no invite delivered');
      });
    });

    it('[DCAP9] the core-to-core invite route answers 429 with the error id', async function () {
      const victim = await makeActor('victim');
      const adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
      await withInjectedConfig({ delegation: { maxPendingInvitesReceived: 1 } }, async () => {
        const post = (n) => coreRequest.post('/system/delegation/invite').set('Authorization', adminKey).send({
          action: 'create',
          relId: 'dcap9-' + n + '-' + cuid().slice(-6),
          controlled: { username: 'remote-' + n, hostSlug: 'other-core-example-com' },
          delegateUsername: victim.username,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        });
        assert.strictEqual((await post(1)).status, 200);
        const res = await post(2);
        assert.strictEqual(res.status, 429, JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.id, 'delegation-too-many-pending-invites');
      });
    });
  });

  describe('[ICAP-T] more records of one status than a read carries', function () {
    // The store answers every page full for one account: the reads are cut.
    async function withFullPages (userId, types, fn) {
      const mall = await require('mall').getMall();
      const original = mall.events.get;
      mall.events.get = async function (uid, params, ...rest) {
        if (uid === userId && Array.isArray(params?.types) && params.types.some((t) => types.includes(t))) {
          const status = (params.content || []).find((c) => c.path?.[0] === 'status')?.value ?? 'invite';
          const skip = params.skip ?? 0;
          return Array.from({ length: params.limit ?? 1000 }, (_, i) => ({
            id: 'full-' + skip + '-' + i,
            streamIds: [],
            type: params.types[0],
            time: 1,
            content: { relId: 'full-' + skip + '-' + i, status, controlled: { username: 'full-x', hostSlug: 'h' }, delegate: { username: 'full-x', hostSlug: 'h' }, requestedAt: Math.floor(Date.now() / 1000) },
          }));
        }
        return original.call(this, uid, params, ...rest);
      };
      try { return await fn(); } finally { mall.events.get = original; }
    }

    it('[DRDS8] the lists answer truncated: true', async function () {
      const actor = await makeActor('full');
      const id = await userIdOf(actor.username);
      await withFullPages(id, ['delegation/controlled', 'delegation/delegate'], async () => {
        assert.strictEqual((await listControlled(actor)).truncated, true);
        assert.strictEqual((await listDelegates(actor)).truncated, true);
      });
      assert.strictEqual((await listControlled(actor)).truncated, undefined, 'absent when nothing is cut');
    });

    it('[DRDS9] the deletion guard holds the deletion when it cannot read every active relationship', async function () {
      const actor = await makeActor('full');
      const id = await userIdOf(actor.username);
      const { withInjectedConfig } = require('test-helpers');
      const res = await withFullPages(id, ['delegation/controlled'], async () =>
        await withInjectedConfig({ 'user-account': { delete: ['personalToken', 'adminToken'] } }, async () =>
          await coreRequest.delete('/users/' + actor.username).set('Authorization', actor.token)));
      assert.notStrictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.data?.unavailable, true, JSON.stringify(res.body));
      assert.ok(await userIdOf(actor.username) != null, 'the account is still there');
    });
  });

  describe('[ICAP-R] a delegate refuses pending invites only', function () {
    it('[DRDS6] refusing an active relationship answers 404 and leaves it active on both accounts', async function () {
      const bob = await makeActor('bob'); // controlled
      const alice = await makeActor('alice'); // delegate
      await attachActive(bob, alice);

      const res = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/refuse')
        .set('Authorization', alice.token).send({});
      assert.strictEqual(res.status, 404, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'delegation-not-found');

      const controlled = (await listControlled(alice)).controlled;
      assert.deepStrictEqual(controlled.map((c) => [c.controlled.username, c.status]), [[bob.username, 'active']]);
      const delegates = (await listDelegates(bob)).delegates;
      assert.deepStrictEqual(delegates.map((d) => [d.delegate.username, d.status]), [[alice.username, 'active']]);
      const token = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token')
        .set('Authorization', alice.token).send({});
      assert.strictEqual(token.status, 200, JSON.stringify(token.body));
    });
  });
});
