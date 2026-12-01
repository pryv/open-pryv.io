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
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, charlatan, config */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');

// components/audit/test/acceptance -> repo root is four levels up.
const CLI = path.resolve(__dirname, '../../../../bin/breach-scope.js');
const REPO_ROOT = path.resolve(__dirname, '../../../../');

function runCli (args, extraEnv = {}) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60000,
    // inherit NODE_ENV=test + rqlite/PG/pepper injection, and the run's storage engines
    env: { ...process.env, ...childStorageEngineEnv(), ...extraEnv }
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[BRSC] bin/breach-scope.js CLI', function () {
  // Every case spawns the CLI as a child process (a full node boot), which can
  // take over mocha's 2 s default on a loaded machine: the timeout belongs to
  // the whole suite, not only to the before hook.
  this.timeout(60000);
  let username, personalToken, appAccessId;
  let basePath, tmpDir;
  let sinceIso, untilIso;

  before(async function () {
    this.timeout(60000);
    await initTests();
    if (!config.get('audit:active')) { this.skip(); return; }
    // The SQLite base-storage engine is selected by an in-memory, load-time
    // test override that only the in-process core honours. This case drives the
    // CLI as a SEPARATE child process, which boots from config files and so
    // falls back to the default (PostgreSQL) engine — reading a different users
    // index than the one this test seeded, and never resolving the subject's
    // home core. The CLI logic itself is engine-agnostic and fully exercised on
    // the PostgreSQL matrix; skip the spawned-subprocess case under SQLite.
    if (process.env.STORAGE_ENGINE === 'sqlite') { this.skip(); return; }
    await initCore();

    const fixtures = getNewFixture();
    username = charlatan.Lorem.characters(8).toLowerCase();
    const user = await fixtures.user(username, { password: cuid() });
    await user.stream({ id: 'yo', name: 'YO' });
    personalToken = cuid();
    await user.access({ type: 'personal', token: personalToken });
    await user.session(personalToken);
    basePath = '/' + username;

    // App access created through the API so the reverse-index hook indexes it.
    const created = await coreRequest
      .post(basePath + '/accesses')
      .set('Authorization', personalToken)
      .send({ name: 'brsc-' + cuid(), type: 'app', token: 'brsc-tok-' + cuid(), permissions: [{ streamId: 'yo', level: 'manage' }] });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    appAccessId = created.body.access.id;
    const appToken = created.body.access.token;

    // Seed events, then drive a spread of audited calls with the app access.
    for (let i = 0; i < 3; i++) {
      await coreRequest.post(basePath + '/events').set('Authorization', appToken)
        .send({ streamIds: ['yo'], type: 'note/txt', content: 'e' + i });
    }
    const sinceTs = Date.now() / 1000 - 300;
    sinceIso = new Date((sinceTs) * 1000).toISOString();

    // scoped read (recordCount = 3), a getOne, a write, and an error call
    const list = await coreRequest.get(basePath + '/events').set('Authorization', appToken).query({ streams: ['yo'] });
    assert.strictEqual(list.status, 200);
    const firstId = list.body.events[0].id;
    await coreRequest.get(basePath + '/events/' + firstId).set('Authorization', appToken);
    await coreRequest.post(basePath + '/events').set('Authorization', appToken)
      .send({ streamIds: ['yo'], type: 'note/txt', content: 'written-during-window' });
    await coreRequest.get(basePath + '/events').set('Authorization', appToken).query({ fromTime: 'not-a-number' });

    untilIso = new Date((Date.now() / 1000 + 300) * 1000).toISOString();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brsc-'));
  });

  after(async function () {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    const { getUsersRepository } = require('business/src/users/index.ts');
    const usersRepository = await getUsersRepository();
    await usersRepository.deleteAll();
  });

  it('[BRSC1] produces a JSON report resolving the subject + record counts (hashed-mode recovery)', function () {
    const res = runCli(['--access', appAccessId, '--since', sinceIso, '--until', untilIso, '--json']);
    assert.strictEqual(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.reportVersion, 1);
    assert.strictEqual(report.subject.count, 1);
    // Hashed-mode: the CLI recovered the plaintext username locally from the token.
    assert.strictEqual(report.subject.username, username, 'subject resolved from the access token');
    assert.strictEqual(report.access.type, 'app');
    assert.ok(report.records.read.recordsRead >= 3, 'scoped read of the 3 seeded events counted: ' + report.records.read.recordsRead);
    assert.ok(report.records.written.calls >= 1, 'the write during the window counted');
    assert.ok(report.activity.byAction['events.get'] && report.activity.byAction['events.get'].valid >= 1);
    assert.ok(report.activity.errorCalls >= 1, 'the bad-parameter read is an error row');
    const codes = report.caveats.map((c) => c.code);
    assert.ok(codes.includes('G7') && codes.includes('G2') && !codes.includes('G1'), 'caveats present, no G1');
    // OD2: the local stream 'yo' resolves to its name best-effort.
    const yoStream = report.dataCategories.streams.find((s) => s.id === 'yo');
    assert.ok(yoStream, 'yo stream present in dataCategories');
    assert.strictEqual(yoStream.name, 'YO', 'stream-name resolution filled the name');
    assert.strictEqual(yoStream.resolvedAtReportTime, true);
  });

  it('[BRSC7] --json output stays parseable with console logs on (logs go to stderr)', function () {
    const res = runCli(['--access', appAccessId, '--since', sinceIso, '--until', untilIso, '--json'], { LOGS: 'debug' });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(JSON.parse(res.stdout).reportVersion, 1);
    assert.ok(res.stderr.length > 0, 'the logs are on stderr');
  });

  it('[BRSC2] --output writes both a .json and a .md file', function () {
    const jsonOut = path.join(tmpDir, 'report.json');
    const mdOut = path.join(tmpDir, 'report.md');
    const res = runCli(['--access', appAccessId, '--since', sinceIso, '--until', untilIso, '--output', jsonOut, '--output', mdOut]);
    assert.strictEqual(res.status, 0, res.stderr);
    const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.strictEqual(report.subject.username, username);
    const md = fs.readFileSync(mdOut, 'utf8');
    assert.ok(md.includes('# Breach-scope report'));
    assert.ok(md.includes('actual exposure per call is <= scope'));
  });

  it('[BRSC6] the report files are readable by their owner only, also when they already existed', function () {
    const jsonOut = path.join(tmpDir, 'mode-report.json');
    const mdOut = path.join(tmpDir, 'mode-report.md');
    fs.writeFileSync(mdOut, 'old');
    fs.chmodSync(mdOut, 0o644);
    const res = runCli(['--access', appAccessId, '--since', sinceIso, '--until', untilIso, '--output', jsonOut, '--output', mdOut]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(fs.statSync(jsonOut).mode & 0o777, 0o600, 'a new report file');
    assert.strictEqual(fs.statSync(mdOut).mode & 0o777, 0o600, 'a report file written over');
  });

  it('[BRSC8] the report lists the administration acts on the account in the window, from the platform trail, never its name', async function () {
    const app = globalThis.app;
    if (!app.systemAPI.has('system.getUserInfo')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    const storage = require('storages').auditStorage;
    if (storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const since = Date.now() / 1000 - 1;
    const read = await coreRequest.get('/system/user-info/' + username).set('authorization', config.get('auth:adminAccessKey'));
    assert.strictEqual(read.status, 200, JSON.stringify(read.body));
    // The record is written once the answer is sent.
    const deadline = Date.now() + 5000;
    for (;;) {
      const rows = await (await storage.forUser(PLATFORM_TRAIL_USER_ID)).getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-system.getUserInfo'] }]] }] });
      if (rows.some((e) => e.time >= since) || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const res = runCli(['--access', appAccessId, '--since', sinceIso, '--until', new Date(Date.now() + 60000).toISOString(), '--json']);
    assert.strictEqual(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.platformTrail.available, true, JSON.stringify(report.platformTrail));
    const act = report.platformTrail.records.find((r) => r.methodId === 'system.getUserInfo' && r.time >= since);
    assert.ok(act != null, JSON.stringify(report.platformTrail));
    assert.deepStrictEqual([act.outcome, act.subject.via], ['done', 'admin-key']);
    assert.ok(!JSON.stringify(report.platformTrail).includes(username), 'no name in the section');
    const md = runCli(['--access', appAccessId, '--since', sinceIso, '--until', new Date(Date.now() + 60000).toISOString()]);
    assert.match(md.stdout, /Administration acts on the account/);
    assert.match(md.stdout, /system\.getUserInfo/);
  });

  it('[BRSC9] administrators\' ids are withheld unless asked, a delegate match is told apart, records hashed under another key are counted', async function () {
    const storage = require('storages').auditStorage;
    if (storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const C = require('audit/src/Constants.ts').default;
    const { getUsersRepository } = require('business/src/users/index.ts');
    const userId = await (await getUsersRepository()).getUserIdForUsername(username);
    assert.ok(userId != null);
    const trail = await storage.forUser(C.PLATFORM_TRAIL_USER_ID);
    const now = Date.now() / 1000;
    const record = (methodId, subject, target) => ({
      id: cuid(),
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: [C.ACCESS_STREAM_ID_PREFIX + 'admin-test', C.ACTION_STREAM_ID_PREFIX + methodId],
      time: now,
      endTime: now,
      created: now,
      modified: now,
      trashed: false,
      type: C.EVENT_TYPE_VALID,
      content: { action: methodId, source: { name: 'admin-test' }, record: { subject, target } }
    });
    await trail.createEvent(record('system.brscOnAccount', { via: 'session', userId: 'brscadmin1', role: 'support', scope: 'platform' }, { userId }));
    await trail.createEvent(record('system.brscAsDelegate', { via: 'admin-key' }, { userId: 'brsc-other-account', delegateUserId: userId }));
    await trail.createEvent(record('system.brscOtherKey', { via: 'admin-key' }, { usernameHash: 'f'.repeat(64), hashKeyId: 'brsc-older-key' }));
    const until = new Date(Date.now() + 60000).toISOString();
    const res = runCli(['--access', appAccessId, '--since', sinceIso, '--until', until, '--json']);
    assert.strictEqual(res.status, 0, res.stderr);
    const section = JSON.parse(res.stdout).platformTrail;
    const byMethod = (s, m) => s.records.find((r) => r.methodId === m);
    assert.strictEqual(section.administratorIds, 'withheld');
    assert.deepStrictEqual(byMethod(section, 'system.brscOnAccount').subject, { via: 'session', userId: null, role: 'support', scope: 'platform' });
    assert.strictEqual(byMethod(section, 'system.brscOnAccount').as, 'account');
    assert.strictEqual(byMethod(section, 'system.brscAsDelegate').as, 'delegate');
    assert.strictEqual(byMethod(section, 'system.brscOtherKey'), undefined, 'not matched by the current key');
    assert.ok(section.otherKeyRecords >= 1, JSON.stringify(section));
    assert.ok(!res.stdout.includes('brscadmin1'), 'no administrator id in the report');
    const shown = JSON.parse(runCli(['--access', appAccessId, '--since', sinceIso, '--until', until, '--json', '--with-admin-ids']).stdout).platformTrail;
    assert.strictEqual(shown.administratorIds, 'shown');
    assert.strictEqual(byMethod(shown, 'system.brscOnAccount').subject.userId, 'brscadmin1');
    const md = runCli(['--access', appAccessId, '--since', sinceIso, '--until', until]).stdout;
    assert.match(md, /\| delegate \|/);
    assert.match(md, /--with-admin-ids/);
    assert.match(md, /name hash made with another key/);
  });

  it('[BRSC3] exits 3 when the accessId is not in the index', function () {
    const res = runCli(['--access', 'cnot-indexed-' + cuid(), '--since', sinceIso, '--json']);
    assert.strictEqual(res.status, 3, res.stderr);
    assert.match(res.stderr, /not in the reverse-index/);
  });

  it('[BRSC4] exits 2 on a bad --since date', function () {
    const res = runCli(['--access', appAccessId, '--since', 'yesterdayish']);
    assert.strictEqual(res.status, 2, res.stderr);
    assert.match(res.stderr, /invalid --since/);
  });

  it('[BRSC5] --help exits 0 with usage', function () {
    const res = runCli(['--help']);
    assert.strictEqual(res.status, 0);
    assert.match(res.stdout, /Usage:/);
  });
});
