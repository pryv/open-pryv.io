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
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * [RSPC] a backup holding what the import refuses (two live accesses with
 * one name, type and device name, a row repeated) is refused before anything
 * is cleared or written: `--overwrite` leaves the account on this core as it
 * was, and a platform restore restores no account, naming the refused ones.
 */

/* global initTests, initCore, getNewFixture, assert, cuid */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { getStorageLayer } = require('storage');
const { fromCallback } = require('utils');
const { childStorageEngineEnv } = require('test-helpers');
const RestoreOrchestrator = require('business/src/backup/RestoreOrchestrator.ts').default;
const { createFilesystemBackupReader } = require('storages/interfaces/backup/index.ts');

const CLI = path.resolve(__dirname, '../../../bin/backup.js');
const REPO_ROOT = path.resolve(__dirname, '../../../');

function runCli (args) {
  const env = { ...process.env, ...childStorageEngineEnv() };
  delete env.PRYV_BACKUP_PASSPHRASE;
  const res = spawnSync('node', [CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 90000 });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[RSPC] restore refused before anything is cleared or written', function () {
  this.timeout(300000);

  let storageLayer, tmpDir;
  const fixtures = [];

  before(async function () {
    await initTests();
    await initCore();
    storageLayer = await getStorageLayer();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-precheck-'));
  });

  after(async function () {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const f of fixtures) await f.clean();
  });

  /** An account with one stream, one event and two app accesses, backed up with bin/backup.js. */
  async function backedUpAccount () {
    const fx = getNewFixture();
    fixtures.push(fx);
    const username = uniqueName('rspc', 20);
    const fu = await fx.user(username);
    const streamId = 'rspc-' + cuid().slice(-10);
    const stream = await fu.stream({ id: streamId, name: 'RSPC ' + streamId });
    await stream.event({ type: 'note/txt', content: 'in the backup' });
    const accessA = await fu.access({ type: 'app', name: 'rspc-a', permissions: [{ streamId, level: 'read' }] });
    const accessB = await fu.access({ type: 'app', name: 'rspc-b', permissions: [{ streamId, level: 'read' }] });
    const dir = path.join(tmpDir, username);
    const res = runCli(['--output', dir, '--user', username]);
    assert.strictEqual(res.status, 0, 'backup\n' + res.stdout + res.stderr);
    return { id: fu.attrs.id, username, streamId, dir, stream, accessIds: [accessA.attrs.id, accessB.attrs.id] };
  }

  /** Rewrites the `name` file(s) (streams, accesses) of `u`'s backup, line by line, listing them again in their run's file table. */
  function rewriteBackup (u, name, change) {
    const re = new RegExp('(^|/)' + name + '\\.jsonl(\\.gz)?$');
    const files = fs.readdirSync(u.dir, { recursive: true }).map(String).filter((f) => re.test(f.split(path.sep).join('/')));
    assert.ok(files.length > 0, name + ' file of the backup');
    for (const f of files) {
      const file = path.join(u.dir, f);
      const gz = f.endsWith('.gz');
      const text = gz ? zlib.gunzipSync(fs.readFileSync(file)).toString('utf8') : fs.readFileSync(file, 'utf8');
      const items = text.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
      const out = Buffer.from(change(items).map((i) => JSON.stringify(i)).join('\n') + '\n', 'utf8');
      fs.writeFileSync(file, gz ? zlib.gzipSync(out) : out);
      const parts = f.split(path.sep);
      const [runDir, rel] = parts[0] === 'incrementals' ? [path.join(u.dir, parts[0], parts[1]), parts.slice(2).join('/')] : [u.dir, parts.join('/')];
      const manifestPath = path.join(runDir, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const bytes = fs.readFileSync(path.join(runDir, ...rel.split('/')));
      const entry = manifest.integrity.files.find((e) => e.path === rel);
      entry.size = bytes.length;
      entry.sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    }
  }

  /** The second app access of the backup gets the first one's name: a legacy pair. */
  function makeAccessPair (u) {
    rewriteBackup(u, 'accesses', (items) => {
      const a = items.find((i) => i.id === u.accessIds[0]);
      const b = items.find((i) => i.id === u.accessIds[1]);
      assert.ok(a != null && b != null, 'both accesses in the backup');
      b.name = a.name;
      b.type = a.type;
      b.deviceName = a.deviceName;
      return items;
    });
  }

  async function ids (u, collection) {
    return (await fromCallback((cb) => storageLayer[collection].exportAll({ id: u.id }, cb))).map((r) => r.id).sort();
  }

  async function eventIds (u) {
    return (await fromCallback((cb) => storageLayer.events.exportAll({ id: u.id }, cb))).map((e) => e.id).sort();
  }

  async function snapshot (u) {
    return { streams: await ids(u, 'streams'), accesses: await ids(u, 'accesses'), events: await eventIds(u) };
  }

  async function orchestrator () {
    const o = await new RestoreOrchestrator().init();
    o.logger = { debug () {}, info () {}, warn () {}, error () {} };
    return o;
  }

  it('[RSPC1] --overwrite of an account whose backup holds two live accesses with one name is refused naming both, the account left as it was', async function () {
    const u = await backedUpAccount();
    makeAccessPair(u);
    // Changed since the backup: what an overwrite would have removed.
    await u.stream.event({ type: 'note/txt', content: 'after the backup' });
    const before = await snapshot(u);
    const o = await orchestrator();
    await assert.rejects(o.restoreUser(u.id, createFilesystemBackupReader(u.dir), { overwrite: true, skipPlatform: true }), (err) => {
      assert.match(err.message, /before anything was cleared or written/);
      assert.ok(err.message.includes(u.accessIds[0]) && err.message.includes(u.accessIds[1]), err.message);
      assert.match(err.message, /rename or delete one access of the pair/);
      return true;
    });
    assert.deepStrictEqual(await snapshot(u), before, 'the account is left as it was');
  });

  it('[RSPC2] a platform restore of several accounts restores none when one is refused, and names it', async function () {
    const good = await backedUpAccount();
    const bad = await backedUpAccount();
    makeAccessPair(bad);
    await good.stream.event({ type: 'note/txt', content: 'after the backup' });
    const goodBefore = await snapshot(good);
    const badBefore = await snapshot(bad);
    const readers = [good, bad].map((u) => createFilesystemBackupReader(u.dir));
    const manifests = [];
    for (const r of readers) manifests.push(await r.readManifest());
    const reader = {
      async readManifest () { return { ...manifests[0], users: manifests.flatMap((m) => m.users) }; },
      async openUser (userId) { return readers[userId === good.id ? 0 : 1].openUser(userId); },
      async * readPlatformData () {},
      async * readServerMappings () {}
    };
    const o = await orchestrator();
    await assert.rejects(o.restoreAllUsers(reader, { overwrite: true, skipPlatform: true }), (err) => {
      assert.ok(err.message.includes(`user ${bad.username} (${bad.id})`), err.message);
      assert.ok(!err.message.includes(good.username), 'the account restorable is not named: ' + err.message);
      return true;
    });
    assert.deepStrictEqual(await snapshot(good), goodBefore, 'no account cleared or written');
    assert.deepStrictEqual(await snapshot(bad), badBefore);
  });

  it('[RSPC3] a stream repeated in the backup is refused naming its id, the account left as it was', async function () {
    const u = await backedUpAccount();
    rewriteBackup(u, 'streams', (items) => items.concat(items.filter((s) => s.id === u.streamId)));
    const before = await snapshot(u);
    const o = await orchestrator();
    await assert.rejects(o.restoreUser(u.id, createFilesystemBackupReader(u.dir), { overwrite: true, skipPlatform: true }),
      (err) => err.message.includes('streams: id(s) repeated in the backup: ' + u.streamId));
    assert.deepStrictEqual(await snapshot(u), before);
  });

  it('[RSPC4] a backup without such rows restores with --overwrite (the check refuses nothing else)', async function () {
    const u = await backedUpAccount();
    const o = await orchestrator();
    const backedUp = await eventIds(u);
    const later = await u.stream.event({ type: 'note/txt', content: 'after the backup' });
    const report = await o.restoreUser(u.id, createFilesystemBackupReader(u.dir), { overwrite: true, skipPlatform: true });
    assert.deepStrictEqual(report.restored.map((r) => r.userId), [u.id]);
    const restored = await eventIds(u);
    assert.ok(!restored.includes(later.attrs.id), 'replaced by the backup\'s data');
    assert.deepStrictEqual(restored, backedUp);
  });
});
