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
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const retention = require('audit/src/platformTrailRetention.ts');
const { MANIFEST_SUFFIX } = require('audit/src/platformTrailExport.ts');
const { emptyPlatformTrail } = require('test-helpers/src/emptyPlatformTrail.ts');

const CLI = path.resolve(__dirname, '../../../bin/admin.js');

function runCli (args, env = {}) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv(), ...env },
    encoding: 'utf8',
    timeout: 60000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/**
 * [PTRP] `bin/admin.js audit prune --before <when> --dry-run | --yes`: the
 * removal by hand, under the rules of the daily retention pass: never past
 * the retention (none set: 30 days ago), the record first and read back
 * (`trigger: 'cli'`, subject cli), the export watermark, never while another
 * removal of the core runs.
 *
 * The records removed are written here, dated April 2003, in a platform trail
 * emptied before each test and after the last.
 */
describe('[PTRP] bin/admin.js audit prune', function () {
  this.timeout(180000);
  const DAY = 86400;
  const T = 1050000000; // 2003-04-10T18:40:00Z
  const at = (t) => new Date(t * 1000).toISOString();
  const IDS = { 'ptrp-0': T, 'ptrp-1': T + DAY, 'ptrp-2': T + 2 * DAY, 'ptrp-10': T + 10 * DAY };
  let storage, trail, platformDB, runKey, dir;

  before(async function () {
    await initTests();
    await initCore();
    const config = await require('@pryv/boiler').getConfig();
    storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    platformDB = require('storages').platformDB;
    runKey = retention.PRUNE_RUN_STATE_PREFIX + String(config.get('core:id') ?? 'single');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptrp-'));
  });

  // The platform trail emptied, so the records written below sit in the audit chain in their time order (a record
  // backdated above newer ones in the chain waits: the cut of a prune keeps no chained record below it).
  async function removeOld () {
    if (trail != null) await emptyPlatformTrail(trail);
  }

  beforeEach(async () => {
    await removeOld();
    for (const [id, time] of Object.entries(IDS)) {
      await trail.createEvent({
        id,
        streamIds: ['access-ptrp', 'action-ptrp.record'],
        type: 'audit-log/pryv-api',
        time,
        endTime: time,
        created: time,
        createdBy: 'system',
        modified: time,
        modifiedBy: 'system',
        content: { record: { subject: { via: 'admin-key' } }, action: 'ptrp.record' }
      });
    }
  });

  after(async () => {
    await removeOld();
    if (platformDB != null) await platformDB.deleteAccessState(runKey);
    if (dir != null) fs.rmSync(dir, { recursive: true, force: true });
  });

  const exists = async (id) => (await trail.getOneEvent(id)) != null;
  const left = async () => {
    const out = [];
    for (const id of Object.keys(IDS)) if (await exists(id)) out.push(id);
    return out;
  };
  const prunedIds = async () => new Set((await trail.getEvents({
    query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + retention.PRUNED_METHOD_ID] }]] }]
  })).map((e) => e.id));
  const prunedSince = async (seen) => (await trail.getEvents({
    query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + retention.PRUNED_METHOD_ID] }]] }]
  })).filter((e) => !seen.has(e.id));

  it('[PTRP1] --before and one of --dry-run or --yes are required; the options of the other audit commands are refused', () => {
    assert.strictEqual(runCli(['audit', 'prune', '--yes']).status, 2);
    const neither = runCli(['audit', 'prune', '--before', at(T)]);
    assert.strictEqual(neither.status, 2);
    assert.match(neither.stderr, /give --dry-run .* or --yes/);
    assert.strictEqual(runCli(['audit', 'prune', '--before', at(T), '--yes', '--dry-run']).status, 2);
    assert.strictEqual(runCli(['audit', 'prune', '--before', at(T), '--yes', '--since', '1h']).status, 2);
    assert.strictEqual(runCli(['audit', 'tail', '--before', at(T)]).status, 2);
    assert.strictEqual(runCli(['audit', 'export', '--out', path.join(dir, 'x.jsonl'), '--yes']).status, 2);
  });

  it('[PTRP8] --before is read strictly: a duration, a date (00:00 UTC) or a date-time with its zone; anything else refused', () => {
    for (const bad of ['2003-04-12junk', '2003-02-30', '2003-04-12T00:00:00', '2003-04-12 00:00', '2003-04-12T24:00:00Z', '2003-04-12T00:00:00+25:00', '1050000000', 'yesterday', '']) {
      const res = runCli(['audit', 'prune', '--before', bad, '--dry-run']);
      assert.notStrictEqual(res.status, 0, bad + ': ' + res.stdout);
      if (bad !== '') assert.match(res.stderr, /--before must be a duration .*, a date .* or an ISO 8601 date-time with its zone/, bad);
    }
    const future = runCli(['audit', 'prune', '--before', new Date(Date.now() + 86400000).toISOString(), '--dry-run']);
    assert.strictEqual(future.status, 1);
    assert.match(future.stderr, /--before must not be in the future/);
    const now = runCli(['audit', 'prune', '--before', '0d', '--dry-run']);
    assert.strictEqual(now.status, 1, 'now is past every retention');
    assert.match(now.stderr, /--before must be .* or earlier/);
    // A date is 00:00 UTC; an offset is honoured.
    const cutOf = (when) => {
      const res = runCli(['audit', 'prune', '--before', when, '--dry-run']);
      assert.strictEqual(res.status, 0, when + ': ' + res.stdout + res.stderr);
      return /cut +(\S+)/.exec(res.stdout)?.[1];
    };
    assert.strictEqual(cutOf('2003-04-12'), '2003-04-12T00:00:00.000Z');
    assert.strictEqual(cutOf('2003-04-12T02:00:00+02:00'), '2003-04-12T00:00:00.000Z');
    assert.strictEqual(cutOf('2003-04-12T00:00:00.500Z'), '2003-04-12T00:00:00.500Z');
  });

  it('[PTRP2] never past the retention: none set, --before must be 30 days ago or earlier; with one, as old as it', async () => {
    const seen = await prunedIds();
    const recent = runCli(['audit', 'prune', '--before', '29d', '--yes']);
    assert.strictEqual(recent.status, 1, recent.stdout + recent.stderr);
    assert.match(recent.stderr, /--before must be .* or earlier: this core has no retention/);
    const kept = runCli(['audit', 'prune', '--before', '100d', '--yes'], { audit__platformTrail__retentionDays: '400' });
    assert.strictEqual(kept.status, 1, kept.stdout + kept.stderr);
    assert.match(kept.stderr, /--before must be .* or earlier: audit\.platformTrail\.retentionDays is 400/);
    assert.deepStrictEqual(await left(), Object.keys(IDS), 'nothing removed');
    assert.deepStrictEqual(await prunedSince(seen), [], 'nothing recorded');
    const bad = runCli(['audit', 'prune', '--before', at(T), '--yes'], { audit__platformTrail__retentionDays: '10' });
    assert.strictEqual(bad.status, 1, 'a retention the boot refuses: refused');
    assert.match(bad.stderr, /must be null \(the trail is kept\) or a whole number of days from 30/);
  });

  it('[PTRP3] --dry-run: what would go, nothing removed nor recorded', async () => {
    const seen = await prunedIds();
    const res = runCli(['audit', 'prune', '--before', at(T + 1.5 * DAY), '--dry-run']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Dry run: nothing removed, nothing recorded/);
    assert.match(res.stdout, new RegExp('records +at most 2, from ' + at(T).replace(/\./g, '\\.') + ' to ' + at(T + DAY).replace(/\./g, '\\.')));
    assert.match(res.stdout, /watermark +off/);
    assert.deepStrictEqual(await left(), Object.keys(IDS));
    assert.deepStrictEqual(await prunedSince(seen), []);
    assert.strictEqual(await platformDB.getAccessState(runKey), null, 'no window taken');
    // A dry run takes no window: it runs while a removal holds it, and leaves that window alone.
    assert.ok(await platformDB.setAccessStateIfAbsent(runKey, { at: Date.now(), token: 'held' }, Date.now() + 120000));
    try {
      const held = runCli(['audit', 'prune', '--before', at(T + 1.5 * DAY), '--dry-run']);
      assert.strictEqual(held.status, 0, held.stdout + held.stderr);
      assert.strictEqual((await platformDB.getAccessState(runKey))?.value?.token, 'held');
    } finally {
      await platformDB.deleteAccessState(runKey);
    }
  });

  it('[PTRP4] --yes: the records older than --before go, after the record of the removal (trigger cli, the OS user)', async () => {
    const seen = await prunedIds();
    const res = runCli(['audit', 'prune', '--before', at(T + 1.5 * DAY), '--yes']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Removed 2 record\(s\)/);
    assert.deepStrictEqual(await left(), ['ptrp-2', 'ptrp-10']);
    const records = await prunedSince(seen);
    assert.strictEqual(records.length, 1, JSON.stringify(records));
    const r = records[0];
    assert.ok(r.streamIds.includes('access-admin-cli'), JSON.stringify(r.streamIds));
    assert.strictEqual(r.content.record.subject.via, 'cli');
    assert.strictEqual(typeof r.content.record.subject.osUser, 'string');
    assert.deepStrictEqual(r.content.record.target, { trail: 'platform-trail' });
    assert.deepStrictEqual(r.content.record.diff, { retentionDays: null, before: T + 1.5 * DAY });
    const result = r.content.record.result;
    assert.strictEqual(result.trigger, 'cli');
    assert.strictEqual(result.cutoffTime, T + 1.5 * DAY);
    assert.strictEqual(result.removed, 2);
    assert.deepStrictEqual(result.first, { time: T, id: 'ptrp-0' });
    assert.deepStrictEqual(result.last, { time: T + DAY, id: 'ptrp-1' });
    assert.strictEqual(result.capped, false);
    if ((await require('@pryv/boiler').getConfig()).get('audit:chain:active') === true) {
      // The records removed are chained: the anchor at the cut (unsigned: no checkpoint key here), stored in the trail.
      assert.deepStrictEqual([result.anchor?.reason, result.anchor?.keyId, result.anchor?.signature], ['prune', null, null]);
      assert.ok((await trail.auditCheckpoints()).some((c) => c.reason === 'prune' && c.seq === result.anchor.seq && c.rowHash === result.anchor.rowHash));
    } else {
      assert.strictEqual(result.anchor, null);
    }
    assert.ok('exportRef' in result);
    // Nothing older left: nothing to do, nothing recorded.
    const again = runCli(['audit', 'prune', '--before', at(T + 1.5 * DAY), '--yes']);
    assert.strictEqual(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /nothing removed/);
    assert.strictEqual((await prunedSince(seen)).length, 1);
  });

  it('[PTRP5] pruneOnlyExported: nothing goes that no recorded export covers; after an export, up to where it stops', async () => {
    const watermark = { audit__platformTrail__pruneOnlyExported: 'true' };
    const seen = await prunedIds();
    const none = runCli(['audit', 'prune', '--before', at(T + 5 * DAY), '--yes'], watermark);
    assert.strictEqual(none.status, 1, none.stdout + none.stderr);
    assert.match(none.stderr, /admin: nothing removed\./);
    assert.match(none.stderr, /3 record\(s\) older than .* are left: no recorded export covers them/);
    assert.deepStrictEqual(await left(), Object.keys(IDS));
    assert.deepStrictEqual(await prunedSince(seen), []);
    // An export of everything before T + 1.5 days (no --since: from the start).
    const out = path.join(dir, 'until.jsonl');
    const exp = runCli(['audit', 'export', '--out', out, '--until', at(T + 1.5 * DAY)]);
    assert.strictEqual(exp.status, 0, exp.stdout + exp.stderr);
    const sha256 = JSON.parse(fs.readFileSync(out + MANIFEST_SUFFIX, 'utf8')).sha256;
    const dry = runCli(['audit', 'prune', '--before', at(T + 5 * DAY), '--dry-run'], watermark);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, new RegExp('watermark +on: the recorded exports cover the trail until ' + at(T + 1.5 * DAY).replace(/\./g, '\\.')));
    assert.match(dry.stdout, /held back +1 /);
    const res = runCli(['audit', 'prune', '--before', at(T + 5 * DAY), '--yes'], watermark);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Removed 2 record\(s\)/);
    assert.match(res.stdout, /1 record\(s\) older than .* are left/);
    assert.deepStrictEqual(await left(), ['ptrp-2', 'ptrp-10']);
    const [r] = await prunedSince(seen);
    assert.deepStrictEqual(r.content.record.diff, { retentionDays: null, before: T + 5 * DAY, pruneOnlyExported: true });
    assert.strictEqual(r.content.record.result.exportedUntil, T + 1.5 * DAY);
    assert.strictEqual(r.content.record.result.cutoffTime, T + 1.5 * DAY);
    assert.strictEqual(r.content.record.result.exportRef.sha256, sha256);
  });

  it('[PTRP6] never while another removal of the core runs (the daily pass, another prune): refused, nothing removed', async () => {
    assert.ok(await platformDB.setAccessStateIfAbsent(runKey, { at: Date.now(), trigger: 'pass' }, Date.now() + 120000));
    try {
      const seen = await prunedIds();
      const res = runCli(['audit', 'prune', '--before', at(T + 1.5 * DAY), '--yes']);
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stderr, /a removal of this core's platform trail is running/);
      assert.deepStrictEqual(await left(), Object.keys(IDS));
      assert.deepStrictEqual(await prunedSince(seen), []);
    } finally {
      await platformDB.deleteAccessState(runKey);
    }
    assert.strictEqual((await platformDB.getAccessState(runKey)), null);
    const res = runCli(['audit', 'prune', '--before', at(T + 1.5 * DAY), '--yes']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.strictEqual((await platformDB.getAccessState(runKey)), null, 'released at the end of the run');
  });

  const chainOn = async () => (await require('@pryv/boiler').getConfig()).get('audit:chain:active') === true;

  it('[PTRP9] a trail whose audit chain fails the check below the cut: refused, says the class, the seq and how to verify; nothing written nor removed', async function () {
    if (!(await chainOn())) return this.skip();
    // Whoever writes the store edits the oldest record (seq 1 of the emptied trail).
    const first = await trail.getOneEvent('ptrp-0');
    await trail.updateEvent('ptrp-0', { ...first, description: 'edited' });
    const seen = await prunedIds();
    const res = runCli(['audit', 'prune', '--before', at(T + 1.5 * DAY), '--yes']);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /admin: refused, nothing written nor removed: the audit chain of the platform trail fails/);
    assert.match(res.stderr, /row-mismatch at seq 1/);
    assert.match(res.stderr, /node bin\/audit-chain\.js verify --user platform-trail/);
    assert.doesNotMatch(res.stderr, /its record is in the trail|run it again/);
    assert.deepStrictEqual(await left(), Object.keys(IDS));
    assert.deepStrictEqual(await prunedSince(seen), []);
  });

  it('[PTRP10] records older than --before chained above the cut: says how many wait and why, nothing removed', async function () {
    if (!(await chainOn())) return this.skip();
    // Appended at the head with a time older than every other record: it waits until the records chained before it are old enough.
    const time = T - DAY;
    await trail.createEvent({
      id: 'ptrp-back',
      streamIds: ['access-ptrp', 'action-ptrp.record'],
      type: 'audit-log/pryv-api',
      time,
      endTime: time,
      created: time,
      createdBy: 'system',
      modified: time,
      modifiedBy: 'system',
      content: { record: { subject: { via: 'admin-key' } }, action: 'ptrp.record' }
    });
    const seen = await prunedIds();
    const res = runCli(['audit', 'prune', '--before', at(T - 0.5 * DAY), '--yes']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Nothing removed from the platform trail of this core\./);
    assert.match(res.stdout, /1 record\(s\) older than .* wait: they are chained in the audit chain above the cut, after a record not old enough yet \(seq 1\)/);
    assert.doesNotMatch(res.stdout, /No record older than/);
    assert.ok(await exists('ptrp-back'));
    assert.deepStrictEqual(await left(), Object.keys(IDS));
    assert.deepStrictEqual(await prunedSince(seen), []);
  });

  it('[PTRP7] a removal whose record this process cannot write is refused before anything is read or removed', async function () {
    if (typeof storage.existingPathForUser !== 'function' || process.getuid?.() === 0) return this.skip(); // a file per account, not run as root
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const file = storage.existingPathForUser(PLATFORM_TRAIL_USER_ID);
    const mode = fs.statSync(file).mode & 0o777;
    fs.chmodSync(file, 0o444);
    try {
      const res = runCli(['audit', 'prune', '--before', at(T + 1.5 * DAY), '--yes']);
      assert.strictEqual(res.status, 1, res.stdout);
      assert.match(res.stderr, /refused, nothing done/);
    } finally {
      fs.chmodSync(file, mode);
    }
    assert.deepStrictEqual(await left(), Object.keys(IDS));
  });
});
