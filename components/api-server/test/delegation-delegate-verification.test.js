/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [DVF] a relationship is bound to the delegate ACCOUNT, not its name (same
 * core, in-process integration).
 *
 * A delegate account erased without its relationships' teardown leaves, on
 * the controlled account, a control access, a delegate token and what that
 * token granted. When its name is registered again, the new account must not
 * be taken for the old one: a token issue checks that the account behind the
 * name still holds the relationship (its record of it), and a delegate found
 * gone has every credential of the relationship retired. The delegate's side
 * answers that check through `delegate-side/status`, to the relationship's
 * notify credential only.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

describe('[DVF] delegation: the delegate account behind the name is verified', function () {
  this.timeout(60_000);

  let fixtures, usersRepository, mall, delegation;

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    if (!global.app.systemAPI.has('system.createUser')) await require('api-server/src/methods/system.ts').default(global.app.systemAPI, global.app.api);
    fixtures = getNewFixture();
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    mall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
    delegation = require('delegation');
  });

  const registered = [];
  after(async function () {
    for (const { id, username } of registered) {
      try { await usersRepository.deleteOne(id, username); } catch (_e) { /* best-effort */ }
    }
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (prefix, username) {
    const name = username ?? (prefix + '-' + cuid().slice(-8));
    const token = cuid();
    const u = await fixtures.user(name);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username: name, token, id: await usersRepository.getUserIdForUsername(name), path: '/' + name, delegationsPath: '/' + name + '/delegations' };
  }

  async function attachActive (controlled, delegate) {
    const inv = await coreRequest.post(controlled.delegationsPath + '/attach-request')
      .set('Authorization', controlled.token).send({ delegateUsername: delegate.username });
    assert.strictEqual(inv.status, 201, JSON.stringify(inv.body));
    const acc = await coreRequest.post(delegate.delegationsPath + '/controlled/' + controlled.username + '/accept')
      .set('Authorization', delegate.token).send({});
    assert.strictEqual(acc.status, 200, JSON.stringify(acc.body));
    return acc.body.delegation.relId;
  }

  async function getToken (controlled, delegate) {
    const res = await coreRequest.post(delegate.delegationsPath + '/controlled/' + controlled.username + '/token')
      .set('Authorization', delegate.token).send({});
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.token;
  }

  /** The stored accesses of an account (tokens included: the accesses methods never return a marker access's token). */
  async function storedAccesses (actor) {
    const accessesStorage = (await require('storage').getStorageLayer()).accesses;
    return await new Promise((resolve, reject) => accessesStorage.find({ id: actor.id, username: actor.username }, {}, null,
      (err, list) => (err != null ? reject(err) : resolve(list))));
  }
  async function markerToken (actor, kind) {
    return (await storedAccesses(actor)).find((a) => a.clientData?.delegation?.kind === kind)?.token;
  }
  async function markers (actor) {
    return (await storedAccesses(actor)).filter((a) => a.clientData?.delegation != null).map((a) => a.clientData.delegation.kind).sort();
  }

  async function anchorOf (controlled, relId) {
    return await delegation.store.findAnchorByRelId(mall, controlled.id, relId);
  }
  /** As an anchor written before the delegate's id was recorded, activated long enough ago to be judged. */
  async function ageAnchor (controlled, relId, { stripId = false } = {}) {
    const anchor = await anchorOf(controlled, relId);
    const patch = { activatedAt: anchor.content.activatedAt - 3600 };
    if (stripId) patch.delegate = { username: anchor.content.delegate.username, hostSlug: anchor.content.delegate.hostSlug };
    await delegation.store.updateAnchorContent(mall, controlled.id, anchor, patch);
  }

  /** A new account of `username` registered by the system route: a new account id. */
  async function registerAgain (username) {
    const adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
    const passwordHash = await require('utils').encryption.hash('dvf-password-1');
    const res = await coreRequest.post('/system/create-user').set('authorization', adminKey)
      .send({ username, passwordHash, email: username + '@dvf.example.com', language: 'en' });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const id = await usersRepository.getUserIdForUsername(username);
    registered.push({ id, username });
    return id;
  }

  /** The account leaves the users index as a deletion does, without the steps that reach other accounts. */
  async function eraseWithoutTeardown (actor) {
    await usersRepository.deleteOne(actor.id, actor.username);
  }

  async function issueWithControl (controlled, controlToken) {
    return await coreRequest.post(controlled.delegationsPath + '/controlled-side/token').set('Authorization', controlToken).send({});
  }

  async function listDelegates (actor) {
    const res = await coreRequest.get(actor.delegationsPath + '/delegates').set('Authorization', actor.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.delegates;
  }

  it('[DVF01] anchor without the delegate\'s id, delegate erased without teardown, name registered again: the control token mints nothing, the delegate token is refused, the relationship is stale', async function () {
    const bob = await makeActor('dvfb');
    const alice = await makeActor('dvfa');
    const relId = await attachActive(bob, alice);
    const pat = await getToken(bob, alice);
    const control = await markerToken(bob, 'control');
    await ageAnchor(bob, relId, { stripId: true });

    await eraseWithoutTeardown(alice);
    // Registered again with the same account id (the fixtures name accounts
    // by their name): only the relationship's own records tell them apart.
    const again = await makeActor(null, alice.username);

    const res = await issueWithControl(bob, control);
    assert.strictEqual(res.status, 410, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'delegation-not-active');
    assert.strictEqual(res.body.token, undefined);
    const used = await coreRequest.get(bob.path + '/events').set('Authorization', pat);
    assert.ok([401, 403].includes(used.status), used.status + ' ' + JSON.stringify(used.body));
    assert.strictEqual(used.body.error?.id, 'invalid-access-token', JSON.stringify(used.body));
    assert.deepStrictEqual(await markers(bob), [], 'no credential of the relationship is left');
    assert.deepStrictEqual((await listDelegates(bob)).map((d) => [d.delegate.username, d.status]), [[alice.username, 'stale']]);
    // The new account obtains nothing either.
    const byNew = await coreRequest.post(again.delegationsPath + '/controlled/' + bob.username + '/token').set('Authorization', again.token).send({});
    assert.strictEqual(byNew.status, 404, JSON.stringify(byNew.body));
  });

  it('[DVF02] anchor with the delegate\'s id, same scenario: as DVF01, and an access the old delegate granted is refused', async function () {
    const bob = await makeActor('dvfb');
    const alice = await makeActor('dvfa');
    const relId = await attachActive(bob, alice);
    const pat = await getToken(bob, alice);
    const child = await coreRequest.post(bob.path + '/accesses').set('Authorization', pat)
      .send({ type: 'app', name: 'dvf-child-' + cuid().slice(-6), permissions: [{ streamId: '*', level: 'read' }] });
    assert.strictEqual(child.status, 201, JSON.stringify(child.body));
    const control = await markerToken(bob, 'control');
    await ageAnchor(bob, relId);
    assert.ok((await anchorOf(bob, relId)).content.delegate.userId, 'a same-core relationship records the delegate\'s id');

    await eraseWithoutTeardown(alice);
    const newId = await registerAgain(alice.username);
    assert.notStrictEqual(newId, alice.id, 'a new account id');

    const res = await issueWithControl(bob, control);
    assert.strictEqual(res.status, 410, JSON.stringify(res.body));
    for (const token of [pat, child.body.access.token]) {
      const used = await coreRequest.get(bob.path + '/events').set('Authorization', token);
      assert.strictEqual(used.body.error?.id, 'invalid-access-token', JSON.stringify(used.body));
    }
    assert.strictEqual((await anchorOf(bob, relId)).content.status, 'stale');
  });

  it('[DVF03] a live relationship with an anchor without the delegate\'s id: the token is issued and the anchor now carries the id', async function () {
    const bob = await makeActor('dvfb');
    const alice = await makeActor('dvfa');
    const relId = await attachActive(bob, alice);
    await ageAnchor(bob, relId, { stripId: true });
    assert.strictEqual((await anchorOf(bob, relId)).content.delegate.userId, undefined);
    await getToken(bob, alice);
    const anchor = await anchorOf(bob, relId);
    assert.strictEqual(anchor.content.delegate.userId, alice.id);
    assert.ok(typeof anchor.content.delegateVerifiedAt === 'number');
  });

  it('[DVF04] delegate-side/status answers the notify credential only: active and the account id; none once the record is gone', async function () {
    const bob = await makeActor('dvfb');
    const alice = await makeActor('dvfa');
    const relId = await attachActive(bob, alice);
    const pat = await getToken(bob, alice);
    const notify = await markerToken(alice, 'notify');
    const control = await markerToken(bob, 'control');
    const statusPath = alice.delegationsPath + '/delegate-side/status';
    const ok = await coreRequest.post(statusPath).set('Authorization', notify).send({});
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    assert.strictEqual(ok.body.status, 'active');
    assert.strictEqual(ok.body.userId, alice.id);
    for (const token of [alice.token, pat, control, bob.token]) {
      const refused = await coreRequest.post(statusPath).set('Authorization', token).send({});
      assert.ok([401, 403].includes(refused.status), refused.status + ' ' + JSON.stringify(refused.body));
      assert.strictEqual(refused.body.status, undefined);
    }
    const mirror = await delegation.store.findMirrorByRelId(mall, alice.id, relId);
    await delegation.store.deleteMirror(mall, alice.id, mirror);
    const none = await coreRequest.post(statusPath).set('Authorization', notify).send({});
    assert.strictEqual(none.status, 200, JSON.stringify(none.body));
    assert.strictEqual(none.body.status, 'none');
  });

  it('[DVF05] an accept in flight (the delegate\'s record still pending) is held; a missing record within the grace is not judged', async function () {
    const bob = await makeActor('dvfb');
    const alice = await makeActor('dvfa');
    const relId = await attachActive(bob, alice);
    const control = await markerToken(bob, 'control');
    const mirror = await delegation.store.findMirrorByRelId(mall, alice.id, relId);
    await delegation.store.updateMirrorContent(mall, alice.id, mirror, { status: 'invite' });
    const pending = await issueWithControl(bob, control);
    assert.strictEqual(pending.status, 200, JSON.stringify(pending.body));
    await delegation.store.deleteMirror(mall, alice.id, await delegation.store.findMirrorByRelId(mall, alice.id, relId));
    const missing = await issueWithControl(bob, control);
    assert.strictEqual(missing.status, 200, 'within the grace: not judged ' + JSON.stringify(missing.body));
    assert.strictEqual((await anchorOf(bob, relId)).content.status, 'active');
    assert.deepStrictEqual(await markers(bob), ['control', 'delegate-pat'], 'nothing retired');
  });

  it('[DVF07] a delegate that changed its username keeps the relationship: a token is issued, under its new and its old name, nothing is retired', async function () {
    const bob = await makeActor('dvfb');
    const alice = await makeActor('dvfa');
    const relId = await attachActive(bob, alice);
    const control = await markerToken(bob, 'control');
    await ageAnchor(bob, relId);
    const newName = 'dvfr' + cuid().slice(-8);
    const changed = await coreRequest.post(alice.path + '/account/change-username').set('Authorization', alice.token).send({ newUsername: newName });
    assert.strictEqual(changed.status, 200, JSON.stringify(changed.body));
    const res = await issueWithControl(bob, control);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual((await anchorOf(bob, relId)).content.status, 'active');
    // The delegate's own request, under its new name and its former one.
    for (const name of [newName, alice.username]) {
      const own = await coreRequest.post('/' + name + '/delegations/controlled/' + bob.username + '/token').set('Authorization', alice.token).send({});
      assert.strictEqual(own.status, 200, name + ' ' + JSON.stringify(own.body));
      assert.strictEqual((await delegation.store.findMirrorByRelId(mall, alice.id, relId)).content.status, 'active', name);
    }
    // The owner's lists (each may check the relationship after answering) leave it active.
    await delegation.store.updateAnchorContent(mall, bob.id, await anchorOf(bob, relId), { delegateVerifiedAt: 1 });
    for (let i = 0; i < 2; i++) {
      assert.deepStrictEqual((await listDelegates(bob)).map((d) => d.status), ['active']);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    assert.strictEqual((await anchorOf(bob, relId)).content.status, 'active');
    assert.deepStrictEqual(await markers(bob), ['control', 'delegate-pat'], 'nothing retired');
  });

  it('[DVF08] a controlled account suspended (auto-deletion grace): the delegate\'s token request on the same core is refused, the relationship stays active', async function () {
    const bob = await makeActor('dvfb');
    const alice = await makeActor('dvfa');
    const relId = await attachActive(bob, alice);
    const { createAutoDeletionState } = require('business/src/autoDeletion/state.ts');
    const cache = require('cache').default;
    const { withInjectedConfig } = require('test-helpers');
    const state = createAutoDeletionState(require('storages').userAccountStorage);
    const t0 = Math.floor(Date.now() / 1000);
    const DAY = 24 * 3600;
    await state.setSetting(bob.id, { mode: 'inactivity', inactivityDays: 100, action: 'delete', updatedAt: t0 }, 'test');
    await state.saveBookkeeping(bob.id, null, {
      appliedPolicy: { source: 'user', mode: 'inactivity', inactivityDays: 100 },
      policyAppliedAt: t0 - 200 * DAY,
      lastActivity: { personal: null, app: null, delegate: null, max: null, by: null },
      deadline: t0 - DAY,
      deleteAt: t0 - DAY,
      deadlineReason: 'inactivity',
      firstNoticeAt: t0 - 60 * DAY,
      reminders: { deadlineDay: Math.floor((t0 - DAY) / DAY), sent: [] },
      suspended: { at: t0 - DAY, eraseAt: t0 + 29 * DAY, notifiedAt: t0 - DAY },
    });
    cache.unsetUserData(bob.id);
    await withInjectedConfig({ account: { autoDeletion: { suspension: { graceDays: 30 } } } }, async () => {
      const premise = await coreRequest.get(bob.path + '/events').set('Authorization', bob.token);
      assert.strictEqual(premise.body.error?.id, 'account-suspended', 'premise: the account is suspended');
      const res = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token').set('Authorization', alice.token).send({});
      assert.strictEqual(res.status, 503, JSON.stringify(res.body));
      assert.strictEqual(res.body.token, undefined);
      assert.strictEqual(res.body.error?.id, 'delegation-delivery-failed');
    });
    assert.strictEqual((await delegation.store.findMirrorByRelId(mall, alice.id, relId)).content.status, 'active');
    assert.strictEqual((await anchorOf(bob, relId)).content.status, 'active');
    assert.deepStrictEqual(await markers(bob), ['control'], 'no token minted');
    // The lock lifted: the same request is issued.
    cache.unsetUserData(bob.id);
    await getToken(bob, alice);
  });

  describe('[DVL] the lists check their relationships after answering', function () {
    async function until (label, fn) {
      const t0 = Date.now();
      while (Date.now() - t0 < 10_000) {
        const v = await fn();
        if (v) return v;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('timeout: ' + label);
    }

    it('[DVL01] listDelegates: a delegate replaced by a new account of the same name is shown stale on a later call; a relationship checked lately is not checked again', async function () {
      const bob = await makeActor('dvlb');
      const alice = await makeActor('dvla');
      const relId = await attachActive(bob, alice);
      const pat = await getToken(bob, alice);
      await ageAnchor(bob, relId);
      // Checked at the token issue: recorded, so a list does not check it again.
      const checked = (await anchorOf(bob, relId)).content.delegateVerifiedAt;
      assert.ok(typeof checked === 'number');
      await eraseWithoutTeardown(alice);
      await makeActor(null, alice.username);
      assert.deepStrictEqual((await listDelegates(bob)).map((d) => d.status), ['active']);
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.deepStrictEqual((await listDelegates(bob)).map((d) => d.status), ['active'], 'checked within the last day: not checked again');
      // Older than a day: the next list checks it.
      await delegation.store.updateAnchorContent(mall, bob.id, await anchorOf(bob, relId), { delegateVerifiedAt: checked - 2 * 24 * 3600 });
      assert.deepStrictEqual((await listDelegates(bob)).map((d) => d.status), ['active'], 'the list that triggers the check answers first');
      await until('stale', async () => (await listDelegates(bob))[0]?.status === 'stale');
      const used = await coreRequest.get(bob.path + '/events').set('Authorization', pat);
      assert.strictEqual(used.body.error?.id, 'invalid-access-token', 'the token is retired with it');
    });

    it('[DVL03] relationships that stay undecided do not hold back the others: a later list checks those after them; at most 10 a list', async function () {
      const owner = await makeActor('dvlo');
      const now = Math.floor(Date.now() / 1000);
      // Ten delegates on a core that cannot be asked (undecided), never
      // checked; two whose names are free (gone), checked two days ago.
      const undecided = [];
      for (let i = 0; i < 10; i++) {
        const relId = 'dvl3u' + i + cuid().slice(-6);
        await delegation.store.createAnchor(mall, owner.id, {
          relId, delegate: { username: 'dvlu' + i + cuid().slice(-6), hostSlug: 'elsewhere' }, status: 'active', requestedAt: now - 7200, activatedAt: now - 7200,
        }, () => now);
        undecided.push(relId);
      }
      const gone = [];
      for (let i = 0; i < 2; i++) {
        const relId = 'dvl3g' + i + cuid().slice(-6);
        await delegation.store.createAnchor(mall, owner.id, {
          relId, delegate: { username: 'dvlg' + i + cuid().slice(-6), hostSlug: 'elsewhere' }, status: 'active', requestedAt: now - 7200, activatedAt: now - 7200, delegateVerifiedAt: now - 2 * 24 * 3600,
        }, () => now);
        gone.push(relId);
      }
      const verifier = require('api-server/src/methods/helpers/delegationVerify.ts').createDelegationVerifier({
        mall,
        platform: { isSingleCore: false, getUserCore: async (name) => name.startsWith('dvlu') ? 'dvl-elsewhere' : null },
        usersRepository,
        thisCoreId: 'dvl-here',
        fetch: async () => { throw new Error('no call expected'); },
        logger: require('@pryv/boiler').getLogger('test:dvl03'),
      });
      const statusOf = async (relId) => (await anchorOf(owner, relId)).content.status;
      assert.strictEqual(await verifier.recheckRelationships('delegates', owner.id), 10);
      for (const relId of [...undecided, ...gone]) assert.strictEqual(await statusOf(relId), 'active', relId);
      assert.strictEqual(await verifier.recheckRelationships('delegates', owner.id), 2, 'the ones not looked at yet');
      for (const relId of gone) assert.strictEqual(await statusOf(relId), 'stale', relId);
      for (const relId of undecided) assert.strictEqual(await statusOf(relId), 'active', relId);
      assert.strictEqual(await verifier.recheckRelationships('delegates', owner.id), 0, 'the undecided ones wait before they are asked again');
    });

    it('[DVL02] listControlled: a controlled account erased without notice turns stale on a later call', async function () {
      const carol = await makeActor('dvlc');
      const erin = await makeActor('dvle');
      await attachActive(carol, erin);
      await eraseWithoutTeardown(carol);
      const first = await coreRequest.get(erin.delegationsPath + '/controlled').set('Authorization', erin.token);
      assert.deepStrictEqual(first.body.controlled.map((c) => c.status), ['active']);
      await until('stale', async () => {
        const r = await coreRequest.get(erin.delegationsPath + '/controlled').set('Authorization', erin.token);
        return r.body.controlled[0]?.status === 'stale';
      });
    });
  });
});
