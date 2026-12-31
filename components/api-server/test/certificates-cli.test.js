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
    assert.match(help.stdout, /node bin\/certificates\.js drop --yes \[--account \| --account-only \| --hostname <name>\]/);
    assert.match(help.stdout, /node bin\/certificates\.js retire \[--certificates <folder>\] \[--account \[<url>\]\.\.\.\] \[--yes\]/);
    assert.match(help.stdout, /a bare --account\s+lists the stored accounts and their URLs, and with --yes is refused/);
    // after an exposure: what the removal does not do, and the order
    assert.match(help.stdout, /Deactivate the account\s+with `retire --account` first: --account removes the only stored\s+copy of its key/);
    assert.match(help.stdout, /revoke\s+them with `retire --certificates` once every core serves the new\s+certificate\. Revoked before that/);
    const wrong = runCli(['status', '--yes']);
    assert.strictEqual(wrong.status, 1);
    assert.match(wrong.stderr, /--yes does not go with 'status'/);
    const scopes = runCli(['drop', '--yes', '--account-only', '--hostname', 'a.example.com']);
    assert.strictEqual(scopes.status, 1);
    assert.match(scopes.stderr, /--account-only and --hostname do not go together/);
    const noValue = runCli(['drop', '--yes', '--hostname']);
    assert.strictEqual(noValue.status, 1);
    assert.match(noValue.stderr, /--hostname needs a value/);
    const emptyFolder = runCli(['retire', '--certificates=']);
    assert.strictEqual(emptyFolder.status, 1);
    assert.match(emptyFolder.stderr, /--certificates needs a value/);
    const trailingBare = runCli(['retire', '--account', 'https://acme.example/acct/1', '--account']);
    assert.strictEqual(trailingBare.status, 1);
    assert.match(trailingBare.stderr, /a bare --account \(list every account\) does not go with --account <url>/);
    const retireFlag = runCli(['retire', '--hostname', 'a.example.com']);
    assert.strictEqual(retireFlag.status, 1);
    assert.match(retireFlag.stderr, /--hostname does not go with 'retire'/);
  });

  it('[CRTC7] drop --hostname removes that certificate row only; an absent one: nothing to remove, the stored rows listed', async () => {
    const a = 'crtc7-a-' + cuid.slug() + '.example.com';
    const b = 'crtc7-b-' + cuid.slug() + '.example.com';
    await storeCert(a, KEY);
    await storeCert(b, KEY);
    await db.setAcmeAccount({ accountKey: sealed('ACCOUNT', KEY, 'acme-account'), accountUrl: 'https://acme/acct/7', email: null });
    const refused = runCli(['drop', '--hostname', a]);
    assert.strictEqual(refused.status, 2, refused.stdout + refused.stderr);
    assert.match(refused.stderr, new RegExp('Refused, nothing removed:[^\\n]*\\n  tls-cert/' + a.replace(/\./g, '\\.') + '\\n'));
    assert.ok(!refused.stderr.includes('tls-cert/' + b) && !refused.stderr.includes('tls-acme-account'), refused.stderr);
    const one = runCli(['drop', '--yes', '--hostname=' + a]);
    assert.strictEqual(one.status, 0, one.stdout + one.stderr);
    assert.match(one.stdout, new RegExp('Removed: tls-cert/' + a.replace(/\./g, '\\.') + '\\.\\n'));
    assert.strictEqual(await db.getCertificate(a), null);
    assert.notStrictEqual(await db.getCertificate(b), null, 'the other row is kept');
    assert.notStrictEqual(await db.getAcmeAccount(), null, 'the account row is kept');
    const absent = runCli(['drop', '--yes', '--hostname', a]);
    assert.strictEqual(absent.status, 0, absent.stdout + absent.stderr);
    assert.match(absent.stdout, new RegExp('Nothing to remove: no certificate row tls-cert/' + a.replace(/\./g, '\\.') + ' .*tls-cert/' + b.replace(/\./g, '\\.')));
  });

  it('[CRTC8] drop --account-only removes the ACME account row and keeps every certificate row', async () => {
    const a = 'crtc8-' + cuid.slug() + '.example.com';
    await storeCert(a, KEY);
    await db.setAcmeAccount({ accountKey: sealed('ACCOUNT', KEY, 'acme-account'), accountUrl: 'https://acme/acct/8', email: null });
    const refused = runCli(['drop', '--account-only']);
    assert.strictEqual(refused.status, 2, refused.stdout + refused.stderr);
    assert.doesNotMatch(refused.stderr, /tls-cert\//);
    assert.match(refused.stderr, /tls-acme-account/);
    const res = runCli(['drop', '--yes', '--account-only']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Removed: tls-acme-account\.\nThe certificate rows are kept/);
    assert.strictEqual(await db.getAcmeAccount(), null);
    assert.notStrictEqual(await db.getCertificate(a), null);
    const again = runCli(['drop', '--yes', '--account-only']);
    assert.strictEqual(again.status, 0);
    assert.match(again.stdout, /Nothing to remove: no ACME account row/);
  });

  it('[CRTC9] status: the account URL of each stored account, and the fingerprint of each at-rest key on its decoded bytes', async () => {
    const { secretFingerprint } = require('business/src/platformConfig/secretFingerprints.ts');
    const url = 'https://acme-v02.api.letsencrypt.org/acme/acct/99';
    await db.setAcmeAccount({ accountKey: sealed('TOP', KEY, 'acme-account'), accountUrl: url, email: null, directories: { [PROD]: { accountKey: sealed('A', KEY, 'acme-account:' + PROD), accountUrl: url, email: null } } });
    // the key in effect spelled base64url, the previous one base64: the fingerprints are those of the bytes
    const res = runCli(['status'], { letsEncrypt__atRestKey: KEY.toString('base64url'), letsEncrypt__atRestKeyPrevious: FORMER.toString('base64') });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp('letsEncrypt\\.atRestKey: fingerprint ' + secretFingerprint(KEY.toString('base64'), 'letsEncrypt.atRestKey') + '\\n'));
    assert.match(res.stdout, new RegExp('letsEncrypt\\.atRestKeyPrevious: set, fingerprint ' + secretFingerprint(FORMER.toString('base64url'), 'letsEncrypt.atRestKeyPrevious') + '\\n'));
    assert.match(res.stdout, new RegExp('tls-acme-account \\(directory ' + PROD.replace(/[./]/g, '\\$&') + '\\): under letsEncrypt\\.atRestKey; account ' + url.replace(/[./]/g, '\\$&')));
    const json = JSON.parse(runCli(['status', '--json']).stdout);
    assert.deepEqual(json.rows.map((r) => r.accountUrl), [url, url]);
    assert.equal(json.fingerprints['letsEncrypt.atRestKey'], secretFingerprint(KEY.toString('base64'), 'letsEncrypt.atRestKey'));
    for (const k of [KEY, FORMER]) assert.ok(!(res.stdout + res.stderr).includes(k.toString('base64')) && !res.stdout.includes(k.toString('base64url')), 'no key printed');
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
    // the certificate rows were removed before: only the account goes, the next issuance registers a new one
    assert.match(account.stdout, /Removed: tls-acme-account\.\nThe certRenewer core registers a new ACME account at its next issuance/);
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

describe('[CRTV] bin/certificates.js retire, against a mock ACME server', function () {
  this.timeout(90000);
  const fs = require('fs');
  const os = require('os');
  const { spawn } = require('child_process');
  const APP_ROOT = path.resolve(__dirname, '../../../');
  let db, ca, otherCa, work;

  /** The CLI as a child process, without blocking this process (the mock CA answers from here). */
  function runCliAsync (args, extraEnv = {}, cwd = APP_ROOT) {
    return new Promise((resolve) => {
      const child = spawn('node', [CLI, ...args], {
        cwd,
        env: { ...process.env, ...childStorageEngineEnv(), letsEncrypt__atRestKey: KEY.toString('base64'), letsEncrypt__directoryUrl: ca.directoryUrl, letsEncrypt__tlsDir: path.join(work, 'tls'), ...extraEnv }
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
      child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    });
  }

  before(async function () {
    const { hasOpenssl, startMockCa } = require('business/test/support/mockAcmeCa.js');
    if (!hasOpenssl()) return this.skip();
    await initTests();
    await initCore();
    db = require('storages').platformDB;
    ca = await startMockCa();
    otherCa = await startMockCa();
  });
  async function clearRows () {
    if (db == null) return;
    for (const { hostname } of await db.listCertificates()) await db.deleteCertificate(hostname);
    await db.deletePlatformKv('tls-acme-account');
  }
  beforeEach(async () => {
    await clearRows();
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'crtv-'));
  });
  afterEach(() => { if (work != null) fs.rmSync(work, { recursive: true, force: true }); });
  after(async () => {
    await clearRows();
    await ca?.close();
    await otherCa?.close();
  });

  /** `issued` set aside in `<work>/<folder>` as under letsEncrypt.tlsDir. */
  function setAside (folder, issued) {
    const dir = path.join(work, 'former', folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fullchain.pem'), issued.certPem + issued.chainPem);
    fs.writeFileSync(path.join(dir, 'privkey.pem'), issued.keyPem);
    return dir;
  }
  /** `issued` as the live certificate of `hostname`: its row, and the file this core serves it from (`<work>/tls`). */
  async function storeLive (hostname, issued) {
    await db.setCertificate(hostname, { certPem: issued.certPem, chainPem: issued.chainPem, keyPem: sealed(issued.keyPem, KEY, 'tls-cert:' + hostname), issuedAt: 1, expiresAt: 2 });
    serve(hostname, issued);
  }
  function serve (hostname, issued) {
    fs.mkdirSync(path.join(work, 'tls', hostname), { recursive: true });
    fs.writeFileSync(path.join(work, 'tls', hostname, 'fullchain.pem'), issued.certPem + issued.chainPem);
  }

  it('[CRTV1] without --yes it prints the serials, names and end of validity and revokes nothing; with --yes the former certificate is revoked (keyCompromise, its own key); again: already revoked', async () => {
    const host = 'crtv1-' + cuid.slug() + '.example.com';
    const former = ca.issueDirect({ names: [host] });
    await storeLive(host, ca.issueDirect({ names: [host] }));
    setAside(host, former);
    fs.mkdirSync(path.join(work, 'former', 'keyonly'));
    const dry = await runCliAsync(['retire', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(dry.status, 2, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Left out \(not a folder, or no fullchain\.pem\):\n {2}keyonly \(no fullchain\.pem\)/);
    assert.match(dry.stdout, new RegExp('Would revoke \\(reason keyCompromise.*\\n  .*: serial ' + former.serial + ', ' + host.replace(/\./g, '\\.') + ', not after 20'));
    assert.match(dry.stderr, /Nothing done: repeat with --yes/);
    assert.strictEqual(ca.revocationOf(former.certPem), null, 'nothing revoked');
    const res = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp('Revoked: .*\\(serial ' + former.serial + '\\)'));
    assert.deepStrictEqual(ca.revocationOf(former.certPem), { reason: 1 });
    const again = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /Already revoked: .*\(CA: "alreadyRevoked: certificate already revoked"\)\./);
    assert.match(again.stdout, /Left out .*\n {2}keyonly/, 'said in the real run too');
    assert.ok(!(res.stdout + res.stderr).includes(former.keyPem.split('\n')[1]), 'no key printed');
  });

  it('[CRTV2] refused, nothing done: the certificate stored as live, one this core serves from its disk, one whose names have no certificate row yet', async () => {
    const host = 'crtv2-' + cuid.slug() + '.example.com';
    const live = ca.issueDirect({ names: [host] });
    const former = ca.issueDirect({ names: [host] });
    await storeLive(host, live);
    setAside('a-' + host, former);
    setAside('b-' + host, live);
    const res = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(res.status, 2, res.stdout + res.stderr);
    assert.match(res.stderr, new RegExp('Refused, nothing done:\\n  .*b-' + host.replace(/\./g, '\\.') + ': serial ' + live.serial + '.*it is the certificate stored as live for ' + host.replace(/\./g, '\\.')));
    assert.strictEqual(ca.revocationOf(former.certPem), null, 'the former one is not revoked either');
    assert.strictEqual(ca.revocationOf(live.certPem), null);

    // served from this core's disk (letsEncrypt.tlsDir), though not the stored one
    fs.rmSync(path.join(work, 'former', 'b-' + host), { recursive: true });
    serve(host, former);
    const served = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(served.status, 2, served.stdout + served.stderr);
    assert.match(served.stderr, /this core still serves it .*tls/);
    assert.strictEqual(ca.revocationOf(former.certPem), null);

    // served from another folder of tlsDir (a hostname whose row is gone)
    serve(host, live);
    serve('other-' + host, former);
    const elsewhere = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(elsewhere.status, 2, elsewhere.stdout + elsewhere.stderr);
    assert.match(elsewhere.stderr, new RegExp('this core still serves it \\(.*other-' + host.replace(/\./g, '\\.')));
    fs.rmSync(path.join(work, 'tls', 'other-' + host), { recursive: true });

    // served by the workers from http.ssl.certFile (the copy of tlsDir failed), tlsDir holding the new one
    const certFile = path.join(work, 'ssl', 'cert.pem');
    fs.mkdirSync(path.dirname(certFile), { recursive: true });
    fs.writeFileSync(certFile, former.certPem + former.chainPem);
    const workers = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')], { http__ssl__certFile: certFile });
    assert.strictEqual(workers.status, 2, workers.stdout + workers.stderr);
    assert.match(workers.stderr, new RegExp('this core still serves it \\(' + certFile.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '\\)'));
    assert.strictEqual(ca.revocationOf(former.certPem), null);

    // a configured http.ssl.certFile that exists but cannot be read (a folder in its place)
    const notAFile = path.join(work, 'ssl', 'folder.pem');
    fs.mkdirSync(notAFile, { recursive: true });
    const unreadable = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')], { http__ssl__certFile: notAFile });
    assert.strictEqual(unreadable.status, 2, unreadable.stdout + unreadable.stderr);
    assert.match(unreadable.stderr, /cannot read http\.ssl\.certFile .*folder\.pem \(EISDIR\)/);
    assert.strictEqual(ca.revocationOf(former.certPem), null);

    // no served file for the stored hostname: what this core serves cannot be told
    fs.rmSync(path.join(work, 'tls', host), { recursive: true });
    const unknownServed = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(unknownServed.status, 2, unknownServed.stdout + unknownServed.stderr);
    assert.match(unknownServed.stderr, new RegExp('cannot tell what this core serves for ' + host.replace(/\./g, '\\.') + ': .*fullchain\\.pem not found'));
    assert.strictEqual(ca.revocationOf(former.certPem), null);
    serve(host, live);

    // no certificate row for its names: the new one is not issued yet
    await db.deleteCertificate(host);
    const notYet = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(notYet.status, 2, notYet.stdout + notYet.stderr);
    assert.match(notYet.stderr, /no certificate of the platform store is for .*the new certificate is not issued yet/);
    assert.strictEqual(ca.revocationOf(former.certPem), null);

    // a key that is not the certificate's
    await storeLive(host, live);
    fs.writeFileSync(path.join(work, 'former', 'a-' + host, 'privkey.pem'), live.keyPem);
    const wrongKey = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(wrongKey.status, 2, wrongKey.stdout + wrongKey.stderr);
    assert.match(wrongKey.stderr, /privkey\.pem is not the key of the certificate/);
  });

  it('[CRTV3] a revocation the CA refuses is reported, the others done, exit 1; run again: the done one is already revoked', async () => {
    const host = 'crtv3-' + cuid.slug() + '.example.com';
    await storeLive(host, ca.issueDirect({ names: [host] }));
    const known = ca.issueDirect({ names: [host] });
    const unknown = otherCa.issueDirect({ names: [host] });
    setAside('a-' + host, known);
    setAside('b-' + host, unknown);
    const res = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp('Revoked: .*a-' + host.replace(/\./g, '\\.')));
    assert.match(res.stderr, new RegExp('Not revoked: .*b-' + host.replace(/\./g, '\\.') + '.*unknown certificate'));
    assert.match(res.stderr, /1 act\(s\) failed: run `retire` again/);
    assert.deepStrictEqual(ca.revocationOf(known.certPem), { reason: 1 });
    const again = await runCliAsync(['retire', '--yes', '--certificates', path.join(work, 'former')]);
    assert.strictEqual(again.status, 1);
    assert.match(again.stdout, new RegExp('Already revoked: .*a-' + host.replace(/\./g, '\\.')));
  });

  it('[CRTV4] --account: a bare --account lists the URLs, and with --yes is refused; --account <url> --yes deactivates that account at its directory; again: already (with the CA text); one under neither key cannot be', async () => {
    const AcmeClient = require('business/src/acme/AcmeClient.ts');
    const account = await AcmeClient.createAccount({ directoryUrl: ca.directoryUrl });
    const entry = { accountKey: sealed(account.accountKey, KEY, 'acme-account:' + ca.directoryUrl), accountUrl: account.accountUrl, email: null };
    await db.setAcmeAccount({ ...entry, accountKey: sealed(account.accountKey, KEY, 'acme-account'), directories: { [ca.directoryUrl]: entry } });
    const dry = await runCliAsync(['retire', '--account']);
    assert.strictEqual(dry.status, 2, dry.stdout + dry.stderr);
    assert.match(dry.stdout, new RegExp('Would deactivate .*\\n  account ' + account.accountUrl.replace(/[./]/g, '\\$&') + ' of ' + ca.directoryUrl.replace(/[./]/g, '\\$&')));
    assert.equal((dry.stdout.match(/ {2}account /g) || []).length, 1, 'the top-level account of the same URL is not listed twice');
    assert.match(dry.stderr, /Nothing done: repeat with --yes, naming each account to deactivate with --account <url>/);
    const bare = await runCliAsync(['retire', '--yes', '--account']);
    assert.strictEqual(bare.status, 2, bare.stdout + bare.stderr);
    assert.match(bare.stderr, /Refused, nothing done: with --yes, name each account to deactivate with --account <url>/);
    assert.equal(ca.accounts.get(account.accountUrl).status, 'valid', 'not deactivated');

    const res = await runCliAsync(['retire', '--yes', '--account', account.accountUrl]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Deactivated: account .*\nThe certRenewer core cannot issue with a deactivated account: remove the ACME account row \(`drop --yes --account-only`/);
    assert.equal(ca.accounts.get(account.accountUrl).status, 'deactivated');
    assert.notStrictEqual(await db.getAcmeAccount(), null, 'the row is not removed');
    const again = await runCliAsync(['retire', '--yes', '--account=' + account.accountUrl]);
    assert.strictEqual(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /Already deactivated: account .*\(CA: "unauthorized: Account is not valid, has status "deactivated""\)\./);

    await db.setAcmeAccount({ accountKey: sealed('X', OTHER, 'acme-account:' + ca.directoryUrl), accountUrl: ca.origin + '/acct/404', email: null, directories: { [ca.directoryUrl]: { accountKey: sealed('X', OTHER, 'acme-account:' + ca.directoryUrl), accountUrl: ca.origin + '/acct/404', email: null } } });
    const neither = await runCliAsync(['retire', '--yes', '--account', ca.origin + '/acct/404']);
    assert.strictEqual(neither.status, 1, neither.stdout + neither.stderr);
    assert.match(neither.stdout, /Cannot be deactivated by this tool:\n {2}account .*opens neither .*run with --config/);
  });

  it('[CRTV6] refused, nothing done: an account URL that is not in the row; a refused certificate in the same run as --account (the account stays active)', async () => {
    const AcmeClient = require('business/src/acme/AcmeClient.ts');
    const account = await AcmeClient.createAccount({ directoryUrl: ca.directoryUrl });
    await db.setAcmeAccount({ directories: { [ca.directoryUrl]: { accountKey: sealed(account.accountKey, KEY, 'acme-account:' + ca.directoryUrl), accountUrl: account.accountUrl, email: null } } });
    const stranger = ca.origin + '/acct/999999';
    const unknown = await runCliAsync(['retire', '--yes', '--account', account.accountUrl, '--account', stranger]);
    assert.strictEqual(unknown.status, 2, unknown.stdout + unknown.stderr);
    assert.match(unknown.stderr, new RegExp('Refused, nothing done:\\n  account ' + stranger.replace(/[./]/g, '\\$&') + ': not an account of the ACME account row .*stored: ' + account.accountUrl.replace(/[./]/g, '\\$&')));
    assert.equal(ca.accounts.get(account.accountUrl).status, 'valid', 'the named stored account is not deactivated either');

    const host = 'crtv6-' + cuid.slug() + '.example.com';
    const live = ca.issueDirect({ names: [host] });
    await storeLive(host, live);
    setAside(host, live);
    const mixed = await runCliAsync(['retire', '--yes', '--account', account.accountUrl, '--certificates', path.join(work, 'former')]);
    assert.strictEqual(mixed.status, 2, mixed.stdout + mixed.stderr);
    assert.match(mixed.stderr, /it is the certificate stored as live/);
    assert.equal(ca.accounts.get(account.accountUrl).status, 'valid', 'a refusal stops the deactivation too');
    const dropUrl = runCli(['drop', '--yes', '--account', account.accountUrl]);
    assert.strictEqual(dropUrl.status, 1);
    assert.match(dropUrl.stderr, /--account takes no URL with 'drop'/);
  });

  it('[CRTV7] a relative letsEncrypt.tlsDir is read from the server\'s root, whatever the folder the tool is run from', async () => {
    const host = 'crtv7-' + cuid.slug() + '.example.com';
    await storeLive(host, ca.issueDirect({ names: [host] }));
    const former = ca.issueDirect({ names: [host] });
    setAside(host, former);
    // a tlsDir below the server's root (var-pryv is not tracked), the tool run from elsewhere
    const relative = path.join('var-pryv', 'crtv7-' + cuid.slug(), 'tls');
    fs.cpSync(path.join(work, 'tls'), path.join(APP_ROOT, relative), { recursive: true });
    try {
      const res = await runCliAsync(['retire', '--certificates', path.join(work, 'former')], { letsEncrypt__tlsDir: relative }, os.tmpdir());
      assert.strictEqual(res.status, 2, res.stdout + res.stderr);
      assert.match(res.stdout, new RegExp('Would revoke .*\\n  .*serial ' + former.serial), 'the served file was found: ' + res.stderr);
    } finally {
      fs.rmSync(path.join(APP_ROOT, path.dirname(relative)), { recursive: true, force: true });
    }
  });

  it('[CRTV5] the acts are recorded in the platform trail: serials, names, account URLs and outcomes, never a key', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const since = Date.now() / 1000 - 1;
    const host = 'crtv5-' + cuid.slug() + '.example.com';
    await storeLive(host, ca.issueDirect({ names: [host] }));
    const former = ca.issueDirect({ names: [host] });
    setAside(host, former);
    const AcmeClient = require('business/src/acme/AcmeClient.ts');
    const account = await AcmeClient.createAccount({ directoryUrl: ca.directoryUrl });
    await db.setAcmeAccount({ directories: { [ca.directoryUrl]: { accountKey: sealed(account.accountKey, KEY, 'acme-account:' + ca.directoryUrl), accountUrl: account.accountUrl, email: null } } });
    const res = await runCliAsync(['retire', '--yes', '--account', account.accountUrl, '--certificates', path.join(work, 'former')]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    const recordsOf = async (act) => (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + act] }]] }] })).filter((e) => e.time >= since);
    const revoke = (await recordsOf('admin.cli.certificates.revoke')).filter((e) => e.content.record.target.certificates.some((c) => c.serial === former.serial));
    assert.equal(revoke.length, 1);
    assert.deepStrictEqual(revoke[0].content.record.target, { reason: 'keyCompromise', directoryUrl: ca.directoryUrl, certificates: [{ serial: former.serial, names: [host], notAfter: revoke[0].content.record.target.certificates[0].notAfter, outcome: 'revoked' }] });
    const deactivate = (await recordsOf('admin.cli.certificates.deactivate')).filter((e) => e.content.record.target.accounts.some((a) => a.accountUrl === account.accountUrl));
    assert.equal(deactivate.length, 1);
    assert.deepStrictEqual(deactivate[0].content.record.target, { accounts: [{ directoryUrl: ca.directoryUrl, accountUrl: account.accountUrl, outcome: 'deactivated' }] });
    assert.strictEqual(deactivate[0].content.record.subject.via, 'cli');
    const text = JSON.stringify([revoke, deactivate]);
    assert.ok(!text.includes(former.keyPem.split('\n')[1]) && !text.includes(account.accountKey.split('\n')[1]), 'no key');
  });
});
