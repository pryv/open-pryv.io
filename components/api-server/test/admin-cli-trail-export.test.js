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

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const { exportLine, EXPORT_FORMAT, MANIFEST_SUFFIX } = require('audit/src/platformTrailExport.ts');

const CLI = path.resolve(__dirname, '../../../bin/admin.js');

function runCli (args) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv() },
    encoding: 'utf8',
    timeout: 60000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/**
 * [PTRE] `bin/admin.js audit export`: the platform trail as JSON Lines, oldest
 * first, with a manifest holding its SHA-256; files mode 0600, never
 * overwritten; ranges that tile; the export recorded in the trail.
 *
 * The records exported are written here, dated September 2001 (no other
 * record of a test run is that old), and removed after.
 */
describe('[PTRE] bin/admin.js audit export', function () {
  this.timeout(120000);
  const T = 1000000000; // 2001-09-09T01:46:40Z
  const at = (t) => new Date(t * 1000).toISOString();
  let storage, trail, dir, config;

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    await removeOld();
    // Two records share a time, written in the reverse order of their ids.
    const records = [['ptre-0', T], ['ptre-2b', T + 2], ['ptre-2a', T + 2], ['ptre-3', T + 3.5], ['ptre-4', T + 4], ['ptre-9', T + 9]];
    for (const [id, time] of records) {
      await trail.createEvent({
        id,
        streamIds: ['access-ptre', 'action-ptre.record'],
        type: 'audit-log/pryv-api',
        time,
        endTime: time,
        created: time,
        createdBy: 'system',
        modified: time,
        modifiedBy: 'system',
        content: { record: { target: { userId: 'u-' + id, usernameHash: 'h', hashKeyId: 'k1' }, subject: { via: 'admin-key' } }, action: 'ptre.record' }
      });
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptre-'));
  });

  async function removeOld () {
    if (trail != null) await trail.pruneThrough({ time: T + 100, id: '￿' }, 100000);
  }

  after(async () => {
    await removeOld();
    if (dir != null) fs.rmSync(dir, { recursive: true, force: true });
  });

  const exported = (file) => fs.readFileSync(file, 'utf8');
  const exportOf = (name, since, until) => {
    const out = path.join(dir, name);
    const res = runCli(['audit', 'export', '--out', out, '--since', at(since), '--until', at(until)]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    return out;
  };

  it('[PTRE1] JSON Lines, oldest first (records sharing a time by id), each line the record as stored, keys in a fixed order', async () => {
    const out = exportOf('all.jsonl', T, T + 5);
    const lines = exported(out).split('\n');
    assert.strictEqual(lines.pop(), '', 'ends with a line break');
    assert.deepStrictEqual(lines.map((l) => JSON.parse(l).id), ['ptre-0', 'ptre-2a', 'ptre-2b', 'ptre-3', 'ptre-4']);
    for (const line of lines) {
      const stored = await trail.getOneEvent(JSON.parse(line).id);
      assert.strictEqual(line, exportLine(stored));
    }
    // The whole line, as one literal: each audit engine's run is held to these exact bytes.
    assert.strictEqual(lines[0], '{"id":"ptre-0","time":1000000000,"endTime":1000000000,"type":"audit-log/pryv-api",' +
      '"streamIds":["access-ptre","action-ptre.record"],' +
      '"content":{"action":"ptre.record","record":{"subject":{"via":"admin-key"},"target":{"hashKeyId":"k1","userId":"u-ptre-0","usernameHash":"h"}}},' +
      '"created":1000000000,"createdBy":"system","modified":1000000000,"modifiedBy":"system"}');
  });

  it('[PTRE2] the manifest: format, core, range, count, first and last, the SHA-256 of the file, the name-hash keys; signature fields reserved', () => {
    const out = exportOf('manifest.jsonl', T, T + 5);
    const manifest = JSON.parse(fs.readFileSync(out + MANIFEST_SUFFIX, 'utf8'));
    assert.strictEqual(manifest.format, EXPORT_FORMAT);
    assert.strictEqual(manifest.coreId, String(config.get('core:id') ?? 'single'));
    assert.strictEqual(manifest.fromTime, T);
    assert.strictEqual(manifest.toTime, T + 5);
    assert.strictEqual(manifest.count, 5);
    assert.deepStrictEqual(manifest.first, { time: T, id: 'ptre-0' });
    assert.deepStrictEqual(manifest.last, { time: T + 4, id: 'ptre-4' });
    assert.strictEqual(manifest.sha256, createHash('sha256').update(fs.readFileSync(out)).digest('hex'));
    assert.deepStrictEqual(manifest.hashKeyIds, ['k1']);
    assert.strictEqual(manifest.signature, null);
    assert.strictEqual(manifest.keyId, null);
    assert.strictEqual(manifest.chain, null);
    assert.ok(typeof manifest.createdAt === 'number');
  });

  it('[PTRE3] --since included, --until excluded: two consecutive exports tile the one of their range', () => {
    const whole = exported(exportOf('whole.jsonl', T, T + 9));
    const a = exported(exportOf('a.jsonl', T, T + 2));
    const b = exported(exportOf('b.jsonl', T + 2, T + 9));
    assert.strictEqual(a + b, whole);
    assert.deepStrictEqual(a.trim().split('\n').map((l) => JSON.parse(l).id), ['ptre-0']);
    assert.ok(!whole.includes('ptre-9'), 'the record at --until is not in');
  });

  it('[PTRE4] an existing file is never overwritten; --out is required; --since after --until is refused', () => {
    const out = exportOf('once.jsonl', T, T + 5);
    const before = exported(out);
    const again = runCli(['audit', 'export', '--out', out, '--since', at(T)]);
    assert.strictEqual(again.status, 1, again.stdout);
    assert.match(again.stderr, /exists: an export never overwrites a file/);
    assert.strictEqual(exported(out), before);
    assert.strictEqual(runCli(['audit', 'export']).status, 2);
    assert.strictEqual(runCli(['audit', 'export', '--out', path.join(dir, 'x.jsonl'), '--limit', '3']).status, 2);
    const reversed = runCli(['audit', 'export', '--out', path.join(dir, 'rev.jsonl'), '--since', at(T + 5), '--until', at(T)]);
    assert.strictEqual(reversed.status, 1);
    assert.ok(!fs.existsSync(path.join(dir, 'rev.jsonl')));
  });

  it('[PTRE5] both files are mode 0600', function () {
    if (process.platform === 'win32') return this.skip();
    const out = exportOf('mode.jsonl', T, T + 5);
    assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(out + MANIFEST_SUFFIX).mode & 0o777, 0o600);
  });

  it('[PTRE6] the export is recorded in the trail: subject cli with the OS user, the range, count and digest, never the path', async () => {
    const out = exportOf('recorded.jsonl', T, T + 5);
    const manifest = JSON.parse(fs.readFileSync(out + MANIFEST_SUFFIX, 'utf8'));
    const records = await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.trail.exported'] }]] }] });
    const mine = records.find((r) => r.content?.record?.result?.sha256 === manifest.sha256);
    assert.ok(mine != null, 'recorded');
    assert.ok(mine.streamIds.includes('access-admin-cli'));
    assert.strictEqual(mine.content.record.subject.via, 'cli');
    assert.strictEqual(typeof mine.content.record.subject.osUser, 'string');
    assert.deepStrictEqual(mine.content.record.result, {
      fromTime: T, toTime: T + 5, count: 5, first: { time: T, id: 'ptre-0' }, last: { time: T + 4, id: 'ptre-4' }, sha256: manifest.sha256
    });
    assert.ok(!JSON.stringify(mine).includes(dir) && !JSON.stringify(mine).includes('recorded.jsonl'), 'never the path');
  });

  it('[PTRE7] a line is the same bytes whatever the key order of the record (both audit engines)', () => {
    const a = { id: 'x', time: 1, streamIds: ['s'], content: { b: 1, a: { d: [{ z: 1, y: 2 }], c: null } }, type: 't', endTime: 1 };
    const b = { endTime: 1, type: 't', content: { a: { c: null, d: [{ y: 2, z: 1 }] }, b: 1 }, streamIds: ['s'], time: 1, id: 'x' };
    assert.strictEqual(exportLine(a), exportLine(b));
    assert.strictEqual(exportLine(a), '{"id":"x","time":1,"endTime":1,"type":"t","streamIds":["s"],"content":{"a":{"c":null,"d":[{"y":2,"z":1}]},"b":1}}');
  });

  it('[PTRE9] --until is at least a minute ago (records still being written are left to the next export); by default, a minute ago', () => {
    const recent = runCli(['audit', 'export', '--out', path.join(dir, 'recent.jsonl'), '--since', at(T), '--until', new Date(Date.now() - 10000).toISOString()]);
    assert.strictEqual(recent.status, 1, recent.stdout);
    assert.match(recent.stderr, /--until must be at least 60 s ago/);
    assert.ok(!fs.existsSync(path.join(dir, 'recent.jsonl')));
    const out = path.join(dir, 'default-until.jsonl');
    const started = Date.now() / 1000;
    // (Recent ranges only: an export covering old records would show as the exportRef of the retention tests.)
    const res = runCli(['audit', 'export', '--out', out, '--since', '5m']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const manifest = JSON.parse(fs.readFileSync(out + MANIFEST_SUFFIX, 'utf8'));
    assert.ok(manifest.toTime <= Date.now() / 1000 - 60 && manifest.toTime >= started - 61, String(manifest.toTime));
    assert.strictEqual(runCli(['audit', 'export', '--out', path.join(dir, 'm2.jsonl'), '--since', '5m', '--until', '2m']).status, 0, 'two minutes ago is fine');
  });

  it('[PTRE12] --since and --until are read strictly: a date-time without a zone, trailing text or a day the month lacks is refused', () => {
    for (const [option, bad] of [['--since', '2001-09-09junk'], ['--since', '2001-09-09T01:46:40'], ['--until', '2001-02-30'], ['--until', '2001-09-09 02:00']]) {
      const out = path.join(dir, 'strict-' + option.slice(2) + '.jsonl');
      const args = option === '--since' ? ['--since', bad, '--until', at(T + 5)] : ['--since', at(T), '--until', bad];
      const res = runCli(['audit', 'export', '--out', out, ...args]);
      assert.strictEqual(res.status, 1, bad + ': ' + res.stdout);
      assert.match(res.stderr, new RegExp(option + ' must be a duration .* or an ISO 8601 date-time with its zone'), bad);
      assert.ok(!fs.existsSync(out), 'nothing written');
    }
    // A bare date is 00:00 UTC; an offset is honoured.
    const out = path.join(dir, 'strict-ok.jsonl');
    const res = runCli(['audit', 'export', '--out', out, '--since', '2001-09-09', '--until', '2001-09-09T03:46:45+02:00']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const manifest = JSON.parse(fs.readFileSync(out + MANIFEST_SUFFIX, 'utf8'));
    assert.strictEqual(manifest.fromTime, Date.parse('2001-09-09T00:00:00Z') / 1000);
    assert.strictEqual(manifest.toTime, T + 5);
    assert.strictEqual(manifest.count, 5);
  });

  it('[PTRE8] an export whose record this process cannot write is refused before anything is written', async function () {
    if (typeof storage.existingPathForUser !== 'function' || process.getuid?.() === 0) return this.skip(); // a file per account, not run as root
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const file = storage.existingPathForUser(PLATFORM_TRAIL_USER_ID);
    const mode = fs.statSync(file).mode & 0o777;
    const out = path.join(dir, 'refused.jsonl');
    fs.chmodSync(file, 0o444);
    try {
      const res = runCli(['audit', 'export', '--out', out, '--since', at(T), '--until', at(T + 5)]);
      assert.strictEqual(res.status, 1, res.stdout);
      assert.match(res.stderr, /refused, nothing done/);
      assert.ok(!fs.existsSync(out) && !fs.existsSync(out + MANIFEST_SUFFIX), 'nothing written');
    } finally {
      fs.chmodSync(file, mode);
    }
  });
});

/** [PTRE] the file side of an export, without a core: publishing never replaces a file, stale temporary files. */
describe('[PTRE] platform trail export files', function () {
  const { writeTrailExport, removeStalePartials } = require('audit/src/platformTrailExport.ts');
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptre-files-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const opts = (out) => ({ out, fromTime: null, toTime: 100, coreId: 'c', serverVersion: null, createdAt: 1 });
  /** Records whose reading, half way, runs `meanwhile` (another export publishing the same name). */
  async function * recordsWhile (meanwhile) {
    yield { id: 'a', time: 1 };
    meanwhile();
    yield { id: 'b', time: 2 };
  }
  const partialsIn = () => fs.readdirSync(dir).filter((n) => n.includes('.partial-'));

  it('[PTRE10] a data file or a manifest published by another export meanwhile is never replaced; this run leaves nothing', async () => {
    const out = path.join(dir, 'race.jsonl');
    await assert.rejects(writeTrailExport(recordsWhile(() => fs.writeFileSync(out, 'other export\n')), opts(out)), /exists: an export never overwrites a file/);
    assert.strictEqual(fs.readFileSync(out, 'utf8'), 'other export\n');
    assert.deepStrictEqual(partialsIn(), []);
    const out2 = path.join(dir, 'race2.jsonl');
    await assert.rejects(writeTrailExport(recordsWhile(() => fs.writeFileSync(out2 + '.manifest.json', '{"other":true}\n')), opts(out2)), /manifest .* could not be written/);
    assert.strictEqual(fs.readFileSync(out2 + '.manifest.json', 'utf8'), '{"other":true}\n');
    assert.ok(!fs.existsSync(out2), 'a data file without its manifest is removed');
    assert.deepStrictEqual(partialsIn(), []);
  });

  it('[PTRE11] the temporary files of a stopped export are removed by the next one; those of a running one are kept', () => {
    const out = path.join(dir, 'stale.jsonl');
    const deadPid = 2147483646;
    fs.writeFileSync(out + '.partial-' + deadPid, 'x', { mode: 0o600 });
    fs.writeFileSync(out + '.manifest.json.partial-' + deadPid, 'x', { mode: 0o600 });
    fs.writeFileSync(out + '.partial-' + process.pid, 'x', { mode: 0o600 });
    fs.writeFileSync(out + '.partial-notapid', 'x', { mode: 0o600 });
    assert.deepStrictEqual(removeStalePartials(out).sort(), ['stale.jsonl.manifest.json.partial-' + deadPid, 'stale.jsonl.partial-' + deadPid].sort());
    assert.ok(fs.existsSync(out + '.partial-' + process.pid), 'a live process\'s file stays');
    assert.ok(fs.existsSync(out + '.partial-notapid'), 'not one of ours');
  });
});
