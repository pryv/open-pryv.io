/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, injectTestConfigSnapshot */

const sinon = require('sinon');
const timestamp = require('unix-timestamp');
const { getConfig } = require('@pryv/boiler');
const { getMall } = require('mall');
const { RETENTION_KEY } = require('business/src/events/deletionRecordsPurge.ts');
const { purgeEventDeletionRecordsPass, resetEventDeletionsPurgeState } = require('../src/methods/helpers/eventDeletionsPurge.ts');

/**
 * The opt-in purge of event deletion records
 * (`versioning.deletionRecords.retentionDays`), on the real storage engine:
 * a record deleted before the retention goes with its version rows and its
 * attached files; recent records, live and trashed events, and the records of
 * the accounts not visited stay.
 */
describe('[EDPG] event deletion records purge', function () {
  this.timeout(60000);
  const DAY = 24 * 3600;
  let fixtures, config, mall, restoreVersioning;

  const withRetention = (days) => ({ get: (key) => (key === RETENTION_KEY ? days : config.get(key)) });

  async function account () {
    const username = cuid();
    const token = cuid();
    const user = await fixtures.user(username);
    await user.stream({ id: 'edpg', name: 'Edpg' });
    await user.access({ type: 'personal', token });
    await user.session(token);
    return { username, token, id: user.attrs.id };
  }

  async function createEvent (a, extra = {}) {
    const res = await coreRequest.post(`/${a.username}/events`).set('Authorization', a.token)
      .send({ streamIds: ['edpg'], type: 'note/txt', content: 'edpg ' + cuid(), ...extra });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.event;
  }

  /** Trash then delete; `daysAgo` sets the deletion time the store records. */
  async function deleteEvent (a, id, daysAgo = 0) {
    const trashed = await coreRequest.del(`/${a.username}/events/${id}`).set('Authorization', a.token);
    assert.strictEqual(trashed.status, 200, JSON.stringify(trashed.body));
    const at = timestamp.now() - daysAgo * DAY;
    const clock = daysAgo > 0 ? sinon.stub(timestamp, 'now').returns(at) : null;
    try {
      const res = await coreRequest.del(`/${a.username}/events/${id}`).set('Authorization', a.token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    } finally {
      clock?.restore();
    }
  }

  async function deletionIds (a) {
    const res = await coreRequest.get(`/${a.username}/events`).set('Authorization', a.token)
      .query({ state: 'all', modifiedSince: timestamp.now() - 500 * DAY, includeDeletions: true });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return (res.body.eventDeletions || []).map((d) => d.id);
  }

  async function eventIds (a) {
    const res = await coreRequest.get(`/${a.username}/events`).set('Authorization', a.token).query({ state: 'all', limit: 1000 });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events.map((e) => e.id);
  }

  const localEvents = () => mall.events.eventsStores.get('local');

  function pass (days, a, extra = {}) {
    return purgeEventDeletionRecordsPass(withRetention(days), { listUserIds: async () => a.map((x) => x.id ?? x), daily: false, ...extra });
  }

  before(async function () {
    await initTests();
    await initCore();
    config = await getConfig();
    mall = await getMall();
    fixtures = getNewFixture();
    // Records keep their streams, attachments and history: the purge must remove them all.
    restoreVersioning = injectTestConfigSnapshot({ versioning: { deletionMode: 'keep-everything', forceKeepHistory: true } });
  });

  after(async function () {
    restoreVersioning?.();
    resetEventDeletionsPurgeState();
    await fixtures.clean();
  });

  it('[EDP1] retention 0 or absent: no pass, every record kept', async function () {
    const a = await account();
    const e = await createEvent(a);
    await deleteEvent(a, e.id, 400);
    for (const days of [0, null, undefined]) {
      assert.strictEqual(await pass(days, [a]), null, String(days));
    }
    assert.ok((await deletionIds(a)).includes(e.id), 'record kept');
  });

  it('[EDP2] N days: removes the records older than N days with their versions and files; keeps recent records, live and trashed events, other accounts', async function () {
    const a = await account();
    const other = await account();
    // an old record with an attachment and an earlier version
    const created = await coreRequest.post(`/${a.username}/events`).set('Authorization', a.token)
      .field('event', JSON.stringify({ streamIds: ['edpg'], type: 'note/txt', content: 'edpg-file' }))
      .attach('file', Buffer.from('edpg-attached-bytes'), 'edpg.txt');
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const withFile = created.body.event;
    const upd = await coreRequest.put(`/${a.username}/events/${withFile.id}`).set('Authorization', a.token).send({ content: 'edpg-file-2' });
    assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
    await deleteEvent(a, withFile.id, 40);
    const old = await createEvent(a);
    await deleteEvent(a, old.id, 31);
    const recent = await createEvent(a);
    await deleteEvent(a, recent.id, 29);
    const now = await createEvent(a);
    await deleteEvent(a, now.id);
    const live = await createEvent(a);
    const trashed = await createEvent(a);
    const t = await coreRequest.del(`/${a.username}/events/${trashed.id}`).set('Authorization', a.token);
    assert.strictEqual(t.status, 200, JSON.stringify(t.body));
    const othersOld = await createEvent(other);
    await deleteEvent(other, othersOld.id, 40);

    const versionsBefore = await localEvents().getHistory(a.id, withFile.id);
    assert.ok(versionsBefore.length >= 2, 'premise: the update and the deletion left versions: ' + versionsBefore.length);
    const filesBefore = (await mall.getUserStorageInfos(a.id)).local.files.sizeKb;
    assert.ok(filesBefore > 0, 'premise: the record keeps its file');

    const r = await pass(30, [a]);
    assert.strictEqual(r.records, 2, JSON.stringify(r));
    assert.ok(r.versions >= versionsBefore.length, JSON.stringify(r));
    assert.deepStrictEqual([r.users, r.accounts, r.failed, r.capped], [1, 1, 0, false], JSON.stringify(r));

    const deletions = await deletionIds(a);
    assert.ok(!deletions.includes(withFile.id) && !deletions.includes(old.id), 'old records purged: ' + JSON.stringify(deletions));
    assert.ok(deletions.includes(recent.id) && deletions.includes(now.id), 'recent records kept: ' + JSON.stringify(deletions));
    assert.deepStrictEqual(await localEvents().getHistory(a.id, withFile.id), [], 'versions gone');
    assert.strictEqual((await mall.getUserStorageInfos(a.id)).local.files.sizeKb, 0, 'the attached file is gone');
    const events = await eventIds(a);
    assert.ok(events.includes(live.id) && events.includes(trashed.id), 'live and trashed events kept');
    assert.strictEqual(await localEvents().getOne(a.id, withFile.id), null);
    assert.ok((await deletionIds(other)).includes(othersOld.id), 'an account not visited keeps its records');
    // the id of a removed record can be used again; a kept record still holds its id
    const reused = await coreRequest.post(`/${a.username}/events`).set('Authorization', a.token)
      .send({ id: old.id, streamIds: ['edpg'], type: 'note/txt', content: 'edpg-reused' });
    assert.strictEqual(reused.status, 201, JSON.stringify(reused.body));
    const taken = await coreRequest.post(`/${a.username}/events`).set('Authorization', a.token)
      .send({ id: recent.id, streamIds: ['edpg'], type: 'note/txt', content: 'edpg-taken' });
    assert.strictEqual(taken.status, 409, JSON.stringify(taken.body));

    // idempotent
    const again = await pass(30, [a]);
    assert.deepStrictEqual([again.records, again.versions, again.users], [0, 0, 0], JSON.stringify(again));
    assert.ok((await deletionIds(a)).includes(recent.id));

    // the other account at its own pass
    assert.strictEqual((await pass(30, [a, other])).records, 1);
    assert.ok(!(await deletionIds(other)).includes(othersOld.id));
  });

  it('[EDP3] the local store names the accounts holding a record deleted before the cutoff, and those only', async function () {
    const due = await account();
    const recentOnly = await account();
    const none = await account();
    const e1 = await createEvent(due);
    await deleteEvent(due, e1.id, 40);
    const e2 = await createEvent(recentOnly);
    await deleteEvent(recentOnly, e2.id, 10);
    await createEvent(none);
    const unknown = cuid();
    const before = timestamp.now() - 30 * DAY;
    const found = await mall.usersWithLocalDeletionsBefore([due.id, recentOnly.id, none.id, unknown], before);
    assert.ok(Array.isArray(found), 'the local store answers on this engine');
    assert.deepStrictEqual(found, [due.id]);
    assert.deepStrictEqual([...await mall.usersWithLocalDeletionsBefore([due.id, recentOnly.id], timestamp.now() - 5 * DAY)].sort(), [due.id, recentOnly.id].sort());
    assert.deepStrictEqual(await mall.usersWithLocalDeletionsBefore([], before), []);
  });

  it('[EDP4] an account erased since the listing, or never there, and one whose removal fails: the others are purged, the failing one at the next pass', async function () {
    const erased = await account();
    const failing = await account();
    const fine = await account();
    for (const a of [erased, failing, fine]) {
      const e = await createEvent(a);
      await deleteEvent(a, e.id, 40);
    }
    await mall.deleteUser(erased.id);
    const store = {
      usersWithLocalDeletionsBefore: (ids, before) => mall.usersWithLocalDeletionsBefore(ids, before),
      removeLocalDeletionsBefore: async (userId, before, limit) => {
        if (userId === failing.id) throw new Error('edp4 removal failure');
        return await mall.removeLocalDeletionsBefore(userId, before, limit);
      }
    };
    const r = await pass(30, [erased, cuid(), failing, fine], { store });
    assert.deepStrictEqual([r.records, r.failed, r.users, r.accounts], [1, 1, 1, 4], JSON.stringify(r));
    assert.strictEqual((await deletionIds(fine)).length, 0);
    assert.strictEqual((await deletionIds(failing)).length, 1, 'left for the next pass');
    // the store removes nothing of an erased account and creates nothing for it
    assert.deepStrictEqual(await mall.removeLocalDeletionsBefore(erased.id, timestamp.now(), 10), { records: 0, versions: 0 });
    assert.deepStrictEqual(await mall.usersWithLocalDeletionsBefore([erased.id], timestamp.now()), []);
    const next = await pass(30, [failing]);
    assert.deepStrictEqual([next.records, next.failed], [1, 0], JSON.stringify(next));
  });

  it('[EDP5] a pass stops at its limit, the next sweep pass goes on; otherwise once a day', async function () {
    const a = await account();
    for (let i = 0; i < 3; i++) {
      const e = await createEvent(a);
      await deleteEvent(a, e.id, 40);
    }
    resetEventDeletionsPurgeState();
    let ms = Date.now();
    const clock = () => ms;
    const daily = { listUserIds: async () => [a.id], clock };
    const capped = await purgeEventDeletionRecordsPass(withRetention(30), { ...daily, maxRecords: 2 });
    assert.deepStrictEqual([capped.records, capped.capped], [2, true], JSON.stringify(capped));
    const rest = await purgeEventDeletionRecordsPass(withRetention(30), { ...daily, maxRecords: 2 });
    assert.ok(rest != null, 'a capped pass is followed by another');
    assert.deepStrictEqual([rest.records, rest.capped], [1, false], JSON.stringify(rest));
    assert.strictEqual(await purgeEventDeletionRecordsPass(withRetention(30), daily), null, 'not again within a day');
    ms += 24 * 3600 * 1000;
    assert.ok(await purgeEventDeletionRecordsPass(withRetention(30), daily) != null, 'a day later');
  });

  it('[EDP6] a malformed value: no pass (the boot refuses it)', async function () {
    const { checkEventDeletionRecordsRetention } = require('../../../config/plugins/config-validation.js');
    for (const bad of [-1, 36501, '30', true, Infinity]) {
      assert.strictEqual(await pass(bad, [cuid()]), null, String(bad));
      const problems = [];
      checkEventDeletionRecordsRetention({ get: (key) => (key === RETENTION_KEY ? bad : undefined) }, problems);
      assert.strictEqual(problems.length, 1, String(bad));
      assert.deepStrictEqual(problems[0].path, ['versioning', 'deletionRecords', 'retentionDays']);
    }
    for (const good of [0, 1, 30, 36500, null, undefined]) {
      const problems = [];
      checkEventDeletionRecordsRetention({ get: (key) => (key === RETENTION_KEY ? good : undefined) }, problems);
      assert.deepStrictEqual(problems, [], String(good));
    }
    assert.strictEqual(config.get(RETENTION_KEY), 0, 'shipped default: kept');
  });

  it('[EDP7] the pass runs in the chain that follows each sweep pass', function () {
    const source = require('node:fs').readFileSync(require.resolve('../src/methods/helpers/autoDeletionSweep.ts'), 'utf8');
    assert.match(source, /scrubExpiredSharedSecrets\(\)\)\)[\s\S]{0,300}runMaintenance\(\(\) => purgeEventDeletionRecordsPass\(config\)\)/);
  });
});
