/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global initTests, initCore, assert */

const path = require('path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('child_process');
const cuid = require('cuid');
const { childStorageEngineEnv } = require('test-helpers');
const { createFilesystemBackupReader, createFilesystemBackupWriter } = require('storages/interfaces/backup/index.ts');

const CLI = path.resolve(__dirname, '../../../bin/backup.js');
const REPO_ROOT = path.resolve(__dirname, '../../../');
const DNS = 'dns-record/';

function runCli (args) {
  const env = { ...process.env, ...childStorageEngineEnv() };
  delete env.PRYV_BACKUP_PASSPHRASE;
  const res = spawnSync('node', [CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 120000 });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function assertOk (res, what) {
  assert.strictEqual(res.status, 0, what + '\n' + res.stdout + res.stderr);
}

/**
 * [BKDN] bin/backup.js and the runtime DNS records of the platform store: a
 * whole-core backup carries them ("@" included, the ACME challenges left
 * out); a restore of a whole backup writes the ones the store lacks and keeps
 * the ones it holds.
 */
describe('[BKDN] bin/backup.js: the platform\'s DNS records, end to end', function () {
  this.timeout(300000);

  let platform, tmpDir;

  before(async function () {
    await initTests();
    await initCore();
    platform = await require('platform').getPlatform();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bkdn-'));
  });

  after(function () {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('[BKDN1] a whole-core backup holds them; restored into a store that lost them, "@" comes back with a new stamp and a live row is kept', async function () {
    const name = 'bkdn-' + cuid.slug().toLowerCase();
    const acme = '_acme-challenge.' + name;
    const apex = { mx: [{ priority: 10, exchange: 'mail.bkdn.example.net' }], caa: [{ flags: 0, tag: 'issue', value: 'letsencrypt.org' }], updatedAt: 1000 };
    const apexBefore = await platform.getDnsRecord('@');
    try {
      await platform.setDnsRecord('@', apex);
      await platform.setDnsRecord(name, { a: ['192.0.2.40'] });
      await platform.setDnsRecord(acme, { txt: ['bkdn-order'] });

      const dir = path.join(tmpDir, 'whole-core');
      assertOk(runCli(['--output', dir]), 'whole-core backup');
      const reader = createFilesystemBackupReader(dir);
      await reader.readManifest();
      const dnsRows = [];
      for await (const row of await reader.readPlatformData()) if (typeof row.key === 'string' && row.key.startsWith(DNS)) dnsRows.push(row);
      await reader.close();
      const keys = dnsRows.map((r) => r.key);
      assert.ok(keys.includes(DNS + '@'), JSON.stringify(keys));
      assert.ok(keys.includes(DNS + name), JSON.stringify(keys));
      assert.ok(!keys.includes(DNS + acme), 'no ACME challenge row');
      assert.deepStrictEqual(JSON.parse(dnsRows.find((r) => r.key === DNS + '@').value), apex);

      // The platform part of that backup alone (no account), restored by the
      // CLI into a store that lost "@" and holds another value of the name.
      const platformOnly = path.join(tmpDir, 'platform-only');
      const writer = createFilesystemBackupWriter(platformOnly, { compress: true });
      await writer.writePlatformData(dnsRows.filter((r) => r.key === DNS + '@' || r.key === DNS + name));
      await writer.writeManifest({ coreVersion: 'test', config: { engine: 'test' }, userManifests: [], backupType: 'full', backupTimestamp: Date.now(), scope: 'all' });
      await writer.close();
      await platform.deleteDnsRecord('@');
      await platform.setDnsRecord(name, { a: ['192.0.2.41'] });

      const before = Date.now();
      const restored = runCli(['--restore', platformOnly]);
      assertOk(restored, 'restore');
      assert.match(restored.stdout, /DNS records of the platform: 1 restored, 0 already present, 1 present with another value/);
      assert.match(restored.stdout, /restored: @/);
      const { updatedAt, ...apexRecords } = await platform.getDnsRecord('@');
      const { updatedAt: backedUpStamp, ...backedUpRecords } = apex;
      assert.deepStrictEqual(apexRecords, backedUpRecords);
      assert.ok(updatedAt >= before && updatedAt > backedUpStamp, 'the time of the restore (the SOA serial)');
      assert.deepStrictEqual(await platform.getDnsRecord(name), { a: ['192.0.2.41'] }, 'the live row kept');
    } finally {
      await platform.deleteDnsRecord(name).catch(() => {});
      await platform.deleteDnsRecord(acme).catch(() => {});
      if (apexBefore != null) await platform.setDnsRecord('@', apexBefore);
      else await platform.deleteDnsRecord('@').catch(() => {});
    }
  });
});
