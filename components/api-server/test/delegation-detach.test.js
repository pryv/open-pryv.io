/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Authoritative detach — in-process integration.
 *
 * [DDET] boots the api-server against a real backend, runs the full attach
 * handshake same-core (request → accept → getToken issues a PAT), then asserts
 * the genuine-login gate BOTH ways and the authoritative teardown:
 *   - a delegate PAT (delegation-stamped personal token) is REJECTED from detach
 *     with delegation-genuine-login-required;
 *   - the PAT cannot side-door the gate by deleting the control access or anchor
 *     through the generic accesses/events APIs (delegation-managed-resource);
 *   - a genuine personal login on the controlled account IS accepted;
 *   - after detach the PAT is DEAD on the very next request (401 — session
 *     destroyed AND access deleted), the control access + anchor + capability are
 *     gone, and the delegate's mirror is dropped (same-core notify);
 *   - re-detaching the now-absent relationship is a clean 404, not a crash.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

describe('[DDET] authoritative detach (in-process integration)', function () {
  this.timeout(60_000);

  let alice, bob;
  let fixtures;
  let patToken, controlAccessId;

  before(async function () {
    await initTests();
    await initCore();
    const globalAny = global;
    await require('api-server/src/methods/delegations.ts').default(globalAny.app.api);
    fixtures = getNewFixture();
    bob = await makeActor('bob-' + cuid().slice(-8)); // controlled account (B)
    alice = await makeActor('alice-' + cuid().slice(-8)); // delegate (A)

    // Full handshake + PAT issuance (same-core).
    const reqRes = await coreRequest.post(bob.delegationsPath + '/attach-request')
      .set('Authorization', bob.token).send({ delegateUsername: alice.username });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const accRes = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/accept')
      .set('Authorization', alice.token).send({});
    assert.strictEqual(accRes.status, 200, JSON.stringify(accRes.body));
    const tokRes = await coreRequest.post(alice.delegationsPath + '/controlled/' + bob.username + '/token')
      .set('Authorization', alice.token).send({});
    assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));
    patToken = tokRes.body.token;

    // Discover the control access id (B-side marker) for the side-door test.
    const acc = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token);
    const control = (acc.body.accesses || []).find((a) => a.clientData?.delegation?.kind === 'control');
    assert.ok(control != null, 'a control access exists on B after activation');
    controlAccessId = control.id;
  });

  after(async function () {
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username, userAttrs) {
    const token = cuid();
    const u = await fixtures.user(username, userAttrs);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return {
      username,
      token,
      streamsPath: '/' + username + '/streams',
      eventsPath: '/' + username + '/events',
      accessesPath: '/' + username + '/accesses',
      delegationsPath: '/' + username + '/delegations',
    };
  }

  it('[DDET-01] the freshly-issued PAT works on B (baseline before detach)', async function () {
    const res = await coreRequest.get(bob.eventsPath).set('Authorization', patToken);
    assert.strictEqual(res.status, 200, 'PAT can read B events: ' + JSON.stringify(res.body));
  });

  it('[DDET-02] a delegate PAT is REJECTED from detach (genuine-login gate)', async function () {
    const res = await coreRequest.delete(bob.delegationsPath + '/delegates/' + alice.username)
      .set('Authorization', patToken);
    assert.strictEqual(res.status, 403, JSON.stringify(res.body));
    assert.ok(JSON.stringify(res.body).includes('delegation-genuine-login-required'),
      'the gate names the genuine-login requirement: ' + JSON.stringify(res.body));
  });

  it('[DDET-03] the PAT cannot side-door the gate via generic accesses/events APIs', async function () {
    // Delete the control access directly → blocked by the lifecycle guard.
    const delAcc = await coreRequest.delete(bob.accessesPath + '/' + controlAccessId)
      .set('Authorization', patToken);
    assert.notStrictEqual(delAcc.status, 200, 'generic delete of the control access must not succeed');
    assert.ok(JSON.stringify(delAcc.body).includes('delegation-managed-resource'),
      'lifecycle guard rejects the delete: ' + JSON.stringify(delAcc.body));

    // The relationship still stands after the blocked side-door.
    const list = await coreRequest.get(bob.delegationsPath + '/delegates').set('Authorization', bob.token);
    assert.ok((list.body.delegates || []).some((d) => d.delegate.username === alice.username && d.status === 'active'),
      'the delegation is still active after the blocked side-door');
  });

  // The detach, done once by whichever test needs it first: a filtered run
  // (`--grep`) that skips [DDET-04] still tests the post-detach state.
  let detachDone = null;
  /** Await a step and check its status, naming the step: in a filtered run its owning test is absent. */
  async function prereq (pending, status, label) {
    const res = await pending;
    assert.strictEqual(res.status, status, label + ' (prerequisite) failed: ' + JSON.stringify(res.body));
    return res;
  }
  function detach () {
    if (detachDone == null) {
      // A plain promise rather than the supertest thenable (same shape as the other steps).
      detachDone = (async () => await coreRequest.delete(bob.delegationsPath + '/delegates/' + alice.username)
        .set('Authorization', bob.token))();
    }
    return detachDone;
  }

  it('[DDET-04] a genuine personal login on B detaches; the PAT is DEAD on the very next request', async function () {
    const res = await detach();
    assert.strictEqual(res.status, 200, 'genuine login accepted: ' + JSON.stringify(res.body));

    // The PAT is DEAD immediately — the access is deleted AND its session
    // destroyed. Access resolution fails first ("Cannot find access from
    // token."), which this server maps to invalid-access-token / 403; the point
    // is that the token no longer authenticates (a dead-token 401/403, never a
    // live 200).
    const after = await coreRequest.get(bob.eventsPath).set('Authorization', patToken);
    assert.ok([401, 403].includes(after.status),
      'the PAT is rejected on the next request post-detach: ' + after.status + ' ' + JSON.stringify(after.body));
    assert.strictEqual(after.body.error.id, 'invalid-access-token',
      'the PAT no longer resolves to any access: ' + JSON.stringify(after.body));
  });

  it('[DDET-05] control access + anchor + PAT are gone on B', async function () {
    await prereq(detach(), 200, 'detach');
    const acc = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token);
    const markers = (acc.body.accesses || []).filter((a) => a.clientData?.delegation != null);
    assert.strictEqual(markers.length, 0, 'no delegation-marker accesses remain on B: ' + JSON.stringify(markers));

    const list = await coreRequest.get(bob.delegationsPath + '/delegates').set('Authorization', bob.token);
    assert.strictEqual((list.body.delegates || []).length, 0, 'no anchors remain (B lists no delegates)');
  });

  it('[DDET-06] the delegate mirror is dropped on A (same-core notify)', async function () {
    await prereq(detach(), 200, 'detach');
    const list = await coreRequest.get(alice.delegationsPath + '/controlled').set('Authorization', alice.token);
    assert.strictEqual((list.body.controlled || []).length, 0, 'A no longer mirrors the torn-down relationship');
  });

  it('[DDET-07] re-detaching the now-absent relationship is a clean 404', async function () {
    await prereq(detach(), 200, 'detach');
    const res = await coreRequest.delete(bob.delegationsPath + '/delegates/' + alice.username)
      .set('Authorization', bob.token);
    assert.strictEqual(res.status, 404, JSON.stringify(res.body));
    assert.ok(JSON.stringify(res.body).includes('delegation-not-found'));
  });

  describe('[DNT] delegation\'s internal credentials are not returned by the accesses methods', function () {
    // Its own pair: owner (controlled) and delegate, attached, a delegate token issued.
    let owner, delegate, pat, patAccessId;

    before(async function () {
      owner = await makeActor('dnto-' + cuid().slice(-8));
      delegate = await makeActor('dntd-' + cuid().slice(-8));
      await attach(owner, delegate);
      const tok = await coreRequest.post(delegate.delegationsPath + '/controlled/' + owner.username + '/token')
        .set('Authorization', delegate.token).send({});
      assert.strictEqual(tok.status, 200, JSON.stringify(tok.body));
      pat = tok.body.token;
      const info = await coreRequest.get('/' + owner.username + '/access-info').set('Authorization', pat);
      assert.strictEqual(info.status, 200, JSON.stringify(info.body));
      patAccessId = info.body.id;
    });

    async function attach (controlled, del) {
      const asked = await coreRequest.post(controlled.delegationsPath + '/attach-request')
        .set('Authorization', controlled.token).send({ delegateUsername: del.username });
      assert.strictEqual(asked.status, 201, JSON.stringify(asked.body));
      const accepted = await coreRequest.post(del.delegationsPath + '/controlled/' + controlled.username + '/accept')
        .set('Authorization', del.token).send({});
      assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
    }

    /** The accesses of an account as stored (tokens included), read below the API. */
    async function stored (actor) {
      const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
      const userId = await usersRepository.getUserIdForUsername(actor.username);
      const accessesStorage = (await require('storage').getStorageLayer()).accesses;
      return await new Promise((resolve, reject) => accessesStorage.find({ id: userId, username: actor.username }, {}, null,
        (err, list) => (err != null ? reject(err) : resolve(list))));
    }

    async function listed (actor, token = actor.token) {
      const res = await coreRequest.get(actor.accessesPath).set('Authorization', token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body.accesses || [];
    }

    /** A plugin-owned marker access (not an access a delegate granted). */
    function isInternal (a) {
      const kind = a.clientData?.delegation?.kind;
      return kind != null && kind !== 'delegated-child';
    }

    function assertNoCredentials (access, label) {
      assert.ok(access != null, label + ': listed');
      assert.ok(access.clientData?.delegation?.kind != null, label + ': still identified by its marker');
      assert.strictEqual(access.token, undefined, label + ': token returned');
      assert.strictEqual(access.apiEndpoint, undefined, label + ': apiEndpoint returned');
    }

    it('[DNT1] the delegate\'s own sign-in lists its notify access without credentials (get, getOne, history)', async function () {
      const notify = (await listed(delegate)).find((a) => a.clientData?.delegation?.kind === 'notify');
      assertNoCredentials(notify, 'accesses.get');
      const one = await coreRequest.get(delegate.accessesPath + '/' + notify.id).set('Authorization', delegate.token)
        .query({ includeHistory: true });
      assert.strictEqual(one.status, 200, JSON.stringify(one.body));
      assertNoCredentials(one.body.access, 'accesses.getOne');
      for (const h of (one.body.history || [])) {
        assert.strictEqual(h.token, undefined, 'history: token returned');
        assert.strictEqual(h.apiEndpoint, undefined, 'history: apiEndpoint returned');
      }
      const notifyToken = (await stored(delegate)).find((a) => a.clientData?.delegation?.kind === 'notify').token;
      assert.ok(!JSON.stringify(one.body).includes(notifyToken), 'the notify token appears nowhere');
    });

    it('[DNT2] the controlled account\'s own sign-in lists the control, delegate-token and invite-capability accesses without credentials', async function () {
      const other = await makeActor('dntp-' + cuid().slice(-8));
      const asked = await coreRequest.post(owner.delegationsPath + '/attach-request')
        .set('Authorization', owner.token).send({ delegateUsername: other.username });
      assert.strictEqual(asked.status, 201, JSON.stringify(asked.body));
      const all = await listed(owner);
      for (const kind of ['control', 'delegate-pat', 'invite-capability']) {
        assertNoCredentials(all.find((a) => a.clientData?.delegation?.kind === kind), kind);
      }
      // Every internal credential stored, whatever the other tests added: at
      // least one of each kind, none of them in the list.
      const internal = (await stored(owner)).filter(isInternal);
      for (const kind of ['control', 'delegate-pat', 'invite-capability']) {
        assert.ok(internal.some((a) => a.clientData.delegation.kind === kind && typeof a.token === 'string' && a.token !== ''), kind + ' credential stored');
      }
      const body = JSON.stringify(all);
      for (const a of internal) assert.ok(!body.includes(a.token), 'an internal credential appears in the list');
    });

    it('[DNT3] the delegate token still reads its own token; accesses it granted keep the existing rule', async function () {
      const own = (await listed(owner, pat)).find((a) => a.id === patAccessId);
      assert.strictEqual(own?.token, pat, 'the delegate token reads its own token');
      const granted = await coreRequest.post(owner.accessesPath).set('Authorization', pat)
        .send({ type: 'shared', name: 'dnt-share-' + cuid().slice(-6), permissions: [{ streamId: '*', level: 'read' }] });
      assert.strictEqual(granted.status, 201, JSON.stringify(granted.body));
      assert.strictEqual(granted.body.access.clientData?.delegation?.kind, 'delegated-child');
      const byDelegate = (await listed(owner, pat)).find((a) => a.id === granted.body.access.id);
      assert.strictEqual(byDelegate.token, granted.body.access.token, 'the delegate sees the token of what it granted');
      const byOwner = (await listed(owner)).find((a) => a.id === granted.body.access.id);
      assert.strictEqual(byOwner.token, granted.body.access.token, 'the owner sees it too');
    });

    it('[DNT4] detach-notify: refused to the account\'s personal token; the notify credential (peer channel) still works; a detach by the owner still reaches the delegate', async function () {
      const o = await makeActor('dnt4o-' + cuid().slice(-8));
      const d = await makeActor('dnt4d-' + cuid().slice(-8));
      await attach(o, d);
      const notifyPath = d.delegationsPath + '/controlled-side/detach-notify';
      const byPersonal = await coreRequest.post(notifyPath).set('Authorization', d.token).send({});
      assert.strictEqual(byPersonal.status, 403, JSON.stringify(byPersonal.body));
      const notifyToken = (await stored(d)).find((a) => a.clientData?.delegation?.kind === 'notify').token;
      const byChannel = await coreRequest.post(notifyPath).set('Authorization', notifyToken).send({});
      assert.strictEqual(byChannel.status, 200, JSON.stringify(byChannel.body));
      const mirror = await coreRequest.get(d.delegationsPath + '/controlled').set('Authorization', d.token);
      assert.deepStrictEqual(mirror.body.controlled, [], 'the channel drops the delegate\'s record');

      const o2 = await makeActor('dnt4p-' + cuid().slice(-8));
      await attach(o2, d);
      const detached = await coreRequest.delete(o2.delegationsPath + '/delegates/' + d.username).set('Authorization', o2.token);
      assert.strictEqual(detached.status, 200, JSON.stringify(detached.body));
      const after = await coreRequest.get(d.delegationsPath + '/controlled').set('Authorization', d.token);
      assert.deepStrictEqual(after.body.controlled, [], 'the owner\'s detach removes the delegate\'s record');
      assert.ok(!(await stored(d)).some((a) => a.clientData?.delegation?.kind === 'notify'), 'and its notify access');
    });

    it('[DNT5] updating a marker access stays refused, and the answer carries no credential', async function () {
      const storedOwner = await stored(owner);
      const control = storedOwner.find((a) => a.clientData?.delegation?.kind === 'control');
      const res = await coreRequest.put(owner.accessesPath + '/' + control.id).set('Authorization', owner.token)
        .send({ name: 'renamed-' + cuid().slice(-6) });
      assert.notStrictEqual(res.status, 200, JSON.stringify(res.body));
      // The accesses guard hooks put the delegation id in `error.data.id`; the
      // delegations methods answer it as `error.id`. Both are their existing shapes.
      assert.strictEqual(res.body.error?.data?.id, 'delegation-managed-resource', JSON.stringify(res.body));
      const body = JSON.stringify(res.body);
      for (const a of storedOwner.filter(isInternal)) {
        assert.ok(!body.includes(a.token), 'an internal credential appears in the answer');
      }
    });

    describe('[DRAP] the app id of a delegate token is reserved', function () {
      const PASSWORD = 'drap-pass-1';
      const ORIGIN = 'https://drap.backloop.dev';
      let o, d, dPat, dAppId;

      before(async function () {
        o = await makeActor('drapo-' + cuid().slice(-8), { password: PASSWORD });
        d = await makeActor('drapd-' + cuid().slice(-8));
        await attach(o, d);
        const tok = await coreRequest.post(d.delegationsPath + '/controlled/' + o.username + '/token')
          .set('Authorization', d.token).send({});
        assert.strictEqual(tok.status, 200, JSON.stringify(tok.body));
        dPat = tok.body.token;
        dAppId = (await stored(o)).find((a) => a.clientData?.delegation?.kind === 'delegate-pat').name;
      });

      function assertReserved (res) {
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.id, 'invalid-operation', JSON.stringify(res.body));
        assert.strictEqual(res.body.token, undefined);
      }

      it('[DRAP1] the controlled account cannot sign in with its delegate\'s app id (any case); the delegate token is untouched', async function () {
        const before = (await stored(o)).find((a) => a.clientData?.delegation?.kind === 'delegate-pat');
        for (const appId of [dAppId, dAppId.toUpperCase()]) {
          const res = await coreRequest.post('/' + o.username + '/auth/login').set('Origin', ORIGIN)
            .send({ username: o.username, password: PASSWORD, appId });
          assertReserved(res);
          assert.ok(!JSON.stringify(res.body).includes(dPat), 'the delegate token appears in the answer');
        }
        const after = (await stored(o)).find((a) => a.clientData?.delegation?.kind === 'delegate-pat');
        assert.deepStrictEqual([after.id, after.token, after.modified], [before.id, before.token, before.modified]);
        assert.ok(!(await stored(o)).some((a) => a.type === 'personal' && a.name.toLowerCase() === dAppId.toLowerCase() && a.id !== before.id), 'no other access of that name');
        const ok = await coreRequest.post('/' + o.username + '/auth/login').set('Origin', ORIGIN)
          .send({ username: o.username, password: PASSWORD, appId: 'drap-app' });
        assert.strictEqual(ok.status, 200, 'another app id signs in: ' + JSON.stringify(ok.body));
        assert.notStrictEqual(ok.body.token, dPat);
      });

      it('[DRAP2] a registration naming a delegate app id is refused, no account created', async function () {
        const username = 'drapr' + cuid().toLowerCase().slice(-10);
        const res = await coreRequest.post('/users').send({
          appId: 'delegation:' + d.username + '@x-pryv-me',
          username,
          password: PASSWORD,
          email: username + '@drap.example.com',
          insurancenumber: String(Math.floor(Math.random() * 90000) + 10000),
          language: 'en'
        });
        assertReserved(res);
        const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
        assert.ok(await usersRepository.getUserIdForUsername(username) == null, 'no account created');
      });
    });
  });
});
