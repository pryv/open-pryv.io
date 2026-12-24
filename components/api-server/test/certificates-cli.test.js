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
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const cuid = require('cuid');

const CLI = path.resolve(__dirname, '../../../bin/certificates.js');
const AtRestEncryption = require('business/src/acme/AtRestEncryption.ts');
const { AT_REST_PURPOSE } = require('business/src/acme/CertRenewer.ts');

const KEY = crypto.randomBytes(32);
const FORMER = crypto.randomBytes(32);
const OTHER = crypto.randomBytes(32);

function runCli (args, extraEnv = {}) {
  // A child process: the real boiler and platform store path.
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv(), letsEncrypt__atRestKey: KEY.toString('base64'), ...extraEnv },
    encoding: 'utf8',
    timeout: 30000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function sealed (plaintext, key, context) {
  return AtRestEncryption.encrypt(plaintext, AtRestEncryption.deriveKey(key, AT_REST_PURPOSE), context);
}

describe('[CRTC] bin/certificates.js', function () {
  this.timeout(60000);
  let db;

  before(async function () {
    await initTests();
    await initCore();
    db = require('storages').platformDB;
  });

  /** No certificate nor ACME account row: what a test stores is all there is. */
  async function clearRows () {
    for (const { hostname } of await db.listCertificates()) await db.deleteCertificate(hostname);
    await db.deletePlatformKv('tls-acme-account');
  }
  async function storeCert (hostname, key) {
    await db.setCertificate(hostname, { certPem: 'CERT', chainPem: '', keyPem: sealed('TLS-KEY', key, 'tls-cert:' + hostname), issuedAt: 1, expiresAt: 2 });
  }
  beforeEach(clearRows);
  after(clearRows);

  it('[CRTC1] --help prints the usage; a flag of another command is refused', () => {
    const help = runCli(['--help']);
    assert.strictEqual(help.status, 0);
    assert.match(help.stdout, /node bin\/certificates\.js drop --yes \[--account\]/);
    const wrong = runCli(['status', '--yes']);
    assert.strictEqual(wrong.status, 1);
    assert.match(wrong.stderr, /--yes does not go with 'status'/);
  });

  it('[CRTC2] status: under which key each row opens; exit 2 when one opens under neither; never a key', async () => {
    const a = 'crtc2-a-' + cuid.slug() + '.example.com';
    const b = 'crtc2-b-' + cuid.slug() + '.example.com';
    await storeCert(a, KEY);
    await storeCert(b, FORMER);
    await db.setAcmeAccount({ accountKey: sealed('ACCOUNT', FORMER, 'acme-account'), accountUrl: 'https://acme/acct/1', email: null });
    const withPrevious = runCli(['status'], { letsEncrypt__atRestKeyPrevious: FORMER.toString('base64') });
    assert.strictEqual(withPrevious.status, 0, withPrevious.stdout + withPrevious.stderr);
    assert.match(withPrevious.stdout, new RegExp('tls-cert/' + a.replace(/\./g, '\\.') + ' \\(key\\): under letsEncrypt\\.atRestKey\\n'));
    assert.match(withPrevious.stdout, new RegExp('tls-cert/' + b.replace(/\./g, '\\.') + ' \\(key\\): under letsEncrypt\\.atRestKeyPrevious'));
    assert.match(withPrevious.stdout, /tls-acme-account \(account\): under letsEncrypt\.atRestKeyPrevious/);
    assert.match(withPrevious.stdout, /1 under the key in effect, 2 under the previous key, 0 under neither, 0 unreadable/);
    const json = runCli(['status', '--json'], { letsEncrypt__atRestKeyPrevious: OTHER.toString('base64') });
    assert.strictEqual(json.status, 2, json.stdout + json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.atRestKeyPrevious, true);
    assert.deepEqual(parsed.rows.map((r) => r.state).sort(), ['current', 'neither', 'neither']);
    for (const out of [withPrevious, json]) {
      for (const k of [KEY, FORMER, OTHER]) assert.ok(!(out.stdout + out.stderr).includes(k.toString('base64')), 'no key printed');
    }
    assert.notStrictEqual(await db.getCertificate(b), null, 'a status writes nothing');
  });

  it('[CRTC3] drop: refused without --yes (nothing removed); with --yes the certificate rows go, the account row only with --account', async () => {
    const a = 'crtc3-' + cuid.slug() + '.example.com';
    await storeCert(a, OTHER);
    await db.setAcmeAccount({ accountKey: sealed('ACCOUNT', OTHER, 'acme-account'), accountUrl: 'https://acme/acct/2', email: null });
    const refused = runCli(['drop']);
    assert.strictEqual(refused.status, 2, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /Refused, nothing removed: .*repeat with --yes/);
    assert.match(refused.stderr, new RegExp('tls-cert/' + a.replace(/\./g, '\\.')));
    assert.notStrictEqual(await db.getCertificate(a), null);

    const certsOnly = runCli(['drop', '--yes']);
    assert.strictEqual(certsOnly.status, 0, certsOnly.stdout + certsOnly.stderr);
    assert.match(certsOnly.stdout, new RegExp('Removed: tls-cert/' + a.replace(/\./g, '\\.') + '\\.'));
    assert.strictEqual(await db.getCertificate(a), null);
    assert.notStrictEqual(await db.getAcmeAccount(), null, 'the account row is kept without --account');

    const account = runCli(['drop', '--yes', '--account']);
    assert.strictEqual(account.status, 0, account.stdout + account.stderr);
    assert.match(account.stdout, /Removed: tls-acme-account\..*with a new ACME account/s);
    assert.strictEqual(await db.getAcmeAccount(), null);
    const nothing = runCli(['drop', '--yes', '--account']);
    assert.strictEqual(nothing.status, 0);
    assert.match(nothing.stdout, /Nothing to remove/);
  });

  it('[CRTC4] a removal leaves a platform-trail record: the rows and hostnames, never a key', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const since = Date.now() / 1000 - 1;
    const host = 'crtc4-' + cuid.slug() + '.example.com';
    await storeCert(host, KEY);
    await db.setAcmeAccount({ accountKey: sealed('ACCOUNT', KEY, 'acme-account'), accountUrl: 'https://acme/acct/3', email: null });
    const res = runCli(['drop', '--yes', '--account']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.certificates.delete'] }]] }] }))
      .filter((e) => e.time >= since && e.content.record.target?.hostnames?.includes(host));
    assert.equal(records.length, 1);
    const record = records[0];
    assert.ok(record.streamIds.includes('access-certificates-cli'), JSON.stringify(record.streamIds));
    assert.strictEqual(record.content.record.subject.via, 'cli');
    assert.deepStrictEqual(record.content.record.target, { rows: ['tls-cert/' + host, 'tls-acme-account'], hostnames: [host], account: true });
    assert.ok(!JSON.stringify(record).includes(KEY.toString('base64')));
  });
});
