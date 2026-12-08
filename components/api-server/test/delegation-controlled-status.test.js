/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * A control access answers the status of its account only while the
 * relationship is active ([DCSA]), and a created account its delegate could
 * not record is not kept ([DUCA]): in-process integration, same core.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

describe('[DCSA] delegations.controlledStatus needs an active relationship', function () {
  this.timeout(60_000);

  let fixtures;
  let usersRepository;
  let cmcMall;
  const created = [];

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    fixtures = getNewFixture();
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    cmcMall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
  });

  after(async function () {
    for (const username of created) {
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

  async function createKid (parent) {
    const username = 'kid-' + cuid().slice(-8);
    created.push(username);
    const res = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send({ username });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return username;
  }

  // The control access as stored on the controlled account (its token is never answered).
  async function controlOf (kid) {
    const kidId = await usersRepository.getUserIdForUsername(kid);
    const accessesStorage = (await require('storage').getStorageLayer()).accesses;
    const accesses = await new Promise((resolve, reject) => accessesStorage.find({ id: kidId }, {}, null, (err, list) => err ? reject(err) : resolve(list)));
    return { kidId, control: accesses.find((a) => a.clientData?.delegation?.kind === 'control') };
  }

  function status (kid, token) {
    return coreRequest.post('/' + kid + '/delegations/controlled-side/status').set('Authorization', token).send({});
  }

  it('[DCSA1] a relationship turned stale answers delegation-not-active, not the account\'s status', async function () {
    const parent = await makeActor('parent');
    const kid = await createKid(parent);
    const { control } = await controlOf(kid);
    const before = await status(kid, control.token);
    assert.strictEqual(before.status, 200, JSON.stringify(before.body));
    assert.strictEqual(before.body.hasEmail, false);

    // The delegate leaves the users index without the teardown: the next
    // token issue turns the relationship stale, the control access stays.
    const parentId = await usersRepository.getUserIdForUsername(parent.username);
    await usersRepository.deleteOne(parentId, parent.username);
    const issue = await coreRequest.post('/' + kid + '/delegations/controlled-side/token').set('Authorization', control.token).send({});
    assert.strictEqual(issue.status, 410, JSON.stringify(issue.body));

    const after = await status(kid, control.token);
    assert.strictEqual(after.status, 410, JSON.stringify(after.body));
    assert.strictEqual(after.body.error?.id, 'delegation-not-active');
    assert.strictEqual(after.body.hasEmail, undefined);
  });

  it('[DCSA2] a control access left without its relationship record answers delegation-not-active', async function () {
    const parent = await makeActor('parent');
    const kid = await createKid(parent);
    const { kidId, control } = await controlOf(kid);
    const delegation = require('delegation');
    const anchor = await delegation.store.findAnchorByRelId(cmcMall, kidId, control.clientData.delegation.relId);
    assert.ok(anchor, 'the relationship record is there before');
    await delegation.store.deleteAnchor(cmcMall, kidId, anchor);

    const res = await status(kid, control.token);
    assert.strictEqual(res.status, 410, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'delegation-not-active');
    assert.strictEqual(res.body.hasEmail, undefined);
  });

  describe('[DUCA] createAccount whose record on the delegate cannot be written', function () {
    let events;
    let originalCreate;

    before(async function () {
      events = (await require('mall').getMall()).events;
      originalCreate = events.create;
    });

    afterEach(function () {
      events.create = originalCreate;
    });

    // Every write of the delegate's record of a controlled account fails for `userId`.
    function failMirrorWrites (userId) {
      events.create = async function (uid, params, ...rest) {
        if (uid === userId && params?.type === require('delegation').ET_MIRROR) throw new Error('storage write failed');
        return originalCreate.call(this, uid, params, ...rest);
      };
    }

    it('[DUCA1] the new account is removed with the delegate\'s notify access, and its name can be created again', async function () {
      const parent = await makeActor('parent');
      const parentId = await usersRepository.getUserIdForUsername(parent.username);
      const username = 'kid-' + cuid().slice(-8);
      created.push(username);

      failMirrorWrites(parentId);
      const res = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send({ username });
      events.create = originalCreate;
      assert.strictEqual(res.status, 502, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'delegation-creation-failed');
      assert.match(res.body.error.message, /not kept/);

      assert.ok(await usersRepository.getUserIdForUsername(username) == null, 'the account is gone');
      const accesses = await coreRequest.get('/' + parent.username + '/accesses').set('Authorization', parent.token);
      assert.strictEqual(accesses.status, 200, JSON.stringify(accesses.body));
      assert.deepStrictEqual((accesses.body.accesses || []).filter((a) => a.clientData?.delegation != null), [], 'no notify access left');
      const controlled = await coreRequest.get(parent.delegationsPath + '/controlled').set('Authorization', parent.token);
      assert.deepStrictEqual(controlled.body.controlled, []);

      const again = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send({ username });
      assert.strictEqual(again.status, 201, JSON.stringify(again.body));
    });
  });
});
