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
 * text, CSV or JSON; recorded in the platform trail (fields, format, count),
 * never a name nor an email.
 */

const path = require('path');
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
  // Created out of order: the listing sorts them.
  const accounts = [
    { name: prefix + 'c', phoneNumber: 'plain' },
    { name: prefix + 'a', phoneNumber: 'a,"quoted"' },
    { name: prefix + 'b', phoneNumber: 'tab\there' }
  ];
  const names = accounts.map((a) => a.name).sort();

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
    fixtures = getNewFixture();
    for (const a of accounts) {
      a.id = (await fixtures.user(a.name, { email: a.name + '@adul.example.com', language: 'fr', phoneNumber: a.phoneNumber })).attrs.id;
    }
  });

  after(async function () {
    await fixtures.clean();
  });

  /** The `admin.cli.users.listed` records since `since` (null: no platform trail kept). */
  async function trailRecords (since) {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return null;
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    return (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.users.listed'] }]] }] })).filter((e) => e.time >= since);
  }

  it('[ADUL1] --json: the answer of GET /system/admin/users, every account sorted by username', async () => {
    const res = runCli(['users', 'list', '--json']);
    assert.strictEqual(res.status, 0, res.stderr);
    const cli = JSON.parse(res.stdout);
    const route = await coreRequest.get('/system/admin/users').set('authorization', adminKey);
    assert.strictEqual(route.status, 200);
    assert.strictEqual(cli.total, route.body.total);
    const byName = (list) => Object.fromEntries(list.map((u) => [u.username, u]));
    assert.deepStrictEqual(byName(cli.users), byName(route.body.users), 'the same entries, the same fields');
    const listed = cli.users.map((u) => u.username);
    assert.deepStrictEqual(listed, [...listed].sort(), 'in username order');
    const ours = cli.users.filter((u) => u.username.startsWith(prefix));
    assert.deepStrictEqual(ours.map((u) => u.username), names);
    assert.strictEqual(ours[0].email, names[0] + '@adul.example.com');
    assert.strictEqual(ours[0].id, accounts.find((a) => a.name === names[0]).id);
    for (const hidden of ['password', 'passwordHash', 'appId', 'invitationToken', 'referer']) assert.ok(!ours.some((u) => hidden in u), hidden);
  });

  it('[ADUL2] text: one line per account, username, id, email, language by a tab, in a stable order; a control character shows as ?', () => {
    const first = runCli(['users', 'list']);
    assert.strictEqual(first.status, 0, first.stderr);
    const lines = first.stdout.trimEnd().split('\n');
    const ours = lines.filter((l) => l.startsWith(prefix));
    assert.deepStrictEqual(ours, names.map((n) => [n, accounts.find((a) => a.name === n).id, n + '@adul.example.com', 'fr'].join('\t')));
    assert.strictEqual(runCli(['users', 'list']).stdout, first.stdout, 'the same order on each run');
    const phones = runCli(['users', 'list', '--fields', 'username,phoneNumber']);
    assert.strictEqual(phones.status, 0, phones.stderr);
    assert.ok(phones.stdout.split('\n').includes(prefix + 'b\ttab?here'), phones.stdout);
  });

  it('[ADUL3] --csv: a header line, then each account; a value with a comma or a quote is quoted', () => {
    const res = runCli(['users', 'list', '--csv', '--fields', 'username,email,phoneNumber']);
    assert.strictEqual(res.status, 0, res.stderr);
    const lines = res.stdout.trimEnd().split('\n');
    assert.strictEqual(lines[0], 'username,email,phoneNumber');
    assert.deepStrictEqual(lines.filter((l) => l.startsWith(prefix)), [
      prefix + 'a,' + prefix + 'a@adul.example.com,"a,""quoted"""',
      prefix + 'b,' + prefix + 'b@adul.example.com,tab\there',
      prefix + 'c,' + prefix + 'c@adul.example.com,plain'
    ]);
  });

  it('[ADUL4] --json --fields: only those fields; each run recorded in the platform trail, never a name nor an email', async () => {
    const since = Date.now() / 1000 - 1;
    const res = runCli(['users', 'list', '--json', '--fields', 'username,email']);
    assert.strictEqual(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    for (const u of parsed.users) assert.deepStrictEqual(Object.keys(u), ['username', 'email']);
    const all = await trailRecords(since);
    if (all != null) {
      // this run's record (the earlier tests' runs are recorded too)
      const records = all.filter((e) => e.content.record.diff?.fields === 'username,email');
      assert.strictEqual(records.length, 1, JSON.stringify(all.map((e) => e.content.record.diff)));
      const record = records[0].content.record;
      assert.strictEqual(record.subject.via, 'cli');
      assert.deepStrictEqual(record.diff, { fields: 'username,email', format: 'json' });
      assert.deepStrictEqual(record.result, { accounts: parsed.users.length });
      const text = JSON.stringify(records[0]);
      assert.ok(!text.includes(prefix), 'no name nor email');
    }
  });

  it('[ADUL5] bad arguments are refused, nothing listed', () => {
    for (const args of [['users'], ['users', 'list', 'x'], ['users', 'show'], ['users', 'list', '--json', '--csv'], ['users', 'list', '--username', 'a'],
      ['users', 'list', '--limit', '5'], ['users', 'list', '--fields', 'a b'], ['users', 'list', '--fields', ''], ['limits', 'report', '--csv'], ['roles', 'list', '--fields', 'username']]) {
      const res = runCli(args);
      assert.strictEqual(res.status, 2, args.join(' ') + ': ' + res.stderr);
      assert.strictEqual(res.stdout, '', args.join(' '));
    }
    const unknown = runCli(['users', 'list', '--fields', 'username,password']);
    assert.strictEqual(unknown.status, 2, unknown.stderr);
    assert.match(unknown.stderr, /not a field of the list: "password"/);
    assert.strictEqual(unknown.stdout, '');
  });
});
