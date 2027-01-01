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
/* global initTests, initCore, coreRequest, getNewFixture, assert */

/**
 * [ADUL] `bin/admin.js users list`: the accounts of this core with the fields
 * `GET /system/admin/users` answers (one function for both), by username, as
 * text, CSV or JSON; values set by account holders are masked on a line and
 * defused in a CSV cell, raw in JSON; recorded in the platform trail (fields,
 * format, count) before anything is printed, never a name nor an email.
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');

const CLI = path.resolve(__dirname, '../../../bin/admin.js');

function runCli (args) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv() },
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 1e8
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[ADUL] bin/admin.js users list', function () {
  this.timeout(0);
  let fixtures, adminKey;
  const prefix = 'adul' + Date.now().toString(36);
  const HIDDEN = 'adul-hidden-value';
  // Created out of order: the listing sorts them. `phoneNumber`: a shown custom field the holder sets.
  const accounts = [
    { name: prefix + 'c', phoneNumber: 'plain' },
    { name: prefix + 'a', phoneNumber: 'a,"quoted"', appId: HIDDEN, referer: HIDDEN },
    { name: prefix + 'b', phoneNumber: 'tab\there' },
    { name: prefix + 'd', phoneNumber: '=HYPERLINK("http://x.example/","y")' },
    { name: prefix + 'e', phoneNumber: '+41 79 000 00 00' },
    // ESC, the 8-bit CSI, a line separator and a right-to-left override
    { name: prefix + 'f', phoneNumber: 'esc' + String.fromCharCode(0x1b) + '[31mred' + String.fromCharCode(0x9b) + 'x' + String.fromCharCode(0x2028) + 'y' + String.fromCharCode(0x202e) + 'z' }
  ];
  const names = accounts.map((a) => a.name).sort();
  const byName = (n) => accounts.find((a) => a.name === n);

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
    fixtures = getNewFixture();
    for (const a of accounts) {
      const { name, ...attrs } = a;
      a.id = (await fixtures.user(name, { email: name + '@adul.example.com', language: 'fr', ...attrs })).attrs.id;
    }
  });

  after(async function () {
    await fixtures.clean();
  });

  /** The platform trail of this core, or null where none is kept. */
  async function platformTrail () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return null;
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    return { storage, id: PLATFORM_TRAIL_USER_ID, trail: await storage.forUser(PLATFORM_TRAIL_USER_ID) };
  }

  /** The `admin.cli.users.listed` records of the trail. */
  async function listedRecords (trail) {
    return await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.users.listed'] }]] }] });
  }

  /** The `admin.cli.users.listed` records written while `run` runs (the earlier tests' runs are recorded too). */
  async function recordsOfRun (trail, run) {
    const before = new Set((await listedRecords(trail)).map((e) => e.id));
    const result = run();
    return { result, records: (await listedRecords(trail)).filter((e) => !before.has(e.id)) };
  }

  it('[ADUL1] --json: the answer of GET /system/admin/users, values as stored, every account sorted by username', async () => {
    const res = runCli(['users', 'list', '--json']);
    assert.strictEqual(res.status, 0, res.stderr);
    const cli = JSON.parse(res.stdout);
    const route = await coreRequest.get('/system/admin/users').set('authorization', adminKey);
    assert.strictEqual(route.status, 200);
    assert.strictEqual(cli.total, route.body.total);
    const keyed = (list) => Object.fromEntries(list.map((u) => [u.username, u]));
    assert.deepStrictEqual(keyed(cli.users), keyed(route.body.users), 'the same entries, the same fields');
    const listed = cli.users.map((u) => u.username);
    assert.deepStrictEqual(listed, [...listed].sort(), 'in username order');
    const ours = cli.users.filter((u) => u.username.startsWith(prefix));
    assert.deepStrictEqual(ours.map((u) => u.username), names);
    assert.strictEqual(ours[0].email, names[0] + '@adul.example.com');
    assert.strictEqual(ours[0].id, byName(names[0]).id);
    for (const u of ours) assert.strictEqual(u.phoneNumber, byName(u.username).phoneNumber, 'raw in JSON');
    for (const hidden of ['password', 'passwordHash', 'appId', 'invitationToken', 'referer']) assert.ok(!ours.some((u) => hidden in u), hidden);
    assert.ok(!res.stdout.includes(HIDDEN), 'a hidden field value is never printed');
  });

  it('[ADUL2] text: one line per account, username, id, email, language by a tab, stable order; control, separator and bidi characters show as ?', () => {
    const first = runCli(['users', 'list']);
    assert.strictEqual(first.status, 0, first.stderr);
    const lines = first.stdout.trimEnd().split('\n');
    const ours = lines.filter((l) => l.startsWith(prefix));
    assert.deepStrictEqual(ours, names.map((n) => [n, byName(n).id, n + '@adul.example.com', 'fr'].join('\t')));
    assert.strictEqual(runCli(['users', 'list']).stdout, first.stdout, 'the same order on each run');
    const phones = runCli(['users', 'list', '--fields', 'username,phoneNumber']);
    assert.strictEqual(phones.status, 0, phones.stderr);
    const phoneLines = phones.stdout.split('\n');
    assert.ok(phoneLines.includes(prefix + 'b\ttab?here'), phones.stdout);
    assert.ok(phoneLines.includes(prefix + 'f\tesc?[31mred?x?y?z'), phones.stdout);
    for (const cp of [0x1b, 0x9b, 0x2028, 0x202e]) assert.ok(!phones.stdout.includes(String.fromCharCode(cp)), 'no raw U+' + cp.toString(16));
  });

  it('[ADUL3] --csv: a header line, then each account; quoting, formula cells prefixed with \', control characters masked', () => {
    const res = runCli(['users', 'list', '--csv', '--fields', 'username,email,phoneNumber']);
    assert.strictEqual(res.status, 0, res.stderr);
    const lines = res.stdout.trimEnd().split('\n');
    assert.strictEqual(lines[0], 'username,email,phoneNumber');
    const row = (n, phone) => n + ',' + n + '@adul.example.com,' + phone;
    assert.deepStrictEqual(lines.filter((l) => l.startsWith(prefix)), [
      row(prefix + 'a', '"a,""quoted"""'),
      row(prefix + 'b', 'tab\there'),
      row(prefix + 'c', 'plain'),
      row(prefix + 'd', '"\'=HYPERLINK(""http://x.example/"",""y"")"'),
      row(prefix + 'e', '\'+41 79 000 00 00'),
      row(prefix + 'f', 'esc?[31mred?x?y?z')
    ]);
  });

  it('[ADUL4] --json --fields: only those fields, in that order', () => {
    const res = runCli(['users', 'list', '--json', '--fields', 'username,email']);
    assert.strictEqual(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed.users.length >= accounts.length);
    for (const u of parsed.users) assert.deepStrictEqual(Object.keys(u), ['username', 'email']);
  });

  it('[ADUL6] each run is recorded in the platform trail: fields, format, count, never a name nor an email', async function () {
    const kept = await platformTrail();
    if (kept == null) return this.skip(); // no platform trail kept with this configuration
    const { result: res, records } = await recordsOfRun(kept.trail, () => runCli(['users', 'list', '--csv', '--fields', 'username,email,phoneNumber']));
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(records.length, 1, JSON.stringify(records.map((e) => e.content.record.diff)));
    const record = records[0].content.record;
    assert.strictEqual(record.subject.via, 'cli');
    assert.deepStrictEqual(record.diff, { fields: 'username,email,phoneNumber', format: 'csv' });
    assert.deepStrictEqual(record.result, { accounts: res.stdout.trimEnd().split('\n').length - 1 });
    assert.ok(!JSON.stringify(records[0]).includes(prefix), 'no name nor email');
  });

  it('[ADUL7] a trail this process cannot write: refused before reading, nothing printed, nothing recorded', async function () {
    const kept = await platformTrail();
    if (kept == null || typeof kept.storage.existingPathForUser !== 'function' || process.getuid?.() === 0) return this.skip(); // a trail file, not run as root
    const file = kept.storage.existingPathForUser(kept.id);
    const mode = fs.statSync(file).mode & 0o777;
    const { result: res, records } = await recordsOfRun(kept.trail, () => {
      fs.chmodSync(file, 0o444);
      try {
        return runCli(['users', 'list', '--json']);
      } finally {
        fs.chmodSync(file, mode);
      }
    });
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /refused, nothing done/);
    assert.strictEqual(res.stdout, '');
    assert.strictEqual(records.length, 0);
  });

  it('[ADUL8] a record that fails once the trail was found writable: nothing printed, exit 1', async function () {
    const kept = await platformTrail();
    const db = kept?.trail?.db;
    if (kept == null || typeof db?.prepare !== 'function') return this.skip(); // a trail in an SQLite file of this process
    // The write lock of the trail, held while the tool runs: its record write gives up (busy).
    db.prepare('BEGIN IMMEDIATE').run();
    let res;
    try {
      res = runCli(['users', 'list', '--csv']);
    } finally {
      db.prepare('ROLLBACK').run();
    }
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /the platform-trail record of this act was not written/);
    assert.strictEqual(res.stdout, '', 'nothing printed without its record');
  });

  it('[ADUL5] bad arguments and fields not in the list are refused, nothing listed', () => {
    for (const args of [['users'], ['users', 'list', 'x'], ['users', 'show'], ['users', 'list', '--json', '--csv'], ['users', 'list', '--username', 'a'],
      ['users', 'list', '--limit', '5'], ['users', 'list', '--fields', 'a b'], ['users', 'list', '--fields', ''], ['limits', 'report', '--csv'], ['roles', 'list', '--fields', 'username']]) {
      const res = runCli(args);
      assert.strictEqual(res.status, 2, args.join(' ') + ': ' + res.stderr);
      assert.strictEqual(res.stdout, '', args.join(' '));
    }
    for (const hidden of ['password', 'appId', 'invitationToken', 'referer', 'dbDocuments', 'attachedFiles', 'constructor', '__proto__']) {
      const res = runCli(['users', 'list', '--fields', 'username,' + hidden]);
      assert.strictEqual(res.status, 2, hidden + ': ' + res.stderr);
      assert.match(res.stderr, new RegExp('not a field of the list: "' + hidden + '"'));
      assert.strictEqual(res.stdout, '', hidden);
    }
  });
});
