/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { ErrorIds } = require('errors');
const { getConfig } = require('@pryv/boiler');
const storage = require('storage');
const { pubsub } = require('messages');
const timestamp = require('unix-timestamp');
const cache = require('cache').default;

describe('[ACUP] accesses.update', function () {
  let username;
  let fixtureUser;
  let stream0, stream1, stream0Child;
  let personalToken;
  let appAccessId, appAccessToken;
  let sharedAccessId, sharedAccessToken;
  let basePath;
  let fixtures;
  let accessStorage;
  let user;

  function path (id) {
    return basePath + '/' + id;
  }

  before(async function () {
    await initTests();
    await initCore();
    await getConfig();

    fixtures = getNewFixture();
    username = cuid();
    basePath = '/' + username + '/accesses';

    const storageLayer = await storage.getStorageLayer();
    accessStorage = storageLayer.accesses;
    user = { id: username };

    fixtureUser = await fixtures.user(username);

    stream0 = await fixtureUser.stream({ id: `stream0_${username}`, name: 'Stream 0' });
    stream0Child = await stream0.stream({ id: `stream0child_${username}`, name: 'Stream 0 child' });
    stream1 = await fixtureUser.stream({ id: `stream1_${username}`, name: 'Stream 1' });

    personalToken = cuid();
    appAccessToken = cuid();
    sharedAccessToken = cuid();
    appAccessId = `app_${username}`;
    sharedAccessId = `shared_${username}`;
  });

  async function resetAccesses () {
    await new Promise((resolve) => { accessStorage.removeAll(user, () => resolve()); });
    // the rows are recreated with the same ids and tokens: drop cached ones
    cache.clear();
    await fixtureUser.access({
      type: 'personal',
      token: personalToken
    });
    await fixtureUser.session(personalToken);
    await fixtureUser.access({
      id: appAccessId,
      token: appAccessToken,
      name: 'App access',
      type: 'app',
      permissions: [
        { streamId: stream0.attrs.id, level: 'manage' },
        { streamId: stream1.attrs.id, level: 'contribute' }
      ]
    });
    await fixtureUser.access({
      id: sharedAccessId,
      token: sharedAccessToken,
      name: 'Shared access',
      type: 'shared',
      permissions: [{ streamId: stream0Child.attrs.id, level: 'read' }],
      createdBy: appAccessId,
      modifiedBy: appAccessId
    });
  }

  describe('[ACUP01] composite id basics', function () {
    beforeEach(resetAccesses);

    it('[CB01] bare id on a never-updated access updates and returns composite id', async function () {
      const res = await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'Renamed shared' });
      assert.strictEqual(res.status, 200);
      assert.ok(res.body.access);
      assert.strictEqual(res.body.access.id, sharedAccessId + ':1');
      assert.strictEqual(res.body.access.name, 'Renamed shared');
      // Internal serial fields stay off the wire.
      assert.strictEqual(res.body.access.serial, undefined);
      assert.strictEqual(res.body.access.createdBySerial, undefined);
      assert.strictEqual(res.body.access.modifiedBySerial, undefined);
    });

    it('[CB02] stale bare id on a versioned access returns 409 stale-resource', async function () {
      await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'first' });
      // Caller forgets to refetch — sends the bare id again.
      const res = await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'second' });
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.body.error.id, ErrorIds.StaleResource);
      assert.strictEqual(res.body.error.data.currentSerial, 1);
    });

    it('[CB03] matching composite id updates and bumps to next serial', async function () {
      await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'first' });
      const res = await coreRequest
        .put(path(sharedAccessId + ':1'))
        .set('Authorization', personalToken)
        .send({ name: 'second' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.access.id, sharedAccessId + ':2');
      assert.strictEqual(res.body.access.name, 'second');
    });
  });

  describe('[ACUP09] access-info and self-delete after an update in place', function () {
    beforeEach(resetAccesses);

    async function updateSharedOnce () {
      const res = await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'Renamed shared' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.access.id, sharedAccessId + ':1');
    }

    it('[AISD1] access-info returns the same wire id as accesses.get (composite once versioned)', async function () {
      await updateSharedOnce();
      const info = await coreRequest
        .get('/' + username + '/access-info')
        .set('Authorization', sharedAccessToken);
      assert.strictEqual(info.status, 200);
      assert.strictEqual(info.body.id, sharedAccessId + ':1');
      assert.strictEqual(info.body.serial, undefined);
      const list = await coreRequest.get(basePath).set('Authorization', personalToken);
      const listed = list.body.accesses.find((a) => a.id.startsWith(sharedAccessId));
      assert.strictEqual(info.body.id, listed.id);
      assert.strictEqual(info.body.createdBy, listed.createdBy);
      assert.strictEqual(info.body.modifiedBy, listed.modifiedBy);
    });

    it('[AISD2] access-info on a never-updated access keeps the bare id', async function () {
      const info = await coreRequest
        .get('/' + username + '/access-info')
        .set('Authorization', sharedAccessToken);
      assert.strictEqual(info.status, 200);
      assert.strictEqual(info.body.id, sharedAccessId);
    });

    it('[AISD3] an access deletes itself with the id access-info gave it', async function () {
      await updateSharedOnce();
      const info = await coreRequest
        .get('/' + username + '/access-info')
        .set('Authorization', sharedAccessToken);
      const res = await coreRequest
        .delete(path(info.body.id))
        .set('Authorization', sharedAccessToken);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    });

    it('[AISD4] an access deletes itself by its bare base id after an update in place', async function () {
      await updateSharedOnce();
      const res = await coreRequest
        .delete(path(sharedAccessId))
        .set('Authorization', sharedAccessToken);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    });

    it('[AISD5] (guard) deleting another versioned access by its stale bare id is still refused', async function () {
      await updateSharedOnce();
      const res = await coreRequest
        .delete(path(sharedAccessId))
        .set('Authorization', personalToken);
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.body.error.id, ErrorIds.StaleResource);
      assert.strictEqual(res.body.error.data.currentSerial, 1);
    });
  });

  describe('[ACUP02] caller-vs-target matrix', function () {
    beforeEach(resetAccesses);

    it('[CV01] personal accesses cannot be updated (any caller)', async function () {
      const accesses = (await coreRequest
        .get(basePath)
        .set('Authorization', personalToken)).body.accesses;
      const personalAccess = accesses.find((a) => a.type === 'personal');
      assert.ok(personalAccess, 'personal access should be listed');
      const res = await coreRequest
        .put(path(personalAccess.id))
        .set('Authorization', personalToken)
        .send({ name: 'attempt rename' });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.body.error.id, ErrorIds.Forbidden);
    });

    it('[CV02] app access cannot update itself (no self-update)', async function () {
      const res = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', appAccessToken)
        .send({ name: 'self-rename' });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.body.error.id, ErrorIds.Forbidden);
    });

    it('[CV03] app can update a shared access it manages', async function () {
      const res = await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', appAccessToken)
        .send({ name: 'app-renamed-shared' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.access.name, 'app-renamed-shared');
    });
  });

  describe('[ACUP03] chain rules A, B, D', function () {
    beforeEach(resetAccesses);

    it('[CR01] Rule A: shared cannot gain permissions outside managing app', async function () {
      const res = await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', appAccessToken)
        .send({
          permissions: [{ streamId: stream1.attrs.id, level: 'manage' }]
        });
      // stream1 isn't manage'd by the app — app's perm is contribute. Reject.
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, ErrorIds.InvalidOperation);
    });

    it('[CR02] Rule B: narrowing an app takes the shared accesses it manages with it: one left with no reach is deleted', async function () {
      // Shared depends on stream0Child (which inherits from stream0:manage).
      // Narrow the app to NOT include stream0: the shared reaches nothing.
      const res = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({
          permissions: [{ streamId: stream1.attrs.id, level: 'contribute' }]
        });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const gone = await coreRequest.get(path(sharedAccessId)).set('Authorization', personalToken);
      assert.strictEqual(gone.status, 404, JSON.stringify(gone.body));
    });

    it('[CR12] narrowing an app narrows the shared accesses it manages to what it still reaches, as a new version, recorded', async function () {
      // The shared first takes contribute on stream0Child (the app manages stream0); the app then keeps stream0 at read.
      const widened = await coreRequest.put(path(sharedAccessId)).set('Authorization', personalToken)
        .send({ permissions: [{ streamId: stream0Child.attrs.id, level: 'contribute' }] });
      assert.strictEqual(widened.status, 200, JSON.stringify(widened.body));
      const res = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ permissions: [{ streamId: stream0.attrs.id, level: 'read' }] });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const shared = (await coreRequest.get(path(sharedAccessId + ':2')).set('Authorization', personalToken)).body.access;
      assert.ok(shared != null, 'a new version of the shared access');
      assert.deepStrictEqual(shared.permissions, [{ streamId: stream0Child.attrs.id, level: 'read' }]);
      assert.strictEqual(shared.modifiedBy, 'system');
    });

    it('[CR03] Rule D: shared expires cannot exceed managing app expires', async function () {
      // The shared gets an expiry first: an app cannot take an expiry while
      // a shared it manages has none. The schema only accepts
      // `expires: null` (clear) or `expireAfter: <seconds>` (set) on
      // update — there's no absolute-`expires` setter.
      await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ expireAfter: 1800 });
      await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ expireAfter: 3600 });
      // The shared was updated once, so its current id is `<id>:1`. Now
      // extend it to 2h via expireAfter.
      const res = await coreRequest
        .put(path(sharedAccessId + ':1'))
        .set('Authorization', personalToken)
        .send({ expireAfter: 7200 });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, ErrorIds.InvalidOperation);
    });

    it('[CR04] Rule D retrofitted on create: cannot create shared with longer expiry than parent', async function () {
      // First narrow the app's expiry via expireAfter (its shared first
      // gets one: see [CR07]).
      await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ expireAfter: 1800 });
      await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ expireAfter: 3600 });
      // App tries to create a shared with longer expiry. The token
      // is unaffected by versioning — only the id carries the serial.
      const res = await coreRequest
        .post(basePath)
        .set('Authorization', appAccessToken)
        .send({
          name: 'too-long-shared',
          type: 'shared',
          permissions: [{ streamId: stream0Child.attrs.id, level: 'read' }],
          expireAfter: 7200 // 2h > app's 1h
        });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, ErrorIds.InvalidOperation);
    });
  });

  describe('[ACUP08] a shared access never outlives its managing app', function () {
    beforeEach(resetAccesses);

    async function appExpiresInAnHour () {
      await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ expireAfter: 1800 });
      const res = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ expireAfter: 3600 });
      assert.strictEqual(res.status, 200);
      return res.body.access.expires;
    }

    it('[CR05] a shared created by an expiring app without expireAfter takes the app\'s expiry', async function () {
      const appExpires = await appExpiresInAnHour();
      const res = await coreRequest
        .post(basePath)
        .set('Authorization', appAccessToken)
        .send({
          name: 'no-expiry-shared',
          type: 'shared',
          permissions: [{ streamId: stream0Child.attrs.id, level: 'read' }]
        });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.access.expires, appExpires);
    });

    it('[CR06] clearing the expiry of a shared under an expiring app is refused', async function () {
      const appExpires = await appExpiresInAnHour();
      const res = await coreRequest
        .put(path(sharedAccessId + ':1'))
        .set('Authorization', personalToken)
        .send({ expires: null });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, ErrorIds.InvalidOperation);
      assert.strictEqual(res.body.error.data.requestedExpires, null);
      assert.strictEqual(res.body.error.data.parentExpires, appExpires);
    });

    it('[CR07] an app cannot take an expiry while a shared it manages has none; the shared first', async function () {
      const refused = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ expireAfter: 3600 });
      assert.strictEqual(refused.status, 400);
      assert.strictEqual(refused.body.error.id, ErrorIds.InvalidOperation);
      assert.ok(refused.body.error.data.offendingChildren.includes(sharedAccessId));
      await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ expireAfter: 1800 });
      const res = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ expireAfter: 3600 });
      assert.strictEqual(res.status, 200);
    });

    it('[CR08] a shared without expiry stops working when its managing app has expired', async function () {
      for (const [appExpires, expected] of [[timestamp.now() - 60, 403], [timestamp.now() + 3600, 200]]) {
        const appId = cuid();
        const sharedToken = cuid();
        await fixtureUser.access({ id: appId, token: cuid(), name: 'app ' + appId, type: 'app', expires: appExpires, permissions: [{ streamId: stream0.attrs.id, level: 'manage' }] });
        await fixtureUser.access({ id: cuid(), token: sharedToken, name: 'shared ' + appId, type: 'shared', permissions: [{ streamId: stream0Child.attrs.id, level: 'read' }], createdBy: appId, modifiedBy: appId });
        const res = await coreRequest
          .get('/' + username + '/access-info')
          .set('Authorization', sharedToken);
        assert.strictEqual(res.status, expected, 'app expires ' + (appExpires < timestamp.now() ? 'in the past' : 'in the future'));
        if (expected === 403) assert.strictEqual(res.body.error.message, 'Access has expired.');
      }
    });

    it('[CR10] a shared created by an app that authenticated with a caller id stops with that app', async function () {
      const appId = cuid();
      const sharedToken = cuid();
      await fixtureUser.access({ id: appId, token: cuid(), name: 'app ' + appId, type: 'app', expires: timestamp.now() - 60, permissions: [{ streamId: stream0.attrs.id, level: 'manage' }] });
      await fixtureUser.access({ id: cuid(), token: sharedToken, name: 'shared ' + appId, type: 'shared', permissions: [{ streamId: stream0Child.attrs.id, level: 'read' }], createdBy: appId + ' some-caller', modifiedBy: appId + ' some-caller' });
      const res = await coreRequest
        .get('/' + username + '/access-info')
        .set('Authorization', sharedToken);
      assert.strictEqual(res.status, 403);
    });

    it('[CR11] an app that authenticated with a caller id manages the shared it created, within its expiry', async function () {
      await appExpiresInAnHour();
      const created = await coreRequest
        .post(basePath)
        .set('Authorization', appAccessToken + ' some-caller')
        .send({ name: 'caller-shared', type: 'shared', permissions: [{ streamId: stream0Child.attrs.id, level: 'read' }], expireAfter: 600 });
      assert.strictEqual(created.status, 201);
      const refused = await coreRequest
        .put(path(created.body.access.id))
        .set('Authorization', appAccessToken)
        .send({ expires: null });
      assert.strictEqual(refused.status, 400);
      assert.strictEqual(refused.body.error.id, ErrorIds.InvalidOperation);
      const allowed = await coreRequest
        .put(path(created.body.access.id))
        .set('Authorization', appAccessToken)
        .send({ expireAfter: 900 });
      assert.strictEqual(allowed.status, 200);
    });

    it('[CR09] (guard) a shared without expiry under a managing access without expiry keeps working', async function () {
      const res = await coreRequest
        .get('/' + username + '/access-info')
        .set('Authorization', sharedAccessToken);
      assert.strictEqual(res.status, 200);
      const created = await coreRequest
        .post(basePath)
        .set('Authorization', appAccessToken)
        .send({ name: 'shared-no-expiry', type: 'shared', permissions: [{ streamId: stream0Child.attrs.id, level: 'read' }] });
      assert.strictEqual(created.status, 201);
      assert.strictEqual(created.body.access.expires, undefined);
    });
  });

  describe('[ACUP04] soft-deleted handling', function () {
    beforeEach(resetAccesses);

    it('[SD43] update on a soft-deleted access returns unknown-resource', async function () {
      await coreRequest
        .delete(path(sharedAccessId))
        .set('Authorization', personalToken);
      const res = await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'updated after delete' });
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.body.error.id, ErrorIds.UnknownResource);
    });
  });

  describe('[ACUP05] accesses.getOne + history', function () {
    beforeEach(resetAccesses);

    it('[GO01] getOne bare returns current head with composite id when versioned', async function () {
      await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'rev-1' });
      const res = await coreRequest
        .get(path(sharedAccessId))
        .set('Authorization', personalToken);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.access.id, sharedAccessId + ':1');
      assert.strictEqual(res.body.access.name, 'rev-1');
      assert.strictEqual(res.body.current, undefined,
        'no `current` hint when caller asks for the head');
    });

    it('[GO02] getOne with obsolete composite returns history snapshot + current hint', async function () {
      await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'rev-1' });
      await coreRequest
        .put(path(sharedAccessId + ':1'))
        .set('Authorization', personalToken)
        .send({ name: 'rev-2' });
      // Fetch the original (pre-any-update) snapshot via bare composite
      // — serial is null on the original snapshot. The bare id targets
      // the current head, so use the composite-with-serial-1 to ask for
      // the version after the first update.
      const res = await coreRequest
        .get(path(sharedAccessId + ':1'))
        .set('Authorization', personalToken);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.access.name, 'rev-1');
      assert.strictEqual(res.body.current, sharedAccessId + ':2');
    });

    it('[GO03] getOne ?includeHistory=true returns chronological history', async function () {
      await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'rev-1' });
      await coreRequest
        .put(path(sharedAccessId + ':1'))
        .set('Authorization', personalToken)
        .send({ name: 'rev-2' });
      const res = await coreRequest
        .get(path(sharedAccessId) + '?includeHistory=true')
        .set('Authorization', personalToken);
      assert.strictEqual(res.status, 200);
      assert.ok(Array.isArray(res.body.history));
      assert.strictEqual(res.body.history.length, 2);
      // Oldest first — first history row was the pre-update original
      // (serial: null on the snapshot, wire-id = bare base).
      assert.strictEqual(res.body.history[0].id, sharedAccessId);
      // Second history row is the snapshot of the version-1 head taken
      // before the second update — wire-id is the composite with the
      // FROZEN serial 1.
      assert.strictEqual(res.body.history[1].id, sharedAccessId + ':1');
    });

    it('[GO04] getOne on unknown id returns 404', async function () {
      const res = await coreRequest
        .get(path('nonexistent'))
        .set('Authorization', personalToken);
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.body.error.id, ErrorIds.UnknownResource);
    });
  });

  describe('[ACUP06] notifications', function () {
    beforeEach(resetAccesses);

    it('[NT01] update fires both accesses-changed AND access-updated on pubsub', async function () {
      const received = [];
      const remove = pubsub.notifications.onAndGetRemovable(username, (payload) => {
        received.push(payload);
      });
      try {
        const res = await coreRequest
          .put(path(sharedAccessId))
          .set('Authorization', personalToken)
          .send({ name: 'notified' });
        assert.strictEqual(res.status, 200);
      } finally {
        remove();
      }
      assert.ok(received.includes(pubsub.USERNAME_BASED_ACCESSES_CHANGED),
        'should emit USERNAME_BASED_ACCESSES_CHANGED');
      const fine = received.find((p) => p && typeof p === 'object' && p.type === pubsub.ACCESS_UPDATED);
      assert.ok(fine, 'should emit ACCESS_UPDATED structured payload');
      assert.strictEqual(fine.accessId, sharedAccessId + ':1');
      assert.strictEqual(fine.serial, 1);
    });
  });

  describe('[ACUP-SYM] accesses.update accepts the same permission shape as accesses.create', function () {
    beforeEach(resetAccesses);

    it('[SYM01] accesses.update accepts a permission carrying defaultName + name (does not 400 OBJECT_ADDITIONAL_PROPERTIES)', async function () {
      // Pre-fix: this PUT body was rejected because UPDATE's permissions
      // schema was strict on additionalProperties. Now matches CREATE.
      // `appAccessId` is provisioned by resetAccesses().
      const res = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({
          permissions: [{
            streamId: stream0.attrs.id,
            level: 'manage',
            defaultName: 'Stream 0',
            name: 'Stream 0'
          }]
        });
      assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
      // The extras must be stripped before persistence (mirror of the
      // existing CREATE-side cleanupPermissions behaviour). Locate by
      // streamId since the stored permissions array may include
      // system-stream entries auto-injected by the server.
      const stored = res.body.access.permissions.find((p) => p.streamId === stream0.attrs.id);
      assert.ok(stored, `expected to find permission for ${stream0.attrs.id} in ${JSON.stringify(res.body.access.permissions)}`);
      assert.strictEqual(stored.defaultName, undefined,
        'defaultName must not be persisted on update (cleanupUpdatePermissions)');
      assert.strictEqual(stored.name, undefined,
        'name must not be persisted on update (cleanupUpdatePermissions)');
      assert.strictEqual(stored.level, 'manage');
    });

    it('[SYM02] checkApp → update round-trip: result.checkedPermissions can be sent straight back to accesses.update', async function () {
      // Reproduces the scenario from the bug entry: a caller pipes
      // checkApp.checkedPermissions into accesses.update without manually
      // stripping {defaultName, name}. Uses the resetAccesses-provisioned
      // `appAccessId` as the update target.
      // checkApp returns checkedPermissions including the extras.
      const checkRes = await coreRequest
        .post(basePath + '/check-app')
        .set('Authorization', personalToken)
        .send({
          requestingAppId: 'App access',
          requestedPermissions: [{
            streamId: stream0.attrs.id,
            level: 'manage',
            defaultName: 'Stream 0'
          }]
        });
      assert.strictEqual(checkRes.status, 200);
      assert.ok(Array.isArray(checkRes.body.checkedPermissions),
        'expected checkedPermissions array');
      // Pipe straight into update — pre-fix this would 400 with
      // invalid-parameters-format (OBJECT_ADDITIONAL_PROPERTIES).
      const updateRes = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ permissions: checkRes.body.checkedPermissions });
      assert.strictEqual(updateRes.status, 200,
        `update should accept checkApp output verbatim, got ${updateRes.status}: ${JSON.stringify(updateRes.body)}`);
    });

    // keeps the managed shared access (on stream0's child) inside the app's scope
    const kept = () => [
      { streamId: stream0.attrs.id, level: 'manage' },
      { streamId: stream1.attrs.id, level: 'contribute' }
    ];

    async function streamExists (streamId) {
      const res = await coreRequest
        .get('/' + username + '/streams')
        .set('Authorization', personalToken)
        .query({ parentId: streamId });
      return res.status === 200;
    }

    it('[SYM03] a permission with defaultName on a missing stream creates the stream, as on create', async function () {
      const streamId = 'upd-new-' + cuid();
      const res = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ permissions: kept().concat({ streamId, level: 'read', defaultName: 'Created by update' }) });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.access.permissions.find((p) => p.streamId === streamId && p.level === 'read'));
      const got = await coreRequest
        .get('/' + username + '/streams')
        .set('Authorization', personalToken);
      const created = got.body.streams.find((s) => s.id === streamId);
      assert.ok(created, 'the missing stream must be created');
      assert.strictEqual(created.name, 'Created by update');
    });

    it('[SYM04] a permission without defaultName may name a stream that does not exist yet', async function () {
      const streamId = 'upd-later-' + cuid();
      const res = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ permissions: kept().concat({ streamId, level: 'read' }) });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.access.permissions.find((p) => p.streamId === streamId && p.level === 'read'));
      assert.strictEqual(await streamExists(streamId), false, 'no stream is created without defaultName');
    });

    it('[SYM05] a permission with defaultName on an invalid stream id is refused', async function () {
      const res = await coreRequest
        .put(path(appAccessId))
        .set('Authorization', personalToken)
        .send({ permissions: kept().concat({ streamId: 'Not Valid', level: 'read', defaultName: 'Bad' }) });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.id, ErrorIds.InvalidRequestStructure);
    });

    it('[SYM06] an app caller cannot create a stream through defaultName on its managed shared access', async function () {
      const streamId = 'upd-app-' + cuid();
      const res = await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', appAccessToken)
        .send({ permissions: [{ streamId: stream0Child.attrs.id, level: 'read' }, { streamId, level: 'read', defaultName: 'Nope' }] });
      // outside the app's scope: refused by the chain rules either way
      assert.strictEqual(res.status, 400);
      assert.strictEqual(await streamExists(streamId), false);
    });

    it('[SYM07] an app caller allowed by the chain rules still creates no stream through defaultName', async function () {
      const starAppToken = cuid();
      const starAppId = 'starapp_' + username;
      const starSharedId = 'starshared_' + username;
      await fixtureUser.access({
        id: starAppId,
        token: starAppToken,
        name: 'Star app access',
        type: 'app',
        permissions: [{ streamId: '*', level: 'manage' }]
      });
      await fixtureUser.access({
        id: starSharedId,
        token: cuid(),
        name: 'Star shared access',
        type: 'shared',
        permissions: [{ streamId: stream1.attrs.id, level: 'read' }],
        createdBy: starAppId,
        modifiedBy: starAppId
      });
      const streamId = 'upd-star-' + cuid();
      const res = await coreRequest
        .put(path(starSharedId))
        .set('Authorization', starAppToken)
        .send({ permissions: [{ streamId, level: 'read', defaultName: 'Not created' }] });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.access.permissions.find((p) => p.streamId === streamId && p.level === 'read'));
      assert.strictEqual(await streamExists(streamId), false, 'only a personal caller creates streams');
    });

    it('[SYM08] a permission with defaultName on a reserved stream id is refused', async function () {
      for (const streamId of ['null', 'constructor']) {
        const res = await coreRequest
          .put(path(appAccessId))
          .set('Authorization', personalToken)
          .send({ permissions: kept().concat({ streamId, level: 'read', defaultName: 'Reserved' }) });
        assert.strictEqual(res.status, 400, streamId + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, ErrorIds.InvalidItemId);
      }
    });
  });

  describe('[ACUP07] checkApp head-only', function () {
    beforeEach(resetAccesses);

    it('[CA01] checkApp matches the current head; narrowed perms do not silently re-grant from history', async function () {
      // Create an app with stream0 manage perms; narrow it; then call
      // checkApp asking for the original wider perms — should NOT
      // resolve to a matching access (history is invisible to checkApp).
      const appWideToken = cuid();
      await fixtureUser.access({
        id: `appwide_${username}`,
        token: appWideToken,
        type: 'app',
        name: 'app-wide',
        permissions: [{ streamId: stream0.attrs.id, level: 'manage' }]
      });
      // Narrow the wide app.
      await coreRequest
        .put(path(`appwide_${username}`))
        .set('Authorization', personalToken)
        .send({ permissions: [{ streamId: stream0.attrs.id, level: 'read' }] });
      // Ask checkApp for the original wider perms by app name.
      const res = await coreRequest
        .post(basePath + '/check-app')
        .set('Authorization', personalToken)
        .send({
          requestingAppId: 'app-wide',
          requestedPermissions: [{
            streamId: stream0.attrs.id,
            level: 'manage',
            defaultName: 'Stream 0'
          }]
        });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.matchingAccess, undefined,
        'no match — narrowed head should not be silently re-granted to wider perms');
    });

    it('[CA02] a feature permission matches only the same feature with the same setting', async function () {
      const appName = 'app-feature-' + cuid().slice(-6);
      await fixtureUser.access({
        id: 'appfeat_' + cuid(),
        token: cuid(),
        type: 'app',
        name: appName,
        permissions: [
          { streamId: stream0.attrs.id, level: 'read' },
          { feature: 'selfRevoke', setting: 'forbidden' }
        ]
      });
      async function checkApp (featurePermission) {
        const res = await coreRequest
          .post(basePath + '/check-app')
          .set('Authorization', personalToken)
          .send({
            requestingAppId: appName,
            requestedPermissions: [
              { streamId: stream0.attrs.id, level: 'read', defaultName: 'Stream 0' },
              featurePermission
            ]
          });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        return res.body;
      }
      const otherSetting = await checkApp({ feature: 'selfRevoke', setting: 'allowed' });
      assert.strictEqual(otherSetting.matchingAccess, undefined, 'a different setting is a re-request');
      assert.ok(otherSetting.mismatchingAccess != null);
      const otherFeature = await checkApp({ feature: 'selfAudit', setting: 'forbidden' });
      assert.strictEqual(otherFeature.matchingAccess, undefined, 'a different feature is a re-request');
      const same = await checkApp({ feature: 'selfRevoke', setting: 'forbidden' });
      assert.ok(same.matchingAccess != null, 'the same feature and setting still match: ' + JSON.stringify(same));
    });

    it('[CA03] a first request carrying a feature permission is answered with the checked permissions', async function () {
      const res = await coreRequest
        .post(basePath + '/check-app')
        .set('Authorization', personalToken)
        .send({
          requestingAppId: 'app-first-' + cuid().slice(-6),
          requestedPermissions: [
            { streamId: stream0.attrs.id, level: 'read', defaultName: 'Stream 0' },
            { feature: 'selfRevoke', setting: 'forbidden' }
          ]
        });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.matchingAccess, undefined);
      assert.ok(res.body.checkedPermissions.some((p) => p.feature === 'selfRevoke' && p.setting === 'forbidden'),
        JSON.stringify(res.body.checkedPermissions));
    });
  });

  // One live access per (name, type, deviceName), as accesses.create
  // enforces: a rename onto another live access is refused the same way, on
  // both engines, and nothing is written.
  describe('[ACRN] rename onto another live access', function () {
    beforeEach(resetAccesses);

    it('[ACRN1] renaming a shared access to the name of another live shared access answers item-already-exists and writes nothing', async function () {
      await fixtureUser.access({
        id: 'other_' + username,
        token: cuid(),
        name: 'Other shared',
        type: 'shared',
        permissions: [{ streamId: stream0Child.attrs.id, level: 'read' }],
        createdBy: appAccessId,
        modifiedBy: appAccessId
      });
      const res = await coreRequest
        .put(path(sharedAccessId))
        .set('Authorization', personalToken)
        .send({ name: 'Other shared' });
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, ErrorIds.ItemAlreadyExists);
      const head = await new Promise((resolve, reject) => accessStorage.findOne(user, { id: sharedAccessId }, null, (err, r) => err ? reject(err) : resolve(r)));
      assert.strictEqual(head.name, 'Shared access');
      assert.strictEqual(head.serial ?? null, null);
      const history = await accessStorage.findHistory(user, sharedAccessId);
      assert.strictEqual(history.length, 0);
    });
  });
});
