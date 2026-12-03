/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Accesses a delegate grants on the controlled account — in-process integration.
 *
 * [DCHD] boots the api-server, runs the attach handshake same-core and issues
 * the delegate token, then uses it the way an auth page granting an app "for
 * the controlled account" does:
 *   - the app access it creates carries a server-stamped `delegated-child`
 *     lineage marker (never client-supplied), so access-info and the audit
 *     trail name the delegate;
 *   - accesses that app creates carry the same relationship;
 *   - such accesses are ordinary grants: the account owner, the delegate and
 *     the app itself may update or revoke them, and the marker survives
 *     updates;
 *   - detach revokes every one of them and nothing else.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, withInjectedConfig */

const base = (id) => String(id).split(':')[0];
const DIARY = { streamId: 'diary', defaultName: 'Diary', level: 'contribute' };

describe('[DCHD] accesses granted through a delegation (in-process integration)', function () {
  this.timeout(60_000);

  let alice, bob;
  let fixtures;
  let patToken, patAccessId;

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    fixtures = getNewFixture();
    bob = await makeActor('bob-' + cuid().slice(-8)); // controlled account (B)
    alice = await makeActor('alice-' + cuid().slice(-8)); // delegate (A)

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
    const info = await coreRequest.get(bob.accessInfoPath).set('Authorization', patToken);
    patAccessId = base(info.body.id);
  });

  after(async function () {
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return {
      username,
      token,
      accessesPath: '/' + username + '/accesses',
      accessInfoPath: '/' + username + '/access-info',
      eventsPath: '/' + username + '/events',
      delegationsPath: '/' + username + '/delegations',
    };
  }

  async function createAccess (token, body) {
    const res = await coreRequest.post(bob.accessesPath).set('Authorization', token).send(body);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.access;
  }

  async function bobAccess (id) {
    const res = await coreRequest.get(bob.accessesPath).set('Authorization', bob.token);
    return (res.body.accesses || []).find((a) => base(a.id) === base(id));
  }

  function appFor (name) {
    return { type: 'app', name, permissions: [DIARY], clientData: { app: name } };
  }

  it('[DCH01] an app access created with the delegate token carries the delegated-child marker', async function () {
    const child = await createAccess(patToken, appFor('dch01-app'));
    const stored = await bobAccess(child.id);
    assert.deepStrictEqual(stored.clientData, {
      app: 'dch01-app',
      delegation: {
        kind: 'delegated-child',
        relId: stored.clientData.delegation.relId,
        delegate: stored.clientData.delegation.delegate,
        viaAccessId: patAccessId,
      },
    });
    assert.strictEqual(stored.clientData.delegation.delegate.username, alice.username);
    assert.ok(typeof stored.clientData.delegation.relId === 'string' && stored.clientData.delegation.relId !== '');
  });

  it('[DCH02] access-info on that access says it acts on the controlled account, granted through the delegation', async function () {
    const child = await createAccess(patToken, appFor('dch02-app'));
    const res = await coreRequest.get(bob.accessInfoPath).set('Authorization', child.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(res.body.delegation, {
      isDelegatedAccess: true,
      controlledUsername: bob.username,
      delegate: res.body.delegation.delegate,
      grantedVia: 'app',
    });
    assert.strictEqual(res.body.delegation.delegate.username, alice.username);
  });

  it('[DCH03] a client-supplied marker is still refused, for the delegate token and for its child', async function () {
    const child = await createAccess(patToken, appFor('dch03-app'));
    const forged = { kind: 'delegated-child', relId: 'x', delegate: { username: 'someone' } };
    for (const [token, body] of [
      [patToken, { ...appFor('dch03-forged'), clientData: { delegation: forged } }],
      [child.token, { type: 'shared', name: 'dch03-shared', permissions: [{ streamId: 'diary', level: 'read' }], clientData: { delegation: forged } }],
      [bob.token, { ...appFor('dch03-owner'), clientData: { delegation: forged } }],
    ]) {
      const res = await coreRequest.post(bob.accessesPath).set('Authorization', token).send(body);
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.ok(JSON.stringify(res.body).includes('delegation-clientdata-forbidden'), JSON.stringify(res.body));
    }
  });

  it('[DCH04] an access created by that app carries the same relationship, via the app', async function () {
    const child = await createAccess(patToken, appFor('dch04-app'));
    const grandchild = await createAccess(child.token, { type: 'shared', name: 'dch04-shared', permissions: [{ streamId: 'diary', level: 'read' }] });
    const stored = await bobAccess(grandchild.id);
    const childStored = await bobAccess(child.id);
    assert.strictEqual(stored.clientData.delegation.kind, 'delegated-child');
    assert.strictEqual(stored.clientData.delegation.relId, childStored.clientData.delegation.relId);
    assert.deepStrictEqual(stored.clientData.delegation.delegate, childStored.clientData.delegation.delegate);
    assert.strictEqual(stored.clientData.delegation.viaAccessId, base(child.id));
    const info = await coreRequest.get(bob.accessInfoPath).set('Authorization', grandchild.token);
    assert.strictEqual(info.body.delegation.grantedVia, 'app');
  });

  it('[DCH05] actions through that access are audited on the controlled account with the delegate named', async function () {
    const auditStorage = require('storages').auditStorage;
    if (auditStorage == null) { this.skip(); return; }
    const child = await createAccess(patToken, appFor('dch05-app'));
    const created = await coreRequest.post(bob.eventsPath).set('Authorization', child.token)
      .send({ streamIds: ['diary'], type: 'note/txt', content: 'dch05' });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const userDb = await auditStorage.forUser(bob.username);
    // audit records are written asynchronously
    let record = null;
    for (let i = 0; i < 30 && record == null; i++) {
      const events = await userDb.getEvents({ query: [] });
      record = events.find((e) => e.content?.action === 'events.create' &&
        (e.streamIds || []).includes('access-' + base(child.id))) ?? null;
      if (record == null) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(record != null, 'the child action is audited under its own access stream');
    assert.deepStrictEqual(record.content.delegation, {
      delegateUsername: alice.username,
      delegateHostSlug: record.content.delegation?.delegateHostSlug,
    });
  });

  it('[DCH06] the account owner can update it; no clientData update drops or changes the marker', async function () {
    let child = await createAccess(patToken, appFor('dch06-app'));
    const marker = (await bobAccess(child.id)).clientData.delegation;
    // `delegation: null` passes the forge check (it only refuses a value)
    for (const clientData of [{ x: 1 }, { delegation: null }, null]) {
      const res = await coreRequest.put(bob.accessesPath + '/' + child.id).set('Authorization', bob.token)
        .send({ name: 'dch06-renamed', clientData });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      child = res.body.access; // an update moves the access to its next serial
      const stored = await bobAccess(child.id);
      assert.strictEqual(stored.name, 'dch06-renamed');
      assert.deepStrictEqual(stored.clientData?.delegation, marker, 'after clientData ' + JSON.stringify(clientData));
      if (clientData?.x != null) assert.strictEqual(stored.clientData.x, 1);
    }
    // a null clientData clears the app's own keys, as on any access
    assert.deepStrictEqual((await bobAccess(child.id)).clientData, { delegation: marker });
    // the owner can also narrow what the app may do
    const narrowed = await coreRequest.put(bob.accessesPath + '/' + child.id).set('Authorization', bob.token)
      .send({ permissions: [{ streamId: 'diary', level: 'read' }] });
    assert.strictEqual(narrowed.status, 200, JSON.stringify(narrowed.body));
    const afterNarrow = await bobAccess(narrowed.body.access.id);
    assert.deepStrictEqual(afterNarrow.permissions.filter((p) => p.streamId === 'diary'), [{ streamId: 'diary', level: 'read' }]);
    assert.deepStrictEqual(afterNarrow.clientData.delegation, marker);
    const info = await coreRequest.get(bob.accessInfoPath).set('Authorization', child.token);
    assert.strictEqual(info.body.delegation.grantedVia, 'app');
  });

  it('[DCH07] a client-supplied marker on update is still refused', async function () {
    const child = await createAccess(patToken, appFor('dch07-app'));
    const res = await coreRequest.put(bob.accessesPath + '/' + child.id).set('Authorization', bob.token)
      .send({ clientData: { delegation: { kind: 'control', relId: 'x' } } });
    assert.strictEqual(res.status, 400, JSON.stringify(res.body));
    assert.ok(JSON.stringify(res.body).includes('delegation-clientdata-forbidden'), JSON.stringify(res.body));
  });

  it('[DCH08] the account owner can revoke it, and the revoke cascades to what the app created', async function () {
    const child = await createAccess(patToken, appFor('dch08-app'));
    const grandchild = await createAccess(child.token, { type: 'shared', name: 'dch08-shared', permissions: [{ streamId: 'diary', level: 'read' }] });
    const res = await coreRequest.delete(bob.accessesPath + '/' + child.id).set('Authorization', bob.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual((res.body.relatedDeletions || []).map((d) => base(d.id)), [base(grandchild.id)]);
    assert.strictEqual(await bobAccess(child.id), undefined);
    assert.strictEqual(await bobAccess(grandchild.id), undefined);
  });

  it('[DCH09] the app can revoke itself, and the delegate token can revoke it', async function () {
    const self = await createAccess(patToken, appFor('dch09-self'));
    const bySelf = await coreRequest.delete(bob.accessesPath + '/' + self.id).set('Authorization', self.token);
    assert.strictEqual(bySelf.status, 200, JSON.stringify(bySelf.body));
    const other = await createAccess(patToken, appFor('dch09-pat'));
    const byPat = await coreRequest.delete(bob.accessesPath + '/' + other.id).set('Authorization', patToken);
    assert.strictEqual(byPat.status, 200, JSON.stringify(byPat.body));
  });

  it('[DCH10] check-app matches it like any app access (the lineage marker is not app data)', async function () {
    for (const [name, clientData] of [['dch10-app', { app: 'dch10-app' }], ['dch10-bare', undefined]]) {
      const child = await createAccess(patToken, { type: 'app', name, deviceName: 'dch10-device', permissions: [DIARY], clientData });
      const res = await coreRequest.post(bob.accessesPath + '/check-app').set('Authorization', patToken)
        .send({ requestingAppId: name, deviceName: 'dch10-device', requestedPermissions: [DIARY], clientData });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.matchingAccess != null, JSON.stringify(res.body));
      assert.strictEqual(base(res.body.matchingAccess.id), base(child.id));
    }
  });

  it('[DCH13] an auth page granting for the controlled account: consent-checked ACCEPTED with the hint, then polled', async function () {
    const create = await coreRequest.post('/reg/access').send({
      requestingAppId: 'dch13-app',
      requestedPermissions: [{ streamId: 'diary', level: 'read', defaultName: 'Diary' }, { streamId: 'weight', level: 'read', defaultName: 'Weight' }],
      consent: { allowUserChoice: true, mandatory: ['diary'], optIn: ['weight'] },
      actAs: bob.username
    });
    assert.strictEqual(create.status, 201, JSON.stringify(create.body));
    const key = create.body.key;
    assert.strictEqual((await coreRequest.get('/reg/access/' + key)).body.actAs, bob.username);
    const hint = { isDelegatedAccess: true, controlledUsername: bob.username, delegate: { username: alice.username } };

    // a grant missing the mandatory entry is refused, the request stays open
    const wrong = await createAccess(patToken, { type: 'app', name: 'dch13-wrong', permissions: [{ streamId: 'weight', level: 'read', defaultName: 'Weight' }] });
    const refused = await coreRequest.post('/reg/access/' + key)
      .send({ status: 'ACCEPTED', username: bob.username, token: wrong.token, apiEndpoint: wrong.apiEndpoint, delegation: hint });
    assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.error.id, 'invalid-consent-grant');

    const child = await createAccess(patToken, { type: 'app', name: 'dch13-app', permissions: [{ streamId: 'diary', level: 'read', defaultName: 'Diary' }] });
    const accepted = await coreRequest.post('/reg/access/' + key)
      .send({ status: 'ACCEPTED', username: bob.username, token: child.token, apiEndpoint: child.apiEndpoint, delegation: hint });
    assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
    const poll = await coreRequest.get('/reg/access/' + key);
    assert.strictEqual(poll.body.username, bob.username);
    assert.strictEqual(poll.body.token, child.token);
    assert.deepStrictEqual(poll.body.delegation, hint);
    const info = await coreRequest.get(bob.accessInfoPath).set('Authorization', poll.body.token);
    assert.strictEqual(info.body.delegation.grantedVia, 'app');
  });

  it('[DCH14] a delegation-derived token cannot widen a data grant nor publish an offer; accepting a consent is no longer refused by this rule', async function () {
    const child = await createAccess(patToken, appFor('dch14-app'));
    for (const type of ['consent/scope-update-cmc', 'consent/request-cmc']) {
      for (const token of [patToken, child.token]) {
        const res = await coreRequest.post(bob.eventsPath).set('Authorization', token)
          .send({ streamIds: ['diary'], type, content: {} });
        assert.strictEqual(res.status, 400, type + ' ' + JSON.stringify(res.body));
        assert.ok(JSON.stringify(res.body).includes('delegation-grant-requires-owner'), JSON.stringify(res.body));
      }
      // the owner is not refused by this rule (other checks apply as before)
      const own = await coreRequest.post(bob.eventsPath).set('Authorization', bob.token)
        .send({ streamIds: ['diary'], type, content: {} });
      assert.ok(!JSON.stringify(own.body).includes('delegation-grant-requires-owner'), JSON.stringify(own.body));
    }
    // the accept's grant carries the delegation lineage, so the rule lets it
    // through (other checks still apply: this content is not a valid accept)
    for (const token of [patToken, child.token]) {
      const res = await coreRequest.post(bob.eventsPath).set('Authorization', token)
        .send({ streamIds: ['diary'], type: 'consent/accept-cmc', content: {} });
      assert.ok(!JSON.stringify(res.body).includes('delegation-grant-requires-owner'), JSON.stringify(res.body));
    }
  });

  async function bobStream (streamId) {
    const res = await coreRequest.get('/' + bob.username + '/streams').set('Authorization', bob.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const find = (nodes) => {
      for (const s of nodes || []) {
        if (s.id === streamId) return s;
        const inChild = find(s.children);
        if (inChild != null) return inChild;
      }
      return null;
    };
    return find(res.body.streams);
  }

  it('[DCH26] the delegate token widens an app access it created: same access and token, marker kept, what it created kept', async function () {
    const child = await createAccess(patToken, appFor('dch26-app'));
    const shared = await createAccess(child.token, { type: 'shared', name: 'dch26-shared', permissions: [{ streamId: 'diary', level: 'read' }] });
    const marker = (await bobAccess(child.id)).clientData.delegation;
    const newStreamId = 'dch26-' + cuid().slice(-8);
    assert.strictEqual(await bobStream(newStreamId), null);

    const res = await coreRequest.put(bob.accessesPath + '/' + child.id).set('Authorization', patToken)
      .send({
        permissions: [DIARY, { streamId: newStreamId, level: 'read', defaultName: 'DCH26 New', name: 'DCH26 New' }],
        clientData: { app: 'dch26-app', v: 2 },
      });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const updated = res.body.access;
    assert.strictEqual(base(updated.id), base(child.id), 'the same access, at its next serial');
    // the delegate created this access: the update answer carries its token
    assert.strictEqual(updated.token, child.token);
    assert.strictEqual(typeof updated.apiEndpoint, 'string');

    const stored = await bobAccess(child.id);
    assert.strictEqual(stored.token, child.token, 'the token is unchanged');
    assert.deepStrictEqual(stored.clientData, { app: 'dch26-app', v: 2, delegation: marker });
    const added = stored.permissions.find((p) => p.streamId === newStreamId);
    assert.deepStrictEqual(added, { streamId: newStreamId, level: 'read' }, 'defaultName and name are not stored');
    assert.deepStrictEqual(stored.permissions.find((p) => p.streamId === 'diary'), { streamId: 'diary', level: 'contribute' });

    // defaultName created the missing stream on the controlled account
    const created = await bobStream(newStreamId);
    assert.ok(created != null, 'the stream named with defaultName is created');
    assert.strictEqual(created.name, 'DCH26 New');

    // the access the app created survives, and both tokens still work
    assert.ok(await bobAccess(shared.id) != null, 'the shared access the app created is kept');
    const appInfo = await coreRequest.get(bob.accessInfoPath).set('Authorization', child.token);
    assert.strictEqual(appInfo.status, 200, JSON.stringify(appInfo.body));
    assert.strictEqual(appInfo.body.delegation.grantedVia, 'app');
    const sharedInfo = await coreRequest.get(bob.accessInfoPath).set('Authorization', shared.token);
    assert.strictEqual(sharedInfo.status, 200, JSON.stringify(sharedInfo.body));
  });

  it('[DCH27] check-app then update with the delegate token: the returning app is widened in place, then matches', async function () {
    const name = 'dch27-app';
    const child = await createAccess(patToken, appFor(name));
    const newStreamId = 'dch27-' + cuid().slice(-8);
    const requestedPermissions = [DIARY, { streamId: newStreamId, level: 'read', defaultName: 'DCH27 New' }];
    const check = await coreRequest.post(bob.accessesPath + '/check-app').set('Authorization', patToken)
      .send({ requestingAppId: name, requestedPermissions, clientData: { app: name } });
    assert.strictEqual(check.status, 200, JSON.stringify(check.body));
    assert.strictEqual(check.body.matchingAccess, undefined, JSON.stringify(check.body));
    assert.strictEqual(base(check.body.mismatchingAccess.id), base(child.id));
    assert.strictEqual(check.body.mismatchingAccess.token, child.token, 'the delegate sees the token of an access it created');
    assert.ok(Array.isArray(check.body.checkedPermissions), JSON.stringify(check.body));

    const res = await coreRequest.put(bob.accessesPath + '/' + check.body.mismatchingAccess.id).set('Authorization', patToken)
      .send({ permissions: check.body.checkedPermissions });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.access.token, child.token);
    assert.ok((await bobStream(newStreamId)) != null, 'the stream named with defaultName is created');
    const stored = await bobAccess(child.id);
    for (const p of stored.permissions) {
      assert.strictEqual('defaultName' in p || 'name' in p, false, JSON.stringify(stored.permissions));
    }

    const again = await coreRequest.post(bob.accessesPath + '/check-app').set('Authorization', patToken)
      .send({ requestingAppId: name, requestedPermissions, clientData: { app: name } });
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.ok(again.body.matchingAccess != null, JSON.stringify(again.body));
    assert.strictEqual(base(again.body.matchingAccess.id), base(child.id));
    assert.strictEqual(again.body.matchingAccess.token, child.token);
  });

  it('[DCH28] no clientData update made with the delegate token drops or changes the marker', async function () {
    let child = await createAccess(patToken, appFor('dch28-app'));
    const marker = (await bobAccess(child.id)).clientData.delegation;
    for (const clientData of [{ x: 1 }, { delegation: null }, null]) {
      const res = await coreRequest.put(bob.accessesPath + '/' + child.id).set('Authorization', patToken)
        .send({ clientData });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      child = res.body.access;
      assert.deepStrictEqual((await bobAccess(child.id)).clientData?.delegation, marker, 'after clientData ' + JSON.stringify(clientData));
    }
    assert.deepStrictEqual((await bobAccess(child.id)).clientData, { delegation: marker });
  });

  it('[DCH11] an access granted through the delegation cannot detach it (genuine-login gate)', async function () {
    const child = await createAccess(patToken, appFor('dch11-app'));
    const res = await coreRequest.delete(bob.delegationsPath + '/delegates/' + alice.username)
      .set('Authorization', child.token);
    assert.ok([401, 403].includes(res.status), res.status + ' ' + JSON.stringify(res.body));
  });

  it('[DCH12] detach revokes every access granted through the delegation, and nothing else', async function () {
    const child = await createAccess(patToken, appFor('dch12-app'));
    const grandchild = await createAccess(child.token, { type: 'shared', name: 'dch12-shared', permissions: [{ streamId: 'diary', level: 'read' }] });
    const own = await createAccess(bob.token, appFor('dch12-own'));
    const ownShared = await createAccess(own.token, { type: 'shared', name: 'dch12-own-shared', permissions: [{ streamId: 'diary', level: 'read' }] });

    const res = await coreRequest.delete(bob.delegationsPath + '/delegates/' + alice.username)
      .set('Authorization', bob.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));

    assert.strictEqual(await bobAccess(child.id), undefined, 'the app granted by the delegate is revoked');
    assert.strictEqual(await bobAccess(grandchild.id), undefined, 'and what it created');
    assert.ok(await bobAccess(own.id) != null, 'an app the owner granted survives');
    assert.ok(await bobAccess(ownShared.id) != null, 'and what it created');
    const all = (await coreRequest.get(bob.accessesPath).set('Authorization', bob.token)).body.accesses || [];
    assert.deepStrictEqual(all.filter((a) => a.clientData?.delegation != null), [], 'no delegation-marked access remains');
    const dead = await coreRequest.get(bob.eventsPath).set('Authorization', child.token);
    assert.ok([401, 403].includes(dead.status), 'the revoked app token no longer works');
  });
});

/**
 * [DCHC] a delegate (a carer managing the account) accepts a consent request
 * for the account it manages, with the delegate token:
 *   - the data grant carries the `delegated-child` lineage of the delegate
 *     token, so access-info names the delegate and detach revokes it;
 *   - the accept event records who approved, server-stamped
 *     (`content.approvedBy`), never taken from the client;
 *   - publishing an offer and widening a grant stay owner-only;
 *   - detach deletes the grant at once and the requester receives
 *     `consent/revoke-cmc`;
 *   - an accept still in progress when the delegation is detached does not
 *     complete and leaves no grant.
 * Three accounts on one core: `kid` (managed), `carer` (delegate), `doctor`
 * (requester). Outbound CMC HTTP goes through the in-process fetch shim.
 */
describe('[DCHC] consent accepted by a delegate for the account it manages (in-process integration)', function () {
  this.timeout(120_000);

  const { buildFetchShim } = require('./cmc-fetch-shim.cjs');
  const POLL_INTERVAL_MS = 100;
  const POLL_TIMEOUT_MS = 40_000;

  let kid, carer, doctor;
  let fixtures;
  let originalFetch;
  // One-shot hold on the next offer read from the doctor's account, to keep
  // an accept in progress while the test detaches the delegation.
  let offerHold = null;
  // One-shot 503 on the next write made with this capability token (the
  // accept delivered to the requester), to send an accept down the retry path.
  let failNextWriteWith = null;
  let rel; // current relationship: { patToken, patAccessId, relId }

  function sleep (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    originalFetch = globalThis.fetch;
    const shim = buildFetchShim(originalFetch, global.coreServer);
    globalThis.fetch = async (url, init) => {
      if (failNextWriteWith != null && (init?.method ?? 'GET').toUpperCase() !== 'GET' &&
          init?.headers?.authorization === failNextWriteWith) {
        failNextWriteWith = null;
        return new Response(JSON.stringify({ error: { id: 'unavailable', message: 'test: unavailable once' } }),
          { status: 503, headers: { 'content-type': 'application/json' } });
      }
      const hold = offerHold;
      // the offer is read with the invite's token as the authorization header
      if (hold != null && (init?.method ?? 'GET').toUpperCase() === 'GET' &&
          init?.headers?.authorization === hold.capabilityToken) {
        offerHold = null;
        hold.reached();
        await hold.released;
      }
      return shim(url, init);
    };
    fixtures = getNewFixture();
    kid = await makeActor('kid-' + cuid().slice(-8));
    carer = await makeActor('carer-' + cuid().slice(-8));
    doctor = await makeActor('doctor-' + cuid().slice(-8));
    rel = await attach();
  });

  after(async function () {
    if (originalFetch != null) globalThis.fetch = originalFetch;
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return {
      username,
      token,
      streamsPath: '/' + username + '/streams',
      accessesPath: '/' + username + '/accesses',
      accessInfoPath: '/' + username + '/access-info',
      eventsPath: '/' + username + '/events',
      delegationsPath: '/' + username + '/delegations',
    };
  }

  async function ensureStream (actor, token, params) {
    const res = await coreRequest.post(actor.streamsPath).set('Authorization', token).send(params);
    if (res.status !== 201 && res.body?.error?.id !== 'item-already-exists') {
      throw new Error('ensureStream(' + params.id + '): ' + res.status + ' ' + JSON.stringify(res.body));
    }
  }

  /** Attach `delegate` (the carer by default) as delegate of `kid`, issue the delegate token. */
  async function attach (delegate = carer) {
    const reqRes = await coreRequest.post(kid.delegationsPath + '/attach-request')
      .set('Authorization', kid.token).send({ delegateUsername: delegate.username });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const accRes = await coreRequest.post(delegate.delegationsPath + '/controlled/' + kid.username + '/accept')
      .set('Authorization', delegate.token).send({});
    assert.strictEqual(accRes.status, 200, JSON.stringify(accRes.body));
    const tokRes = await coreRequest.post(delegate.delegationsPath + '/controlled/' + kid.username + '/token')
      .set('Authorization', delegate.token).send({});
    assert.strictEqual(tokRes.status, 200, JSON.stringify(tokRes.body));
    const info = await coreRequest.get(kid.accessInfoPath).set('Authorization', tokRes.body.token);
    const list = await coreRequest.get(kid.delegationsPath + '/delegates').set('Authorization', kid.token);
    const record = (list.body.delegates || []).find((d) => d.delegate?.username === delegate.username);
    assert.ok(record != null && typeof record.relId === 'string', JSON.stringify(list.body));
    const patAccessId = base(info.body.id);
    // the delegate as recorded on the delegate token's marker: an accept made
    // with that token is stamped from it
    const accesses = await coreRequest.get(kid.accessesPath).set('Authorization', kid.token);
    const pat = (accesses.body.accesses || []).find((a) => base(a.id) === patAccessId);
    assert.ok(pat?.clientData?.delegation?.delegate != null, JSON.stringify(pat));
    return {
      patToken: tokRes.body.token,
      patAccessId,
      relId: record.relId,
      delegateHostSlug: pat.clientData.delegation.delegate.hostSlug,
    };
  }

  /** Detach `delegate` (the carer by default); `keepAccessIds` are the consent grants the owner keeps. */
  function detachRequest (delegate = carer, keepAccessIds = []) {
    let req = coreRequest.delete(kid.delegationsPath + '/delegates/' + delegate.username);
    if (keepAccessIds.length > 0) {
      req = req.query(keepAccessIds.map((id) => 'keepAccessIds=' + encodeURIComponent(id)).join('&'));
    }
    return req.set('Authorization', kid.token);
  }

  async function detach (delegate = carer, keepAccessIds = []) {
    const res = await detachRequest(delegate, keepAccessIds);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  }

  /** The doctor publishes a consent request; returns its invite. */
  async function invite (appId) {
    const appRoot = ':_cmc:apps:' + appId;
    const triggerStreamId = appRoot + ':study';
    await ensureStream(doctor, doctor.token, { id: appRoot, parentId: ':_cmc:apps', name: appId });
    await ensureStream(doctor, doctor.token, { id: triggerStreamId, parentId: appRoot, name: 'Study' });
    const res = await coreRequest.post(doctor.eventsPath).set('Authorization', doctor.token)
      .send({ streamIds: [triggerStreamId], type: 'consent/request-cmc', content: requestContent(appId, doctor) });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const capabilityUrl = res.body.event.content.capabilityUrl;
    assert.ok(typeof capabilityUrl === 'string' && capabilityUrl.length > 0);
    return { appId, appRoot, triggerStreamId, capabilityUrl };
  }

  function requestContent (appId, requester) {
    return {
      to: null,
      capabilityRequested: true,
      request: {
        title: { en: appId },
        description: { en: 'consent requested in a delegation test' },
        consent: { en: 'I consent.' },
        permissions: [{ streamId: 'fertility', level: 'read' }],
      },
      requesterMeta: { username: requester.username, appId },
    };
  }

  /** Write the accept on the kid's account with `token`. */
  async function accept (inv, token, extraContent = {}) {
    await ensureStream(kid, kid.token, { id: inv.appRoot, parentId: ':_cmc:apps', name: inv.appId });
    const res = await coreRequest.post(kid.eventsPath).set('Authorization', token)
      .send({
        streamIds: [inv.appRoot],
        type: 'consent/accept-cmc',
        content: { capabilityUrl: inv.capabilityUrl, accessName: 'grant-' + inv.appId, ...extraContent },
      });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  async function settledTrigger (eventId) {
    const t0 = Date.now();
    let content;
    while (Date.now() - t0 < POLL_TIMEOUT_MS) {
      const r = await coreRequest.get(kid.eventsPath + '/' + eventId).set('Authorization', kid.token);
      content = r.body?.event?.content;
      if (content?.status === 'completed' || content?.status === 'failed') return content;
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error('accept trigger did not settle: ' + JSON.stringify(content));
  }

  async function kidAccesses () {
    const res = await coreRequest.get(kid.accessesPath).set('Authorization', kid.token);
    return res.body.accesses || [];
  }

  async function kidAccess (id) {
    return (await kidAccesses()).find((a) => base(a.id) === base(id));
  }

  async function pollDoctorInbox (type, predicate) {
    const t0 = Date.now();
    while (Date.now() - t0 < POLL_TIMEOUT_MS) {
      const res = await coreRequest.get(doctor.eventsPath).set('Authorization', doctor.token)
        .query({ streams: [':_cmc:inbox'], types: [type], limit: 100 });
      const match = (res.body?.events || []).find(predicate);
      if (match != null) return match;
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error('poll timeout: ' + type + ' on the doctor\'s inbox');
  }

  async function countDoctorInbox (type) {
    const res = await coreRequest.get(doctor.eventsPath).set('Authorization', doctor.token)
      .query({ streams: [':_cmc:inbox'], types: [type], limit: 100 });
    return (res.body?.events || []).length;
  }

  /** The back-channel handshake has reached the kid's grant (the requester's endpoint is known). */
  async function backChannelReached (inv) {
    const t0 = Date.now();
    while (Date.now() - t0 < POLL_TIMEOUT_MS) {
      const match = (await kidAccesses()).find((a) => {
        const rcs = a?.clientData?.cmc?.counterparty?.remoteChatStreamId;
        return typeof rcs === 'string' && rcs.startsWith(inv.triggerStreamId + ':chats:');
      });
      if (match != null) return match;
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error('back-channel not reached for ' + inv.triggerStreamId);
  }

  const expectedApprovedBy = () => ({
    delegate: rel.delegateHostSlug != null ? { username: carer.username, hostSlug: rel.delegateHostSlug } : { username: carer.username },
    relId: rel.relId,
  });

  /** The token of a grant on the kid's account (the requester holds it). */
  async function grantTokenOf (grantId) {
    const grant = await kidAccess(grantId);
    assert.ok(typeof grant?.token === 'string' && grant.token.length > 0, JSON.stringify(grant));
    return grant.token;
  }

  /** The accept delivered to the doctor for the grant whose token is `grantToken`. */
  function acceptDeliveredFor (grantToken) {
    return pollDoctorInbox('consent/accept-cmc', (e) => {
      const ep = e.content?.grantedAccess?.apiEndpoint;
      if (typeof ep !== 'string') return false;
      try { return decodeURIComponent(new URL(ep).username) === grantToken; } catch (_e) { return false; }
    });
  }

  it('[DCH15] the delegate token accepts: approvedBy recorded, the grant carries the delegation lineage, access-info names the delegate', async function () {
    const inv = await invite('dch15-' + cuid().slice(-6));
    const event = await accept(inv, rel.patToken);
    const approvedBy = event.content.approvedBy;
    assert.strictEqual(approvedBy?.delegate?.username, carer.username, JSON.stringify(event.content));
    assert.strictEqual(approvedBy.relId, rel.relId);
    assert.deepStrictEqual(Object.keys(approvedBy).sort(), ['delegate', 'relId']);
    assert.deepStrictEqual(approvedBy, expectedApprovedBy());

    const settled = await settledTrigger(event.id);
    assert.strictEqual(settled.status, 'completed', JSON.stringify(settled));
    assert.deepStrictEqual(settled.approvedBy, approvedBy, 'the stamp survives the dispatch\'s status writes');

    const grant = await kidAccess(settled.dataGrantAccessId);
    assert.ok(grant != null, 'the data grant exists on the managed account');
    assert.strictEqual(grant.clientData.cmc.role, 'counterparty');
    assert.deepStrictEqual(grant.clientData.delegation, {
      kind: 'delegated-child',
      relId: rel.relId,
      delegate: grant.clientData.delegation.delegate,
      viaAccessId: rel.patAccessId,
    });
    assert.strictEqual(grant.clientData.delegation.delegate.username, carer.username);

    // the requester receives the accept, and its view of the grant says it
    // was granted through the delegation
    const grantToken = await grantTokenOf(settled.dataGrantAccessId);
    const delivered = await acceptDeliveredFor(grantToken);
    assert.strictEqual(delivered.content.from?.username, kid.username);
    const info = await coreRequest.get(kid.accessInfoPath).set('Authorization', grantToken);
    assert.strictEqual(info.status, 200, JSON.stringify(info.body));
    assert.strictEqual(info.body.delegation?.isDelegatedAccess, true, JSON.stringify(info.body));
    assert.strictEqual(info.body.delegation.grantedVia, 'app');
    assert.strictEqual(info.body.delegation.delegate.username, carer.username);
  });

  it('[DCH16] approvedBy cannot be supplied by a client, on create or on update', async function () {
    const forged = { delegate: { username: 'someone-else' }, relId: 'forged-rel' };
    // the owner: no approvedBy, and the grant carries no delegation lineage
    const own = await accept(await invite('dch16a-' + cuid().slice(-6)), kid.token, { approvedBy: forged });
    assert.strictEqual('approvedBy' in own.content, false, JSON.stringify(own.content));
    const ownSettled = await settledTrigger(own.id);
    assert.strictEqual(ownSettled.status, 'completed', JSON.stringify(ownSettled));
    assert.strictEqual('approvedBy' in ownSettled, false);
    const ownGrant = await kidAccess(ownSettled.dataGrantAccessId);
    assert.strictEqual(ownGrant.clientData.delegation, undefined, JSON.stringify(ownGrant.clientData));

    // the delegate: the stamp is the real one, whatever was sent
    const viaPat = await accept(await invite('dch16b-' + cuid().slice(-6)), rel.patToken, { approvedBy: forged });
    assert.deepStrictEqual(viaPat.content.approvedBy, expectedApprovedBy(), JSON.stringify(viaPat.content));
    const patSettled = await settledTrigger(viaPat.id);
    assert.strictEqual((await kidAccess(patSettled.dataGrantAccessId)).clientData.delegation.relId, rel.relId);

    // an update keeps the stamp (owner or delegate), and cannot add one (the
    // content stays a valid accept: an update is validated like the create)
    for (const [token, content] of [[kid.token, { ...patSettled, approvedBy: forged }], [rel.patToken, { capabilityUrl: patSettled.capabilityUrl, note: 'no approvedBy' }]]) {
      const upd = await coreRequest.put(kid.eventsPath + '/' + viaPat.id).set('Authorization', token).send({ content });
      assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
      assert.deepStrictEqual(upd.body.event.content.approvedBy, expectedApprovedBy(), JSON.stringify(upd.body.event.content));
    }
    const addUpd = await coreRequest.put(kid.eventsPath + '/' + own.id).set('Authorization', kid.token)
      .send({ content: { ...ownSettled, approvedBy: forged } });
    assert.strictEqual(addUpd.status, 200, JSON.stringify(addUpd.body));
    assert.strictEqual('approvedBy' in addUpd.body.event.content, false, JSON.stringify(addUpd.body.event.content));
  });

  it('[DCH17] publishing an offer and widening a grant stay owner-only for the delegate token', async function () {
    const appId = 'dch17-' + cuid().slice(-6);
    const appRoot = ':_cmc:apps:' + appId;
    await ensureStream(kid, kid.token, { id: appRoot, parentId: ':_cmc:apps', name: appId });
    const body = { streamIds: [appRoot], type: 'consent/request-cmc', content: requestContent(appId, kid) };
    const refused = await coreRequest.post(kid.eventsPath).set('Authorization', rel.patToken).send(body);
    assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
    assert.ok(JSON.stringify(refused.body).includes('delegation-grant-requires-owner'), JSON.stringify(refused.body));
    // the same request by the owner is valid: the refusal is the delegation rule
    const own = await coreRequest.post(kid.eventsPath).set('Authorization', kid.token).send(body);
    assert.strictEqual(own.status, 201, JSON.stringify(own.body));

    const widen = await coreRequest.post(kid.eventsPath).set('Authorization', rel.patToken)
      .send({ streamIds: [appRoot], type: 'consent/scope-update-cmc', content: {} });
    assert.strictEqual(widen.status, 400, JSON.stringify(widen.body));
    assert.ok(JSON.stringify(widen.body).includes('delegation-grant-requires-owner'), JSON.stringify(widen.body));
  });

  it('[DCH18] detach deletes a grant the delegate gave, at once, and the requester receives consent/revoke-cmc', async function () {
    const inv = await invite('dch18-' + cuid().slice(-6));
    const event = await accept(inv, rel.patToken);
    const settled = await settledTrigger(event.id);
    assert.strictEqual(settled.status, 'completed', JSON.stringify(settled));
    const grantId = base(settled.dataGrantAccessId);
    await backChannelReached(inv);
    const grantToken = await grantTokenOf(grantId);
    await acceptDeliveredFor(grantToken);

    await detach();

    // gone when detach returns, not eventually
    assert.strictEqual(await kidAccess(grantId), undefined, 'the grant is deleted by the detach itself');
    const dead = await coreRequest.get(kid.accessInfoPath).set('Authorization', grantToken);
    assert.ok([401, 403].includes(dead.status), 'the requester\'s token no longer works: ' + dead.status);
    // and the requester is told
    const revoke = await pollDoctorInbox('consent/revoke-cmc', (e) => base(e.content?.accessId) === grantId);
    assert.strictEqual(revoke.content.appCode, inv.appId);
    assert.strictEqual(revoke.content.from?.username, kid.username);
  });

  it('[DCH19] an accept still in progress when the delegation is detached does not complete and leaves no grant', async function () {
    await freshRelationship();
    const inv = await invite('dch19-' + cuid().slice(-6));
    let reached;
    const atOfferRead = new Promise((resolve) => { reached = resolve; });
    let release;
    offerHold = {
      capabilityToken: decodeURIComponent(new URL(inv.capabilityUrl).username),
      reached,
      released: new Promise((resolve) => { release = resolve; }),
    };
    const acceptsBefore = await countDoctorInbox('consent/accept-cmc');

    const event = await accept(inv, rel.patToken);
    assert.strictEqual(event.content.approvedBy?.relId, rel.relId);
    // the dispatch is reading the offer: the accept is in progress
    await Promise.race([atOfferRead, sleep(POLL_TIMEOUT_MS).then(() => { throw new Error('the accept never read the offer'); })]);
    await detach();
    release();

    const settled = await settledTrigger(event.id);
    assert.strictEqual(settled.status, 'failed', JSON.stringify(settled));
    assert.strictEqual(settled.failure?.reason, 'cmc-handler-delegation-ended', JSON.stringify(settled));
    const grants = (await kidAccesses()).filter((a) => a.clientData?.cmc?.acceptEventId === event.id);
    assert.deepStrictEqual(grants, [], 'no grant for this accept');
    await sleep(1000);
    assert.strictEqual(await countDoctorInbox('consent/accept-cmc'), acceptsBefore, 'the requester never received an accept');
  });

  /** A consent the delegate gave, fully established (delivered, back channel reached). */
  async function consentGivenByDelegate (appPrefix) {
    const inv = await invite(appPrefix + '-' + cuid().slice(-6));
    const event = await accept(inv, rel.patToken);
    const settled = await settledTrigger(event.id);
    assert.strictEqual(settled.status, 'completed', JSON.stringify(settled));
    const grantId = base(settled.dataGrantAccessId);
    await backChannelReached(inv);
    const grantToken = await grantTokenOf(grantId);
    await acceptDeliveredFor(grantToken);
    return { inv, event, grantId, grantToken };
  }

  async function kidEventContent (eventId) {
    const res = await coreRequest.get(kid.eventsPath + '/' + eventId).set('Authorization', kid.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.event.content;
  }

  /** One pass of the CMC retry loop for the kid, wired as the boot loop wires it, every retry due. */
  async function runKidRetryPass () {
    const cmc = require('cmc');
    const delegation = require('delegation');
    const { buildMallForCmc } = require('api-server/src/methods/helpers/cmcMall.ts');
    const { getUsersRepository } = require('business/src/users/index.ts');
    const { selfIdentityHost } = require('api-server/src/methods/helpers/selfIdentityHost.ts');
    const config = await require('@pryv/boiler').ready();
    const usersRepository = await getUsersRepository();
    const mall = await buildMallForCmc();
    const kidUserId = await usersRepository.getUserIdForUsername(kid.username);
    const selfIdentityFor = async (userId) => {
      const user = await usersRepository.getUserById(userId);
      return { username: user?.username || 'unknown', host: selfIdentityHost(config) };
    };
    return cmc.retryQueue.runRetryLoop({
      userId: kidUserId,
      deps: {
        mall,
        dispatch: cmc.dispatch.dispatch,
        dispatchDeps: {
          mall,
          fetch: (url, init) => globalThis.fetch(url, init),
          selfIdentityFor,
          verifyCounterparty: require('api-server/src/methods/helpers/cmcCounterpartyVerifier.ts').cmcCounterpartyVerifier(),
          lineageOf: (access) => delegation.lineageOf(access),
          relationshipExists: async (userId, relId) => (await delegation.store.findAnchorByRelId(mall, userId, relId)) != null,
          enqueueRetries: false,
        },
        now: () => Date.now() + 60_000,
      },
    });
  }

  /** A fresh relationship with the carer, whether or not an earlier test left one. */
  async function freshRelationship () {
    const list = await coreRequest.get(kid.delegationsPath + '/delegates').set('Authorization', kid.token);
    if ((list.body.delegates || []).some((d) => d.delegate?.username === carer.username)) await detach();
    rel = await attach();
  }

  it('[DCH20] a delegate accept whose delivery fails is retried with its lineage and completes with the marked grant', async function () {
    await freshRelationship();
    const inv = await invite('dch20-' + cuid().slice(-6));
    failNextWriteWith = decodeURIComponent(new URL(inv.capabilityUrl).username);
    const event = await accept(inv, rel.patToken);
    const failed = await settledTrigger(event.id);
    const unused503 = failNextWriteWith;
    failNextWriteWith = null;
    assert.strictEqual(unused503, null, 'the one-shot 503 was used by the accept delivery');
    assert.strictEqual(failed.status, 'failed', 'the first delivery is answered 503: ' + JSON.stringify(failed));
    // the grant minted before the failed delivery stays, marked, for the retry to reuse
    const pending = (await kidAccesses()).filter((a) => a.clientData?.cmc?.acceptEventId === event.id);
    assert.strictEqual(pending.length, 1, JSON.stringify(pending));
    assert.strictEqual(pending[0].clientData.delegation?.relId, rel.relId, JSON.stringify(pending[0].clientData));

    const pass = await runKidRetryPass();
    assert.strictEqual(pass.succeeded, 1, JSON.stringify(pass));

    const content = await kidEventContent(event.id);
    assert.strictEqual(content.status, 'completed', JSON.stringify(content));
    assert.deepStrictEqual(content.approvedBy, event.content.approvedBy, 'the approval record survives the retry');
    assert.strictEqual(event.content.approvedBy?.relId, rel.relId);
    const grant = await kidAccess(content.dataGrantAccessId);
    assert.ok(grant != null, 'the retry completed with a grant');
    assert.strictEqual(base(grant.id), base(pending[0].id), 'the retry reused the grant of the first attempt');
    assert.strictEqual(grant.clientData.delegation?.kind, 'delegated-child', JSON.stringify(grant.clientData));
    assert.strictEqual(grant.clientData.delegation.relId, rel.relId);
    assert.strictEqual(grant.clientData.delegation.viaAccessId, rel.patAccessId, 'the lineage names the approving delegate token');
    await acceptDeliveredFor(await grantTokenOf(grant.id));
  });

  it('[DCH21] a grant the owner keeps at detach still works, no longer reports the delegation, and the requester is told nothing', async function () {
    await freshRelationship();
    const { event, grantId, grantToken } = await consentGivenByDelegate('dch21');

    await detach(carer, [grantId]);

    const kept = await kidAccess(grantId);
    assert.ok(kept != null, 'the kept grant is still there');
    assert.strictEqual(kept.clientData.delegation, undefined, JSON.stringify(kept.clientData));
    assert.strictEqual(kept.clientData.cmc.role, 'counterparty');
    const info = await coreRequest.get(kid.accessInfoPath).set('Authorization', grantToken);
    assert.strictEqual(info.status, 200, 'the requester\'s token still works: ' + JSON.stringify(info.body));
    assert.strictEqual(info.body.delegation, undefined, JSON.stringify(info.body));
    const content = await kidEventContent(event.id);
    assert.strictEqual(typeof content.ownerConfirmedAt, 'number', JSON.stringify(content));
    assert.strictEqual('withdrawal' in content, false);
    assert.deepStrictEqual(content.approvedBy, event.content.approvedBy, 'who approved stays as history');
    assert.strictEqual(event.content.approvedBy?.delegate?.username, carer.username);
    const dead = await coreRequest.get(kid.accessInfoPath).set('Authorization', rel.patToken);
    assert.ok([401, 403].includes(dead.status), 'the delegation itself is gone: ' + dead.status);
    await sleep(1000);
    const res = await coreRequest.get(doctor.eventsPath).set('Authorization', doctor.token)
      .query({ streams: [':_cmc:inbox'], types: ['consent/revoke-cmc'], limit: 100 });
    assert.strictEqual((res.body.events || []).filter((e) => base(e.content?.accessId) === grantId).length, 0,
      'no revoke sent for the kept grant');
  });

  it('[CSERD1] the owner keeps an updated grant, named as accesses.get returns it or by its base id; an older serial is refused, nothing changes', async function () {
    for (const which of ['current', 'bare']) {
      await freshRelationship();
      const { grantId, grantToken } = await consentGivenByDelegate('cserd1-' + which);
      let listed = await kidAccess(grantId);
      const older = [];
      for (let i = 0; i < 2; i++) {
        older.push(listed.id);
        const upd = await coreRequest.put(kid.accessesPath + '/' + listed.id).set('Authorization', kid.token).send({ name: 'renamed ' + cuid() });
        assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
        listed = upd.body.access;
      }
      assert.strictEqual(listed.id, base(grantId) + ':2', 'premise: a versioned id');
      for (const stale of [older[1], base(grantId) + ':9']) {
        const res = await detachRequest(carer, [stale]);
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error?.id, 'delegation-invalid-keep-list', JSON.stringify(res.body));
        assert.deepStrictEqual(res.body.error.data, { accessId: stale, currentSerial: 2 });
      }
      assert.strictEqual((await kidAccess(grantId)).clientData.delegation?.relId, rel.relId, 'the grant keeps its lineage');
      assert.strictEqual((await coreRequest.get(kid.accessInfoPath).set('Authorization', rel.patToken)).status, 200, 'the delegation is untouched');
      await detach(carer, [which === 'current' ? listed.id : base(grantId)]);
      const kept = await kidAccess(grantId);
      assert.ok(kept != null, 'the kept grant is still there');
      assert.strictEqual(kept.clientData.delegation, undefined, JSON.stringify(kept.clientData));
      assert.strictEqual((await coreRequest.get(kid.accessInfoPath).set('Authorization', grantToken)).status, 200);
    }
  });

  it('[CSERD2] a grant the delegate widens after the owner read it is not kept by the id the owner read', async function () {
    await freshRelationship();
    const { grantId, grantToken } = await consentGivenByDelegate('cserd2');
    const first = await kidAccess(grantId);
    const renamed = await coreRequest.put(kid.accessesPath + '/' + first.id).set('Authorization', kid.token).send({ name: 'renamed ' + cuid() });
    assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.body));
    const reviewed = renamed.body.access;
    const widened = await coreRequest.put(kid.accessesPath + '/' + reviewed.id).set('Authorization', rel.patToken)
      .send({ permissions: reviewed.permissions.map((p) => p.level === 'read' ? { ...p, level: 'manage' } : p) });
    assert.strictEqual(widened.status, 200, 'premise: the delegate can change what it granted: ' + JSON.stringify(widened.body));
    assert.strictEqual(widened.body.access.id, base(grantId) + ':2');
    const res = await detachRequest(carer, [reviewed.id]);
    assert.strictEqual(res.status, 400, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'delegation-invalid-keep-list', JSON.stringify(res.body));
    // Removing the delegate never depends on the review.
    await detach();
    assert.strictEqual(await kidAccess(grantId), undefined);
    assert.notStrictEqual((await coreRequest.get(kid.accessInfoPath).set('Authorization', grantToken)).status, 200);
  });

  it('[DCH22] a grant the owner does not keep is deleted, the requester is told, and the accept event records the withdrawal', async function () {
    await freshRelationship();
    const { event, grantId } = await consentGivenByDelegate('dch22');

    await detach();

    assert.strictEqual(await kidAccess(grantId), undefined);
    await pollDoctorInbox('consent/revoke-cmc', (e) => base(e.content?.accessId) === grantId);
    const content = await kidEventContent(event.id);
    assert.deepStrictEqual(Object.keys(content.withdrawal || {}).sort(), ['at', 'by', 'relId'], JSON.stringify(content));
    assert.strictEqual(content.withdrawal.by, 'delegation-detach');
    assert.strictEqual(content.withdrawal.relId, rel.relId);
    assert.strictEqual(typeof content.withdrawal.at, 'number');
    assert.strictEqual('ownerConfirmedAt' in content, false);
  });

  it('[DCH23] keeping a grant of another relationship is refused, and nothing changes', async function () {
    const carer2 = await makeActor('carer2-' + cuid().slice(-8));
    rel = await attach(carer2);
    const { grantId: otherGrantId } = await consentGivenByDelegate('dch23b');
    await freshRelationship();
    const { grantId } = await consentGivenByDelegate('dch23a');
    const before = (await kidAccesses()).map((a) => a.id).sort();

    const res = await detachRequest(carer, [grantId, otherGrantId]);
    assert.strictEqual(res.status, 400, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'delegation-invalid-keep-list', JSON.stringify(res.body));

    assert.deepStrictEqual((await kidAccesses()).map((a) => a.id).sort(), before, 'no access changed');
    assert.strictEqual((await kidAccess(grantId)).clientData.delegation?.relId, rel.relId, 'the grant keeps its lineage');
    const live = await coreRequest.get(kid.accessInfoPath).set('Authorization', rel.patToken);
    assert.strictEqual(live.status, 200, 'the delegation is untouched');
    const list = await coreRequest.get(kid.delegationsPath + '/delegates').set('Authorization', kid.token);
    assert.ok((list.body.delegates || []).some((d) => d.relId === rel.relId), JSON.stringify(list.body));

    await detach(carer2);
    await detach();
  });

  it('[DCH24] the decision recorded on the accept event cannot be forged or erased through the API', async function () {
    await freshRelationship();
    // before detach: the delegate cannot write an owner confirmation
    const forged = await accept(await invite('dch24a-' + cuid().slice(-6)), rel.patToken, { ownerConfirmedAt: 1, withdrawal: { at: 1, by: 'x', relId: 'y' } });
    assert.strictEqual('ownerConfirmedAt' in forged.content, false, JSON.stringify(forged.content));
    assert.strictEqual('withdrawal' in forged.content, false, JSON.stringify(forged.content));
    await settledTrigger(forged.id);

    const { event } = await consentGivenByDelegate('dch24b');
    await detach();
    const recorded = await kidEventContent(event.id);
    assert.ok(recorded.withdrawal != null, JSON.stringify(recorded));

    // the owner rewrites the content without it: it stays as recorded
    const { withdrawal, ...rest } = recorded;
    const upd = await coreRequest.put(kid.eventsPath + '/' + event.id).set('Authorization', kid.token)
      .send({ content: { ...rest, note: 'edited by the owner' } });
    assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
    assert.deepStrictEqual(upd.body.event.content.withdrawal, withdrawal);
    assert.strictEqual(upd.body.event.content.note, 'edited by the owner');
  });

  it('[DCH25] the revocation notice that follows a detach does not overwrite the detach\'s withdrawal record', async function () {
    await freshRelationship();
    const { event, grantId } = await consentGivenByDelegate('dch25');

    await detach();

    // the notice runs the accesses.delete post-hook on the deleted grant; its
    // delivery to the requester is the last thing it does
    await pollDoctorInbox('consent/revoke-cmc', (e) => base(e.content?.accessId) === grantId);
    await sleep(300);
    const content = await kidEventContent(event.id);
    assert.deepStrictEqual(Object.keys(content.withdrawal || {}).sort(), ['at', 'by', 'relId'], JSON.stringify(content));
    assert.strictEqual(content.withdrawal.by, 'delegation-detach');
    assert.strictEqual(content.withdrawal.relId, rel.relId);
  });
});

/**
 * [DFRG] A client never writes `clientData.delegation`, whether delegation is
 * on or off: a marker written while it is off would be trusted once it is
 * turned on. The accesses methods read `delegation:active` when they are
 * registered, so each setting re-registers them on the running core.
 */
describe('[DFRG] a client never writes a delegation marker, delegation on or off', function () {
  this.timeout(60_000);

  let fixtures, owner;
  const forged = { kind: 'control', relId: 'dfrg', delegate: { username: 'someone', hostSlug: 'x' } };

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    fixtures = getNewFixture();
    owner = await makeActor('dfrgo-' + cuid().slice(-8));
  });

  after(async function () {
    // Back to the accesses methods of the base configuration.
    await registerAccesses();
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (username) {
    const token = cuid();
    const u = await fixtures.user(username);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username, token, accessesPath: '/' + username + '/accesses', delegationsPath: '/' + username + '/delegations' };
  }

  async function registerAccesses () {
    await require('api-server/src/methods/accesses.ts').default(global.app.api);
  }

  /** Run `fn` with the accesses methods registered under `delegation.active = active`. */
  async function withDelegation (active, fn) {
    await withInjectedConfig({ delegation: { active } }, async () => {
      await registerAccesses();
      const names = global.app.api.map.get('accesses.create').map((f) => f.name);
      assert.ok(names.includes('delegationAccessCreateForgePreventionHook'), 'the forge hook is registered');
      // The other delegation hooks follow the setting (a passthrough when off).
      assert.strictEqual(names.includes('delegationPassthrough'), !active, 'the chain reflects delegation.active = ' + active);
      await fn();
    });
    await registerAccesses();
  }

  /** A create and an update carrying a client marker: [status, error id, delegation error id] of each. */
  async function forgeAttempts () {
    const name = 'dfrg-' + cuid().slice(-8);
    const created = await coreRequest.post(owner.accessesPath).set('Authorization', owner.token)
      .send({ type: 'app', name, permissions: [{ streamId: '*', level: 'read' }], clientData: { app: name, delegation: forged } });
    const plain = await coreRequest.post(owner.accessesPath).set('Authorization', owner.token)
      .send({ type: 'app', name: name + '-p', permissions: [{ streamId: '*', level: 'read' }], clientData: { app: name } });
    assert.strictEqual(plain.status, 201, 'a plain clientData is written: ' + JSON.stringify(plain.body));
    const updated = await coreRequest.put(owner.accessesPath + '/' + plain.body.access.id).set('Authorization', owner.token)
      .send({ clientData: { app: name, delegation: forged } });
    const shape = (res) => [res.status, res.body.error?.id, res.body.error?.data?.id];
    return [shape(created), shape(updated)];
  }

  async function storedMarkers () {
    const res = await coreRequest.get(owner.accessesPath).set('Authorization', owner.token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return (res.body.accesses || []).filter((a) => a.clientData?.delegation != null);
  }

  const REFUSED = [400, 'invalid-operation', 'delegation-clientdata-forbidden'];

  it('[DFRG1] delegation on: a client marker is refused on create and update', async function () {
    await withDelegation(true, async () => {
      assert.deepStrictEqual(await forgeAttempts(), [REFUSED, REFUSED]);
    });
    assert.deepStrictEqual(await storedMarkers(), []);
  });

  it('[DFRG2] delegation off: the same refusal, nothing stored that delegation would trust once on', async function () {
    await withDelegation(false, async () => {
      assert.deepStrictEqual(await forgeAttempts(), [REFUSED, REFUSED]);
    });
    assert.deepStrictEqual(await storedMarkers(), []);
  });

  it('[DFRG3] delegation on: the plugin\'s own marker accesses are still written', async function () {
    await withDelegation(true, async () => {
      const delegate = await makeActor('dfrgd-' + cuid().slice(-8));
      const asked = await coreRequest.post(owner.delegationsPath + '/attach-request')
        .set('Authorization', owner.token).send({ delegateUsername: delegate.username });
      assert.strictEqual(asked.status, 201, JSON.stringify(asked.body));
      const accepted = await coreRequest.post(delegate.delegationsPath + '/controlled/' + owner.username + '/accept')
        .set('Authorization', delegate.token).send({});
      assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
      const tok = await coreRequest.post(delegate.delegationsPath + '/controlled/' + owner.username + '/token')
        .set('Authorization', delegate.token).send({});
      assert.strictEqual(tok.status, 200, JSON.stringify(tok.body));
      const kinds = (await storedMarkers()).map((a) => a.clientData.delegation.kind).sort();
      assert.deepStrictEqual(kinds, ['control', 'delegate-pat']);
    });
  });
});
