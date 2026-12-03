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
const path = require('node:path');
const { BackupOrchestrator } = require('business/src/backup/BackupOrchestrator.ts');
const { RestoreOrchestrator } = require('business/src/backup/RestoreOrchestrator.ts');
const { createFilesystemBackupWriter } = require('storages/interfaces/backup/FilesystemBackupWriter.ts');
const { createFilesystemBackupReader } = require('storages/interfaces/backup/FilesystemBackupReader.ts');

const TEST_DIR = path.join('/tmp', 'backup-dnsb-' + process.pid);
const DNS = 'dns-record/';

// A PlatformDB with the calls the orchestrators make, its DNS rows stored as the engines store them.
function fakePlatformDB (userRows = []) {
  const store = new Map();
  const imported = [];
  return {
    store,
    imported,
    async exportAll () { return userRows; },
    async setUserUniqueFieldIfNotExists (username, field, value) { imported.push({ isUnique: true, field, username, value }); return true; },
    async setUserIndexedField (username, field, value) { imported.push({ isUnique: false, field, username, value }); },
    async getAllCoreInfos () { return []; },
    async getPlatformKv (key) { return store.get(key) ?? null; },
    async listPlatformKvEntries (prefix) {
      return [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value }));
    },
    async setDnsRecord (subdomain, records) { store.set(DNS + subdomain, JSON.stringify(records)); },
    async getDnsRecord (subdomain) {
      const v = store.get(DNS + subdomain);
      return v == null ? null : JSON.parse(v);
    }
  };
}

const APEX_ROW = { mx: [{ priority: 10, exchange: 'mail.example.net' }], caa: [{ flags: 0, tag: 'issue', value: 'letsencrypt.org' }], updatedAt: 1000 };
const WWW_ROW = { a: ['192.0.2.10'] };
const DOCS_ROW = { cname: 'docs.example.net' };

async function writeBackup (source) {
  const backup = Object.create(BackupOrchestrator.prototype);
  backup.platformDB = source;
  const writer = createFilesystemBackupWriter(TEST_DIR, { compress: true });
  await backup._backupPlatform(writer);
  await writer.writeManifest({ coreVersion: '2.0.0', config: { engine: 'test' }, userManifests: [], backupType: 'full', backupTimestamp: Date.now() });
  await writer.close();
}

function restorer (target, heldNames = []) {
  const restore = Object.create(RestoreOrchestrator.prototype);
  restore.logger = { info () {}, warn () {} };
  restore.platformDB = target;
  restore.coreRouting = {
    coreId: 'core-a',
    hashFor: (field, value) => value,
    async isUniqueValueHeldByAnother () { return false; },
    async isNameHeldByAccount (name) { return heldNames.includes(name); }
  };
  return restore;
}

async function readAndWrite (restore, accounts) {
  const reader = createFilesystemBackupReader(TEST_DIR);
  await reader.readManifest();
  const read = await restore._readPlatform(reader, () => false, accounts);
  const result = await restore._writePlatform(read);
  await reader.close();
  return { read, result };
}

describe('[DNSB] runtime DNS records through a platform backup and restore', function () {
  let source;

  beforeEach(async function () {
    source = fakePlatformDB([{ isUnique: true, field: 'email', username: 'tok-user', value: 'tok-email' }]);
    await source.setDnsRecord('@', APEX_ROW);
    await source.setDnsRecord('www', WWW_ROW);
    await source.setDnsRecord('docs', DOCS_ROW);
    await source.setDnsRecord('_acme-challenge', { txt: ['order-1'] });
    await source.setDnsRecord('_acme-challenge.www', { txt: ['order-2'] });
  });

  afterEach(function () {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('[DNSB1] the backup carries the rows as stored, "@" included, without the ACME challenges; a rebuilt store gets them back', async function () {
    await writeBackup(source);
    const reader = createFilesystemBackupReader(TEST_DIR);
    await reader.readManifest();
    const exported = [];
    for await (const row of await reader.readPlatformData()) if (typeof row.key === 'string' && row.key.startsWith(DNS)) exported.push(row);
    await reader.close();
    assert.deepStrictEqual(exported.map((r) => r.key).sort(), [DNS + '@', DNS + 'docs', DNS + 'www']);
    assert.strictEqual(exported.find((r) => r.key === DNS + '@').value, source.store.get(DNS + '@'), 'the value as stored');

    const target = fakePlatformDB();
    const before = Date.now();
    const { read, result } = await readAndWrite(restorer(target));
    assert.strictEqual(read.skipped, 0, 'not counted as unsupported keys');
    assert.deepStrictEqual(target.imported, [{ isUnique: true, field: 'email', username: 'tok-user', value: 'tok-email' }], 'the user rows, without the DNS rows');
    assert.deepStrictEqual(result.dnsRecords.written.sort(), ['@', 'docs', 'www']);
    assert.deepStrictEqual(await target.getDnsRecord('www'), WWW_ROW);
    assert.deepStrictEqual(await target.getDnsRecord('docs'), DOCS_ROW);
    const apex = await target.getDnsRecord('@');
    const { updatedAt, ...apexRecords } = apex;
    const { updatedAt: sourceStamp, ...sourceRecords } = APEX_ROW;
    assert.deepStrictEqual(apexRecords, sourceRecords);
    assert.ok(updatedAt >= before && updatedAt > sourceStamp, 'the bare domain\'s row carries the time of the restore (its SOA serial)');
    assert.strictEqual(await target.getDnsRecord('_acme-challenge'), null);
    assert.strictEqual(await target.getDnsRecord('_acme-challenge.www'), null);
  });

  it('[DNSB2] a live row is never replaced: same value kept, another value kept and reported; a name an account holds and a row the DNS would refuse are skipped', async function () {
    source.store.set(DNS + 'bad', JSON.stringify({ unknown: ['x'] }));
    source.store.set(DNS + 'broken', '{not json');
    source.store.set(DNS + 'alice', JSON.stringify({ a: ['192.0.2.20'] }));
    await writeBackup(source);

    const target = fakePlatformDB();
    await target.setDnsRecord('www', WWW_ROW);
    await target.setDnsRecord('@', { ...APEX_ROW, updatedAt: 5 }); // same records, another stamp
    await target.setDnsRecord('docs', { cname: 'elsewhere.example.net' });
    const { result } = await readAndWrite(restorer(target, ['alice']));
    const dns = result.dnsRecords;
    assert.deepStrictEqual(dns.written, []);
    assert.strictEqual(dns.kept, 2, 'www and "@" (its stamp is not compared)');
    assert.deepStrictEqual(dns.differing, ['docs']);
    assert.deepStrictEqual(await target.getDnsRecord('docs'), { cname: 'elsewhere.example.net' }, 'the live value stays');
    assert.strictEqual((await target.getDnsRecord('@')).updatedAt, 5, 'a kept "@" is not written');
    assert.deepStrictEqual(dns.skipped.map((s) => s.subdomain).sort(), ['alice', 'bad', 'broken']);
    assert.match(dns.skipped.find((s) => s.subdomain === 'alice').reason, /account holds/);
    for (const name of ['alice', 'bad', 'broken']) assert.strictEqual(target.store.get(DNS + name), undefined, name + ' not written');
  });

  it('[DNSB3] a restore of named accounts writes no DNS row', async function () {
    await writeBackup(source);
    const target = fakePlatformDB();
    const { read, result } = await readAndWrite(restorer(target), [{ username: 'tok-user' }]);
    assert.deepStrictEqual(read.dnsRecords, []);
    assert.deepStrictEqual(result.dnsRecords.written, []);
    assert.deepStrictEqual(await target.listPlatformKvEntries(DNS), []);
  });

  it('[DNSB4] a backup without DNS rows (an earlier release) restores none and leaves the live rows', async function () {
    const old = fakePlatformDB();
    await writeBackup(old);
    const target = fakePlatformDB();
    await target.setDnsRecord('www', WWW_ROW);
    const { result } = await readAndWrite(restorer(target));
    assert.deepStrictEqual(result.dnsRecords, { written: [], kept: 0, differing: [], skipped: [] });
    assert.deepStrictEqual(await target.getDnsRecord('www'), WWW_ROW);
  });
});
