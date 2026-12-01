/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFilesystemBackupWriter } = require('storages/interfaces/backup/FilesystemBackupWriter.ts');
const { createFilesystemBackupReader } = require('storages/interfaces/backup/FilesystemBackupReader.ts');
const { readChain } = require('storages/interfaces/backup/chain.ts');
const { BackupOrchestrator } = require('business/src/backup/BackupOrchestrator.ts');
const { RestoreOrchestrator } = require('business/src/backup/RestoreOrchestrator.ts');

// The managed store's data in a backup: per account (`managed-streams`,
// `managed-events/`) and, per core, the data retained for erased accounts
// (`managed-retained/`). Engine-agnostic here: an in-memory managed store
// stands for the engines (their export and import are pinned by the
// managedStorage conformance suite), the filesystem writer and reader are
// the real ones.

const CHAIN_ID = 'b0b0'.padEnd(32, '0');
const INC_ID = '20261201T120000Z-0a0b0c0d';
const FULL = { runId: 'full', path: '.', parentRunId: null, chainId: CHAIN_ID };
const INC = { runId: INC_ID, path: 'incrementals/' + INC_ID, parentRunId: 'full', chainId: CHAIN_ID };

/** In-memory managed store: the methods the orchestrators call. */
function memoryManagedStore () {
  const data = new Map();
  const records = new Map();
  const of = (id) => data.get(id) ?? { streams: [], events: [] };
  let now = 100000;
  return {
    data,
    records,
    setNow (t) { now = t; },
    put (id, streams, events) { data.set(id, { streams: streams.map((s) => ({ ...s })), events: events.map((e) => ({ ...e })) }); },
    async exportUserStreams (id) { return of(id).streams.map((s) => ({ ...s })); },
    async * exportUserEvents (id) { for (const e of of(id).events) yield { ...e }; },
    async importUserStreams (id, streams) { const d = of(id); data.set(id, { streams: [...d.streams, ...streams], events: d.events }); },
    async importUserEvents (id, events) { const d = of(id); data.set(id, { streams: d.streams, events: [...d.events, ...events] }); },
    async countUserData (id) {
      const d = of(id);
      return { streams: d.streams.filter((s) => s.deleted == null).length, events: d.events.filter((e) => e.deleted == null).length };
    },
    async listRetained () { return [...records.values()].sort((a, b) => a.deletedAt - b.deletedAt); },
    async getRetained (id) { return records.get(id) ?? null; },
    async retainUser (id, record) {
      const { userId: _u, ...rest } = record;
      records.set(id, { ...rest, userId: id, retainedAt: now });
    },
    async purgeUser (id) { data.delete(id); records.delete(id); }
  };
}

const quietLogger = () => {
  const logger = { warnings: [], info () {}, warn (m) { logger.warnings.push(m); }, error () {} };
  return logger;
};

function backupOrchestrator (store) {
  const orch = Object.create(BackupOrchestrator.prototype);
  orch.logger = quietLogger();
  orch.managedStore = store;
  return orch;
}

function restoreOrchestrator (store, indexed = new Map()) {
  const orch = Object.create(RestoreOrchestrator.prototype);
  orch.logger = quietLogger();
  orch.managedStore = store;
  orch.usersLocalIndex = {
    getUsername: async (id) => { if (!indexed.has(id)) throw new Error('unknown'); return indexed.get(id); },
    addUser: async () => { throw new Error('the users index must not be written'); }
  };
  return orch;
}

/**
 * Write one run: per account the managed section (through the backup
 * orchestrator), then the retained section (whole-core run), then the manifest.
 */
async function writeRun (dir, store, { run = null, users = [], snapshotBefore = 1000, since = {}, chain = null, retained = true } = {}) {
  const orch = backupOrchestrator(store);
  const writer = createFilesystemBackupWriter(dir, { compress: false, run });
  const manifests = [];
  for (const u of users) {
    const uw = await writer.openUser(u.userId, u.username);
    await uw.writeStreams([]);
    await orch._backupManagedUser(uw, u.userId, snapshotBefore, since[u.userId] ?? null);
    manifests.push(await uw.close());
  }
  if (retained) await orch._backupManagedRetained(writer, { chain });
  await writer.writeManifest({ coreVersion: 'test', config: {}, backupType: 'full', snapshotBefore, backupTimestamp: snapshotBefore * 1000, userManifests: manifests, scope: 'all' });
  return { manifests, orch };
}

async function collect (iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

const ids = (items) => items.map((i) => i.id).sort();

describe('[MGB] managed store in backups', function () {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mgb-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const managedRows = {
    streams: [
      { id: 'usage', name: 'Usage', parentId: null, created: 10, modified: 10 },
      { id: 'usage-llm', name: 'LLM', parentId: 'usage', created: 10, modified: 10 },
      { id: 'gone', deleted: 20 }
    ],
    events: [
      { id: 'e1', streamIds: ['usage-llm'], type: 'count/generic', content: 10, time: 10, created: 10, modified: 10 },
      { id: 'e2', streamIds: ['usage'], type: 'count/generic', content: 20, time: 10, created: 10, modified: 30, trashed: true },
      { id: 'e3', deleted: 25, modified: 10 }
    ]
  };

  it('[MGB1] writes the managed section of an account holding managed data, and none for the others', async function () {
    const store = memoryManagedStore();
    store.put('mgb1-with', managedRows.streams, managedRows.events);
    const { manifests } = await writeRun(tmp, store, { users: [{ userId: 'mgb1-with', username: 'mgbwith' }, { userId: 'mgb1-without', username: 'mgbwithout' }], snapshotBefore: 1000 });
    const withStats = manifests.find((m) => m.userId === 'mgb1-with').stats;
    assert.strictEqual(withStats.managedStreams, 3);
    assert.strictEqual(withStats.managedEvents, 3);
    const withoutStats = manifests.find((m) => m.userId === 'mgb1-without').stats;
    assert.ok(!('managedStreams' in withoutStats) && !('managedEvents' in withoutStats), 'no managed section for an account without managed data');
    assert.ok(!fs.existsSync(path.join(tmp, 'users', 'mgb1-without', 'managed-streams.jsonl')));

    const reader = createFilesystemBackupReader(tmp);
    const ur = await reader.openUser('mgb1-with');
    assert.deepStrictEqual(await collect(ur.readManagedStreams()), managedRows.streams);
    assert.deepStrictEqual(await collect(ur.readManagedEvents()), managedRows.events);
    // The account's own collections do not carry them.
    assert.deepStrictEqual(await collect(ur.readStreams()), []);
    assert.deepStrictEqual(await collect(ur.readEvents()), []);
    const none = await reader.openUser('mgb1-without');
    assert.deepStrictEqual(await collect(none.readManagedStreams()), []);
    assert.deepStrictEqual(await collect(none.readManagedEvents()), []);
  });

  it('[MGB2] filters the managed rows like the account\'s own (snapshot, then since on an incremental run)', async function () {
    const store = memoryManagedStore();
    store.put('mgb2-user', [
      ...managedRows.streams,
      { id: 'after-snapshot', name: 'Late', created: 2000, modified: 2000 }
    ], managedRows.events);
    const { manifests } = await writeRun(tmp, store, { users: [{ userId: 'mgb2-user', username: 'mgbtwo' }], snapshotBefore: 1000, since: { 'mgb2-user': 15 } });
    const reader = createFilesystemBackupReader(tmp);
    const ur = await reader.openUser('mgb2-user');
    // since 15: unchanged rows (modified 10) out; the deletion record (20) in; the snapshot (1000) keeps the late stream out.
    assert.deepStrictEqual(ids(await collect(ur.readManagedStreams())), ['gone']);
    assert.deepStrictEqual(ids(await collect(ur.readManagedEvents())), ['e2', 'e3']);
    assert.strictEqual(manifests[0].stats.managedStreams, 1, 'the section is written (an incremental run with no change counts 0)');
  });

  it('[MGB3] a full run writes every retention record and the data of each', async function () {
    const store = memoryManagedStore();
    store.put('mgb3-gone-a', managedRows.streams, managedRows.events);
    store.put('mgb3-gone-b', [{ id: 'budget', name: 'Budget', parentId: null, modified: 5 }], []);
    await store.retainUser('mgb3-gone-a', { deletedAt: 500, coreId: 'core-a', usernameHash: 'ha' });
    await store.retainUser('mgb3-gone-b', { deletedAt: 600 });
    await writeRun(tmp, store, { snapshotBefore: 1000 });

    const reader = createFilesystemBackupReader(tmp);
    const entries = await collect(reader.readManagedRetained());
    assert.deepStrictEqual(entries.map((e) => e.record.userId), ['mgb3-gone-a', 'mgb3-gone-b']);
    assert.strictEqual(entries[0].record.usernameHash, 'ha');
    assert.ok(entries.every((e) => e.hasData));
    assert.deepStrictEqual(await collect(entries[0].readStreams()), managedRows.streams);
    assert.deepStrictEqual(await collect(entries[0].readEvents()), managedRows.events);
    assert.deepStrictEqual(ids(await collect(entries[1].readStreams())), ['budget']);
  });

  it('[MGB4] an incremental run writes every record and only the data retained since the previous whole-core run; the reader merges them', async function () {
    const store = memoryManagedStore();
    store.put('mgb4-old', managedRows.streams, managedRows.events);
    store.put('mgb4-purged', [{ id: 'x', name: 'X', modified: 5 }], []);
    store.setNow(900);
    await store.retainUser('mgb4-old', { deletedAt: 800 });
    await store.retainUser('mgb4-purged', { deletedAt: 810 });
    await writeRun(tmp, store, { run: FULL, snapshotBefore: 1000 });

    // After the full run: one account retained, one purged.
    store.put('mgb4-new', [{ id: 'budget', name: 'Budget', modified: 1500 }], [{ id: 'b1', streamIds: ['budget'], modified: 1500 }]);
    store.setNow(1500);
    await store.retainUser('mgb4-new', { deletedAt: 1500 });
    await store.purgeUser('mgb4-purged');
    const chain = readChain(tmp);
    await writeRun(tmp, store, { run: { ...INC, baseChain: chain }, snapshotBefore: 2000, chain });

    const incRetained = path.join(tmp, INC.path, 'managed-retained', 'users');
    assert.deepStrictEqual(fs.readdirSync(incRetained), ['mgb4-new'], 'the incremental run holds the new record\'s data only');

    const reader = createFilesystemBackupReader(tmp);
    const entries = await collect(reader.readManagedRetained());
    assert.deepStrictEqual(entries.map((e) => e.record.userId), ['mgb4-old', 'mgb4-new'], 'the purged record is not brought back');
    assert.ok(entries.every((e) => e.hasData));
    assert.deepStrictEqual(await collect(entries[0].readEvents()), managedRows.events, 'data of the full run');
    assert.deepStrictEqual(ids(await collect(entries[1].readEvents())), ['b1'], 'data of the incremental run');
  });

  it('[MGB5] writers and readers without the managed methods: nothing written or read, a warning, no failure', async function () {
    const store = memoryManagedStore();
    store.put('mgb5-user', managedRows.streams, managedRows.events);
    await store.retainUser('mgb5-user-gone', { deletedAt: 1 });
    const orch = backupOrchestrator(store);
    const calls = [];
    const oldUserWriter = { writeStreams: async () => calls.push('streams') };
    await orch._backupManagedUser(oldUserWriter, 'mgb5-user', 1000, null);
    await orch._backupManagedRetained({ writePlatformData: async () => {} }, {});
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(orch.logger.warnings.length, 2, orch.logger.warnings.join(' | '));

    const restore = restoreOrchestrator(store);
    await restore._restoreManagedUser({ readStreams: () => [] }, 'mgb5-target');
    assert.deepStrictEqual(await restore._restoreManagedRetained({ readManifest: async () => ({}) }, {}), { restored: [], skipped: [] });
    assert.strictEqual(store.data.has('mgb5-target'), false);
  });

  it('[MGB6] restores an account\'s managed section, replacing leftovers; data retained for the same id is kept', async function () {
    const source = memoryManagedStore();
    source.put('mgb6-user', managedRows.streams, managedRows.events);
    await writeRun(tmp, source, { users: [{ userId: 'mgb6-user', username: 'mgbsix' }], retained: false });
    const reader = createFilesystemBackupReader(tmp);

    const target = memoryManagedStore();
    target.put('mgb6-user', [{ id: 'leftover', name: 'L' }], []);
    const restore = restoreOrchestrator(target);
    await restore._restoreManagedUser(await reader.openUser('mgb6-user'), 'mgb6-user');
    assert.deepStrictEqual(ids(await target.exportUserStreams('mgb6-user')), ['gone', 'usage', 'usage-llm']);
    assert.deepStrictEqual(ids(await collect(target.exportUserEvents('mgb6-user'))), ['e1', 'e2', 'e3']);

    // Under a retention record (an erased account restored since): kept as it is.
    const retaining = memoryManagedStore();
    retaining.put('mgb6-user', [{ id: 'retained', name: 'R' }], []);
    await retaining.retainUser('mgb6-user', { deletedAt: 1 });
    const restore2 = restoreOrchestrator(retaining);
    await restore2._restoreManagedUser(await reader.openUser('mgb6-user'), 'mgb6-user');
    assert.deepStrictEqual(ids(await retaining.exportUserStreams('mgb6-user')), ['retained']);
    assert.ok(await retaining.getRetained('mgb6-user'));
    assert.strictEqual(restore2.logger.warnings.length, 1);
  });

  it('[MGB7] restores retained data without touching the users index; skips an account of this core and data already here, even with overwrite', async function () {
    const source = memoryManagedStore();
    for (const id of ['mgb7-gone', 'mgb7-live', 'mgb7-here']) {
      source.put(id, managedRows.streams, managedRows.events);
      await source.retainUser(id, { deletedAt: 100, usernameHash: 'h-' + id });
    }
    await writeRun(tmp, source, {});
    const reader = createFilesystemBackupReader(tmp);

    const target = memoryManagedStore();
    target.put('mgb7-here', [{ id: 'mine', name: 'M' }], []);
    await target.retainUser('mgb7-here', { deletedAt: 50 });
    const restore = restoreOrchestrator(target, new Map([['mgb7-live', 'mgblive']]));
    const summary = await restore._restoreManagedRetained(reader, { overwrite: false });
    assert.deepStrictEqual(summary.restored.map((r) => r.userId), ['mgb7-gone']);
    assert.deepStrictEqual(summary.skipped.map((s) => s.userId).sort(), ['mgb7-here', 'mgb7-live']);
    assert.strictEqual((await target.getRetained('mgb7-gone')).usernameHash, 'h-mgb7-gone');
    assert.deepStrictEqual(ids(await collect(target.exportUserEvents('mgb7-gone'))), ['e1', 'e2', 'e3']);
    assert.deepStrictEqual(ids(await target.exportUserStreams('mgb7-here')), ['mine'], 'kept without --overwrite');
    assert.strictEqual(target.data.has('mgb7-live'), false, 'nothing written for an account of this core');

    // With overwrite: retained data is final once retained, the backup's copy is never newer. Kept.
    const again = await restore._restoreManagedRetained(createFilesystemBackupReader(tmp), { overwrite: true });
    assert.deepStrictEqual(again.restored, []);
    assert.deepStrictEqual(again.skipped.map((s) => s.userId).sort(), ['mgb7-gone', 'mgb7-here', 'mgb7-live']);
    assert.match(again.skipped.find((s) => s.userId === 'mgb7-here').reason, /retention record.*purge it through the retained managed-storage route/);
    assert.deepStrictEqual(ids(await target.exportUserStreams('mgb7-here')), ['mine'], 'kept with --overwrite');
    assert.strictEqual((await target.getRetained('mgb7-here')).deletedAt, 50, 'its record kept');
    assert.deepStrictEqual(ids(await collect(target.exportUserEvents('mgb7-gone'))), ['e1', 'e2', 'e3'], 'not imported twice');
  });

  it('[MGB11] retained data: managed rows without a record are never purged by a restore; an id holding deletion records only is restored', async function () {
    const source = memoryManagedStore();
    for (const id of ['mgb11-orphan', 'mgb11-records-only', 'mgb11-record-no-rows']) {
      source.put(id, managedRows.streams, managedRows.events);
      await source.retainUser(id, { deletedAt: 100 });
    }
    await writeRun(tmp, source, {});
    const target = memoryManagedStore();
    target.put('mgb11-orphan', [{ id: 'orphan-row', name: 'O' }], []);
    target.put('mgb11-records-only', [{ id: 'old', deleted: 5 }], [{ id: 'old-e', deleted: 5 }]);
    // a retention record whose data holds deletion records only: the record still decides
    target.put('mgb11-record-no-rows', [{ id: 'old', deleted: 5 }], []);
    await target.retainUser('mgb11-record-no-rows', { deletedAt: 7 });
    const restore = restoreOrchestrator(target);
    for (const overwrite of [false, true]) {
      const summary = await restore._restoreManagedRetained(createFilesystemBackupReader(tmp), { overwrite });
      const orphan = summary.skipped.find((s) => s.userId === 'mgb11-orphan');
      assert.ok(orphan != null, 'overwrite ' + overwrite + ': ' + JSON.stringify(summary));
      assert.match(orphan.reason, /without a retention record/);
      assert.ok(summary.skipped.some((s) => s.userId === 'mgb11-record-no-rows'), 'a record is kept, overwrite ' + overwrite);
      assert.strictEqual((await target.getRetained('mgb11-record-no-rows')).deletedAt, 7);
      assert.deepStrictEqual(ids(await target.exportUserStreams('mgb11-orphan')), ['orphan-row'], 'the orphan rows are kept');
      assert.strictEqual(await target.getRetained('mgb11-orphan'), null, 'no record written over them');
      if (!overwrite) {
        assert.deepStrictEqual(summary.restored.map((r) => r.userId), ['mgb11-records-only']);
        assert.deepStrictEqual(ids(await target.exportUserStreams('mgb11-records-only')), ['gone', 'usage', 'usage-llm'], 'deletion records replaced');
      } else {
        assert.deepStrictEqual(summary.restored, [], 'restored once: now under a record');
      }
    }
  });

  it('[MGB8] a core without the managed store refuses a backup holding managed data, unless skipManaged', async function () {
    const source = memoryManagedStore();
    source.put('mgb8-user', managedRows.streams, managedRows.events);
    const { manifests } = await writeRun(tmp, source, { users: [{ userId: 'mgb8-user', username: 'mgbeight' }, { userId: 'mgb8-other', username: 'mgbother' }], retained: false });
    const reader = createFilesystemBackupReader(tmp);
    const restore = restoreOrchestrator(null);
    await assert.rejects(restore._assertManagedRestorable(reader, manifests, {}, true), /managed store is not active.*mgbeight.*Nothing was restored|mgbeight.*managed store is not active.*Nothing was restored/s);
    await restore._assertManagedRestorable(reader, manifests, { skipManaged: true }, true);
    await restore._assertManagedRestorable(reader, manifests.filter((m) => m.userId === 'mgb8-other'), {}, true);
    // Retained data alone is refused too.
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mgb-'));
    try {
      const gone = memoryManagedStore();
      gone.put('mgb8-gone', managedRows.streams, []);
      await gone.retainUser('mgb8-gone', { deletedAt: 1 });
      await writeRun(tmp2, gone, {});
      await assert.rejects(restore._assertManagedRestorable(createFilesystemBackupReader(tmp2), [], {}, true), /data retained for erased accounts/);
    } finally {
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
    // skipManaged: the account's section is skipped with a warning.
    await restore._restoreManagedUser(await reader.openUser('mgb8-user'), 'mgb8-user');
    assert.strictEqual(restore.logger.warnings.length, 1);
  });

  it('[MGB9] the reader refuses a retention record naming an unsafe account id', async function () {
    const store = memoryManagedStore();
    await writeRun(tmp, store, {});
    const recordsFile = path.join(tmp, 'managed-retained', 'records.jsonl');
    assert.ok(fs.existsSync(recordsFile), 'an empty records file is written (a whole collection)');
    const writer = createFilesystemBackupWriter(path.join(tmp, 'crafted'), { compress: false });
    await writer.writeManagedRetainedRecords([{ userId: '../escape', deletedAt: 1 }]);
    await writer.writeManifest({ coreVersion: 'test', config: {}, backupType: 'full', snapshotBefore: 1, backupTimestamp: 1, userManifests: [], scope: 'all' });
    await assert.rejects(collect(createFilesystemBackupReader(path.join(tmp, 'crafted')).readManagedRetained()), /no valid account id/);
    await assert.rejects(writer.writeManagedRetainedData('../escape', [], []), /invalid user id/);
  });

  it('[MGB10] a whole restore refuses an account erased since the backup and still restores the data retained for erased accounts', async function () {
    const source = memoryManagedStore();
    source.put('mgb10-erased', managedRows.streams, managedRows.events);
    source.put('mgb10-gone', [{ id: 'budget', name: 'Budget' }], []);
    await source.retainUser('mgb10-gone', { deletedAt: 100 });
    const { manifests } = await writeRun(tmp, source, { users: [{ userId: 'mgb10-erased', username: 'mgberased' }] });
    const reader = createFilesystemBackupReader(tmp);

    const target = memoryManagedStore();
    const restore = restoreOrchestrator(target);
    const refused = { userId: 'mgb10-erased', username: 'mgberased', deletedAt: 5, trigger: 'test', snapshotBefore: 1 };
    restore._reservedUsernameCheck = async () => () => false;
    restore._warnListedUsernames = async () => {};
    restore._mergeErasureLedger = async () => {};
    restore._erasedSinceBackup = async () => ({ refused: [refused], override: [] });
    restore._detectConflicts = async () => [];
    restore._detectOtherCoreAccounts = async () => [];
    restore._assertNoRunningErasure = async () => {};
    restore._restoreSingleUser = async () => { throw new Error('the erased account must not be restored'); };
    restore._emailsHeldElsewhere = async () => [];
    restore._restoreExternalIds = async () => ({ restored: 0, lost: 0, namespaceMissing: 0, invalid: 0 });
    restore._restoreAliases = async () => ({ restored: 0, refused: [] });
    restore.stampRestored = async () => [];
    restore.recordRestored = async () => {};
    assert.strictEqual(manifests[0].stats.managedStreams, 3);

    const report = await restore.restoreAllUsers(reader, { skipPlatform: true, overwrite: false });
    assert.deepStrictEqual(report.restored, []);
    assert.deepStrictEqual(report.erasedSince.map((r) => r.userId), ['mgb10-erased']);
    assert.deepStrictEqual(report.managedRetained.restored.map((r) => r.userId), ['mgb10-gone']);
    assert.strictEqual(target.data.has('mgb10-erased'), false, 'nothing of the refused account written');
    assert.deepStrictEqual(ids(await target.exportUserStreams('mgb10-gone')), ['budget']);
  });
});
