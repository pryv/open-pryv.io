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
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const yaml = require('js-yaml');
const cuid = require('cuid');

const CLI = path.resolve(__dirname, '../../../bin/dns-records.js');

function runCli (args) {
  // Spawn the CLI as a child process so it exercises the real boiler + rqlite path.
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv() },
    encoding: 'utf8',
    timeout: 30000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[DNSCLI] bin/dns-records.js CLI', () => {
  let platform;
  let tmpDir;

  before(async function () {
    this.timeout(30000);
    await initTests();
    await initCore();
    const { getPlatform } = require('platform');
    platform = await getPlatform();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns-cli-'));
  });

  after(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function cleanupSubdomains (subs) {
    for (const s of subs) {
      await platform.deleteDnsRecord(s).catch(() => {});
    }
  }

  it('[DC01] --help prints usage and exits 0', () => {
    const res = runCli(['--help']);
    assert.strictEqual(res.status, 0);
    assert.match(res.stdout, /Usage:/);
    assert.match(res.stdout, /load <file>/);
  });

  it('[DC02] list, load, export, delete round-trip via CLI', async () => {
    const subA = '_dnscli-a-' + cuid();
    const subB = '_dnscli-b-' + cuid();
    const yamlPath = path.join(tmpDir, 'dc02.yaml');
    const exportPath = path.join(tmpDir, 'dc02-out.yaml');

    fs.writeFileSync(yamlPath, yaml.dump({
      records: [
        { subdomain: subA, records: { txt: ['dc02-a'] } },
        { subdomain: subB, records: { a: ['10.0.0.2'] } }
      ]
    }));

    // dry-run writes nothing
    let res = runCli(['load', yamlPath, '--dry-run']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /\+2 added/);
    assert.strictEqual(await platform.getDnsRecord(subA), null);

    // real load persists both
    res = runCli(['load', yamlPath]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.deepStrictEqual(await platform.getDnsRecord(subA), { txt: ['dc02-a'] });
    assert.deepStrictEqual(await platform.getDnsRecord(subB), { a: ['10.0.0.2'] });

    // export round-trip
    res = runCli(['export', exportPath]);
    assert.strictEqual(res.status, 0, res.stderr);
    const exported = yaml.load(fs.readFileSync(exportPath, 'utf8'));
    const exportedMap = new Map(exported.records.map(r => [r.subdomain, r.records]));
    assert.deepStrictEqual(exportedMap.get(subA), { txt: ['dc02-a'] });
    assert.deepStrictEqual(exportedMap.get(subB), { a: ['10.0.0.2'] });

    // delete one subdomain
    res = runCli(['delete', subA]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(await platform.getDnsRecord(subA), null);
    assert.deepStrictEqual(await platform.getDnsRecord(subB), { a: ['10.0.0.2'] });

    await cleanupSubdomains([subA, subB]);
  });

  it('[DC03] --replace removes records absent from file', async () => {
    const subKeep = '_dnscli-keep-' + cuid();
    const subGone = '_dnscli-gone-' + cuid();
    await platform.setDnsRecord(subKeep, { txt: ['keep'] });
    await platform.setDnsRecord(subGone, { txt: ['gone'] });

    const yamlPath = path.join(tmpDir, 'dc03.yaml');
    fs.writeFileSync(yamlPath, yaml.dump({
      records: [{ subdomain: subKeep, records: { txt: ['keep'] } }]
    }));

    const res = runCli(['load', yamlPath, '--replace']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /-1 removed/);

    assert.deepStrictEqual(await platform.getDnsRecord(subKeep), { txt: ['keep'] });
    assert.strictEqual(await platform.getDnsRecord(subGone), null);

    await cleanupSubdomains([subKeep, subGone]);
  });

  it('[DC04] delete on missing subdomain exits non-zero', async () => {
    const res = runCli(['delete', '_never-existed-' + cuid()]);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /No record for subdomain/);
  });

  it('[DC07] load validates every record before writing any', async () => {
    const subOk = '_dnscli-ok-' + cuid();
    const yamlPath = path.join(tmpDir, 'dc06.yaml');
    fs.writeFileSync(yamlPath, yaml.dump({
      records: [
        { subdomain: subOk, records: { txt: ['fine'] } },
        { subdomain: '_dnscli-bad-' + cuid(), records: { a: ['not-an-ip'] } }
      ]
    }));
    const res = runCli(['load', yamlPath]);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /IPv4/);
    assert.strictEqual(await platform.getDnsRecord(subOk), null, 'the valid entry was not written either');
  });

  it('[DC08] the bare domain "@": load (stamped with its time), export, delete', async () => {
    const yamlPath = path.join(tmpDir, 'dc08.yaml');
    const exportPath = path.join(tmpDir, 'dc08-out.yaml');
    const apex = { mx: [{ priority: 0, exchange: '.' }], caa: [{ flags: 0, tag: 'issue', value: 'letsencrypt.org' }] };
    fs.writeFileSync(yamlPath, yaml.dump({ records: [{ subdomain: '@', records: apex }] }));
    try {
      // --force: other tests may leave core-info rows of no release (they would refuse the row).
      let res = runCli(['load', yamlPath, '--force']);
      assert.strictEqual(res.status, 0, res.stderr);
      const stored = await platform.getDnsRecord('@');
      assert.deepStrictEqual({ mx: stored.mx, caa: stored.caa }, apex);
      assert.ok(stored.updatedAt > Date.now() - 60000, 'the time of the write (the SOA serial)');
      res = runCli(['load', yamlPath, '--force']);
      assert.match(res.stdout, /=1 unchanged/, 'the time stamp is not a change');
      res = runCli(['export', exportPath]);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.ok(yaml.load(fs.readFileSync(exportPath, 'utf8')).records.some((r) => r.subdomain === '@'));
      res = runCli(['delete', '@']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(await platform.getDnsRecord('@'), null);
      fs.writeFileSync(yamlPath, yaml.dump({ records: [{ subdomain: '@', records: { cname: 'x.example.net' } }] }));
      res = runCli(['load', yamlPath, '--force']);
      assert.notStrictEqual(res.status, 0, 'no cname at the bare domain');
    } finally {
      await cleanupSubdomains(['@']);
    }
  });

  it('[DC09] a core-info row without a release: "@", mx and caa refused without --force; --dry-run warns', async function () {
    const db = require('storages').platformDB;
    // The row is removed afterwards with the platform store's SQL (the store has no core-info removal).
    if (typeof db?.execute !== 'function') return this.skip();
    const oldCore = 'dnscli-old-' + cuid().slice(-8).toLowerCase();
    const yamlPath = path.join(tmpDir, 'dc09.yaml');
    const sub = '_dnscli-mx-' + cuid();
    fs.writeFileSync(yamlPath, yaml.dump({ records: [{ subdomain: sub, records: { mx: [{ priority: 10, exchange: 'mx.example.net' }] } }] }));
    try {
      // A core of an earlier release: its row has no release (and it is not serving).
      await db.setCoreInfo(oldCore, { id: oldCore, ip: '192.0.2.99', available: false });
      let res = runCli(['load', yamlPath]);
      assert.notStrictEqual(res.status, 0);
      assert.match(res.stderr, /have not registered a release/);
      assert.match(res.stderr, new RegExp(oldCore));
      assert.strictEqual(await platform.getDnsRecord(sub), null, 'nothing written');
      res = runCli(['load', yamlPath, '--dry-run']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stderr, /Warning: these cores have not registered a release/);
      res = runCli(['load', yamlPath, '--force']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.notStrictEqual(await platform.getDnsRecord(sub), null);
    } finally {
      await db.execute('DELETE FROM keyValue WHERE key = ?', ['core-info/' + oldCore]);
      await cleanupSubdomains([sub]);
    }
  });

  it('[DC10] the bare domain: its writes and removals are named; --replace keeps it unless --replace-apex', async () => {
    const yamlPath = path.join(tmpDir, 'dc10.yaml');
    const other = '_dnscli-other-' + cuid();
    try {
      fs.writeFileSync(yamlPath, yaml.dump({ records: [{ subdomain: '@', records: { mx: [{ priority: 10, exchange: 'mx.example.net' }], updatedAt: 1 } }] }));
      let res = runCli(['load', yamlPath, '--force']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, /Wrote "@" \(the bare domain\): none -> \{"mx":\[\{"priority":10,"exchange":"mx\.example\.net"\}\]\}/);
      assert.ok((await platform.getDnsRecord('@')).updatedAt > Date.now() - 60000, 'a file\'s updatedAt is not kept');
      // A file without "@" (exported before it existed): --replace keeps it.
      fs.writeFileSync(yamlPath, yaml.dump({ records: [{ subdomain: other, records: { txt: ['x'] } }] }));
      res = runCli(['load', yamlPath, '--replace', '--force']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, /Kept "@"/);
      assert.notStrictEqual(await platform.getDnsRecord('@'), null);
      assert.notStrictEqual(runCli(['load', yamlPath, '--replace-apex']).status, 0, '--replace-apex goes with --replace');
      res = runCli(['load', yamlPath, '--replace', '--replace-apex', '--dry-run']);
      assert.match(res.stdout, /Would delete "@"/);
      assert.notStrictEqual(await platform.getDnsRecord('@'), null);
      res = runCli(['load', yamlPath, '--replace', '--replace-apex', '--force']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, /Deleted "@" \(the bare domain\): \{"mx".*\} -> none/);
      assert.strictEqual(await platform.getDnsRecord('@'), null);
      await platform.setDnsRecord('@', { txt: ['dc10'], updatedAt: Date.now() });
      res = runCli(['delete', '@']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, /Deleted "@" \(the bare domain\): \{"txt":\["dc10"\]\} -> none; every core serves its dns\.records\.root/);
    } finally {
      await cleanupSubdomains(['@', other]);
    }
  });

  it('[DC05] load rejects malformed file', () => {
    const yamlPath = path.join(tmpDir, 'dc05.yaml');
    fs.writeFileSync(yamlPath, 'not: a valid records list\n');
    const res = runCli(['load', yamlPath]);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /records:/);
  });
});
