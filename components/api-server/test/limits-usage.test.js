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
 * [LUSG] What an account holds against its quotas, as the storage engine
 * counts it (the same figures on every engine): `mall.localUsage` (live
 * events, bytes of attached files) and the accesses storage's `countHeld`.
 */

const { withInjectedConfig } = require('test-helpers');
const { fromCallback } = require('utils');

describe('[LUSG] usage of one account, as the engine counts it', function () {
  this.timeout(30000);
  let fixtures, username, userId, token, streamId, mall, storageLayer;

  before(async function () {
    await initTests();
    await initCore();
    mall = await require('mall').getMall();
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

  const path = (p) => '/' + username + p;
  async function createEvent (files = []) {
    let req = coreRequest.post(path('/events')).set('Authorization', token);
    const event = { streamIds: [streamId], type: 'note/txt', content: 'x' };
    if (files.length === 0) {
      req = req.send(event);
    } else {
      req = req.field('event', JSON.stringify(event));
      files.forEach((size, i) => { req = req.attach('f' + i, Buffer.alloc(size, 0x61), 'f' + i + '.txt'); });
    }
    const res = await req;
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }
  const remove = (id) => coreRequest.delete(path('/events/' + id)).set('Authorization', token);

  it('[LUSG1] events and attachment bytes: trashed ones count, deletion records and history versions do not; only what is asked is counted', async function () {
    const before = await mall.localUsage(userId, { maxEvents: 100000, attachmentBytes: true });
    assert.strictEqual(before.attachmentBytes, 0);
    const base = before.events;
    assert.ok(base < 100000);
    await createEvent();
    const one = await createEvent([10]);
    const several = await createEvent([100, 2000]);
    assert.deepStrictEqual(await mall.localUsage(userId, { maxEvents: 100000, attachmentBytes: true }), { events: base + 3, attachmentBytes: 2110 });
    assert.deepStrictEqual(await mall.localUsage(userId, { maxEvents: 100000 }), { events: base + 3 });
    assert.deepStrictEqual(await mall.localUsage(userId, { attachmentBytes: true }), { attachmentBytes: 2110 });
    assert.deepStrictEqual(await mall.localUsage(userId, {}), {});
    // an emptied attachment list
    const oneFile = await coreRequest.delete(path('/events/' + one.id + '/' + one.attachments[0].id)).set('Authorization', token);
    assert.strictEqual(oneFile.status, 200, JSON.stringify(oneFile.body));
    assert.strictEqual((await mall.localUsage(userId, { attachmentBytes: true })).attachmentBytes, 2100);
    // trashed, then deleted for good
    await remove(several.id);
    assert.deepStrictEqual(await mall.localUsage(userId, { maxEvents: 100000, attachmentBytes: true }), { events: base + 3, attachmentBytes: 2100 });
    await remove(several.id);
    assert.deepStrictEqual(await mall.localUsage(userId, { maxEvents: 100000, attachmentBytes: true }), { events: base + 2, attachmentBytes: 0 });
  });

  it('[LUSG2] history versions do not count', async function () {
    const event = await createEvent([50]);
    const base = await mall.localUsage(userId, { maxEvents: 100000, attachmentBytes: true });
    // as the engine writes one: the files stay listed on the version
    await mall.events.eventsStores.get('local').create(userId, { ...event, id: cuid(), headId: event.id });
    assert.deepStrictEqual(await mall.localUsage(userId, { maxEvents: 100000, attachmentBytes: true }), base);
  });

  it('[LUSG3] the event count stops one above the bound', async function () {
    for (let i = 0; i < 5; i++) await createEvent();
    assert.strictEqual((await mall.localUsage(userId, { maxEvents: 2 })).events, 3);
    assert.strictEqual((await mall.localUsage(userId, { maxEvents: 1 })).events, 2);
  });

  it('[LUSG4] accesses: app and shared, expired ones included; personal, deleted, earlier versions and marked ones are not', async function () {
    const { NOT_HELD } = require('../src/methods/helpers/accountQuotas.ts');
    const count = (max = 1000) => storageLayer.accesses.countHeld(userId, max, NOT_HELD);
    const base = await count();
    const insert = (props) => fromCallback((cb) => storageLayer.accesses.insertOne({ id: userId, username }, {
      name: cuid(), permissions: [], created: 1, createdBy: 'test', modified: 1, modifiedBy: 'test', ...props
    }, cb));
    await insert({ type: 'shared' });
    await insert({ type: 'app' });
    await insert({ type: 'shared', expires: 1 });
    await insert({ type: 'app', clientData: { other: true, cmc: { role: 'counterparty' } } });
    assert.strictEqual(await count(), base + 4);
    await insert({ type: 'personal' });
    await insert({ type: 'shared', clientData: { managedStorage: { role: 'child', rootId: 'x' } } });
    assert.strictEqual(await count(), base + 4);
    // OAuth sessions do not count; a consent grant, and an access that only looks like a session, do
    const session = { type: 'app', name: 'oauth:client', createdBy: 'system' };
    await insert({ ...session, deviceName: 'a', clientData: { oauth: { dataGrantId: 'g', chain: [] } } });
    await insert({ ...session, deviceName: 'b', expires: 1, clientData: { oauth: { dataGrantId: 'g' } } });
    await insert({ ...session, deviceName: 'c' });
    assert.strictEqual(await count(), base + 4);
    await insert({ ...session, deviceName: 'd', name: 'oauth-grant:client', clientData: { oauth: { grantOf: 'client' } } });
    await insert({ ...session, deviceName: 'e', createdBy: 'owner' });
    await insert({ ...session, deviceName: 'f', clientData: { cmc: { role: 'counterparty' } } });
    await insert({ ...session, deviceName: null, type: 'shared' });
    assert.strictEqual(await count(), base + 8);
    for (const a of await fromCallback((cb) => storageLayer.accesses.find({ id: userId, username }, {}, null, cb))) {
      if (a.name.startsWith('oauth')) await fromCallback((cb) => storageLayer.accesses.removeOne({ id: userId, username }, { id: a.id }, cb));
    }
    assert.strictEqual(await count(), base + 4);
    // an earlier version, then a deletion record
    const created = await coreRequest.post(path('/accesses')).set('Authorization', token).send({ type: 'shared', name: cuid(), permissions: [{ streamId, level: 'read' }] });
    const updated = await coreRequest.put(path('/accesses/' + created.body.access.id)).set('Authorization', token).send({ name: cuid() });
    assert.strictEqual(updated.status, 200, JSON.stringify(updated.body));
    assert.strictEqual(await count(), base + 5);
    const deleted = await coreRequest.delete(path('/accesses/' + updated.body.access.id)).set('Authorization', token);
    assert.strictEqual(deleted.status, 200, JSON.stringify(deleted.body));
    assert.strictEqual(await count(), base + 4);
    assert.strictEqual(await count(1), 2, 'stops one above the bound');
  });

  it('[LUSG6] live events of one type: by writer (whatever its caller id), by a content value, by stream; up to the bound', async function () {
    const other = 'o-' + username;
    assert.strictEqual((await coreRequest.post(path('/streams')).set('Authorization', token).send({ id: other, name: other })).status, 201);
    const seed = (props) => mall.events.create(userId, { id: cuid(), streamIds: [streamId], type: 'test/count', time: 1, content: {}, created: 1, createdBy: 'acc1', modified: 1, modifiedBy: 'x', ...props });
    await seed({ content: { accessId: 't1' } });
    const gone = await seed({ createdBy: 'acc1 caller', content: { accessId: 't1', other: 'x' } });
    await seed({ createdBy: 'acc12', content: { accessId: 't2' } });
    await seed({ createdBy: 'acc12 acc1', content: 'acc1', streamIds: [other] });
    await seed({ type: 'test/other', content: { accessId: 't1' } });
    const count = (query, max = 100) => mall.countLocalEvents(userId, { type: 'test/count', ...query }, max);
    assert.strictEqual(await count({}), 4);
    assert.strictEqual(await count({ createdBy: 'acc1' }), 2);
    assert.strictEqual(await count({ createdBy: 'acc12' }), 2);
    assert.strictEqual(await count({ content: { key: 'accessId', value: 't1' } }), 2);
    assert.strictEqual(await count({ content: { key: 'accessId', value: 't3' } }), 0);
    assert.strictEqual(await count({ createdBy: 'acc1', content: { key: 'accessId', value: 't2' } }), 0);
    assert.strictEqual(await count({ streamPrefix: other.slice(0, 5) }), 1);
    assert.strictEqual(await count({ streamPrefix: 'zz' }), 0);
    assert.strictEqual(await count({}, 2), 3, 'stops one above the bound');
    await remove(gone.id);
    assert.strictEqual(await count({ createdBy: 'acc1' }), 2, 'trashed counts');
    await remove(gone.id);
    assert.strictEqual(await count({ createdBy: 'acc1' }), 1);
  });

  it('[LUSG5] other accounts do not count', async function () {
    const other = await fixtures.user(cuid(), {});
    const otherBase = await mall.localUsage(other.attrs.id, { maxEvents: 100000, attachmentBytes: true });
    await withInjectedConfig({}, async () => { await createEvent([10]); });
    assert.deepStrictEqual(await mall.localUsage(other.attrs.id, { maxEvents: 100000, attachmentBytes: true }), otherBase);
  });
});
