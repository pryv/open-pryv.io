/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

/**
 * [FSZS] Size limits of streams, accesses and profile sets:
 * limits.fields.maxClientDataBytes and limits.accesses.maxPermissions. New
 * writes only, as for events.
 */

const { withInjectedConfig } = require('test-helpers');
const { fromCallback } = require('utils');

/** A map `{ k: '...' }` whose JSON form is exactly `bytes` long. */
const map = (bytes, key = 'k') => ({ [key]: 'a'.repeat(bytes - Buffer.byteLength(JSON.stringify({ [key]: '' }))) });
const permissions = (count, prefix = 'p') => Array.from({ length: count }, (_, i) => ({ streamId: prefix + i, level: 'read' }));

function assertRefused (res, data) {
  assert.strictEqual(res.status, 400, JSON.stringify(res.body).slice(0, 300));
  assert.strictEqual(res.body.error.id, 'invalid-parameters-format');
  assert.deepStrictEqual(res.body.error.data, data);
}
const CLIENT_DATA = { field: 'clientData', maxBytes: 100 };

describe('[FSZS] size limits of streams, accesses and profile sets', function () {
  this.timeout(30000);
  let fixtures, username, userId, token, streamId, storageLayer;

  before(async function () {
    await initTests();
    await initCore();
    storageLayer = await require('storage').getStorageLayer();
    fixtures = getNewFixture();
  });

  beforeEach(async function () {
    username = cuid();
    token = cuid();
    streamId = 's-' + username;
    const user = await fixtures.user(username, {});
    userId = user.attrs.id;
    await user.access({ type: 'personal', token });
    await user.session(token);
    await user.stream({ id: streamId, name: streamId });
  });

  afterEach(async function () {
    await fixtures.clean();
  });

  const request = (method, path, body, auth = token) => coreRequest[method]('/' + username + path).set('Authorization', auth).send(body);
  const limited = (fn, limits = {}) => withInjectedConfig({ limits: { fields: { maxClientDataBytes: 100 }, ...limits } }, fn);

  it('[FSZS1] streams: clientData on creation and, as merged, on update', async function () {
    await limited(async () => {
      assertRefused(await request('post', '/streams', { name: 'over', clientData: map(101) }), CLIENT_DATA);
      const created = await request('post', '/streams', { name: 'fits', clientData: map(90) });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const path = '/streams/' + created.body.stream.id;
      assertRefused(await request('put', path, { clientData: { other: '123456789' } }), CLIENT_DATA);
      assert.strictEqual((await request('put', path, { name: 'renamed' })).status, 200);
      const replaced = await request('put', path, { clientData: { k: null, other: '123456789' } });
      assert.strictEqual(replaced.status, 200, JSON.stringify(replaced.body));
      assert.deepStrictEqual(replaced.body.stream.clientData, { other: '123456789' });
    });
  });

  it('[FSZS2] streams: one stored larger stays readable and updatable, its clientData never grows', async function () {
    const id = 'big-' + username;
    assert.strictEqual((await request('post', '/streams', { id, name: id, clientData: map(300) })).status, 201);
    await limited(async () => {
      const read = await request('get', '/streams');
      assert.ok(read.body.streams.find((s) => s.id === id).clientData.k.length > 200);
      assert.strictEqual((await request('put', '/streams/' + id, { name: 'renamed' })).status, 200);
      assert.strictEqual((await request('put', '/streams/' + id, { clientData: map(300) })).status, 200);
      assert.strictEqual((await request('put', '/streams/' + id, { clientData: map(200) })).status, 200);
      assertRefused(await request('put', '/streams/' + id, { clientData: map(201) }), CLIENT_DATA);
      assert.strictEqual((await request('put', '/streams/' + id, { clientData: null })).status, 200);
    });
    await limited(async () => {
      assert.strictEqual((await request('post', '/streams', { name: 'off', clientData: map(500) })).status, 201);
    }, { fields: { maxClientDataBytes: 0 } });
  });

  it('[FSZS3] accesses: clientData on creation and, as merged, on update; a grown one is refused', async function () {
    const create = (extra) => request('post', '/accesses', { type: 'shared', name: cuid(), permissions: [{ streamId, level: 'read' }], ...extra });
    let legacy;
    await limited(async () => {
      assertRefused(await create({ clientData: map(101) }), CLIENT_DATA);
      const created = await create({ clientData: map(90) });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      let id = created.body.access.id;
      assertRefused(await request('put', '/accesses/' + id, { clientData: { other: '123456789' } }), CLIENT_DATA);
      const renamed = await request('put', '/accesses/' + id, { name: cuid() });
      assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.body));
      id = renamed.body.access.id;
      const replaced = await request('put', '/accesses/' + id, { clientData: { k: null, other: '123456789' } });
      assert.strictEqual(replaced.status, 200, JSON.stringify(replaced.body));
      assert.deepStrictEqual(replaced.body.access.clientData, { other: '123456789' });
    });
    legacy = (await create({ clientData: map(300) })).body.access;
    await limited(async () => {
      const step = async (changes) => {
        const res = await request('put', '/accesses/' + legacy.id, changes);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        legacy = res.body.access;
      };
      await step({ clientData: map(300) });
      await step({ clientData: map(200) });
      assertRefused(await request('put', '/accesses/' + legacy.id, { clientData: map(201) }), CLIENT_DATA);
      assert.strictEqual((await request('get', '/accesses')).status, 200);
    });
  });

  it('[FSZS4] accesses: 1000 permissions accepted, 1001 refused, on creation and on checkApp; 0 turns the limit off', async function () {
    const create = (count) => request('post', '/accesses', { type: 'shared', name: cuid(), permissions: permissions(count) });
    const tooMany = { field: 'permissions', maxItems: 1000 };
    assert.strictEqual((await create(1000)).status, 201);
    assertRefused(await create(1001), tooMany);
    const check = (count) => request('post', '/accesses/check-app', { requestingAppId: 'fszs-app', requestedPermissions: permissions(count).map((p) => ({ ...p, defaultName: 'n ' + p.streamId })) });
    const accepted = await check(1000);
    assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body).slice(0, 300));
    assertRefused(await check(1001), tooMany);
    await limited(async () => {
      assert.strictEqual((await create(1001)).status, 201);
    }, { accesses: { maxPermissions: 0 } });
  });

  it('[FSZS5] accesses: the restriction entries the server appends do not count', async function () {
    const app = await request('post', '/accesses', {
      type: 'app',
      name: cuid(),
      permissions: [{ streamId, level: 'contribute' }, { feature: 'secretSharing', setting: 'forbidden' }]
    });
    const creatorToken = app.status === 201 ? app.body.access.token : null;
    assert.ok(creatorToken != null, JSON.stringify(app.body).slice(0, 400));
    await limited(async () => {
      const child = await request('post', '/accesses', { type: 'shared', name: cuid(), permissions: [{ streamId, level: 'read' }] }, creatorToken);
      assert.strictEqual(child.status, 201, JSON.stringify(child.body).slice(0, 400));
      assert.ok(child.body.access.permissions.length > 1, 'entries appended by the server: ' + JSON.stringify(child.body.access.permissions));
    }, { accesses: { maxPermissions: 1 } });
  });

  it('[FSZS6] accesses.update: permissions stored over the limit can be kept or reduced, not extended', async function () {
    const stored = permissions(15);
    const access = await fromCallback((cb) => storageLayer.accesses.insertOne({ id: userId, username }, {
      type: 'shared', name: cuid(), permissions: stored, created: 1, createdBy: 'test', modified: 1, modifiedBy: 'test'
    }, cb));
    let id = access.id;
    const update = async (list) => {
      const res = await request('put', '/accesses/' + id, { permissions: list });
      if (res.status === 200) id = res.body.access.id;
      return res;
    };
    await limited(async () => {
      assert.strictEqual((await update(stored)).status, 200);
      assert.strictEqual((await update(stored.slice(0, 12))).status, 200);
      assertRefused(await update(permissions(13)), { field: 'permissions', maxItems: 10 });
      assert.strictEqual((await update(permissions(10))).status, 200);
      assertRefused(await update(permissions(11)), { field: 'permissions', maxItems: 10 });
    }, { accesses: { maxPermissions: 10 } });
  });

  it('[FSZS7] profile sets: the merged set, with the same rule; the keys only the server writes do not count', async function () {
    const data = { field: 'update', maxBytes: 100 };
    await limited(async () => {
      assertRefused(await request('put', '/profile/public', map(101)), data);
      assert.strictEqual((await request('put', '/profile/public', map(90))).status, 200);
      assertRefused(await request('put', '/profile/public', { other: '123456789' }), data);
      assert.strictEqual((await request('put', '/profile/public', { k: null, other: '123456789' })).status, 200);
    });
    assert.strictEqual((await request('put', '/profile/private', map(300))).status, 200);
    await fromCallback((cb) => storageLayer.profile.updateOne({ id: userId, username }, { id: 'private' }, { data: { mfa: { method: 'sms', content: map(500) } } }, cb));
    await limited(async () => {
      assert.strictEqual((await request('put', '/profile/private', map(300))).status, 200);
      assert.strictEqual((await request('put', '/profile/private', map(200))).status, 200);
      assertRefused(await request('put', '/profile/private', map(201)), data);
      assert.strictEqual((await request('put', '/profile/private', map(100))).status, 200);
      const read = await request('get', '/profile/private');
      assert.strictEqual(read.body.profile.k.length, map(100).k.length);
      // growing the caller's own data within the limit, whatever the server keeps there
      assert.strictEqual((await request('put', '/profile/private', { k: null })).status, 200);
      assert.strictEqual((await request('put', '/profile/private', { k: 'small' })).status, 200);
    });
  });
});
