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
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

/**
 * [LRPT] `bin/admin.js limits report`: what the accounts hold against the
 * account limits, on the storage the core uses; read-only, usernames and
 * counts only.
 */

const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const { fromCallback } = require('utils');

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

describe('[LRPT] bin/admin.js limits report', function () {
  this.timeout(0);
  let fixtures, big, small, report, helper;
  const SECRET = 'never-printed-content';

  before(async function () {
    await initTests();
    await initCore();
    helper = require('../src/methods/helpers/limitsReport.ts');
    fixtures = getNewFixture();
    big = await makeAccount();
    small = await makeAccount();
    const mall = await require('mall').getMall();
    const storageLayer = await require('storage').getStorageLayer();
    const filler = (bytes) => SECRET + 'a'.repeat(bytes);
    const tracking = { created: 1, createdBy: 'test', modified: 1, modifiedBy: 'test' };
    const seed = (props) => mall.events.create(big.id, { id: cuid(), streamIds: [big.streamId], type: 'note/txt', time: 1, content: 'x', ...tracking, ...props });
    await seed({ content: filler(5000) });
    await seed({ content: filler(7000) });
    await seed({ clientData: { k: filler(3000) } });
    await seed({ description: filler(2500) });
    await coreRequest.put('/' + big.username + '/streams/' + big.streamId).set('Authorization', big.token).send({ clientData: { k: filler(2100) } }).expect(200);
    await coreRequest.put('/' + big.username + '/profile/private').set('Authorization', big.token).send({ k: filler(2200) }).expect(200);
    await fromCallback((cb) => storageLayer.accesses.insertOne({ id: big.id, username: big.username }, {
      type: 'shared', name: cuid(), clientData: { k: filler(2300) }, permissions: Array.from({ length: 30 }, (_, i) => ({ streamId: 'p' + i, level: 'read' })), ...tracking
    }, cb));
    const upload = coreRequest.post('/' + big.username + '/events').set('Authorization', big.token)
      .field('event', JSON.stringify({ streamIds: [big.streamId], type: 'note/txt', content: 'x' }));
    for (let i = 0; i < 3; i++) upload.attach('f' + i, Buffer.alloc(100, 0x61), 'f' + i + '.txt');
    assert.strictEqual((await upload).status, 201);
    report = (assume, accounts = [{ id: big.id, username: big.username }, { id: small.id, username: small.username }]) =>
      helper.buildLimitsReport(accounts, helper.assumedLimits(() => undefined, assume));
  });

  after(async function () {
    await fixtures.clean();
  });

  async function makeAccount () {
    const username = cuid();
    const token = cuid();
    const user = await fixtures.user(username, {});
    await user.access({ type: 'personal', token });
    await user.session(token);
    await user.stream({ id: 's-' + username, name: 's-' + username });
    return { username, token, id: user.attrs.id, streamId: 's-' + username };
  }

  const ASSUME = ['events.maxContentBytes=4000', 'limits.fields.maxClientDataBytes=2000', 'fields.maxDescriptionBytes=2000', 'events.maxAttachments=2', 'accesses.maxPermissions=20'];

  it('[LRPT1] items above each size limit, with the largest one, per account and for the core', async () => {
    const { accounts, totals, failed } = await report(ASSUME);
    assert.deepStrictEqual(failed, []);
    const [b, s] = accounts;
    const over = Object.fromEntries(Object.entries(b.sizes).map(([name, figure]) => [name, figure.over]));
    assert.deepStrictEqual(over, {
      eventContent: 2, eventClientData: 1, eventDescription: 1, eventAttachments: 1, streamClientData: 1, accessClientData: 1, profileSet: 1, accessPermissions: 1
    });
    const exact = { eventContent: 7000 + SECRET.length + 2, eventDescription: 2500 + SECRET.length, eventAttachments: 3, accessPermissions: 30 };
    for (const [name, max] of Object.entries(exact)) assert.strictEqual(b.sizes[name].max, max, name);
    // `{"k":"..."}`, with the space the jsonb text form may add
    for (const [name, bytes] of [['eventClientData', 3000], ['streamClientData', 2100], ['profileSet', 2200], ['accessClientData', 2300]]) {
      const json = bytes + SECRET.length + '{"k":""}'.length;
      assert.ok(b.sizes[name].max === json || b.sizes[name].max === json + 1, name + ' ' + b.sizes[name].max);
    }
    for (const figure of Object.values(s.sizes)) assert.strictEqual(figure.over, 0);
    assert.strictEqual(totals.accounts, 2);
    assert.strictEqual(totals.over.eventContent.accounts, 1);
    assert.strictEqual(totals.over.eventContent.items, 2);
    assert.strictEqual(totals.full, 0);
  });

  it('[LRPT2] the quota figures, and the accounts that would be refused creations; 0 = off', async () => {
    const { accounts: [b] } = await report([]);
    assert.ok(b.usage.events >= 5);
    assert.strictEqual(b.usage.attachmentBytes, 300);
    assert.strictEqual(b.usage.accesses, 1);
    assert.deepStrictEqual(b.full, []);
    const full = await report([`account.maxEvents=${b.usage.events}`, 'account.maxAttachmentBytes=301', 'account.maxAccesses=1']);
    assert.deepStrictEqual(full.accounts[0].full, ['events', 'accesses']);
    assert.strictEqual(full.totals.full, 1);
    const off = await report(['events.maxContentBytes=0', 'fields.maxClientDataBytes=0', 'fields.maxDescriptionBytes=0', 'events.maxAttachments=0', 'accesses.maxPermissions=0']);
    for (const figure of Object.values(off.accounts[0].sizes)) assert.strictEqual(figure.over, 0);
  });

  it('[LRPT3] the command: text and JSON, one account or all, no content printed', () => {
    const assume = ASSUME.flatMap((a) => ['--assume', a]);
    const text = runCli(['limits', 'report', '--account', big.username, ...assume]);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.match(text.stdout, new RegExp(big.username + ': \\d+ events, 300 bytes of attached files, 1 app and shared accesses'));
    assert.match(text.stdout, /eventContent: 2 above limits\.events\.maxContentBytes, largest 70\d\d/);
    assert.match(text.stdout, /With these values 0 account\(s\) would be refused creations\./);
    const json = runCli(['limits', 'report', '--json', '--assume', 'account.maxAccesses=1']);
    const parsed = JSON.parse(json.stdout.slice(json.stdout.indexOf('{')));
    // an account of another suite may be half removed: listed as failed, not hidden
    assert.strictEqual(json.status, parsed.failed.length > 0 ? 1 : 0, json.stderr);
    assert.ok(!parsed.failed.some((f) => f.username === big.username || f.username === small.username));
    assert.ok(parsed.totals.accounts >= 2);
    assert.deepStrictEqual(parsed.accounts.find((a) => a.username === big.username).full, ['accesses']);
    assert.strictEqual(parsed.limits['limits.account.maxAccesses'], 1);
    for (const out of [text.stdout, text.stderr, json.stdout, json.stderr]) assert.ok(!out.includes(SECRET));
  });

  it('[LRPT5] a report longer than a pipe holds is printed whole, whatever the pace of the reader', async () => {
    const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    // every account of the core: enough of them (the report is about 1 KB each in JSON)
    const missing = 100 - (await usersRepository.getAllUsersIdAndName()).length;
    for (let i = 0; i < missing; i++) await fixtures.user(cuid(), {});
    const args = ['limits', 'report', '--json'];
    const direct = runCli(args);
    const parsed = JSON.parse(direct.stdout.slice(direct.stdout.indexOf('{')));
    assert.ok(direct.stdout.length > 80 * 1024, direct.stdout.length + ' characters');
    assert.ok(parsed.accounts.length + parsed.failed.length >= 100);
    // through a shell pipe, to a reader that starts late
    const piped = spawnSync('sh', ['-c', 'node "$0" "$@" | (sleep 3; cat)', CLI, ...args], {
      cwd: path.resolve(__dirname, '../../../'), env: { ...process.env, ...childStorageEngineEnv() }, encoding: 'utf8', timeout: 90000, maxBuffer: 1e8
    });
    assert.strictEqual(JSON.parse(piped.stdout.slice(piped.stdout.indexOf('{'))).totals.accounts, parsed.totals.accounts);
    // a reader that goes away does not hang the command, nor crash it
    const cut = spawnSync('sh', ['-c', 'node "$0" "$@" | head -1', CLI, ...args], {
      cwd: path.resolve(__dirname, '../../../'), env: { ...process.env, ...childStorageEngineEnv() }, encoding: 'utf8', timeout: 90000
    });
    assert.strictEqual(cut.error, undefined);
    assert.ok(!/EPIPE|Unhandled/.test(cut.stderr), cut.stderr);
  });

  it('[LRPT4] bad arguments are refused', () => {
    for (const args of [['limits'], ['limits', 'report', 'x'], ['setup-code', '--json'], ['roles', 'list', '--assume', 'events.maxContentBytes=1']]) {
      assert.strictEqual(runCli(args).status, 2, args.join(' '));
    }
    for (const assume of ['events.nope=1', 'events.maxContentBytes=-1', 'events.maxContentBytes', 'events.maxContentBytes=1=2', 'limits.streams.maxDepth=3']) {
      assert.throws(() => helper.assumedLimits(() => undefined, [assume]), /--assume/, assume);
    }
    assert.strictEqual(runCli(['limits', 'report', '--assume', 'events.nope=1']).status, 1);
  });
});
