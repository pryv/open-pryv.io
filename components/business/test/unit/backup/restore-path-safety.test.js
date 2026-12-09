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
const { Readable } = require('node:stream');
const { RestoreOrchestrator } = require('business/src/backup/RestoreOrchestrator.ts');
const { createFilesystemBackupWriter } = require('storages/interfaces/backup/FilesystemBackupWriter.ts');
const { createFilesystemBackupReader } = require('storages/interfaces/backup/FilesystemBackupReader.ts');
const { createBackupEncryptor } = require('storages/interfaces/backup/BackupCipher.ts');

// A backup may come from storage the operator does not control: what it names
// (user ids, usernames, attachment entries) must not choose where the restore
// deletes or writes, nor what it reads.

const CUID1_ID = 'cjld2cjxh0000qzrmn831i7rn';
const CUID2_ID = 'tz4a98xxat96iws9zmbrgj3a';

async function * noItems () { /* nothing */ }

function makeUserReader ({ attachments = [], events = [] } = {}) {
  return {
    readStreams: noItems,
    readAccesses: noItems,
    readProfile: noItems,
    readWebhooks: noItems,
    async * readEvents () { for (const e of events) yield e; },
    readAudit: noItems,
    readSeries: noItems,
    async * readAttachments () { for (const a of attachments) yield a; },
    async readAccountData () { return { accountFields: [{ field: 'language', value: 'en' }] }; }
  };
}

function makeReader (users, userReader = makeUserReader()) {
  return {
    async readManifest () { return { formatVersion: 1, backupType: 'full', users }; },
    async openUser () { return userReader; },
    readPlatformData: noItems,
    readServerMappings: noItems
  };
}

// An orchestrator over recording stubs: `writes` lists every storage call
// that would delete or write data.
function makeOrchestrator () {
  const writes = [];
  const record = (name) => (...args) => {
    writes.push(name);
    const cb = args[args.length - 1];
    if (typeof cb === 'function') cb(null);
  };
  const collection = (name) => ({ importAll: record(name + '.importAll'), clearAll: record(name + '.clearAll') });
  const o = Object.create(RestoreOrchestrator.prototype);
  o.logger = { info () {}, warn () {}, error () {} };
  o.storageLayer = {
    streams: collection('streams'),
    accesses: collection('accesses'),
    profile: collection('profile'),
    webhooks: collection('webhooks'),
    events: collection('events')
  };
  o.usersLocalIndex = {
    async addUser () { writes.push('usersIndex.addUser'); },
    async getUserId () { return null; },
    async getUsername () { return null; }
  };
  // The account fields of each account as restored (by user id).
  o.accountFields = {};
  o.userAccountStorage = {
    async _importAll () { writes.push('account._importAll'); },
    async setAccountField () { writes.push('account.setAccountField'); },
    async _clearAll () { writes.push('account._clearAll'); },
    async getAccountFields (userId) { return { ...o.accountFields[userId] }; },
    async getAccountField (userId, field) { return o.accountFields[userId]?.[field] ?? null; }
  };
  o.saved = [];
  o.eventFiles = {
    // Reads the stream to its end, as the real one does: an unread file stream
    // would still be opening its file when the test removes the backup.
    async saveAttachmentFromStream (stream, userId, eventId, fileId) {
      writes.push('eventFiles.save');
      o.saved.push({ userId, eventId, fileId });
      if (stream != null) await new Promise((resolve, reject) => stream.on('error', reject).on('close', resolve).resume());
    },
    async removeAllForUser () { writes.push('eventFiles.removeAllForUser'); }
  };
  o.auditStorage = null;
  o.seriesConnection = null;
  o.platformDB = null;
  o.isReservedUsername = (name) => RESERVED_FOR_TESTS.has(name.toLowerCase());
  o.isListedUsername = (name) => RESERVED_FOR_TESTS.has(name.toLowerCase()) || LISTED_FOR_TESTS.has(name.toLowerCase());
  return { o, writes };
}

// Stand in for the platform's checks in these tests: the names it routes
// (refused), and words of the registration list (restored, with a warning).
const RESERVED_FOR_TESTS = new Set(['access', 'pryvsupport']);
const LISTED_FOR_TESTS = new Set(['summer']);

function makeReaderWithPlatform (users, { platformRows = [], serverMappings = [] } = {}) {
  return {
    ...makeReader(users),
    async * readPlatformData () { for (const row of platformRows) yield row; },
    async * readServerMappings () { for (const m of serverMappings) yield m; }
  };
}

// A platform store with one available core, recording its writes.
function recordingPlatformDB (writes) {
  return {
    async setUserUniqueFieldIfNotExists (username, field) { writes.push('platform.unique:' + field); return true; },
    async setUserIndexedField (username, field) { writes.push('platform.indexed:' + field); },
    async getAllCoreInfos () { return [{ id: 'core-one', available: true }]; }
  };
}

describe('[BKRS] restore from a backup that names unsafe locations', function () {
  describe('[BKRM] manifest user entries', function () {
    const invalidEntries = [
      { userId: '../../../../tmp/pryv-escape', username: 'validname' },
      { userId: 'cjld2cjxh0000qzrmn831i7rn/..', username: 'validname' },
      { userId: '..', username: 'validname' },
      { userId: 'a/b', username: 'validname' },
      { userId: 'a\\b', username: 'validname' },
      { userId: 'abc\0def', username: 'validname' },
      { userId: '', username: 'validname' },
      { userId: 'ab', username: 'validname' },
      { userId: 'x'.repeat(65), username: 'validname' },
      { userId: CUID2_ID + '\n', username: 'validname' },
      { userId: null, username: 'validname' },
      { userId: CUID2_ID, username: '../escape' },
      { userId: CUID2_ID, username: '..' },
      { userId: CUID2_ID, username: 'first.last' },
      { userId: CUID2_ID, username: 'a/b' },
      { userId: CUID2_ID, username: 'name\0' },
      { userId: CUID2_ID, username: '' },
      { userId: CUID2_ID, username: 'n'.repeat(65) },
      { userId: CUID2_ID, username: null },
      // the audit storage's platform trail id is never an account
      { userId: 'platform-trail', username: 'validname' }
    ];

    it('[BKRS1] a full restore with an invalid user id or username is refused before anything is written', async function () {
      for (const bad of invalidEntries) {
        const { o, writes } = makeOrchestrator();
        const users = [{ userId: CUID1_ID, username: 'firstuser' }, bad];
        await assert.rejects(() => o.restoreAllUsers(makeReader(users), { skipPlatform: true }), /invalid user id or username/, JSON.stringify(bad));
        assert.deepStrictEqual(writes, [], JSON.stringify(bad));
      }
    });

    it('[BKRS2] a single-user restore of an invalid entry, or to an invalid target id, is refused before anything is written', async function () {
      const { o, writes } = makeOrchestrator();
      const bad = { userId: '../../x/escape', username: 'validname' };
      await assert.rejects(() => o.restoreUser(bad.userId, makeReader([bad]), { overwrite: true }), /invalid user id or username/);
      await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader([{ userId: CUID2_ID, username: 'validname' }]), { overwrite: true, remapUserId: '../../x/escape' }), /invalid user id or username/);
      await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader([{ userId: CUID2_ID, username: 'validname' }]), { overwrite: true, remapUserId: 'platform-trail' }), /invalid user id or username/, 'remapped to the platform trail id');
      await assert.rejects(() => o.restoreUser('platform-trail', makeReader([{ userId: 'platform-trail', username: 'validname' }]), { overwrite: true }), /invalid user id or username/, 'the platform trail id');
      assert.deepStrictEqual(writes, []);
    });

    it('[BKRS3] ids and usernames that are one safe path segment are restored, issued by this server or not', async function () {
      const { o, writes } = makeOrchestrator();
      const users = [
        { userId: CUID1_ID, username: 'olderaccount' },
        { userId: CUID2_ID, username: 'newer-account1' },
        { userId: 'legacy_Id-01', username: 'Old_User' },
        { userId: 'x'.repeat(64), username: 'abc' }
      ];
      const report = await o.restoreAllUsers(makeReader(users), { skipPlatform: true });
      assert.strictEqual(report.restored.length, 4);
      assert.ok(writes.includes('usersIndex.addUser'));
    });

    it('[BKRS9] a single-user restore of an id this server does not issue, remapped or not, is restored', async function () {
      const { o, writes } = makeOrchestrator();
      const report = await o.restoreUser('legacy_Id-01', makeReader([{ userId: 'legacy_Id-01', username: 'Old_User' }]), { overwrite: true });
      assert.deepStrictEqual(report.restored, [{ userId: 'legacy_Id-01', username: 'Old_User' }]);
      assert.ok(writes.includes('usersIndex.addUser'));
      const { o: o2 } = makeOrchestrator();
      const report2 = await o2.restoreUser(CUID2_ID, makeReader([{ userId: CUID2_ID, username: 'validname' }]), { overwrite: true, remapUserId: 'remapped_id' });
      assert.deepStrictEqual(report2.restored, [{ userId: 'remapped_id', username: 'validname' }]);
    });
  });

  describe('[BKRV] usernames named by the platform part of a backup', function () {
    it('[BKRN1] a manifest username this platform reserves is refused before anything is written', async function () {
      const { o, writes } = makeOrchestrator();
      const users = [{ userId: CUID1_ID, username: 'firstuser' }, { userId: CUID2_ID, username: 'access' }];
      await assert.rejects(() => o.restoreAllUsers(makeReader(users), { skipPlatform: true }), /invalid or reserved username: "access"/);
      await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader(users), { overwrite: true }), /invalid or reserved username/);
      assert.deepStrictEqual(writes, []);
    });

    it('[BKRL1] an alias this platform reserves, or one that is not a name, refuses the restore before anything is written', async function () {
      for (const aliases of [['r-abcdefgh', 'access'], ['r-abcdefgh', '../x'], [42]]) {
        const { o, writes } = makeOrchestrator();
        const users = [{ userId: CUID1_ID, username: 'firstuser', aliases }];
        await assert.rejects(() => o.restoreAllUsers(makeReader(users), { skipPlatform: true }), /alias\(es\) of the backup manifest/);
        await assert.rejects(() => o.restoreUser(CUID1_ID, makeReader(users)), /alias\(es\) of the backup manifest/);
        assert.deepStrictEqual(writes, []);
      }
    });

    it('[BKRL2] the aliases of each restored account are reserved again, after its data', async function () {
      const { o, writes } = makeOrchestrator();
      o.usersRepository = {
        async restoreAliases (username, userId, aliases) {
          writes.push('aliases:' + username + ':' + aliases.join(','));
          return aliases.filter((a) => a === 'held-elsewhere');
        }
      };
      const users = [{ userId: CUID1_ID, username: 'firstuser', aliases: ['r-abcdefgh', 'held-elsewhere'] }, { userId: CUID2_ID, username: 'seconduser' }];
      const report = await o.restoreAllUsers(makeReader(users), { skipPlatform: true });
      assert.deepStrictEqual(report.aliases, { restored: 1, refused: [{ userId: CUID1_ID, username: 'firstuser', alias: 'held-elsewhere' }] });
      assert.strictEqual(writes[writes.length - 1], 'aliases:firstuser:r-abcdefgh,held-elsewhere', 'reserved last: ' + JSON.stringify(writes));
      assert.strictEqual(writes.filter((w) => w.startsWith('aliases:')).length, 1, 'an entry without aliases reserves nothing');
    });

    it('[BKRN2] a username that is only a word of the registration list is restored, with a warning', async function () {
      const { o, writes } = makeOrchestrator();
      const warnings = [];
      o.logger = { info () {}, warn (msg) { warnings.push(msg); }, error () {} };
      const users = [{ userId: CUID1_ID, username: 'firstuser' }, { userId: CUID2_ID, username: 'summer' }];
      const report = await o.restoreAllUsers(makeReader(users), { skipPlatform: true });
      assert.strictEqual(report.restored.length, 2);
      assert.ok(writes.includes('usersIndex.addUser'));
      assert.deepStrictEqual(warnings.filter((w) => w.includes('"summer"')).length, 1, JSON.stringify(warnings));
      assert.ok(!warnings.some((w) => w.includes('"firstuser"')), JSON.stringify(warnings));
    });

    it('[BKRP1] a platform row or a server mapping naming an invalid or reserved username refuses the restore before any user is written', async function () {
      const users = [{ userId: CUID1_ID, username: 'firstuser' }];
      const goodRow = { username: 'firstuser', field: 'email', value: 'first@example.com', isUnique: true };
      const cases = [
        { platformRows: [goodRow, { username: 'bad.name', field: 'email', value: 'x@example.com', isUnique: true }] },
        { platformRows: [goodRow, { username: 'PryvSupport', field: 'language', value: 'en', isUnique: false }] },
        { platformRows: [goodRow, { key: 'user-unique/email/y@example.com', value: '../escape' }] },
        { platformRows: [goodRow, { field: 'email', value: 'z@example.com', isUnique: true }] },
        { platformRows: [goodRow], serverMappings: [{ username: 'firstuser' }, { username: 'access' }] },
        { platformRows: [goodRow], serverMappings: [{ username: 'first/user' }] }
      ];
      for (const backup of cases) {
        const { o, writes } = makeOrchestrator();
        o.platformDB = recordingPlatformDB(writes);
        await assert.rejects(() => o.restoreAllUsers(makeReaderWithPlatform(users, backup)), /invalid or reserved username/, JSON.stringify(backup));
        assert.deepStrictEqual(writes, [], JSON.stringify(backup));
      }
      // control: valid rows are restored after the users
      const { o, writes } = makeOrchestrator();
      o.platformDB = recordingPlatformDB(writes);
      await o.restoreAllUsers(makeReaderWithPlatform(users, { platformRows: [goodRow, { key: 'user-indexed/language/firstuser', value: 'en' }] }));
      assert.deepStrictEqual(writes.slice(-2), ['platform.unique:email', 'platform.indexed:language']);
      assert.ok(writes.indexOf('usersIndex.addUser') < writes.indexOf('platform.unique:email'));
    });

    it('[RSOW1] a single-user restore never overwrites an account that now holds the username, even with overwrite', async function () {
      const { o, writes } = makeOrchestrator();
      o.usersLocalIndex.getUserId = async () => 'another-account-id';
      await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader([{ userId: CUID2_ID, username: 'validname' }]), { overwrite: true }),
        /already exists with userId "another-account-id".*Nothing was restored/);
      assert.deepStrictEqual(writes, []);
      // the same account restored over itself still is
      const { o: same, writes: sameWrites } = makeOrchestrator();
      same.usersLocalIndex.getUserId = async () => CUID2_ID;
      await same.restoreUser(CUID2_ID, makeReader([{ userId: CUID2_ID, username: 'validname' }]), { overwrite: true });
      assert.ok(sameWrites.includes('usersIndex.addUser'));
    });
  });

  describe('[BKRA] attachment entries', function () {
    let tmp;
    beforeEach(function () { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-bkrs-')); });
    afterEach(function () { fs.rmSync(tmp, { recursive: true, force: true }); });

    async function writeBackup (dir, { referencedFileId = 'file-ref', encryptor = null, orphan = null, legacy = true } = {}) {
      const writer = createFilesystemBackupWriter(dir, { compress: false, encryptor });
      const uw = await writer.openUser(CUID2_ID, 'validname');
      await uw.writeEvents([{ id: 'evt1', streamIds: ['s1'], type: 'file/attached', attachments: [{ id: referencedFileId }] }]);
      await uw.writeAttachment('evt1', referencedFileId, Readable.from([Buffer.from('referenced')]));
      // A file no event references, written (and encrypted) like the others
      if (orphan != null) await uw.writeAttachment('evt1', 'file-orphan', Readable.from([orphan]));
      await uw.writeAccountData({ accountFields: [{ field: 'language', value: 'en' }] });
      const userManifest = await uw.close();
      await writer.writeManifest({ coreVersion: 'test', config: {}, backupType: 'full', backupTimestamp: 1, userManifests: [userManifest] });
      if (encryptor != null) await writer.close();
      // A plaintext backup is made one of a release before file tables: the
      // run's file table would refuse every planted entry below at once (as
      // [BKRS9] checks); here the reader's own checks are under test.
      if (encryptor == null && legacy) stripFileTable(dir);
      return path.join(dir, 'users', CUID2_ID, 'attachments');
    }

    function stripFileTable (dir) {
      const manifestPath = path.join(dir, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      delete manifest.integrity;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    }

    it('[BKRS9] in a backup with a file table, a planted link, an unlisted file or a linked directory is refused before anything is read', async function () {
      const plant = [
        ['a link among the attachments', (attachDir) => fs.symlinkSync(path.join(tmp, 'x'), path.join(attachDir, 'file-link')), /attachments\/file-link is not a regular file/],
        ['an unlisted file', (attachDir) => fs.writeFileSync(path.join(attachDir, 'file-orphan'), 'orphan'), /unlisted file users\/.*\/attachments\/file-orphan/],
        ['a linked attachments directory', (attachDir) => { fs.rmSync(attachDir, { recursive: true }); fs.mkdirSync(path.join(tmp, 'outside-attach'), { recursive: true }); fs.symlinkSync(path.join(tmp, 'outside-attach'), attachDir); }, /attachments is not a regular file/]
      ];
      for (const [what, doPlant, re] of plant) {
        const backupDir = path.join(tmp, 'backup-' + what.replace(/ /g, '-'));
        doPlant(await writeBackup(backupDir, { legacy: false }));
        await assert.rejects(() => createFilesystemBackupReader(backupDir).readManifest(), re, what);
      }
    });

    async function collect (iterable) {
      const out = [];
      for await (const a of iterable) {
        const chunks = [];
        for await (const c of a.stream) chunks.push(c);
        out.push({ eventId: a.eventId, fileId: a.fileId, data: Buffer.concat(chunks).toString() });
      }
      return out;
    }

    it('[BKRS4] a symbolic link among the attachment files is refused, its target is never read', async function () {
      const backupDir = path.join(tmp, 'backup');
      const attachDir = await writeBackup(backupDir);
      const outside = path.join(tmp, 'outside-secret.txt');
      fs.writeFileSync(outside, 'SECRET-OUTSIDE-THE-BACKUP');
      fs.symlinkSync(outside, path.join(attachDir, 'file-link'));
      const reader = createFilesystemBackupReader(backupDir);
      await reader.readManifest();
      const userReader = await reader.openUser(CUID2_ID);
      let read = [];
      await assert.rejects(async () => { read = await collect(userReader.readAttachments()); }, /not a regular file/);
      assert.ok(!read.some((a) => a.data.includes('SECRET')), 'the link target is not imported');
    });

    it('[BKRS5] a file no event references is reported with no event and is not restored', async function () {
      const backupDir = path.join(tmp, 'backup');
      const attachDir = await writeBackup(backupDir);
      fs.writeFileSync(path.join(attachDir, 'file-orphan'), 'orphan');
      const reader = createFilesystemBackupReader(backupDir);
      await reader.readManifest();
      const userReader = await reader.openUser(CUID2_ID);
      const read = await collect(userReader.readAttachments());
      const byId = Object.fromEntries(read.map((a) => [a.fileId, a.eventId]));
      assert.deepStrictEqual(byId, { 'file-ref': 'evt1', 'file-orphan': null });

      const { o } = makeOrchestrator();
      // Every attachment stream the reader hands out, to check none is left open
      const reader2 = createFilesystemBackupReader(backupDir);
      const handedOut = [];
      const openUser = reader2.openUser.bind(reader2);
      reader2.openUser = async (...args) => {
        const userReader = await openUser(...args);
        const readAttachments = userReader.readAttachments.bind(userReader);
        userReader.readAttachments = async function * () {
          for await (const a of await readAttachments()) { handedOut.push(a); yield a; }
        };
        return userReader;
      };
      await o.restoreUser(CUID2_ID, reader2, { overwrite: true });
      assert.deepStrictEqual(o.saved.map((s) => s.fileId), ['file-ref'], 'only the referenced file is restored');
      assert.deepStrictEqual(o.saved.map((s) => s.eventId), ['evt1']);
      // The file not restored included: its stream is closed by the time the
      // restore returns, so removing the backup next cannot fail under it.
      assert.deepStrictEqual(handedOut.map((a) => [a.fileId, a.stream.closed]).sort(), [['file-orphan', true], ['file-ref', true]]);
    });

    it('[BKRSA] the restore returns only once the stream of a file it does not restore is closed', async function () {
      // A stream whose opening completes later, as a file stream's open does on
      // a busy server: destroying it does not cancel that opening.
      let closedAt = null;
      const slowToOpen = new Readable({
        construct (callback) { setTimeout(callback, 50); },
        read () { this.push(null); }
      });
      slowToOpen.once('close', () => { closedAt = Date.now(); });
      const userReader = makeUserReader({ attachments: [{ eventId: null, fileId: 'file-orphan', stream: slowToOpen }] });
      const { o } = makeOrchestrator();
      await o.restoreUser(CUID2_ID, makeReader([{ userId: CUID2_ID, username: 'validname' }], userReader), { overwrite: true });
      assert.ok(closedAt != null && slowToOpen.closed, 'the stream is closed when the restore returns');
      assert.deepStrictEqual(o.saved, [], 'nothing restored');
    });

    // Open descriptors of this process (macOS and Linux)
    function openFds () { return fs.readdirSync('/dev/fd').length; }

    async function fdsBackTo (count, withinMs) {
      const until = Date.now() + withinMs;
      while (openFds() > count && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
      return openFds();
    }

    it('[BKRSB] in an encrypted backup, a file the restore does not restore leaves no descriptor open and raises nothing once the backup is gone', async function () {
      const backupDir = path.join(tmp, 'backup');
      const encryptor = createBackupEncryptor({ passphrase: 'pw' });
      // Larger than one read, so the file is still open when the restore lets it go
      await writeBackup(backupDir, { encryptor, orphan: Buffer.alloc(1024 * 1024, 7) });
      const before = openFds();
      const { o } = makeOrchestrator();
      await o.restoreUser(CUID2_ID, createFilesystemBackupReader(backupDir, { secrets: { passphrase: 'pw' } }), { overwrite: true });
      assert.deepStrictEqual(o.saved.map((s) => s.fileId), ['file-ref'], 'only the referenced file is restored');
      // The backup removed at once, as a cleanup would: nothing may still be opening a file in it
      fs.rmSync(backupDir, { recursive: true, force: true });
      assert.strictEqual(await fdsBackTo(before, 2000), before, 'every descriptor the restore opened is closed');
    });

    it('[BKRSC] a stream that never closes does not stall the restore; it is reported', async function () {
      const neverCloses = new Readable({ emitClose: false, read () {} });
      const userReader = makeUserReader({ attachments: [{ eventId: null, fileId: 'file-orphan', stream: neverCloses }] });
      const { o } = makeOrchestrator();
      const warnings = [];
      o.logger = { info () {}, warn (msg) { warnings.push(msg); }, error () {} };
      o.discardTimeoutMs = 50;
      await o.restoreUser(CUID2_ID, makeReader([{ userId: CUID2_ID, username: 'validname' }], userReader), { overwrite: true });
      assert.ok(warnings.some((w) => w.includes('file-orphan') && w.includes('did not close')), JSON.stringify(warnings));
    });

    it('[BKRS6] the reader refuses a user id that leaves the backup users folder', async function () {
      const backupDir = path.join(tmp, 'backup');
      await writeBackup(backupDir);
      const reader = createFilesystemBackupReader(backupDir);
      await reader.readManifest();
      for (const userId of ['../platform', '..', '.', '', 'a/b']) {
        await assert.rejects(() => reader.openUser(userId), /Invalid user id in the backup/, JSON.stringify(userId));
      }
    });

    // Moves `dir` out of the backup (into `tmp`) and leaves a symbolic link to it in its place.
    function replaceByLink (dir, outsideName) {
      const outside = path.join(tmp, outsideName);
      fs.renameSync(dir, outside);
      fs.symlinkSync(outside, dir);
      return outside;
    }

    it('[BKRS7] an attachments directory, a user directory or a users directory that is a symbolic link is refused before any file is read through it', async function () {
      // attachments/ is a link to a directory holding a file named like a referenced attachment
      const backupDir = path.join(tmp, 'backup');
      const attachDir = await writeBackup(backupDir);
      const outsideAttach = path.join(tmp, 'outside-attach');
      fs.mkdirSync(outsideAttach);
      fs.writeFileSync(path.join(outsideAttach, 'file-ref'), 'SECRET-OUTSIDE-THE-BACKUP');
      fs.rmSync(attachDir, { recursive: true });
      fs.symlinkSync(outsideAttach, attachDir);
      const reader = createFilesystemBackupReader(backupDir);
      await reader.readManifest();
      const userReader = await reader.openUser(CUID2_ID);
      let read = [];
      await assert.rejects(async () => { read = await collect(userReader.readAttachments()); }, /not a directory of the backup/);
      assert.deepStrictEqual(read, [], 'nothing is yielded from the link target');
      const { o } = makeOrchestrator();
      await assert.rejects(() => o.restoreUser(CUID2_ID, createFilesystemBackupReader(backupDir), { overwrite: true }), /not a directory of the backup/);
      assert.deepStrictEqual(o.saved, [], 'no attachment is restored');

      // users/<id> is a link to a user directory outside the backup
      const backupDir2 = path.join(tmp, 'backup2');
      await writeBackup(backupDir2);
      replaceByLink(path.join(backupDir2, 'users', CUID2_ID), 'outside-user');
      const reader2 = createFilesystemBackupReader(backupDir2);
      await reader2.readManifest();
      await assert.rejects(() => reader2.openUser(CUID2_ID), /not a directory of the backup/);

      // users/ is a link to a directory outside the backup
      const backupDir3 = path.join(tmp, 'backup3');
      await writeBackup(backupDir3);
      replaceByLink(path.join(backupDir3, 'users'), 'outside-users');
      const reader3 = createFilesystemBackupReader(backupDir3);
      await reader3.readManifest();
      await assert.rejects(() => reader3.openUser(CUID2_ID), /not a directory of the backup/);
    });

    it('[BKRS8] a user data file or an events directory that is a symbolic link is refused, a backup root that is a link is read', async function () {
      const backupDir = path.join(tmp, 'backup');
      await writeBackup(backupDir);
      const userDir = path.join(backupDir, 'users', CUID2_ID);

      // the account file is a link to a file outside the backup
      const outsideAccount = path.join(tmp, 'outside-account.jsonl');
      fs.writeFileSync(outsideAccount, JSON.stringify({ secret: 'SECRET-OUTSIDE-THE-BACKUP' }) + '\n');
      fs.rmSync(path.join(userDir, 'account.jsonl'));
      fs.symlinkSync(outsideAccount, path.join(userDir, 'account.jsonl'));
      // events/ is a link to a directory outside the backup holding an events chunk
      const outsideEvents = path.join(tmp, 'outside-events');
      fs.mkdirSync(outsideEvents);
      fs.writeFileSync(path.join(outsideEvents, 'events-0001.jsonl'), JSON.stringify({ id: 'outside', content: 'SECRET-OUTSIDE-THE-BACKUP' }) + '\n');
      fs.rmSync(path.join(userDir, 'events'), { recursive: true });
      fs.symlinkSync(outsideEvents, path.join(userDir, 'events'));

      const reader = createFilesystemBackupReader(backupDir);
      await reader.readManifest();
      const userReader = await reader.openUser(CUID2_ID);
      await assert.rejects(() => userReader.readAccountData(), /is a symbolic link: refused/);
      const events = [];
      await assert.rejects(async () => { for await (const e of userReader.readEvents()) events.push(e); }, /not a directory of the backup/);
      assert.deepStrictEqual(events, []);

      // positive control: the operator may point the restore at a link to the backup
      const cleanDir = path.join(tmp, 'clean');
      await writeBackup(cleanDir);
      const rootLink = path.join(tmp, 'root-link');
      fs.symlinkSync(cleanDir, rootLink);
      const linkedReader = createFilesystemBackupReader(rootLink);
      await linkedReader.readManifest();
      const linkedUser = await linkedReader.openUser(CUID2_ID);
      assert.deepStrictEqual((await collect(linkedUser.readAttachments())).map((a) => [a.fileId, a.eventId, a.data]), [['file-ref', 'evt1', 'referenced']]);
      assert.ok(await linkedUser.readAccountData());
    });
  });
});

// The platform's name -> core rows, as a core of a multi-core platform (or
// a single core) sees them; `claimRefused` answers a claim as lost to
// another core (one that took the name after the check). `uniqueOwners`: the
// owner (storage form) of unique values, keyed `<field>/<value>`.
function fakeCoreRouting (writes, { coreId = 'core-a', isSingleCore = false, rows = {}, claimRefused = false, hashFor = (field, value) => value, uniqueOwners = {} } = {}) {
  return {
    coreId,
    isSingleCore,
    rows,
    hashFor,
    async getUsersUniqueField (field, value) { return uniqueOwners[field + '/' + value] ?? null; },
    // As the platform in cleartext mode: an email row of another spelling
    // (case, surrounding spaces) holds the same address.
    async isUniqueValueHeldByAnother (owner, field, value) {
      const exact = await this.getUsersUniqueField(field, value);
      if (exact != null && exact !== owner) return true;
      if (field !== 'email') return false;
      const norm = (v) => v.trim().toLowerCase();
      return Object.entries(uniqueOwners).some(([key, holder]) => key.startsWith('email/') && norm(key.slice('email/'.length)) === norm(value) && holder !== owner);
    },
    async getUserCore (username) { return rows[username] ?? null; },
    async setUserCore (username, id) { writes.push('routing.set:' + username + '=' + id); rows[username] = id; },
    async setUserCoreIfNotExists (username, id) {
      if (claimRefused) { rows[username] = 'core-c'; return false; }
      writes.push('routing.claim:' + username + '=' + id);
      if (rows[username] == null) rows[username] = id;
      return rows[username] === id;
    },
    async deleteUserCoreIfValue (username, id) {
      if (rows[username] !== id) return false;
      writes.push('routing.release:' + username);
      delete rows[username];
      return true;
    }
  };
}

// This core's record of erasures in progress, with the store's compare-and-set.
function fakeErasures (records) {
  const store = new Map(records.map((r) => [r.userId, structuredClone(r)]));
  return {
    store,
    async get (userId) { return store.has(userId) ? structuredClone(store.get(userId)) : null; },
    async claim (userId, updatedAt, at) {
      const r = store.get(userId);
      if (r == null || r.updatedAt !== updatedAt) return false;
      r.updatedAt = at;
      return true;
    },
    async delete (userId) { store.delete(userId); },
    async insertIfAbsent (row) {
      if (store.has(row.userId)) return false;
      store.set(row.userId, structuredClone(row));
      return true;
    }
  };
}

/** An erasure of `validname` that stopped an hour ago after two steps. */
function stoppedErasure () {
  const startedAt = Date.now() - 3600000;
  return { userId: CUID2_ID, username: 'validname', trigger: 'date', startedAt, updatedAt: startedAt + 1000, doneSteps: ['runTeardownSteps', 'deleteUserFiles'], seriesNamespaces: null, attempts: 1, lastError: 'deleteHFData: unreachable' };
}

/**
 * `reader`, whose account reads go to `failing(userId)` from the second open
 * of an account on: the restore's check before anything is written (the
 * first open) reads the backup as it is.
 */
function failingAfterCheck (reader, failing) {
  const opens = new Map();
  return {
    ...reader,
    async openUser (userId) {
      const n = (opens.get(userId) ?? 0) + 1;
      opens.set(userId, n);
      return n > 1 ? await failing(userId) : await reader.openUser(userId);
    }
  };
}

/** A users index that holds what the restore adds. */
function statefulIndex (o) {
  const byName = new Map();
  o.usersLocalIndex.addUser = async (username, userId) => { byName.set(username, userId); };
  o.usersLocalIndex.getUserId = async (username) => byName.get(username) ?? null;
  o.usersLocalIndex.getAllByUsernameMap = async () => byName;
  o.usersLocalIndex.deleteById = async (userId) => {
    for (const [name, id] of byName) if (id === userId) byName.delete(name);
  };
}

describe('[RXCR] restore on a multi-core platform: accounts routed to another core', function () {
  const users = [{ userId: CUID1_ID, username: 'firstuser' }, { userId: CUID2_ID, username: 'validname' }];

  it('[RXCR6] an account routed to another core refuses a whole restore before anything is written, a single-account one even with overwrite; --skip-conflicts skips it', async function () {
    const { o, writes } = makeOrchestrator();
    o.coreRouting = fakeCoreRouting(writes, { rows: { validname: 'core-b' } });
    await assert.rejects(() => o.restoreAllUsers(makeReader(users), { skipPlatform: true }),
      /Restore aborted: 1 conflict\(s\): validname \(username "validname" is routed to core "core-b" \(this core is "core-a"\)\)\. Restore it on that core.*Nothing was restored/);
    assert.deepStrictEqual(writes, []);
    await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader(users), { overwrite: true }),
      /User validname cannot be restored on this core: username "validname" is routed to core "core-b".*Nothing was restored/);
    assert.deepStrictEqual(writes, []);

    const report = await o.restoreAllUsers(makeReader(users), { skipPlatform: true, skipConflicts: true, deleteOnSuccess: true });
    assert.deepStrictEqual(report.restored, [users[0]]);
    assert.deepStrictEqual(report.skipped, [users[1]]);
    assert.deepStrictEqual(report.conflicts.map((c) => [c.username, c.kind]), [['validname', 'other-core']]);
    assert.ok(writes.includes('routing.claim:firstuser=core-a'), 'the restored account is routed here');
    assert.ok(!writes.some((w) => w.includes('validname')), JSON.stringify(writes));
  });

  it('[RXCR7] a name another core claims after the check refuses that account\'s restore before its data is written', async function () {
    const { o, writes } = makeOrchestrator();
    o.coreRouting = fakeCoreRouting(writes, { claimRefused: true });
    await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader(users), { overwrite: true }),
      /User validname cannot be restored on this core: username "validname" is routed to core "core-c".*Nothing was restored for this account/);
    assert.deepStrictEqual(writes, []);
  });

  it('[RXCR8] a single core routes the restored account to itself, whatever an earlier row says', async function () {
    const { o, writes } = makeOrchestrator();
    o.coreRouting = fakeCoreRouting(writes, { coreId: 'single', isSingleCore: true, rows: { validname: 'renamed-core' } });
    await o.restoreUser(CUID2_ID, makeReader(users), { overwrite: true });
    assert.ok(writes.includes('usersIndex.addUser'));
    assert.strictEqual(o.coreRouting.rows.validname, 'single');
  });

  it('[RXCR9] a unique value of the platform rows held by another account is kept by its holder and counted', async function () {
    const { o, writes } = makeOrchestrator();
    o.platformDB = {
      async setUserUniqueFieldIfNotExists (username, field, value) { writes.push('platform.unique:' + value); return value !== 'taken@example.com'; },
      async setUserIndexedField (username, field) { writes.push('platform.indexed:' + field); },
      async getAllCoreInfos () { return []; }
    };
    const warnings = [];
    o.logger = { info () {}, warn (msg) { warnings.push(msg); }, error () {} };
    const rows = [
      { username: 'firstuser', field: 'email', value: 'taken@example.com', isUnique: true },
      { username: 'firstuser', field: 'email', value: 'free@example.com', isUnique: true },
      { username: 'firstuser', field: 'language', value: 'en', isUnique: false }
    ];
    const report = await o.restoreAllUsers(makeReaderWithPlatform([users[0]], { platformRows: rows }));
    assert.strictEqual(report.uniqueValuesLost, 1);
    assert.deepStrictEqual(writes.filter((w) => w.startsWith('platform.')), ['platform.unique:taken@example.com', 'platform.unique:free@example.com', 'platform.indexed:language']);
    assert.ok(warnings.some((w) => /1 unique value\(s\) held by another account \(fields: email; of restored accounts: firstuser\): kept by their holder/.test(w)), JSON.stringify(warnings));
  });

  it('[RXCR10] a name another core claims after the check puts the withdrawn erasure back as it was: it resumes where it stopped', async function () {
    const { o, writes } = makeOrchestrator();
    o.coreRouting = fakeCoreRouting(writes, { claimRefused: true });
    const stopped = stoppedErasure();
    o.erasures = fakeErasures([stopped]);
    o.staleErasureMs = 60000;
    await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader(users), { overwrite: true }), /routed to core "core-c".*Nothing was restored for this account/);
    assert.deepStrictEqual(writes, []);
    assert.deepStrictEqual(o.erasures.store.get(CUID2_ID), stopped, 'its done steps and last update kept');

    // A failure once the account's data is being written: every step again.
    const { o: late, writes: lateWrites } = makeOrchestrator();
    late.coreRouting = fakeCoreRouting(lateWrites);
    late.erasures = fakeErasures([stopped]);
    late.staleErasureMs = 60000;
    const failing = failingAfterCheck(makeReader(users), async () => { throw new Error('backup unreadable'); });
    await assert.rejects(() => late.restoreUser(CUID2_ID, failing, { overwrite: true }), /backup unreadable/);
    const rearmed = late.erasures.store.get(CUID2_ID);
    assert.deepStrictEqual(rearmed.doneSteps, []);
    assert.strictEqual(rearmed.updatedAt, stopped.updatedAt);
  });

  it('[RXCR11] a routing row the restore wrote is removed when the account fails, before or after it is indexed; it stays when it was there', async function () {
    const { o, writes } = makeOrchestrator();
    o.coreRouting = fakeCoreRouting(writes);
    o.usersLocalIndex.addUser = async () => { throw new Error('index refused'); };
    await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader(users)), /index refused/);
    assert.deepStrictEqual(writes, ['routing.claim:validname=core-a', 'routing.release:validname']);
    assert.strictEqual(o.coreRouting.rows.validname, undefined);

    const indexed = makeOrchestrator();
    indexed.o.coreRouting = fakeCoreRouting(indexed.writes);
    statefulIndex(indexed.o);
    // the account's data fails after it is indexed: the account is cleared and
    // its index entry released, so the row this restore wrote goes too
    const failing = failingAfterCheck(makeReader(users), async () => ({ readStreams () { throw new Error('backup unreadable'); } }));
    await assert.rejects(() => indexed.o.restoreUser(CUID2_ID, failing), /backup unreadable/);
    assert.strictEqual(await indexed.o.usersLocalIndex.getUserId('validname'), null, 'the index entry is released');
    assert.strictEqual(indexed.o.coreRouting.rows.validname, undefined, 'the row this restore wrote is removed');

    // the backup refuses the account (opened before it is indexed): nothing indexed, the row removed
    const refused = makeOrchestrator();
    refused.o.coreRouting = fakeCoreRouting(refused.writes);
    statefulIndex(refused.o);
    const refusing = failingAfterCheck(makeReader(users), async () => { throw new Error('backup refused'); });
    await assert.rejects(() => refused.o.restoreUser(CUID2_ID, refusing), /backup refused/);
    assert.ok(!refused.writes.includes('usersIndex.addUser'), 'not indexed');
    assert.strictEqual(refused.o.coreRouting.rows.validname, undefined, 'the row this restore wrote is removed');

    const found = makeOrchestrator();
    found.o.coreRouting = fakeCoreRouting(found.writes, { rows: { validname: 'core-a' } });
    found.o.usersLocalIndex.addUser = async () => { throw new Error('index refused'); };
    await assert.rejects(() => found.o.restoreUser(CUID2_ID, makeReader(users)), /index refused/);
    assert.strictEqual(found.o.coreRouting.rows.validname, 'core-a', 'a row found there is not this restore\'s');
  });

  it('[RXCR12] a whole restore writes the platform rows of the accounts it restores only: a skipped account, or one the backup holds without restoring it, keeps its rows', async function () {
    const { o, writes } = makeOrchestrator();
    o.coreRouting = fakeCoreRouting(writes, { rows: { validname: 'core-b' }, hashFor: (field, value) => 'tok-' + value });
    o.platformDB = {
      async setUserUniqueFieldIfNotExists (owner, field, value) { writes.push('platform.unique:' + owner + ':' + value); return value !== 'taken@example.com'; },
      async setUserIndexedField (owner, field) { writes.push('platform.indexed:' + owner + ':' + field); },
      async getAllCoreInfos () { return [{ id: 'core-a', available: true }]; }
    };
    const warnings = [];
    o.logger = { info () {}, warn (msg) { warnings.push(msg); }, error () {} };
    const platformRows = [
      { username: 'tok-firstuser', field: 'email', value: 'first@example.com', isUnique: true },
      { username: 'tok-firstuser', field: 'email', value: 'taken@example.com', isUnique: true },
      { key: 'user-indexed/language/firstuser', value: 'en' }, // a v1 row: the name in clear
      { username: 'tok-validname', field: 'email', value: 'valid@example.com', isUnique: true },
      { username: 'tok-validname', field: 'language', value: 'fr', isUnique: false },
      { username: 'tok-elsewhere', field: 'email', value: 'else@example.com', isUnique: true }
    ];
    const serverMappings = [{ username: 'firstuser' }, { username: 'validname' }, { username: 'elsewhere' }];
    const report = await o.restoreAllUsers(makeReaderWithPlatform(users, { platformRows, serverMappings }), { skipConflicts: true, deleteOnSuccess: true });
    assert.deepStrictEqual(report.restored, [users[0]]);
    assert.deepStrictEqual(report.skipped, [users[1]]);
    assert.deepStrictEqual(writes.filter((w) => w.startsWith('platform.')), [
      'platform.unique:tok-firstuser:first@example.com',
      'platform.unique:tok-firstuser:taken@example.com',
      'platform.indexed:firstuser:language'
    ]);
    assert.ok(!writes.some((w) => /validname|elsewhere/.test(w)), JSON.stringify(writes));
    assert.strictEqual(o.coreRouting.rows.validname, 'core-b');
    assert.strictEqual(report.uniqueValuesLost, 1);
    assert.ok(warnings.some((w) => /\(fields: email; of restored accounts: firstuser\)/.test(w)), JSON.stringify(warnings));
  });

  it('[RXCR13] on a single core a row naming another core id is rewritten with a warning; other cores listed by the platform store are warned about once', async function () {
    const { o, writes } = makeOrchestrator();
    const warnings = [];
    o.logger = { info () {}, warn (msg) { warnings.push(msg); }, error () {} };
    o.coreRouting = fakeCoreRouting(writes, { coreId: 'single', isSingleCore: true, rows: { firstuser: 'core-b' } });
    o.platformDB = { async getAllCoreInfos () { return [{ id: 'single' }, { id: 'core-b', available: true }, { id: 'core-old', available: false }]; } };
    await o.restoreAllUsers(makeReader(users), { skipPlatform: true });
    assert.strictEqual(o.coreRouting.rows.firstuser, 'single');
    assert.strictEqual(o.coreRouting.rows.validname, 'single');
    assert.ok(warnings.some((w) => /Restoring user firstuser: its routing row named core "core-b"/.test(w)), JSON.stringify(warnings));
    assert.strictEqual(warnings.filter((w) => /lists other available cores \(core-b\)/.test(w)).length, 1, JSON.stringify(warnings));
  });

  it('[RXCR14] an account with a conflict on this core and a routing row naming another core is listed once', async function () {
    const { o, writes } = makeOrchestrator();
    o.coreRouting = fakeCoreRouting(writes, { rows: { validname: 'core-b' } });
    o.usersLocalIndex.getUsername = async (userId) => userId === CUID2_ID ? 'formername' : null;
    await assert.rejects(() => o.restoreAllUsers(makeReader(users), { skipPlatform: true }),
      /Restore aborted: 1 conflict\(s\): validname \(userId "[^"]+" already registered as "formername"\)\. Nothing was restored/);
    assert.deepStrictEqual(writes, []);
  });
});

describe('[RXPR] restore: the platform rows of a single-account restore, and the emails another account holds', function () {
  const users = [{ userId: CUID1_ID, username: 'firstuser' }, { userId: CUID2_ID, username: 'validname' }];

  before(async function () { await require('business/src/system-streams/index.ts').init(); });

  // A platform store recording its row writes; a unique value in `taken` is
  // held by another account.
  function rowStore (writes, taken = new Set()) {
    return {
      async setUserUniqueFieldIfNotExists (owner, field, value) { writes.push(`unique:${owner}:${field}:${value}`); return !taken.has(value); },
      async setUserIndexedField (owner, field, value) { writes.push(`indexed:${owner}:${field}:${value}`); },
      async getAllCoreInfos () { return []; }
    };
  }
  const rowWrites = (writes) => writes.filter((w) => /^(unique|indexed):/.test(w));

  function emailEvent (value, status, extra = {}) {
    return { id: 'e-' + value, streamIds: [':_emails:'], type: 'email/multiple', content: { value, primary: false, status }, ...extra };
  }

  function recordingLogger () {
    const warnings = [];
    return { warnings, logger: { info () {}, warn (msg) { warnings.push(msg); }, error () {} } };
  }

  it('[RXCR15] a single-account restore of a whole backup writes the account\'s own rows of the backup; a value another account holds stays with it; the other accounts\' rows are neither written nor checked', async function () {
    const { o, writes } = makeOrchestrator();
    const { warnings, logger } = recordingLogger();
    o.logger = logger;
    o.coreRouting = fakeCoreRouting(writes, { hashFor: (field, value) => 'tok-' + value });
    o.platformDB = rowStore(writes, new Set(['taken@example.com']));
    const platformRows = [
      { username: 'tok-validname', field: 'email', value: 'valid@example.com', isUnique: true },
      { username: 'tok-validname', field: 'email', value: 'taken@example.com', isUnique: true },
      { username: 'tok-validname', field: 'language', value: 'fr', isUnique: false },
      { username: 'tok-firstuser', field: 'email', value: 'first@example.com', isUnique: true },
      // A name this platform reserves: refuses a whole restore, not this one.
      { username: 'access', field: 'language', value: 'en', isUnique: false }
    ];
    const report = await o.restoreUser(CUID2_ID, makeReaderWithPlatform(users, { platformRows }));
    assert.deepStrictEqual(rowWrites(writes), [
      'unique:tok-validname:email:valid@example.com',
      'unique:tok-validname:email:taken@example.com',
      'indexed:tok-validname:language:fr'
    ]);
    assert.strictEqual(report.uniqueValuesLost, 1);
    assert.ok(warnings.some((w) => /1 unique value\(s\) held by another account \(fields: email; of restored accounts: validname\)/.test(w)), JSON.stringify(warnings));

    // skipPlatform: none written.
    const { o: none, writes: noneWrites } = makeOrchestrator();
    none.platformDB = rowStore(noneWrites);
    await none.restoreUser(CUID2_ID, makeReaderWithPlatform(users, { platformRows }), { skipPlatform: true });
    assert.deepStrictEqual(rowWrites(noneWrites), []);
  });

  it('[RXCR16] an account the backup has no platform rows of gets the rows its registration writes, from the account as restored: indexed fields, its email and its verified addresses', async function () {
    // Hashed mode lowercases an address before hashing it.
    const hashFor = (field, value) => field === 'username' ? 'tok-' + value : 'h-' + value.toLowerCase();
    const events = [
      emailEvent('valid@example.com', 'verified', { content: { value: 'valid@example.com', primary: true, status: 'verified' } }),
      // The primary spelled otherwise: the same row in hashed mode, counted once.
      emailEvent('Valid@Example.com', 'verified'),
      emailEvent('second@example.com', 'verified'),
      emailEvent('taken@example.com', 'verified'),
      emailEvent('pending@example.com', 'pending'),
      emailEvent('former@example.com', 'verified', { headId: 'e-second@example.com' }),
      emailEvent('trashed@example.com', 'verified', { trashed: true }),
      emailEvent('deleted@example.com', 'verified', { deleted: 1700000000 }),
      { id: 'e-note', streamIds: ['diary'], type: 'note/txt', content: 'not an email' }
    ];
    const reader = makeReader(users, makeUserReader({ events }));
    // `username` is an account field but not an indexed one: registration writes no row for it.
    const fields = { email: 'valid@example.com', language: 'fr', username: 'validname' };

    for (const restore of [
      (o) => o.restoreUser(CUID2_ID, reader),
      (o) => o.restoreAllUsers({ ...reader, async readManifest () { return { formatVersion: 1, backupType: 'full', users: [users[1]] }; } })
    ]) {
      const { o, writes } = makeOrchestrator();
      o.coreRouting = fakeCoreRouting(writes, { hashFor });
      o.platformDB = rowStore(writes, new Set(['h-taken@example.com']));
      o.accountFields[CUID2_ID] = fields;
      const report = await restore(o);
      const rows = rowWrites(writes);
      assert.deepStrictEqual(rows.filter((w) => w.startsWith('unique:')).sort(), [
        'unique:tok-validname:email:h-second@example.com',
        'unique:tok-validname:email:h-taken@example.com',
        'unique:tok-validname:email:h-valid@example.com'
      ], JSON.stringify(rows));
      assert.ok(rows.includes('indexed:tok-validname:language:fr'), JSON.stringify(rows));
      assert.ok(rows.includes('indexed:tok-validname:invitationToken:no-token'), 'an absent field with a default: ' + JSON.stringify(rows));
      assert.ok(rows.every((w) => w.startsWith('unique:tok-validname:') || w.startsWith('indexed:tok-validname:')), JSON.stringify(rows));
      assert.ok(!rows.some((w) => /:username:/.test(w)), 'no username row, as registration: ' + JSON.stringify(rows));
      assert.strictEqual(report.uniqueValuesLost, 1);
    }
  });

  it('[RXCR17] a restored account whose stored email another account holds now is listed in the report, with a warning', async function () {
    for (const whole of [true, false]) {
      const { o, writes } = makeOrchestrator();
      const { warnings, logger } = recordingLogger();
      o.logger = logger;
      o.coreRouting = fakeCoreRouting(writes, { uniqueOwners: { 'email/first@example.com': 'firstuser', 'email/valid@example.com': 'holder' } });
      o.accountFields[CUID1_ID] = { email: 'first@example.com' };
      o.accountFields[CUID2_ID] = { email: 'valid@example.com' };
      const report = whole
        ? await o.restoreAllUsers(makeReader(users), { skipPlatform: true })
        : await o.restoreUser(CUID2_ID, makeReader(users));
      assert.deepStrictEqual(report.emailsHeldElsewhere, [users[1]]);
      assert.ok(warnings.some((w) => w === 'The email of validname is held by another account: password reset will not send to it until the account\'s email is changed'), JSON.stringify(warnings));
      assert.ok(!warnings.some((w) => w.includes('firstuser')), JSON.stringify(warnings));
    }
  });

  it('[RXCR21] a failed lookup of a restored account\'s email is a warning: the restore completes', async function () {
    const { o, writes } = makeOrchestrator();
    const { warnings, logger } = recordingLogger();
    o.logger = logger;
    o.coreRouting = fakeCoreRouting(writes);
    o.coreRouting.getUsersUniqueField = async () => { throw new Error('platform store unreachable'); };
    o.accountFields[CUID2_ID] = { email: 'valid@example.com' };
    const report = await o.restoreUser(CUID2_ID, makeReader(users));
    assert.deepStrictEqual(report.restored, [users[1]]);
    assert.deepStrictEqual(report.emailsHeldElsewhere, []);
    assert.ok(warnings.some((w) => w === 'The email of validname could not be checked against the platform rows (platform store unreachable)'), JSON.stringify(warnings));
  });

  it('[RXCR23] in cleartext mode, a restored account is listed when another account holds another spelling of its email', async function () {
    const { o, writes } = makeOrchestrator();
    o.logger = recordingLogger().logger;
    // Cleartext rows: keyed by the address as written; the account holds its own spelling.
    o.coreRouting = fakeCoreRouting(writes, { uniqueOwners: { 'email/Valid@Example.com': 'validname', 'email/valid@example.com': 'holder' } });
    o.accountFields[CUID2_ID] = { email: 'Valid@Example.com' };
    const report = await o.restoreUser(CUID2_ID, makeReader(users));
    assert.deepStrictEqual(report.emailsHeldElsewhere, [users[1]]);
  });

  it('[RXCR25] a single-account restore of a single-account backup writes the account\'s SSO bindings with its rows; a binding another account holds stays with it; an entry that is not a binding is not written', async function () {
    const bindings = [
      { field: 'sso-acme', value: 'sub-1' },
      { field: 'sso-other', value: 'sub-taken' },
      // Not bindings: a backup must not write another unique value this way.
      { field: 'email', value: 'smuggled@example.com' },
      { field: 'sso-', value: 'no-provider' },
      { field: 'sso-acme', value: '' }
    ];
    const userReader = { ...makeUserReader(), async * readSsoBindings () { for (const b of bindings) yield b; } };
    const { o, writes } = makeOrchestrator();
    const { warnings, logger } = recordingLogger();
    o.logger = logger;
    o.coreRouting = fakeCoreRouting(writes, { hashFor: (field, value) => field === 'username' ? 'tok-' + value : value });
    o.platformDB = rowStore(writes, new Set(['sub-taken']));
    o.accountFields[CUID2_ID] = { email: 'valid@example.com', language: 'fr' };
    const report = await o.restoreUser(CUID2_ID, makeReader(users, userReader));
    const unique = rowWrites(writes).filter((w) => w.startsWith('unique:'));
    assert.deepStrictEqual(unique.sort(), [
      'unique:tok-validname:email:valid@example.com',
      'unique:tok-validname:sso-acme:sub-1',
      'unique:tok-validname:sso-other:sub-taken'
    ], JSON.stringify(unique));
    assert.strictEqual(report.uniqueValuesLost, 1, 'the binding another account holds');
    assert.ok(warnings.some((w) => /3 SSO binding\(s\) of user .* are not SSO bindings \(malformed\): not restored/.test(w)), JSON.stringify(warnings));

    // A whole backup has the account's platform rows: those are written, the
    // bindings file is not read for its rows.
    const { o: whole, writes: wholeWrites } = makeOrchestrator();
    whole.coreRouting = fakeCoreRouting(wholeWrites, { hashFor: (field, value) => field === 'username' ? 'tok-' + value : value });
    whole.platformDB = rowStore(wholeWrites);
    const platformRows = [{ username: 'tok-validname', field: 'sso-acme', value: 'sub-current', isUnique: true }];
    await whole.restoreUser(CUID2_ID, { ...makeReaderWithPlatform(users, { platformRows }), async openUser () { return userReader; } });
    assert.deepStrictEqual(rowWrites(wholeWrites), ['unique:tok-validname:sso-acme:sub-current']);
  });

  it('[RXCR26] in cleartext mode, a restore leaves to another account an email it holds in another case: no row written, counted', async function () {
    const { o, writes } = makeOrchestrator();
    o.logger = recordingLogger().logger;
    o.coreRouting = fakeCoreRouting(writes, { uniqueOwners: { 'email/VALID@example.com': 'holder' } });
    o.platformDB = rowStore(writes);
    const platformRows = [
      { username: 'validname', field: 'email', value: 'Valid@Example.com', isUnique: true },
      { username: 'validname', field: 'email', value: 'free@example.com', isUnique: true }
    ];
    const report = await o.restoreUser(CUID2_ID, makeReaderWithPlatform(users, { platformRows }));
    assert.deepStrictEqual(rowWrites(writes), ['unique:validname:email:free@example.com']);
    assert.strictEqual(report.uniqueValuesLost, 1);
  });

  it('[RXCR22] the register server mapping of a restored account never routes it to another core; a platform-only restore writes it as before', async function () {
    const platformRows = [{ username: 'validname', field: 'language', value: 'fr', isUnique: false }];
    const serverMappings = [{ username: 'validname' }];
    const storeWithCores = (writes, cores) => ({ ...rowStore(writes), async getAllCoreInfos () { return cores; } });

    // The platform's single available core is another one (this core is full).
    const { o, writes } = makeOrchestrator();
    const { warnings, logger } = recordingLogger();
    o.logger = logger;
    o.coreRouting = fakeCoreRouting(writes);
    o.platformDB = storeWithCores(writes, [{ id: 'core-a', available: false }, { id: 'core-b', available: true }]);
    const report = await o.restoreUser(CUID2_ID, makeReaderWithPlatform(users, { platformRows, serverMappings }));
    assert.strictEqual(o.coreRouting.rows.validname, 'core-a', 'still routed to this core');
    assert.ok(!writes.includes('routing.set:validname=core-b'), JSON.stringify(writes));
    assert.ok(warnings.some((w) => /Register server mappings of the restored accounts not written: they name core "core-b"/.test(w)), JSON.stringify(warnings));
    assert.deepStrictEqual(report.extIdNamespaceSaltMismatch, []);

    // This core is the single available one: written (to this core).
    const { o: here, writes: hereWrites } = makeOrchestrator();
    here.coreRouting = fakeCoreRouting(hereWrites);
    here.platformDB = storeWithCores(hereWrites, [{ id: 'core-a', available: true }]);
    await here.restoreUser(CUID2_ID, makeReaderWithPlatform(users, { platformRows, serverMappings }));
    assert.ok(hereWrites.includes('routing.set:validname=core-a'), JSON.stringify(hereWrites));

    // A platform-only restore (no account restored here) writes the mapping as it did.
    const { o: only, writes: onlyWrites } = makeOrchestrator();
    only.coreRouting = fakeCoreRouting(onlyWrites);
    only.platformDB = storeWithCores(onlyWrites, [{ id: 'core-b', available: true }]);
    await only.restorePlatform(makeReaderWithPlatform(users, { platformRows, serverMappings }));
    assert.ok(onlyWrites.includes('routing.set:validname=core-b'), JSON.stringify(onlyWrites));
  });
});

describe('[RSFC] restore: an account whose import fails once written to is cleared', function () {
  const users = [{ userId: CUID1_ID, username: 'firstuser' }, { userId: CUID2_ID, username: 'validname' }];

  // An orchestrator whose account store fails (a full disk) for `failingId`,
  // after the account's events are imported; the clears it runs, by user id.
  function failingAfterEvents (failingId) {
    const { o, writes } = makeOrchestrator();
    statefulIndex(o);
    const errors = [];
    o.logger = { info () {}, warn () {}, error (msg) { errors.push(msg); } };
    o.userAccountStorage._importAll = async (userId) => {
      writes.push('account._importAll:' + userId);
      if (userId === failingId) throw new Error('ENOSPC: no space left on device');
    };
    const clears = [];
    const clearUserData = o._clearUserData.bind(o);
    o._clearUserData = async (user, userId, username) => {
      clears.push(userId);
      return await clearUserData(user, userId, username);
    };
    return { o, writes, errors, clears };
  }

  const events = [{ id: 'evt1', streamIds: ['s1'], type: 'note/txt', content: 'restored', time: 1 }];

  it('[RSFC1] what was written is cleared and the index entry released; the error is the import\'s', async function () {
    const { o, writes, errors, clears } = failingAfterEvents(CUID2_ID);
    await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader(users, makeUserReader({ events }))), /ENOSPC/);
    assert.ok(writes.indexOf('events.importAll') < writes.indexOf('account._importAll:' + CUID2_ID), 'failed after the events: ' + JSON.stringify(writes));
    assert.deepStrictEqual(clears, [CUID2_ID], 'cleared once, after the failure');
    assert.ok(writes.lastIndexOf('events.clearAll') > writes.indexOf('events.importAll'), JSON.stringify(writes));
    assert.strictEqual(await o.usersLocalIndex.getUserId('validname'), null, 'the index entry is released');
    assert.ok(errors.some((e) => /validname .*failed \(ENOSPC.*cleared and the account is removed from this core's index/.test(e)), JSON.stringify(errors));
  });

  it('[RSFC2] a failing cleanup is logged and does not hide the import\'s error', async function () {
    const { o, errors } = failingAfterEvents(CUID2_ID);
    o._clearUserData = async () => { throw new Error('database unreachable'); };
    await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader(users, makeUserReader({ events }))), /ENOSPC/);
    assert.ok(errors.some((e) => /ENOSPC.*clearing what was written for it failed too \(database unreachable\)/.test(e)), JSON.stringify(errors));
  });

  it('[RSFC3] an account already on this core (overwrite) is emptied and keeps its index entry; the accounts restored before stay', async function () {
    const { o, clears } = failingAfterEvents(CUID2_ID);
    // On this core before the restore; the index refuses a name it holds.
    const addUser = o.usersLocalIndex.addUser;
    await addUser('validname', CUID2_ID);
    o.usersLocalIndex.addUser = async (username, userId) => {
      if (await o.usersLocalIndex.getUserId(username) != null) throw new Error('already indexed');
      return await addUser(username, userId);
    };
    await assert.rejects(() => o.restoreAllUsers(makeReader(users, makeUserReader({ events })), { skipPlatform: true }), /ENOSPC/);
    // overwrite (the default of a whole restore): each account cleared before its import
    assert.deepStrictEqual(clears, [CUID1_ID, CUID2_ID, CUID2_ID]);
    assert.strictEqual(await o.usersLocalIndex.getUserId('firstuser'), CUID1_ID, 'the account restored before is kept');
    assert.strictEqual(await o.usersLocalIndex.getUserId('validname'), CUID2_ID, 'an account indexed before keeps its entry');
  });

  it('[RSFC4] an account on this core under another name (renamed since the backup) keeps its entry', async function () {
    const { o, clears } = failingAfterEvents(CUID2_ID);
    await o.usersLocalIndex.addUser('renamedname', CUID2_ID);
    o.usersLocalIndex.getUsername = async (userId) => {
      for (const [name, id] of await o.usersLocalIndex.getAllByUsernameMap()) if (id === userId) return name;
      return null;
    };
    await assert.rejects(() => o.restoreUser(CUID2_ID, makeReader(users, makeUserReader({ events })), { overwrite: true }), /ENOSPC/);
    assert.ok(clears.includes(CUID2_ID), 'the account is emptied');
    assert.strictEqual(await o.usersLocalIndex.getUserId('renamedname'), CUID2_ID, 'its entry under its current name stays');
  });
});
