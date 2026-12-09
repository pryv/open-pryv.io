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
const { isDeepStrictEqual } = require('util');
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

  it('[DC11] every write and removal leaves a platform-trail record: the name, the record kinds, "@" before and after, --force', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const since = Date.now() / 1000 - 1;
    const sub = '_dnscli-trail-' + cuid();
    const recordsOf = async (methodId, subdomain) => {
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      return (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + methodId] }]] }] }))
        .filter((e) => e.time >= since && e.content.record.target?.subdomain === subdomain);
    };
    const yamlPath = path.join(tmpDir, 'dc11.yaml');
    const apex = { mx: [{ priority: 10, exchange: 'mx.example.net' }] };
    await cleanupSubdomains(['@']);
    try {
      fs.writeFileSync(yamlPath, yaml.dump({ records: [{ subdomain: '@', records: apex }] }));
      let res = runCli(['load', yamlPath, '--force']);
      assert.strictEqual(res.status, 0, res.stderr);
      fs.writeFileSync(yamlPath, yaml.dump({ records: [{ subdomain: sub, records: { txt: ['dc11'] } }] }));
      res = runCli(['load', yamlPath]);
      assert.strictEqual(res.status, 0, res.stderr);
      const written = await platform.getDnsRecord('@');
      res = runCli(['delete', '@']);
      assert.strictEqual(res.status, 0, res.stderr);
      res = runCli(['delete', sub]);
      assert.strictEqual(res.status, 0, res.stderr);

      // Earlier tests may have written "@" within the same second: the records of these acts.
      const apexSet = (await recordsOf('admin.cli.dnsRecords.set', '@')).find((e) => e.content.record.diff?.force === true &&
        isDeepStrictEqual(e.content.record.diff.after, apex) && e.content.record.diff.before == null);
      assert.ok(apexSet != null, '"@" write recorded');
      assert.ok(apexSet.streamIds.includes('access-dns-records-cli'), JSON.stringify(apexSet.streamIds));
      assert.strictEqual(apexSet.content.record.subject.via, 'cli');
      assert.strictEqual(typeof apexSet.content.record.subject.osUser, 'string');
      assert.deepStrictEqual(apexSet.content.record.diff, { before: null, after: apex, force: true });
      const [subSet] = await recordsOf('admin.cli.dnsRecords.set', sub);
      assert.deepStrictEqual(subSet.content.record.diff, { recordTypes: ['txt'] }, 'the record kinds, never the values');
      assert.ok(!JSON.stringify(subSet).includes('dc11'));
      const apexDel = (await recordsOf('admin.cli.dnsRecords.delete', '@')).find((e) => e.content.record.diff?.before?.updatedAt === written.updatedAt);
      assert.ok(apexDel != null, '"@" removal recorded');
      assert.deepStrictEqual(apexDel.content.record.diff, { before: written, after: null });
      const [subDel] = await recordsOf('admin.cli.dnsRecords.delete', sub);
      assert.deepStrictEqual(subDel.content.record, { subject: subDel.content.record.subject, target: { subdomain: sub } });
    } finally {
      await cleanupSubdomains(['@', sub]);
    }
  });

  it('[DC13] a new row under a static entry of a core\'s files is recorded as adopted', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const db = require('storages').platformDB;
    // The core-info row is removed afterwards with the platform store's SQL (the store has no core-info removal).
    if (typeof db?.execute !== 'function') return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const since = Date.now() / 1000 - 1;
    const recordsOf = async (subdomain) => {
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      return (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.dnsRecords.set'] }]] }] }))
        .filter((e) => e.time >= since && e.content.record.target?.subdomain === subdomain);
    };
    const otherCore = 'dnscli-st-' + cuid().slice(-8).toLowerCase();
    const staticName = 'dnscli-static-' + cuid().slice(-8).toLowerCase();
    const plain = '_dnscli-plain-' + cuid();
    const yamlPath = path.join(tmpDir, 'dc13.yaml');
    fs.writeFileSync(yamlPath, yaml.dump({ records: [{ subdomain: staticName, records: { txt: ['dc13'] } }, { subdomain: plain, records: { txt: ['dc13'] } }] }));
    try {
      // Another core's files hold the name as a static entry (advertised on its core-info row).
      await db.setCoreInfo(otherCore, { id: otherCore, ip: '192.0.2.98', available: false, release: 'test', staticNames: [staticName], dnsNames: [staticName] });
      const res = runCli(['load', yamlPath]);
      assert.strictEqual(res.status, 0, res.stderr);
      const [adopted] = await recordsOf(staticName);
      assert.ok(adopted != null, 'the write recorded');
      assert.deepStrictEqual(adopted.content.record.diff, { recordTypes: ['txt'], adopted: true });
      const [ordinary] = await recordsOf(plain);
      assert.deepStrictEqual(ordinary.content.record.diff, { recordTypes: ['txt'] });
    } finally {
      await db.execute('DELETE FROM keyValue WHERE key = ?', ['core-info/' + otherCore]);
      await cleanupSubdomains([staticName, plain]);
    }
  });

  it('[DC12] a write whose platform-trail record this process cannot write is refused before it is done', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    if (typeof storage.existingPathForUser !== 'function' || process.getuid?.() === 0) return this.skip(); // a file per account, not run as root
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    await storage.forUser(PLATFORM_TRAIL_USER_ID); // the trail file exists
    const file = storage.existingPathForUser(PLATFORM_TRAIL_USER_ID);
    const mode = fs.statSync(file).mode & 0o777;
    const sub = '_dnscli-ro-' + cuid();
    const yamlPath = path.join(tmpDir, 'dc12.yaml');
    fs.writeFileSync(yamlPath, yaml.dump({ records: [{ subdomain: sub, records: { txt: ['dc12'] } }] }));
    await platform.setDnsRecord(sub + '-x', { txt: ['x'] });
    fs.chmodSync(file, 0o444);
    try {
      const dry = runCli(['load', yamlPath, '--dry-run']);
      assert.strictEqual(dry.status, 0, dry.stderr);
      assert.match(dry.stderr, /Warning: the real run would be refused, nothing done/);
      const load = runCli(['load', yamlPath]);
      assert.strictEqual(load.status, 1, load.stdout);
      assert.match(load.stderr, /refused, nothing done/);
      assert.strictEqual(await platform.getDnsRecord(sub), null, 'not written');
      const del = runCli(['delete', sub + '-x']);
      assert.strictEqual(del.status, 1, del.stdout);
      assert.notStrictEqual(await platform.getDnsRecord(sub + '-x'), null, 'not removed');
    } finally {
      fs.chmodSync(file, mode);
      await cleanupSubdomains([sub, sub + '-x']);
    }
  });

  it('[BQDR1] delete --dry-run names the row and removes nothing; a load-only flag is refused with delete', async () => {
    const sub = '_dnscli-dry-' + cuid();
    await platform.setDnsRecord(sub, { txt: ['bqdr1'] });
    try {
      let res = runCli(['delete', sub, '--dry-run']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, /Would delete/);
      assert.match(res.stdout, /dry-run: no changes written/);
      assert.deepStrictEqual(await platform.getDnsRecord(sub), { txt: ['bqdr1'] }, 'still there');
      for (const flag of ['--force', '--replace', '--replace-apex']) {
        res = runCli(['delete', sub, flag]);
        assert.strictEqual(res.status, 1, flag + ': ' + res.stdout);
        assert.match(res.stderr, /does not go with 'delete'/);
      }
      res = runCli(['list', '--dry-run']);
      assert.strictEqual(res.status, 1, res.stdout);
      assert.deepStrictEqual(await platform.getDnsRecord(sub), { txt: ['bqdr1'] }, 'still there');
    } finally {
      await cleanupSubdomains([sub]);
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
