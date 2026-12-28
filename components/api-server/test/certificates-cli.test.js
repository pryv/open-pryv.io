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
    // after an exposure: what the removal does not do, and the order
    assert.match(help.stdout, /This tool neither\s+deactivates the account nor revokes a certificate\. Copy the former\s+certificate files aside first/);
    assert.match(help.stdout, /once every core serves the\s+new certificate\. Revoked before that/);
    assert.match(help.stdout, /--account removes the only stored copy of\s+the account key/);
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

  /** The platform store, every call counted by name (the engine itself: its private state stays its own). */
  function counted (calls) {
    return new Proxy(db, {
      get (target, name) {
        const value = target[name];
        if (typeof value !== 'function') return value;
        return (...args) => { calls.push(name); return value.apply(target, args); };
      }
    });
  }
  const PROD = 'https://acme-v02.api.letsencrypt.org/directory';
  const STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';
  function opens (encoded, key, context) {
    try { return AtRestEncryption.decrypt(encoded, AtRestEncryption.deriveKey(key, AT_REST_PURPOSE), context).toString('utf8'); } catch { return null; }
  }

  it('[CRTC5] on the real platform store, the renewer seals again every row under the previous key with the conditional write; status then says the previous key can go', async () => {
    const { CertRenewer } = require('business/src/acme/CertRenewer.ts');
    const served = 'crtc5-a-' + cuid.slug() + '.example.com';
    const former = 'crtc5-b-' + cuid.slug() + '.example.com';
    await storeCert(served, FORMER);
    await storeCert(former, FORMER);
    const stagingUrl = 'https://acme-staging-v02.api.letsencrypt.org/acme/acct/55';
    await db.setAcmeAccount({ accountKey: sealed('TOP', FORMER, 'acme-account'), accountUrl: stagingUrl, email: null, directories: { [STAGING]: { accountKey: sealed('STAGING', FORMER, 'acme-account:' + STAGING), accountUrl: stagingUrl, email: null } } });
    const calls = [];
    const lines = [];
    const renewer = new CertRenewer({ platformDB: counted(calls), atRestKey: KEY, atRestKeyPrevious: FORMER, writer: true, directoryUrl: PROD, log: (l) => lines.push(l) });
    const rewritten = await renewer.resealPreviousRows();
    assert.deepEqual(rewritten.sort(), ['tls-acme-account', 'tls-cert/' + former, 'tls-cert/' + served].sort(), lines.join('\n'));
    assert.equal(calls.filter((c) => c === 'replacePlatformKvIfValue').length, 3, calls.join(','));
    assert.ok(!calls.includes('setCertificate') && !calls.includes('setAcmeAccount'), calls.join(','));
    for (const host of [served, former]) {
      const row = await db.getCertificate(host);
      assert.equal(opens(row.keyPem, KEY, 'tls-cert:' + host), 'TLS-KEY');
      assert.equal(row.certPem, 'CERT');
    }
    const account = await db.getAcmeAccount();
    assert.equal(opens(account.accountKey, KEY, 'acme-account'), 'TOP');
    assert.equal(opens(account.directories[STAGING].accountKey, KEY, 'acme-account:' + STAGING), 'STAGING');
    assert.deepEqual(Object.keys(account.directories), [STAGING], 'no account created');
    assert.deepEqual(await renewer.resealPreviousRows(), [], 'nothing left');
    const status = runCli(['status'], { letsEncrypt__atRestKeyPrevious: FORMER.toString('base64') });
    assert.strictEqual(status.status, 0, status.stdout + status.stderr);
    assert.match(status.stdout, /4 under the key in effect, 0 under the previous key, 0 under neither, 0 unreadable/);
    assert.match(status.stdout, /Nothing is left under letsEncrypt\.atRestKeyPrevious: it can be removed/);
  });

  it('[CRTC6] on the real platform store, a row changed between the read and the conditional write is kept as it is now', async () => {
    const { CertRenewer } = require('business/src/acme/CertRenewer.ts');
    const host = 'crtc6-' + cuid.slug() + '.example.com';
    await storeCert(host, FORMER);
    const renewal = { certPem: 'RENEWED', chainPem: '', keyPem: sealed('NEW-KEY', KEY, 'tls-cert:' + host), issuedAt: 3, expiresAt: 4 };
    const calls = [];
    const store = counted(calls);
    const changing = new Proxy(store, {
      get (target, name) {
        if (name !== 'replacePlatformKvIfValue') return target[name];
        // a renewal lands after the read, before the write: the engine's own comparison refuses the write
        return async (key, expected, next) => { await db.setCertificate(host, renewal); return target.replacePlatformKvIfValue(key, expected, next); };
      }
    });
    const lines = [];
    const renewer = new CertRenewer({ platformDB: changing, atRestKey: KEY, atRestKeyPrevious: FORMER, writer: true, log: (l) => lines.push(l) });
    assert.equal((await renewer.getCertificate(host)).keyPem, 'TLS-KEY', 'the row as read');
    assert.ok(calls.includes('replacePlatformKvIfValue'));
    assert.deepEqual(await db.getCertificate(host), renewal, 'the renewal is kept');
    assert.ok(!lines.some((l) => /rewritten under/.test(l)), lines.join('\n'));

    // the account row removed (`drop --account`) between the read and the rewrite: not written back
    await db.setAcmeAccount({ accountKey: sealed('ACC', FORMER, 'acme-account:' + PROD), accountUrl: 'https://acme-v02.api.letsencrypt.org/acme/acct/66', email: null, directories: { [PROD]: { accountKey: sealed('ACC', FORMER, 'acme-account:' + PROD), accountUrl: 'https://acme-v02.api.letsencrypt.org/acme/acct/66', email: null } } });
    let once = true;
    const dropping = new Proxy(db, {
      get (target, name) {
        const value = target[name];
        if (name !== 'getPlatformKv') return typeof value === 'function' ? value.bind(target) : value;
        return async (key) => {
          const raw = await target.getPlatformKv(key);
          if (once && key === 'tls-acme-account') { once = false; await target.deletePlatformKv(key); }
          return raw;
        };
      }
    });
    const accountRenewer = new CertRenewer({ platformDB: dropping, atRestKey: KEY, atRestKeyPrevious: FORMER, writer: true, directoryUrl: PROD, log: () => {} });
    assert.equal(await accountRenewer.ensureAccount({ create: false }), null);
    assert.equal(await db.getAcmeAccount(), null, 'not written back');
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
