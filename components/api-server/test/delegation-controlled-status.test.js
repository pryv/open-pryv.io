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

  it('[DCSA1] a relationship turned stale answers delegation-not-active, not the account\'s status; one whose delegate was found gone has no control access left', async function () {
    const parent = await makeActor('parent');
    const kid = await createKid(parent);
    const { kidId, control } = await controlOf(kid);
    const before = await status(kid, control.token);
    assert.strictEqual(before.status, 200, JSON.stringify(before.body));
    assert.strictEqual(before.body.hasEmail, false);

    // Stale with its control access still there (as an earlier release left
    // a relationship whose delegate it found gone).
    const delegation = require('delegation');
    const anchor = await delegation.store.findAnchorByRelId(cmcMall, kidId, control.clientData.delegation.relId);
    await delegation.store.updateAnchorContent(cmcMall, kidId, anchor, { status: 'stale' });
    const stale = await status(kid, control.token);
    assert.strictEqual(stale.status, 410, JSON.stringify(stale.body));
    assert.strictEqual(stale.body.error?.id, 'delegation-not-active');
    assert.strictEqual(stale.body.hasEmail, undefined);
    await delegation.store.updateAnchorContent(cmcMall, kidId, anchor, { status: 'active' });

    // The delegate leaves the users index without the teardown: the next
    // token issue finds it gone, turns the relationship stale and retires
    // the control access.
    const parentId = await usersRepository.getUserIdForUsername(parent.username);
    await usersRepository.deleteOne(parentId, parent.username);
    const issue = await coreRequest.post('/' + kid + '/delegations/controlled-side/token').set('Authorization', control.token).send({});
    assert.strictEqual(issue.status, 410, JSON.stringify(issue.body));

    const after = await status(kid, control.token);
    assert.strictEqual(after.status, 403, JSON.stringify(after.body));
    assert.strictEqual(after.body.error?.id, 'invalid-access-token');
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

  describe('[DUCC] controlled-side/undo-creation: the control access of a creation removes the untouched account', function () {
    const LOGIN_APP_ID = 'pryv-test-no-cors'; // trusted from any origin in the test config
    const delegation = () => require('delegation');

    function undo (kid, token, body = {}) {
      return coreRequest.post('/' + kid + '/delegations/controlled-side/undo-creation').set('Authorization', token).send(body);
    }

    async function createKidWith (parent, extra = {}) {
      const username = 'kid-' + cuid().slice(-8);
      created.push(username);
      const res = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send({ username, ...extra });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return { username, relId: res.body.delegation.relId };
    }

    function assertRefused (res) {
      assert.strictEqual(res.status, 403, JSON.stringify(res.body));
      assert.strictEqual(res.body.error?.id, 'forbidden');
      assert.match(res.body.error.message, /can no longer be removed by its creation/);
      assert.strictEqual(res.body.error.data, undefined);
    }

    async function assertKept (kid) {
      assert.ok(await usersRepository.getUserIdForUsername(kid) != null, kid + ' is kept');
    }

    /** The erasure ledger record of the account `userId`, if any. */
    async function ledgerRowOf (userId) {
      const ledger = require('business/src/erasureLedger/index.ts');
      const config = await require('@pryv/boiler').getConfig();
      return await ledger.readErasureRecord(await require('platform').getPlatform(), ledger.ledgerKey(config), userId);
    }

    it('[DUCC1] a control bearer undoes a fresh created account: 200, the account gone, its name creatable again', async function () {
      const parent = await makeActor('parent');
      const { username: kid, relId } = await createKidWith(parent);
      const { kidId, control } = await controlOf(kid);
      const res = await undo(kid, control.token, { relId });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.undone, true);
      assert.ok(await usersRepository.getUserIdForUsername(kid) == null, 'the account is gone');
      const { platform } = require('platform');
      assert.strictEqual(await platform.getUserCore(kid), null, 'its name is free on the platform');
      const row = await ledgerRowOf(kidId);
      assert.strictEqual(row?.trigger, 'creation-undone', 'the erasure ledger records the undo');
      const again = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token).send({ username: kid });
      assert.strictEqual(again.status, 201, JSON.stringify(again.body));
    });

    it('[DUCC2] after a delegate token was taken: 403 forbidden, the account kept, one warning on its core without a token', async function () {
      const parent = await makeActor('parent');
      const { username: kid, relId } = await createKidWith(parent);
      const { control } = await controlOf(kid);
      const issue = await coreRequest.post('/' + kid + '/delegations/controlled-side/token').set('Authorization', control.token).send({});
      assert.strictEqual(issue.status, 200, JSON.stringify(issue.body));
      const loggerProto = Object.getPrototypeOf(require('@pryv/boiler').getLogger('methods:delegations'));
      const warn = loggerProto.warn;
      const warned = [];
      loggerProto.warn = function (message, ...rest) { warned.push(JSON.stringify([message, ...rest])); return warn.call(this, message, ...rest); };
      let res;
      try {
        res = await undo(kid, control.token);
      } finally {
        loggerProto.warn = warn;
      }
      assertRefused(res);
      await assertKept(kid);
      assert.strictEqual(await ledgerRowOf((await controlOf(kid)).kidId), null, 'nothing erased, nothing recorded');
      const refusals = warned.filter((w) => w.includes('undoCreation refused'));
      assert.strictEqual(refusals.length, 1, warned.join('\n'));
      assert.ok(refusals[0].includes(relId) && refusals[0].includes(kid) && refusals[0].includes('forbidden'), refusals[0]);
      assert.ok(!refusals[0].includes(control.token), 'no token in the warning');
    });

    it('[DUCC3] after a sign-in of the account, a password reset, an address proved by its holder: 403 each, the account kept; an address the creation proved does not refuse', async function () {
      const parent = await makeActor('parent');
      // A sign-in.
      const password = 'Pw-' + cuid().slice(-10) + '!';
      const signedIn = await createKidWith(parent, { password });
      const login = await coreRequest.post('/' + signedIn.username + '/auth/login').send({ username: signedIn.username, password, appId: LOGIN_APP_ID });
      assert.strictEqual(login.status, 200, JSON.stringify(login.body));
      assertRefused(await undo(signedIn.username, (await controlOf(signedIn.username)).control.token));
      await assertKept(signedIn.username);

      // A sign-in whose access is deleted since: it still counts.
      const signedOut = await createKidWith(parent, { password });
      const login2 = await coreRequest.post('/' + signedOut.username + '/auth/login').send({ username: signedOut.username, password, appId: LOGIN_APP_ID });
      assert.strictEqual(login2.status, 200, JSON.stringify(login2.body));
      const info = await coreRequest.get('/' + signedOut.username + '/access-info').set('Authorization', login2.body.token);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      const del = await coreRequest.delete('/' + signedOut.username + '/accesses/' + info.body.id).set('Authorization', login2.body.token);
      assert.strictEqual(del.status, 200, JSON.stringify(del.body));
      assertRefused(await undo(signedOut.username, (await controlOf(signedOut.username)).control.token));
      await assertKept(signedOut.username);

      // A password reset (no access needed: by mail), recorded after the creation.
      const reset = await createKidWith(parent);
      const resetIds = await controlOf(reset.username);
      await usersRepository.setUserPassword(resetIds.kidId, 'Reset-' + cuid().slice(-8) + '!', 'system', Date.now() / 1000 + 5);
      assertRefused(await undo(reset.username, resetIds.control.token));
      await assertKept(reset.username);

      // An address proved by its holder after it was recorded: the mailed
      // link and the mailed code, each through the public verify-email route.
      const emails = require('business/src/emails/container.ts');
      const operations = require('business/src/emails/operations.ts');
      for (const proof of ['token', 'code']) {
        const linked = await createKidWith(parent);
        const linkedIds = await controlOf(linked.username);
        const address = linked.username + '@undo.example.com';
        const ctx = { userId: linkedIds.kidId, username: linked.username, user: null, accessId: 'system', legacyEmail: null };
        // A code is minted only where the verification mail is live.
        const [minted] = await require('test-helpers').withInjectedConfig({ services: { email: { sendVerifyEmail: true } } },
          async () => await operations.addEmails({ errors: require('errors').factory, usersRepository }, ctx, [address]));
        assert.ok(typeof minted?.[proof] === 'string', 'premise: the pending address has its mailed ' + proof);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const verified = await coreRequest.post('/' + linked.username + '/account/verify-email').set('Origin', 'http://test.pryv.local')
          .send({ appId: LOGIN_APP_ID, [proof]: minted[proof] });
        assert.strictEqual(verified.status, 200, JSON.stringify(verified.body));
        const entry = (await emails.findRawByValue(linkedIds.kidId, address)).content;
        assert.deepStrictEqual([entry.status, entry.verificationMethod], ['verified', proof === 'token' ? 'email-link' : 'email-code']);
        assertRefused(await undo(linked.username, linkedIds.control.token));
        await assertKept(linked.username);
      }

      // The address a creation records proved (by the delegate's proof): undone.
      const proved = await createKidWith(parent);
      const provedIds = await controlOf(proved.username);
      await emails.seedInitial(provedIds.kidId, proved.username + '@undo.example.com', undefined, { verificationMethod: 'email-code', verifiedAt: Date.now() / 1000 });
      const res = await undo(proved.username, provedIds.control.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    });

    it('[DUCC4] the control access of an attached relationship: 403; a personal token, a delegate token, a notify bearer, another created account\'s control access: refused by the gate', async function () {
      const owner = await makeActor('owner');
      const helper = await makeActor('helper');
      const req = await coreRequest.post(owner.delegationsPath + '/attach-request').set('Authorization', owner.token).send({ delegateUsername: helper.username });
      assert.strictEqual(req.status, 201, JSON.stringify(req.body));
      const acc = await coreRequest.post(helper.delegationsPath + '/controlled/' + owner.username + '/accept').set('Authorization', helper.token).send({});
      assert.strictEqual(acc.status, 200, JSON.stringify(acc.body));
      const ownerControl = (await controlOf(owner.username)).control;
      assert.ok(ownerControl != null, 'premise: the attached relationship has its control access');
      assertRefused(await undo(owner.username, ownerControl.token));
      await assertKept(owner.username);

      const parent = await makeActor('parent');
      const { username: kid } = await createKidWith(parent);
      const pat = await coreRequest.post(parent.delegationsPath + '/controlled/' + kid + '/token').set('Authorization', parent.token).send({});
      assert.strictEqual(pat.status, 200, JSON.stringify(pat.body));
      const parentId = await usersRepository.getUserIdForUsername(parent.username);
      const notify = (await delegation().store.findMarkerAccesses(cmcMall, parentId, (await controlOf(kid)).control.clientData.delegation.relId, 'notify'))[0];
      assert.ok(notify?.token, 'premise: the parent holds the notify access');
      // The control access of another account the same delegate created, on this account's path.
      const { username: sibling } = await createKidWith(parent);
      const siblingControl = (await controlOf(sibling)).control;
      for (const [path, token] of [[kid, pat.body.token], [parent.username, parent.token], [parent.username, notify.token], [kid, siblingControl.token]]) {
        const res = await undo(path, token);
        assert.strictEqual(res.status, 403, JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.id, 'invalid-access-token');
      }
      await assertKept(kid);
      await assertKept(sibling);
      await assertKept(parent.username);
    });

    it('[DUCC5] past the window (its relationship activated more than ten minutes ago): 403, the account kept', async function () {
      const parent = await makeActor('parent');
      const { username: kid, relId } = await createKidWith(parent);
      const { kidId, control } = await controlOf(kid);
      const anchor = await delegation().store.findAnchorByRelId(cmcMall, kidId, relId);
      await delegation().store.updateAnchorContent(cmcMall, kidId, anchor, { activatedAt: anchor.content.activatedAt - delegation().constants.UNDO_CREATION_WINDOW_SECONDS - 1 });
      assertRefused(await undo(kid, control.token));
      await assertKept(kid);
    });

    it('[DUCC6] a second call after success is not a 200 and erases nothing else; another account of the same delegate is untouched', async function () {
      const parent = await makeActor('parent');
      const { username: other } = await createKidWith(parent);
      const { username: kid } = await createKidWith(parent);
      const { control } = await controlOf(kid);
      const first = await undo(kid, control.token);
      assert.strictEqual(first.status, 200, JSON.stringify(first.body));
      const second = await undo(kid, control.token);
      assert.notStrictEqual(second.status, 200, JSON.stringify(second.body));
      await assertKept(other);
      assert.ok(await usersRepository.getUserIdForUsername(parent.username) != null);
      const otherControl = (await controlOf(other)).control;
      const status = await coreRequest.post('/' + other + '/delegations/controlled-side/status').set('Authorization', otherControl.token).send({});
      assert.strictEqual(status.status, 200, JSON.stringify(status.body));
    });

    it('[DUCC7] an account signed in once its erasure is recorded, before it starts: 403, kept, no erasure record left, its invitation token still consumed', async function () {
      const platform = await require('platform').getPlatform();
      const platformDB = require('storages').platformDB;
      const TOKEN_DESCRIPTION = 'ducc7 test token';
      const Deletion = require('business/src/auth/deletion.ts').default;
      const { getErasuresLocal } = require('business/src/auth/erasures.ts');
      const openErasureRecord = Deletion.prototype.openErasureRecord;
      const [invitationToken] = (await platform.generateInvitationTokens(1, 'ducc7', TOKEN_DESCRIPTION)).map((t) => t.id);
      try {
        const parent = await makeActor('parent');
        const password = 'Pw-' + cuid().slice(-10) + '!';
        const { username: kid, relId } = await createKidWith(parent, { password, invitationToken });
        const { kidId, control } = await controlOf(kid);
        const signIn = () => coreRequest.post('/' + kid + '/auth/login').send({ username: kid, password, appId: LOGIN_APP_ID });
        // The holder signs in right after the erasure is recorded as in
        // progress, before the second check: past the first check.
        let between = null;
        Deletion.prototype.openErasureRecord = function (context, params, result, next) {
          if (context.user?.id !== kidId) return openErasureRecord.call(this, context, params, result, next);
          return openErasureRecord.call(this, context, params, result, (err) => {
            if (err != null) return next(err);
            signIn().then((res) => { between = res; next(); }, next);
          });
        };
        let res;
        try {
          res = await undo(kid, control.token, { relId, invitationToken });
        } finally {
          Deletion.prototype.openErasureRecord = openErasureRecord;
        }
        assert.strictEqual(between?.status, 200, 'premise: the sign-in in between: ' + JSON.stringify(between?.body));
        assertRefused(res);
        await assertKept(kid);
        assert.strictEqual((await signIn()).status, 200, 'the account still signs in');
        assert.ok((await (await getErasuresLocal()).get(kidId)) == null, 'no erasure record left');
        assertRefused(await undo(kid, control.token, { relId, invitationToken }));
        const reuse = await coreRequest.post(parent.delegationsPath + '/controlled').set('Authorization', parent.token)
          .send({ username: 'kid-' + cuid().slice(-8), invitationToken });
        assert.strictEqual(reuse.status, 400, 'the token stays consumed: ' + JSON.stringify(reuse.body));
        assert.strictEqual(reuse.body.error?.id, 'invitationToken-invalid');
      } finally {
        Deletion.prototype.openErasureRecord = openErasureRecord;
        for (const t of await platformDB.getAllInvitationTokens()) {
          if (t.description === TOKEN_DESCRIPTION) await platformDB.deleteInvitationToken(t.id);
        }
      }
    });
  });
});
