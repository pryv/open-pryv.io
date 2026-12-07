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
 * An access or an event updated while its integrity is off keeps no hash:
 * the one stored while integrity was on no longer matches it. Integrity
 * turned on again then reports it as "missing integrity property" (as an item
 * written while integrity was off), never as an "integrity mismatch".
 */

const storage = require('storage');
const { getMall } = require('mall');
const { integrity } = require('business');
const IntegrityCheck = require('business/src/integrity/IntegrityCheck.ts').default;
const timestamp = require('unix-timestamp');

describe('[IOFU] an update while integrity is off leaves no stale hash', function () {
  this.timeout(30000);

  let fixtures, accessStorage, mall, checker;

  before(async function () {
    await initTests();
    await initCore();
    if (!integrity.accesses.isActive || !integrity.events.isActive) return this.skip();
    fixtures = getNewFixture();
    accessStorage = (await storage.getStorageLayer()).accesses;
    mall = await getMall();
    checker = await new IntegrityCheck().init();
  });

  // The rows written while integrity was off hold no hash: removed before the
  // suite-wide check of every stored hash (an outer afterEach, run after this one).
  let current = null;
  afterEach(async function () {
    if (current == null) return;
    const s = current;
    current = null;
    await new Promise((resolve, reject) => accessStorage.removeAll(s.user, (err) => err ? reject(err) : resolve()));
    await mall.events.localRemoveAllNonAccountEventsForUser(s.user.id);
  });

  /** Runs `work` with the integrity of `kind` ('accesses' or 'events') off. */
  async function withIntegrityOff (kind, work) {
    integrity[kind].isActive = false;
    try {
      return await work();
    } finally {
      integrity[kind].isActive = true;
    }
  }

  async function newAccount () {
    const username = cuid();
    const user = await fixtures.user(username);
    const stream = await user.stream({ id: 's_' + username, name: 'Stream' });
    const s = { username, user: { id: username }, personalToken: cuid(), streamId: stream.attrs.id, sharedId: 'shared_' + username };
    current = s;
    await user.access({ type: 'personal', token: s.personalToken });
    await user.session(s.personalToken);
    await user.access({
      id: s.sharedId,
      token: cuid(),
      name: 'Shared',
      type: 'shared',
      permissions: [{ streamId: s.streamId, level: 'read' }]
    });
    return s;
  }

  async function storedAccess (s, id) {
    return await new Promise((resolve, reject) => {
      accessStorage.findOne(s.user, { id }, null, (err, row) => err ? reject(err) : resolve(row));
    });
  }

  /** The integrity check errors of the item `id`, of `kind` ('accesses' or 'events'). */
  async function checkErrorsOf (s, kind, id) {
    const report = await checker.checkUser(s.user.id);
    assert.equal(report[kind].status, 'checked');
    const key = kind === 'accesses' ? 'accessId' : 'eventId';
    return report[kind].errors.filter((e) => e[key] === id).map((e) => e.error);
  }

  it('[IOFA] accesses.update (versioned): the head keeps no hash, the check does not report a mismatch', async function () {
    const s = await newAccount();
    assert.ok((await storedAccess(s, s.sharedId)).integrity, 'hashed while integrity is on');
    await withIntegrityOff('accesses', async () => {
      const res = await coreRequest.put('/' + s.username + '/accesses/' + s.sharedId)
        .set('Authorization', s.personalToken).send({ name: 'Renamed while off' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });
    const head = await storedAccess(s, s.sharedId);
    assert.equal(head.name, 'Renamed while off');
    assert.equal(head.integrity, undefined, 'no stale hash on the updated access');
    assert.deepEqual(await checkErrorsOf(s, 'accesses', s.sharedId), ['missing integrity property']);
    const historyOff = await accessStorage.findHistory(s.user, s.sharedId);
    assert.equal(historyOff.length, 1);
    assert.equal(historyOff[0].integrity, undefined, 'the history row written while off holds no hash');

    // integrity on again: the next update hashes the access, which verifies;
    // the history row written while off stays without a hash, the one written
    // now is hashed
    const res = await coreRequest.put('/' + s.username + '/accesses/' + s.sharedId + ':1')
      .set('Authorization', s.personalToken).send({ name: 'Renamed while on' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok((await storedAccess(s, s.sharedId)).integrity);
    const history = await accessStorage.findHistory(s.user, s.sharedId);
    assert.equal(history.length, 2);
    assert.ok(history.find((h) => h.id !== historyOff[0].id).integrity, 'the history row written while on is hashed');
    const report = await checker.checkUser(s.user.id);
    assert.deepEqual(report.accesses.errors.map((e) => [e.accessId, e.error]),
      [[historyOff[0].id, 'missing integrity property']], 'every access error of the account');
  });

  it('[IOFB] accesses updateOne with tracking properties: no stale hash left', async function () {
    const s = await newAccount();
    await withIntegrityOff('accesses', async () => {
      await new Promise((resolve, reject) => {
        accessStorage.updateOne(s.user, { id: s.sharedId }, { name: 'Renamed while off', modified: timestamp.now() },
          (err, r) => err ? reject(err) : resolve(r));
      });
    });
    const row = await storedAccess(s, s.sharedId);
    assert.equal(row.name, 'Renamed while off');
    assert.equal(row.integrity, undefined, 'no stale hash on the updated access');
    assert.deepEqual(await checkErrorsOf(s, 'accesses', s.sharedId), ['missing integrity property']);
  });

  it('[IOFE] an access deleted while integrity is off: its history rows keep no stale hash', async function () {
    const s = await newAccount();
    const res = await coreRequest.put('/' + s.username + '/accesses/' + s.sharedId)
      .set('Authorization', s.personalToken).send({ name: 'rev-1' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const history = await accessStorage.findHistory(s.user, s.sharedId);
    assert.equal(history.length, 1);
    assert.ok(history[0].integrity, 'the history row is hashed while integrity is on');
    await withIntegrityOff('accesses', async () => {
      const del = await coreRequest.delete('/' + s.username + '/accesses/' + s.sharedId + ':1')
        .set('Authorization', s.personalToken);
      assert.equal(del.status, 200, JSON.stringify(del.body));
    });
    const after = await accessStorage.findHistory(s.user, s.sharedId);
    assert.equal(after.length, 1);
    assert.equal(after[0].token, undefined, 'the token of the history row is dropped');
    assert.equal(after[0].integrity, undefined, 'no stale hash on the history row');
    const report = await checker.checkUser(s.user.id);
    assert.deepEqual(report.accesses.errors.filter((e) => e.error === 'integrity mismatch'), []);
    assert.deepEqual(await checkErrorsOf(s, 'accesses', history[0].id), ['missing integrity property'],
      JSON.stringify(report.accesses.errors));
  });

  it('[IOFC] events.update: the event keeps no hash, its version row still verifies, the next update hashes it', async function () {
    // Versioning on for the local store, restored after.
    const localEvents = mall.storesById.get('local').events;
    const keepHistoryBefore = localEvents.keepHistory;
    localEvents.keepHistory = true;
    try {
      const s = await newAccount();
      const create = await coreRequest.post('/' + s.username + '/events').set('Authorization', s.personalToken)
        .send({ streamIds: [s.streamId], type: 'note/txt', content: 'before' });
      assert.equal(create.status, 201, JSON.stringify(create.body));
      const id = create.body.event.id;
      assert.ok((await mall.events.getOne(s.user.id, id)).integrity, 'hashed while integrity is on');
      await withIntegrityOff('events', async () => {
        const res = await coreRequest.put('/' + s.username + '/events/' + id).set('Authorization', s.personalToken)
          .send({ content: 'updated while off' });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.event.integrity, undefined);
      });
      const stored = await mall.events.getOne(s.user.id, id);
      assert.equal(stored.content, 'updated while off');
      assert.equal(stored.integrity, undefined, 'no stale hash on the updated event');
      // the version row is the event before the update, with the hash that matched it
      const history = await mall.events.getHistory(s.user.id, id);
      assert.equal(history.length, 1);
      assert.equal(history[0].content, 'before');
      assert.ok(history[0].integrity, 'the version row keeps its hash');
      let report = await checker.checkUser(s.user.id);
      assert.deepEqual(report.events.errors.map((e) => [e.eventId, e.error]),
        [[id, 'missing integrity property']], 'every event error of the account (the version row verifies)');

      // integrity on again: the next update hashes the event, which verifies
      const res = await coreRequest.put('/' + s.username + '/events/' + id).set('Authorization', s.personalToken)
        .send({ content: 'updated while on' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.event.integrity);
      assert.equal((await mall.events.getOne(s.user.id, id)).integrity, res.body.event.integrity);
      report = await checker.checkUser(s.user.id);
      assert.deepEqual(report.events.errors, []);
    } finally {
      localEvents.keepHistory = keepHistoryBefore;
    }
  });

  it('[IOFD] mall.events.update (whole event): no stale hash left', async function () {
    const s = await newAccount();
    const create = await coreRequest.post('/' + s.username + '/events').set('Authorization', s.personalToken)
      .send({ streamIds: [s.streamId], type: 'note/txt', content: 'before' });
    assert.equal(create.status, 201, JSON.stringify(create.body));
    const id = create.body.event.id;
    await withIntegrityOff('events', async () => {
      const event = await mall.events.getOne(s.user.id, id);
      assert.ok(event.integrity);
      await mall.events.update(s.user.id, Object.assign(event, { content: 'updated while off', modified: timestamp.now() }));
    });
    const stored = await mall.events.getOne(s.user.id, id);
    assert.equal(stored.content, 'updated while off');
    assert.equal(stored.integrity, undefined, 'no stale hash on the updated event');
    assert.deepEqual(await checkErrorsOf(s, 'events', id), ['missing integrity property']);
  });
});
