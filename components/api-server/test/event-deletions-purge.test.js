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
    // the same ids in the other account: one live with an earlier version, one a recent record
    const sharedLive = cuid();
    const sharedRecent = cuid();
    const sharedOld = cuid();
    for (const x of [a, other]) {
      await createEvent(x, { id: sharedOld });
      await deleteEvent(x, sharedOld, 40);
    }
    await createEvent(a, { id: sharedLive });
    await deleteEvent(a, sharedLive, 40);
    await createEvent(a, { id: sharedRecent });
    await deleteEvent(a, sharedRecent, 40);
    await createEvent(other, { id: sharedLive });
    const otherUpd = await coreRequest.put(`/${other.username}/events/${sharedLive}`).set('Authorization', other.token).send({ content: 'edpg-other-2' });
    assert.strictEqual(otherUpd.status, 200, JSON.stringify(otherUpd.body));
    await createEvent(other, { id: sharedRecent });
    await deleteEvent(other, sharedRecent, 1);
    const otherHistory = (await localEvents().getHistory(other.id, sharedLive)).length;
    assert.ok(otherHistory >= 1, 'premise: the other account\'s live event has a version');
    // a live event of the account with an earlier version and an attached file
    const liveFile = await coreRequest.post(`/${a.username}/events`).set('Authorization', a.token)
      .field('event', JSON.stringify({ streamIds: ['edpg'], type: 'note/txt', content: 'edpg-live-file' }))
      .attach('file', Buffer.from('edpg-live-bytes'), 'edpg-live.txt');
    assert.strictEqual(liveFile.status, 201, JSON.stringify(liveFile.body));
    const liveUpd = await coreRequest.put(`/${a.username}/events/${liveFile.body.event.id}`).set('Authorization', a.token).send({ content: 'edpg-live-file-2' });
    assert.strictEqual(liveUpd.status, 200, JSON.stringify(liveUpd.body));
    const liveHistory = (await localEvents().getHistory(a.id, liveFile.body.event.id)).length;
    assert.ok(liveHistory >= 1, 'premise: the live event has a version');

    const versionsBefore = await localEvents().getHistory(a.id, withFile.id);
    assert.ok(versionsBefore.length >= 2, 'premise: the update and the deletion left versions: ' + versionsBefore.length);
    const filesBefore = (await mall.getUserStorageInfos(a.id)).local.files.sizeKb;
    assert.ok(filesBefore > 0, 'premise: the record keeps its file');

    const r = await pass(30, [a]);
    assert.strictEqual(r.records, 5, JSON.stringify(r));
    assert.ok(r.versions >= versionsBefore.length, JSON.stringify(r));
    assert.deepStrictEqual([r.users, r.accounts, r.failed, r.capped], [1, 1, 0, false], JSON.stringify(r));

    const deletions = await deletionIds(a);
    for (const id of [withFile.id, old.id, sharedLive, sharedRecent, sharedOld]) assert.ok(!deletions.includes(id), 'old record purged: ' + id);
    assert.ok(deletions.includes(recent.id) && deletions.includes(now.id), 'recent records kept: ' + JSON.stringify(deletions));
    assert.deepStrictEqual(await localEvents().getHistory(a.id, withFile.id), [], 'versions gone');
    const filesAfter = (await mall.getUserStorageInfos(a.id)).local.files.sizeKb;
    assert.ok(filesAfter > 0 && filesAfter < filesBefore, 'the record\'s file is gone, the live event\'s kept: ' + filesBefore + ' then ' + filesAfter);
    const events = await eventIds(a);
    assert.ok(events.includes(live.id) && events.includes(trashed.id), 'live and trashed events kept');
    assert.strictEqual(await localEvents().getOne(a.id, withFile.id), null);
    // a live event of the account keeps its versions and its file
    assert.strictEqual((await localEvents().getHistory(a.id, liveFile.body.event.id)).length, liveHistory, 'the versions of a live event are kept');
    const fileId = liveUpd.body.event.attachments[0].id;
    const read = await coreRequest.get(`/${a.username}/events/${liveFile.body.event.id}/${fileId}`).set('Authorization', a.token).buffer(true)
      .parse((res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    assert.strictEqual(read.status, 200);
    assert.strictEqual(read.body.toString(), 'edpg-live-bytes', 'the live event\'s file reads back');
    // the other account, holding the same ids, is untouched
    assert.ok((await deletionIds(other)).includes(othersOld.id), 'an account not visited keeps its records');
    assert.ok((await deletionIds(other)).includes(sharedRecent), 'the other account\'s record at the same id is kept');
    assert.ok((await deletionIds(other)).includes(sharedOld), 'the other account\'s old record at the same id is kept (not visited)');
    assert.ok((await eventIds(other)).includes(sharedLive), 'the other account\'s live event at the same id is kept');
    assert.strictEqual((await localEvents().getHistory(other.id, sharedLive)).length, otherHistory, 'with its versions');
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
    assert.strictEqual((await pass(30, [a, other])).records, 2);
    assert.ok(!(await deletionIds(other)).includes(othersOld.id) && !(await deletionIds(other)).includes(sharedOld));
    assert.ok((await deletionIds(other)).includes(sharedRecent));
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
    // a pass that left an account, or that could not run, is followed by another
    ms += 24 * 3600 * 1000;
    const failingStore = {
      usersWithLocalDeletionsBefore: async (ids) => ids,
      removeLocalDeletionsBefore: async () => { throw new Error('edp5 removal'); }
    };
    const left = await purgeEventDeletionRecordsPass(withRetention(30), { ...daily, store: failingStore });
    assert.strictEqual(left.failed, 1, JSON.stringify(left));
    assert.ok(await purgeEventDeletionRecordsPass(withRetention(30), daily) != null, 'after a failed account');
    ms += 24 * 3600 * 1000;
    await assert.rejects(purgeEventDeletionRecordsPass(withRetention(30), { clock, listUserIds: async () => { throw new Error('edp5 listing'); } }), /edp5 listing/);
    assert.ok(await purgeEventDeletionRecordsPass(withRetention(30), daily) != null, 'after a pass that could not run');
  });

  it('[EDP8] the cutoff on the engine: a record deleted exactly at it stays, one an instant before goes', async function () {
    const a = await account();
    const e = await createEvent(a);
    const at = timestamp.now() - 40 * DAY;
    const trashed = await coreRequest.del(`/${a.username}/events/${e.id}`).set('Authorization', a.token);
    assert.strictEqual(trashed.status, 200);
    const clock = sinon.stub(timestamp, 'now').returns(at);
    try {
      assert.strictEqual((await coreRequest.del(`/${a.username}/events/${e.id}`).set('Authorization', a.token)).status, 200);
    } finally {
      clock.restore();
    }
    assert.deepStrictEqual(await mall.usersWithLocalDeletionsBefore([a.id], at), []);
    assert.deepStrictEqual(await mall.removeLocalDeletionsBefore(a.id, at, 10), { records: 0, versions: 0 }, 'deleted at the cutoff: kept');
    assert.strictEqual((await mall.removeLocalDeletionsBefore(a.id, at + 0.001, 10)).records, 1, 'deleted before it: removed');
  });

  it('[EDP9] SQLite: the removal re-checks each id in its transaction (a live, trashed or recent id is never removed)', async function () {
    const store = localEvents();
    if (store.storage?.forUser == null) return this.skip();
    const a = await account();
    const live = await createEvent(a);
    const trashed = await createEvent(a);
    assert.strictEqual((await coreRequest.del(`/${a.username}/events/${trashed.id}`).set('Authorization', a.token)).status, 200);
    const recent = await createEvent(a);
    await deleteEvent(a, recent.id, 1);
    const old = await createEvent(a);
    await deleteEvent(a, old.id, 40);
    const db = await store.storage.forUser(a.id);
    const r = await db.removeDeletions([live.id, trashed.id, recent.id, old.id], timestamp.now() - 30 * DAY);
    assert.strictEqual(r.records, 1, JSON.stringify(r));
    const events = await eventIds(a);
    assert.ok(events.includes(live.id) && events.includes(trashed.id));
    const deletions = await deletionIds(a);
    assert.ok(deletions.includes(recent.id) && !deletions.includes(old.id), JSON.stringify(deletions));
  });

  it('[EDP10] by default the accounts under erasure are left out', async function () {
    const { getErasuresLocal } = require('business/src/auth/erasures.ts');
    const { resetCmcLoopUserIds } = require('../src/methods/helpers/cmcMall.ts');
    const erasing = await account();
    const e = await createEvent(erasing);
    await deleteEvent(erasing, e.id, 40);
    const erasures = await getErasuresLocal();
    const now = Date.now();
    assert.ok(await erasures.insertIfAbsent({ userId: erasing.id, username: erasing.username, trigger: 'test', startedAt: now, updatedAt: now, doneSteps: [], seriesNamespaces: null, attempts: 1, lastError: null }));
    try {
      resetCmcLoopUserIds();
      const r = await purgeEventDeletionRecordsPass(withRetention(30), { daily: false });
      assert.ok(r != null);
      const kept = (await mall.events.getDeletions('local', erasing.id, { deletedSince: 0 })).map((d) => d.id);
      assert.ok(kept.includes(e.id), 'the account under erasure keeps its record: ' + JSON.stringify(r));
    } finally {
      await erasures.delete(erasing.id);
      resetCmcLoopUserIds();
    }
    const after = await purgeEventDeletionRecordsPass(withRetention(30), { daily: false });
    assert.ok(after.records >= 1, JSON.stringify(after));
    assert.ok(!(await deletionIds(erasing)).includes(e.id), 'removed once the erasure record is gone');
  });

  it('[EDP6] a malformed value: no pass (the boot refuses it)', async function () {
    const { checkEventDeletionRecordsRetention } = require('../../../config/plugins/config-validation.js');
    for (const bad of [-1, 36501, '30', true, Infinity, 0.5, 1e-9]) {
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

  it('[EDP7] a sweep pass runs the purge: the chain that follows it removes a due record, last after the shared-secrets scrub', async function () {
    const { runSweepPassChain } = require('../src/methods/helpers/autoDeletionSweep.ts');
    const { resetCmcLoopUserIds } = require('../src/methods/helpers/cmcMall.ts');
    const a = await account();
    const due = await createEvent(a);
    await deleteEvent(a, due.id, 40);
    const recent = await createEvent(a);
    await deleteEvent(a, recent.id, 1);
    resetEventDeletionsPurgeState();
    resetCmcLoopUserIds();
    let swept = 0;
    await runSweepPassChain(withRetention(30), { runPass: async () => { swept++; } });
    assert.strictEqual(swept, 1, 'the sweep pass ran');
    const deletions = await deletionIds(a);
    assert.ok(!deletions.includes(due.id), 'the record past the retention is removed by the chain');
    assert.ok(deletions.includes(recent.id), 'a recent record stays');
    // The order: last, after the shared-secrets scrub.
    const source = require('node:fs').readFileSync(require.resolve('../src/methods/helpers/autoDeletionSweep.ts'), 'utf8');
    assert.match(source, /scrubExpiredSharedSecrets\(\)\)\)[\s\S]{0,300}runMaintenance\(\(\) => purgeEventDeletionRecordsPass\(config\)\)/);
    resetEventDeletionsPurgeState();
  });

  it('[EDP11] SQLite: an account erased while the pass looks at it gets no events file again', async function () {
    const store = localEvents();
    if (store.storage?.forUserIfPresent == null) return this.skip();
    const fs = require('node:fs');
    const a = await account();
    const e = await createEvent(a);
    await deleteEvent(a, e.id, 40);
    const file = store.storage.existingPathForUser(a.id);
    assert.ok(fs.existsSync(file), 'premise: the account has an events file');
    // The erasure's removal of the account's events file.
    await store.storage.deleteUser(a.id);
    assert.ok(!fs.existsSync(file), 'premise: the erasure removed it');
    // The file is there when a check would look, gone when the store opens it.
    const existsSync = fs.existsSync;
    const race = sinon.stub(fs, 'existsSync').callsFake((p) => (p === file ? true : existsSync(p)));
    try {
      assert.deepStrictEqual(await mall.usersWithLocalDeletionsBefore([a.id], timestamp.now()), []);
      assert.deepStrictEqual(await mall.removeLocalDeletionsBefore(a.id, timestamp.now(), 10), { records: 0, versions: 0 });
      assert.deepStrictEqual(await mall.usersWithLapsedLocalEvents([a.id], 'note/txt', timestamp.now()), []);
    } finally {
      race.restore();
    }
    assert.ok(!fs.existsSync(file), 'no events file created for the erased account');
    assert.strictEqual(await store.storage.forUserIfPresent(a.id), null);
    // An account with its file is opened as before.
    const b = await account();
    await createEvent(b);
    assert.ok(await store.storage.forUserIfPresent(b.id) != null);
  });

  it('[EDP12] a pass that removed something is recorded in the platform trail, counts only; one that removed nothing is not', async function () {
    const { EVENT_DELETION_RECORDS_PRUNED_ACT } = require('../src/methods/helpers/eventDeletionsPurge.ts');
    const a = await account();
    const b = await account();
    for (const x of [a, a, b]) {
      const e = await createEvent(x);
      await deleteEvent(x, e.id, 40);
    }
    const recorded = [];
    const recordPass = async (r) => { recorded.push(r); return true; };
    const r = await pass(30, [a, b], { recordPass });
    assert.strictEqual(r.records, 3);
    assert.deepStrictEqual(recorded, [{ diff: { retentionDays: 30 }, result: { trigger: 'pass', records: 3, versions: r.versions, accounts: 2, failed: 0, capped: false } }]);
    assert.ok(!JSON.stringify(recorded).includes(a.id) && !JSON.stringify(recorded).includes(a.username), 'no account named');
    await pass(30, [a, b], { recordPass });
    assert.strictEqual(recorded.length, 1, 'nothing removed: no record');

    // Through the audit, in the platform trail.
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const c = await account();
    const e = await createEvent(c);
    await deleteEvent(c, e.id, 40);
    const since = timestamp.now();
    const written = await pass(30, [c]);
    assert.strictEqual(written.records, 1);
    const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    let records = [];
    for (let i = 0; i < 50 && records.length === 0; i++) {
      records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + EVENT_DELETION_RECORDS_PRUNED_ACT] }]] }] }))
        .filter((x) => x.time >= since);
      if (records.length === 0) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.strictEqual(records.length, 1, JSON.stringify(records));
    const text = JSON.stringify(records[0]);
    assert.ok(!text.includes(c.id) && !text.includes(c.username) && !text.includes(e.id), 'no account nor event named: ' + text);
    const record = records[0].content.record;
    assert.deepStrictEqual(record.diff, { retentionDays: 30 }, text);
    assert.deepStrictEqual([record.result.records, record.result.accounts, record.result.capped], [1, 1, false], text);
    assert.strictEqual(record.subject?.via, 'system', text);
  });

  it('[EDP13] exactly the pass limit removed and none left: not capped, no pass after it', async function () {
    const a = await account();
    for (let i = 0; i < 2; i++) {
      const e = await createEvent(a);
      await deleteEvent(a, e.id, 40);
    }
    const exact = await pass(30, [a], { maxRecords: 2 });
    assert.deepStrictEqual([exact.records, exact.capped], [2, false], JSON.stringify(exact));
    const e = await createEvent(a);
    await deleteEvent(a, e.id, 40);
    for (let i = 0; i < 2; i++) {
      const x = await createEvent(a);
      await deleteEvent(a, x.id, 40);
    }
    const more = await pass(30, [a], { maxRecords: 2 });
    assert.deepStrictEqual([more.records, more.capped], [2, true], JSON.stringify(more));
  });
});
