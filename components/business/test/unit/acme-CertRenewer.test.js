/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for CertRenewer and PlatformDBDnsWriter.
 *
 * Uses a fake PlatformDB + a fake acme-client surface so the orchestration
 * logic can be asserted without network / file-system side effects. The
 * real end-to-end ACME flow is covered by spike/level2-acme.js against
 * Let's Encrypt staging.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const AtRestEncryption = require('../../src/acme/AtRestEncryption.ts');
const { CertRenewer, PlatformDBDnsWriter, acmeChallengeName, AT_REST_PURPOSE } = require('../../src/acme/CertRenewer.ts');

function makeFakePlatformDB () {
  const kv = new Map(); // key → value (mirrors rqlite's keyValue table in-memory)
  const dns = new Map();
  const calls = [];
  return {
    async setAcmeAccount (acct) { calls.push(['setAcmeAccount', acct]); kv.set('acme-account', acct); },
    async getAcmeAccount () { calls.push(['getAcmeAccount']); return kv.get('acme-account') ?? null; },
    async setCertificate (host, cert) { calls.push(['setCertificate', host]); kv.set('cert/' + host, cert); },
    async getCertificate (host) { calls.push(['getCertificate', host]); return kv.get('cert/' + host) ?? null; },
    async setDnsRecord (name, records) { calls.push(['setDnsRecord', name, records]); dns.set(name, records); },
    async getDnsRecord (name) { calls.push(['getDnsRecord', name]); return dns.get(name) ?? null; },
    async deleteDnsRecord (name) { calls.push(['deleteDnsRecord', name]); dns.delete(name); },
    _kv: kv,
    _dns: dns,
    _calls: calls
  };
}

function realCertPem (cn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-cr-'));
  try {
    const keyPath = path.join(dir, 'k.pem');
    const certPath = path.join(dir, 'c.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-noenc', '-keyout', keyPath, '-out', certPath,
      '-days', '90', '-subj', `/CN=${cn}`
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    return fs.readFileSync(certPath, 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Fake acme-client surface. The fake records what happened and also
 *  invokes the challenge callbacks so we can assert the DNS writer was
 *  exercised with the right inputs. */
function makeFakeAcmeLib ({ bundlePem, accountUrl = 'https://acme/acct/1', identifierForChallenge = 'ex.com' } = {}) {
  const events = [];
  const lib = {
    directory: { letsencrypt: { staging: 'https://stg/dir', production: 'https://prod/dir' } },
    crypto: {
      async createPrivateKey () {
        events.push(['createPrivateKey']);
        return '-----BEGIN RSA PRIVATE KEY-----\nACCOUNT-KEY\n-----END RSA PRIVATE KEY-----';
      },
      async createCsr ({ commonName, altNames }) {
        events.push(['createCsr', commonName, altNames || null]);
        return [
          '-----BEGIN PRIVATE KEY-----\nCERT-KEY-FOR-' + commonName + '\n-----END PRIVATE KEY-----',
          Buffer.from('csr-' + commonName)
        ];
      }
    },
    Client: class {
      constructor (opts) { events.push(['Client.ctor', opts.accountUrl ?? null]); }
      async createAccount (o) { events.push(['createAccount', o]); return { status: 'valid' }; }
      getAccountUrl () { return accountUrl; }
      async auto (o) {
        events.push(['auto.start']);
        await o.challengeCreateFn({ identifier: { value: identifierForChallenge } }, { type: 'dns-01' }, 'ka-value');
        await o.challengeRemoveFn({ identifier: { value: identifierForChallenge } }, { type: 'dns-01' }, 'ka-value');
        events.push(['auto.end']);
        return bundlePem;
      }
    }
  };
  return { lib, events };
}

describe('[CERTRENEWER] CertRenewer', function () {
  this.timeout(10_000);

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      console.log('  skipping: openssl not available');
      this.skip();
    }
  });

  const atRestKey = crypto.randomBytes(32);

  describe('constructor validation', () => {
    it('rejects missing platformDB', () => {
      assert.throws(
        () => new CertRenewer({ atRestKey, email: 'a@b.c' }),
        /platformDB is required/
      );
    });
    it('rejects non-32-byte atRestKey', () => {
      const db = makeFakePlatformDB();
      assert.throws(
        () => new CertRenewer({ platformDB: db, atRestKey: Buffer.alloc(16), email: 'a@b.c' }),
        /32-byte Buffer/
      );
    });
    it('[CRNE] accepts a missing email: the account is created and stored without a contact', async () => {
      const db = makeFakePlatformDB();
      const { lib, events } = makeFakeAcmeLib({
        bundlePem: realCertPem('irrelevant'),
        accountUrl: 'https://acme/acct/100'
      });
      const renewer = new CertRenewer({ platformDB: db, atRestKey, acmeLib: lib });
      const account = await renewer.ensureAccount();
      assert.equal(account.email, null);
      assert.equal((await renewer.getAccount()).email, null);
      const createAccount = events.find(e => e[0] === 'createAccount');
      assert.ok(createAccount, 'createAccount was called');
      assert.equal(createAccount[1].contact, undefined);
    });
  });

  describe('ensureAccount()', () => {
    it('creates and persists a fresh account (encrypted at rest) on first call', async () => {
      const db = makeFakePlatformDB();
      const { lib, events } = makeFakeAcmeLib({
        bundlePem: realCertPem('irrelevant'),
        accountUrl: 'https://acme/acct/99'
      });
      const renewer = new CertRenewer({
        platformDB: db, atRestKey, email: 'ops@example.com', acmeLib: lib
      });

      const account = await renewer.ensureAccount();
      assert.match(account.accountKey, /BEGIN RSA PRIVATE KEY/);
      assert.equal(account.accountUrl, 'https://acme/acct/99');
      assert.equal(account.email, 'ops@example.com');

      // Stored in PlatformDB with accountKey ENCRYPTED
      const stored = db._kv.get('acme-account');
      assert.ok(stored);
      assert.equal(stored.accountUrl, 'https://acme/acct/99');
      assert.notEqual(stored.accountKey, account.accountKey, 'stored key must not equal plaintext');
      // version 2: under the key derived for this purpose, bound to the account row
      const derived = AtRestEncryption.deriveKey(atRestKey, AT_REST_PURPOSE);
      const decrypted = AtRestEncryption.decrypt(stored.accountKey, derived, 'acme-account').toString('utf8');
      assert.equal(decrypted, account.accountKey);

      // Verify acme-client was actually called
      assert.ok(events.find(e => e[0] === 'createAccount'));
    });

    it('is idempotent: reuses the persisted account on subsequent calls', async () => {
      const db = makeFakePlatformDB();
      const { lib, events } = makeFakeAcmeLib({ bundlePem: realCertPem('x.test') });
      const renewer = new CertRenewer({
        platformDB: db, atRestKey, email: 'ops@example.com', acmeLib: lib
      });

      const a1 = await renewer.ensureAccount();
      const eventsAfterFirst = events.length;
      const a2 = await renewer.ensureAccount();
      assert.equal(a1.accountUrl, a2.accountUrl);
      // Second call should NOT have added createPrivateKey / createAccount events
      const sinceSecond = events.slice(eventsAfterFirst);
      assert.equal(sinceSecond.find(e => e[0] === 'createAccount'), undefined);
    });
  });

  describe('renew()', () => {
    it('issues, encrypts the keyPem, persists cert + returns metadata', async () => {
      const db = makeFakePlatformDB();
      const certPem = realCertPem('*.example.test');
      const { lib } = makeFakeAcmeLib({ bundlePem: certPem, identifierForChallenge: 'example.test' });
      const renewer = new CertRenewer({
        platformDB: db, atRestKey, email: 'o@x.com', acmeLib: lib
      });
      const writer = {
        created: [],
        removed: [],
        async create (name, v) { this.created.push([name, v]); },
        async remove (name, v) { this.removed.push([name, v]); }
      };

      const result = await renewer.renew({
        hostname: '*.example.test',
        altNames: ['example.test'],
        dnsWriter: writer
      });

      assert.equal(result.hostname, '*.example.test');
      assert.ok(Number.isInteger(result.issuedAt));
      assert.ok(Number.isInteger(result.expiresAt));

      // DNS writer got the right challenge name (wildcard stripped)
      assert.deepEqual(writer.created, [['_acme-challenge', 'ka-value']]);
      assert.deepEqual(writer.removed, [['_acme-challenge', 'ka-value']]);

      // Stored cert has PEMs and the keyPem is encrypted
      const storedCert = db._kv.get('cert/*.example.test');
      assert.ok(storedCert);
      assert.ok(storedCert.certPem.includes('BEGIN CERTIFICATE'));
      assert.notEqual(storedCert.keyPem, '');
      assert.ok(!storedCert.keyPem.includes('BEGIN PRIVATE KEY'),
        'stored keyPem must not leak plaintext');
      // Decrypts back to the plaintext
      // (version 2: derived key, bound to its hostname)
      const derived = AtRestEncryption.deriveKey(atRestKey, AT_REST_PURPOSE);
      const plainKey = AtRestEncryption.decrypt(storedCert.keyPem, derived, 'tls-cert:*.example.test').toString('utf8');
      assert.match(plainKey, /BEGIN PRIVATE KEY/);
    });

    it('strips wildcard prefix for the challenge record name', async () => {
      const db = makeFakePlatformDB();
      const { lib } = makeFakeAcmeLib({
        bundlePem: realCertPem('*.example.test'),
        identifierForChallenge: 'example.test'
      });
      const renewer = new CertRenewer({
        platformDB: db, atRestKey, email: 'o@x.com', acmeLib: lib
      });
      const writer = { created: [], async create (name) { this.created.push(name); }, async remove () {} };
      await renewer.renew({
        hostname: '*.example.test', dnsWriter: writer
      });
      assert.deepEqual(writer.created, ['_acme-challenge']);
    });

    it('rejects missing hostname / dnsWriter', async () => {
      const db = makeFakePlatformDB();
      const { lib } = makeFakeAcmeLib({ bundlePem: realCertPem('x') });
      const renewer = new CertRenewer({
        platformDB: db, atRestKey, email: 'a@b.c', acmeLib: lib
      });
      await assert.rejects(renewer.renew({ dnsWriter: { create () {}, remove () {} } }), /hostname is required/);
      await assert.rejects(renewer.renew({ hostname: 'x' }), /dnsWriter/);
    });
  });

  describe('[AREV2] envelope versions', () => {
    // An envelope of the first version: no authenticated data, the configured key itself.
    function v1Envelope (plaintext, key) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
      return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), ct]).toString('base64');
    }

    it('[AREV2] with envelopeVersion 1: rows of the first version are read and written as they are; the account is taken over by its directory in the first version, the top-level one kept as is; a renewed cert is in the first version under the configured key', async () => {
      const db = makeFakePlatformDB();
      const accountKeyPem = '-----BEGIN RSA PRIVATE KEY-----\nV1-ACCOUNT\n-----END RSA PRIVATE KEY-----';
      db._kv.set('acme-account', { accountKey: v1Envelope(accountKeyPem, atRestKey), accountUrl: 'https://acme/acct/v1', email: 'v1@x.com' });
      db._kv.set('cert/v1.test', { certPem: 'CERT', chainPem: '', keyPem: v1Envelope('V1-TLS-KEY', atRestKey), issuedAt: 1, expiresAt: 2 });
      const { lib, events } = makeFakeAcmeLib({ bundlePem: realCertPem('a.test'), identifierForChallenge: 'a.test' });
      const renewer = new CertRenewer({ platformDB: db, atRestKey, email: 'v1@x.com', acmeLib: lib, envelopeVersion: 1 });

      assert.equal((await renewer.getAccount()).accountKey, accountKeyPem);
      assert.equal((await renewer.getCertificate('v1.test')).keyPem, 'V1-TLS-KEY');
      const account = await renewer.ensureAccount();
      assert.equal(account.accountKey, accountKeyPem);
      assert.equal(events.find((e) => e[0] === 'createAccount'), undefined, 'the stored account is kept, not recreated');
      assert.equal(db._calls.filter((c) => c[0] === 'setAcmeAccount').length, 1, 'written once: taken over by its directory');
      const row = db._kv.get('acme-account');
      assert.equal(AtRestEncryption.decrypt(row.accountKey, atRestKey).toString('utf8'), accountKeyPem, 'the top-level account, as a core of the previous release reads it');
      const entry = row.directories['https://acme-v02.api.letsencrypt.org/directory'];
      assert.equal(AtRestEncryption.envelopeVersion(entry.accountKey), 1);
      assert.equal(AtRestEncryption.decrypt(entry.accountKey, atRestKey).toString('utf8'), accountKeyPem);
      await renewer.ensureAccount();
      assert.equal(db._calls.filter((c) => c[0] === 'setAcmeAccount').length, 1, 'once');

      await renewer.renew({ hostname: 'a.test', dnsWriter: { async create () {}, async remove () {} } });
      const stored = db._kv.get('cert/a.test');
      assert.equal(AtRestEncryption.envelopeVersion(stored.keyPem), 1);
      // readable by a core of the previous release: the configured key, no authenticated data
      assert.match(AtRestEncryption.decrypt(stored.keyPem, atRestKey).toString('utf8'), /BEGIN PRIVATE KEY/);
      assert.match((await renewer.getCertificate('a.test')).keyPem, /BEGIN PRIVATE KEY/);
    });

    it('[AREV2] with envelopeVersion 2: the account is rewritten once; a failed rewrite is logged and does not block', async () => {
      const db = makeFakePlatformDB();
      const accountKeyPem = '-----BEGIN RSA PRIVATE KEY-----\nV1-ACCOUNT\n-----END RSA PRIVATE KEY-----';
      db._kv.set('acme-account', { accountKey: v1Envelope(accountKeyPem, atRestKey), accountUrl: 'https://acme/acct/v1', email: 'v1@x.com' });
      const lines = [];
      const failing = { ...db, async setAcmeAccount () { throw new Error('platform unreachable'); } };
      const renewer = new CertRenewer({ platformDB: failing, atRestKey, email: 'v1@x.com', envelopeVersion: 2, log: (l) => lines.push(l) });
      const account = await renewer.ensureAccount();
      assert.equal(account.accountKey, accountKeyPem);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /could not rewrite the ACME account.*platform unreachable/);
      assert.equal(AtRestEncryption.envelopeVersion(db._kv.get('acme-account').accountKey), 1, 'kept as is');
    });

    it('[AREV2] by default (version 2): rows of the first version are read with the configured key; the account is rewritten once in the current version; renewed certs are bound to their hostname', async () => {
      const db = makeFakePlatformDB();
      const accountKeyPem = '-----BEGIN RSA PRIVATE KEY-----\nV1-ACCOUNT\n-----END RSA PRIVATE KEY-----';
      db._kv.set('acme-account', { accountKey: v1Envelope(accountKeyPem, atRestKey), accountUrl: 'https://acme/acct/v1', email: 'v1@x.com' });
      db._kv.set('cert/v1.test', { certPem: 'CERT', chainPem: '', keyPem: v1Envelope('V1-TLS-KEY', atRestKey), issuedAt: 1, expiresAt: 2 });
      const { lib, events } = makeFakeAcmeLib({ bundlePem: realCertPem('a.test'), identifierForChallenge: 'a.test' });
      const renewer = new CertRenewer({ platformDB: db, atRestKey, email: 'v1@x.com', acmeLib: lib });

      assert.equal((await renewer.getAccount()).accountKey, accountKeyPem);
      assert.equal((await renewer.getCertificate('v1.test')).keyPem, 'V1-TLS-KEY');

      // ensureAccount rewrites the account once, in the current version, under the derived key
      const account = await renewer.ensureAccount();
      assert.equal(account.accountKey, accountKeyPem);
      assert.equal(events.find((e) => e[0] === 'createAccount'), undefined, 'the stored account is kept, not recreated');
      const rewritten = db._kv.get('acme-account').accountKey;
      assert.equal(AtRestEncryption.envelopeVersion(rewritten), 2);
      const derived = AtRestEncryption.deriveKey(atRestKey, AT_REST_PURPOSE);
      assert.equal(AtRestEncryption.decrypt(rewritten, derived, 'acme-account').toString('utf8'), accountKeyPem);
      assert.throws(() => AtRestEncryption.decrypt(rewritten, atRestKey, 'acme-account'), /authentication failed/, 'not under the configured key itself');
      const writes = db._calls.filter((c) => c[0] === 'setAcmeAccount').length;
      await renewer.ensureAccount();
      assert.equal(db._calls.filter((c) => c[0] === 'setAcmeAccount').length, writes, 'written back once');

      // a renewed cert is in the current version, bound to its hostname
      await renewer.renew({ hostname: 'a.test', dnsWriter: { async create () {}, async remove () {} } });
      const stored = db._kv.get('cert/a.test');
      assert.equal(AtRestEncryption.envelopeVersion(stored.keyPem), 2);
      assert.match((await renewer.getCertificate('a.test')).keyPem, /BEGIN PRIVATE KEY/);
      // the key of hostname a.test stored as hostname b.test's: refused
      db._kv.set('cert/b.test', { ...stored });
      await assert.rejects(renewer.getCertificate('b.test'), (err) => err.name === 'AtRestKeyError' && /tls-cert\/b\.test opens neither/.test(err.message));
    });
  });

  describe('[CRDIR] one CA account per ACME directory', () => {
    const PROD = 'https://acme-v02.api.letsencrypt.org/directory';
    const STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';

    /** A fake acme-client whose accounts live at the origin of their directory, as at Let's Encrypt. */
    function directoryLib ({ failUpdate = false } = {}) {
      const events = [];
      let n = 0;
      const lib = {
        crypto: {
          async createPrivateKey () { return '-----BEGIN RSA PRIVATE KEY-----\nKEY-' + (++n) + '\n-----END RSA PRIVATE KEY-----'; },
          async createCsr () { return ['-----BEGIN PRIVATE KEY-----\nK\n-----END PRIVATE KEY-----', Buffer.from('csr')]; }
        },
        Client: class {
          constructor (opts) { this.opts = opts; events.push(['Client', opts.directoryUrl, opts.accountUrl ?? null]); }
          async createAccount (o) { events.push(['createAccount', this.opts.directoryUrl, o.contact ?? null]); }
          getAccountUrl () { return new URL(this.opts.directoryUrl).origin + '/acme/acct/' + n; }
          async updateAccount (o) {
            events.push(['updateAccount', this.opts.directoryUrl, this.opts.accountUrl, o.contact]);
            if (failUpdate) throw new Error('urn:ietf:params:acme:error:accountDoesNotExist');
          }
        }
      };
      return { lib, events };
    }

    it('[CRDIR] the directory of an account written by an earlier release: from the origin of its URL, else production unless staging is in use', () => {
      const { legacyAccountDirectory } = require('../../src/acme/CertRenewer.ts');
      assert.equal(legacyAccountDirectory('https://acme-v02.api.letsencrypt.org/acme/acct/1', STAGING), PROD);
      assert.equal(legacyAccountDirectory('https://acme-staging-v02.api.letsencrypt.org/acme/acct/1', PROD), STAGING);
      assert.equal(legacyAccountDirectory('https://pebble:14000/my-account/1', 'https://pebble:14000/dir'), 'https://pebble:14000/dir');
      assert.equal(legacyAccountDirectory('https://ca.internal/acct/1', PROD), PROD, 'unknown: production');
      assert.equal(legacyAccountDirectory('https://ca.internal/acct/1', 'https://other.example/dir'), PROD, 'unknown, staging not in use: production');
      assert.equal(legacyAccountDirectory('not a url', STAGING), null, 'unknown while staging is in use: not attributed');
    });

    it('[CRDI2] staging and production each get their own account, both kept; the top-level account is the first one', async () => {
      const db = makeFakePlatformDB();
      const { lib, events } = directoryLib();
      const prod = new CertRenewer({ platformDB: db, atRestKey, email: 'ops@example.com', acmeLib: lib, directoryUrl: PROD });
      const staging = new CertRenewer({ platformDB: db, atRestKey, email: 'ops@example.com', acmeLib: lib, directoryUrl: STAGING });
      const a = await prod.ensureAccount();
      const b = await staging.ensureAccount();
      assert.notEqual(a.accountUrl, b.accountUrl);
      assert.ok(b.accountUrl.startsWith('https://acme-staging-v02.api.letsencrypt.org/'));
      assert.deepEqual(events.filter((e) => e[0] === 'createAccount').map((e) => e[1]), [PROD, STAGING]);
      const row = db._kv.get('acme-account');
      assert.deepEqual(Object.keys(row.directories).sort(), [PROD, STAGING].sort());
      assert.equal(row.accountUrl, a.accountUrl, 'the top-level account (what an earlier release reads) is the first one');
      // Each issues with its own account.
      assert.equal((await prod.ensureAccount()).accountUrl, a.accountUrl);
      assert.equal((await staging.ensureAccount()).accountUrl, b.accountUrl);
      assert.equal(events.filter((e) => e[0] === 'createAccount').length, 2, 'no account created again');
      // Each entry is bound to its directory: swapped, it is refused.
      const swapped = { ...row, directories: { [PROD]: row.directories[STAGING], [STAGING]: row.directories[PROD] } };
      db._kv.set('acme-account', swapped);
      await assert.rejects(prod.ensureAccount(), (err) => err.name === 'AtRestKeyError' && /opens neither under letsEncrypt\.atRestKey/.test(err.message));
    });

    it('[CRDI3] an account of an earlier release is taken over by the directory it was created on; the other directory gets its own', async () => {
      const db = makeFakePlatformDB();
      const { lib, events } = directoryLib();
      const legacyKey = '-----BEGIN RSA PRIVATE KEY-----\nLEGACY\n-----END RSA PRIVATE KEY-----';
      const derived = AtRestEncryption.deriveKey(atRestKey, AT_REST_PURPOSE);
      const legacyUrl = 'https://acme-staging-v02.api.letsencrypt.org/acme/acct/77';
      db._kv.set('acme-account', { accountKey: AtRestEncryption.encrypt(legacyKey, derived, 'acme-account', 2), accountUrl: legacyUrl, email: 'ops@example.com' });
      const prod = new CertRenewer({ platformDB: db, atRestKey, email: 'ops@example.com', acmeLib: lib, directoryUrl: PROD });
      const fresh = await prod.ensureAccount();
      assert.notEqual(fresh.accountUrl, legacyUrl, 'production does not use the staging account');
      const staging = new CertRenewer({ platformDB: db, atRestKey, email: 'ops@example.com', acmeLib: lib, directoryUrl: STAGING });
      const taken = await staging.ensureAccount();
      assert.equal(taken.accountUrl, legacyUrl);
      assert.equal(taken.accountKey, legacyKey);
      assert.deepEqual(events.filter((e) => e[0] === 'createAccount').map((e) => e[1]), [PROD]);
      const row = db._kv.get('acme-account');
      assert.equal(row.accountUrl, legacyUrl, 'the top-level account stays');
      assert.equal(row.directories[STAGING].accountUrl, legacyUrl);
      assert.equal(row.directories[PROD].accountUrl, fresh.accountUrl);
    });

    it('[CRDI4] a changed contact is updated at the CA (none: an empty contact); a refusal is logged and the account still used; reconcile creates nothing', async () => {
      const db = makeFakePlatformDB();
      const { lib, events } = directoryLib();
      await new CertRenewer({ platformDB: db, atRestKey, email: 'old@example.com', acmeLib: lib, directoryUrl: PROD }).ensureAccount();
      const lines = [];
      const renamed = new CertRenewer({ platformDB: db, atRestKey, email: 'new@example.com', acmeLib: lib, directoryUrl: PROD, log: (l) => lines.push(l) });
      const account = await renamed.reconcileAccount();
      assert.equal(account.email, 'new@example.com');
      const update = events.find((e) => e[0] === 'updateAccount');
      assert.deepEqual(update.slice(1), [PROD, account.accountUrl, ['mailto:new@example.com']]);
      assert.equal(db._kv.get('acme-account').directories[PROD].email, 'new@example.com');
      assert.equal(db._kv.get('acme-account').email, 'new@example.com', 'the top-level record of the same account follows');
      assert.match(lines.join('\n'), /contact of the ACME account .* updated/);
      await renamed.reconcileAccount();
      assert.equal(events.filter((e) => e[0] === 'updateAccount').length, 1, 'once');
      await new CertRenewer({ platformDB: db, atRestKey, email: null, acmeLib: lib, directoryUrl: PROD }).reconcileAccount();
      assert.deepEqual(events.filter((e) => e[0] === 'updateAccount').at(-1)[3], [], 'no contact');

      const refusing = directoryLib({ failUpdate: true });
      const logs = [];
      const kept = await new CertRenewer({ platformDB: db, atRestKey, email: 'x@example.com', acmeLib: refusing.lib, directoryUrl: PROD, log: (l) => logs.push(l) }).ensureAccount();
      assert.equal(kept.email, null, 'the stored contact kept');
      assert.match(logs.join('\n'), /could not update the contact.*accountDoesNotExist/);
      assert.equal(db._kv.get('acme-account').directories[PROD].email, null);

      const none = await new CertRenewer({ platformDB: db, atRestKey, email: 'x@example.com', acmeLib: lib, directoryUrl: STAGING }).reconcileAccount();
      assert.equal(none, null);
      assert.equal(events.filter((e) => e[0] === 'createAccount' && e[1] === STAGING).length, 0, 'created at the first issuance only');
    });
  });

  describe('getCertificate()', () => {
    it('returns null when no cert is stored', async () => {
      const db = makeFakePlatformDB();
      const renewer = new CertRenewer({
        platformDB: db, atRestKey, email: 'a@b.c'
      });
      const result = await renewer.getCertificate('missing.example.com');
      assert.equal(result, null);
    });

    it('returns a decrypted cert when one is stored', async () => {
      const db = makeFakePlatformDB();
      const certPem = realCertPem('host.test');
      const { lib } = makeFakeAcmeLib({
        bundlePem: certPem, identifierForChallenge: 'host.test'
      });
      const renewer = new CertRenewer({
        platformDB: db, atRestKey, email: 'a@b.c', acmeLib: lib
      });
      await renewer.renew({
        hostname: 'host.test',
        dnsWriter: { async create () {}, async remove () {} }
      });
      const out = await renewer.getCertificate('host.test');
      assert.ok(out);
      assert.match(out.keyPem, /BEGIN PRIVATE KEY/, 'keyPem should be decrypted');
      assert.match(out.certPem, /BEGIN CERTIFICATE/);
    });
  });
});

describe('[CERTDNSW] PlatformDBDnsWriter', () => {
  it('setDnsRecord appends to existing TXT values; deleteDnsRecord when last removed', async () => {
    const db = makeFakePlatformDB();
    const writer = new PlatformDBDnsWriter({ platformDB: db, waitMs: 0 });
    await writer.create('_acme-challenge.ex.com', 'v1');
    await writer.create('_acme-challenge.ex.com', 'v2');
    assert.deepEqual(db._dns.get('_acme-challenge.ex.com'), { txt: ['v1', 'v2'] });
    // Removing v1 keeps v2 around
    await writer.remove('_acme-challenge.ex.com', 'v1');
    assert.deepEqual(db._dns.get('_acme-challenge.ex.com'), { txt: ['v2'] });
    // Removing the last value deletes the record
    await writer.remove('_acme-challenge.ex.com', 'v2');
    assert.equal(db._dns.get('_acme-challenge.ex.com'), undefined);
  });

  it('remove is a no-op when the record does not exist', async () => {
    const db = makeFakePlatformDB();
    const writer = new PlatformDBDnsWriter({ platformDB: db, waitMs: 0 });
    await writer.remove('_acme-challenge.never.seen', 'v');
    // didn\'t throw; no entries
    assert.equal(db._dns.size, 0);
  });

  it('waitMs delays create but not remove', async () => {
    const db = makeFakePlatformDB();
    const writer = new PlatformDBDnsWriter({ platformDB: db, waitMs: 50 });
    const t0 = Date.now();
    await writer.create('_acme.ex.com', 'v');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 40, `create should wait; elapsed=${elapsed}`);
    const t1 = Date.now();
    await writer.remove('_acme.ex.com', 'v');
    const elapsedRm = Date.now() - t1;
    assert.ok(elapsedRm < 20, `remove should not wait; elapsed=${elapsedRm}`);
  });
});

describe('[CERTACN] acmeChallengeName()', () => {
  it('returns the short-form subdomain key (relative to dns.domain)', () => {
    // DnsServer matches on the zone-relative prefix, not the FQDN.
    // All LE DNS-01 challenges for a multi-SAN cert land at the same
    // _acme-challenge.{zone} record, so a single short key suffices.
    assert.equal(acmeChallengeName('*.mc.example.com'), '_acme-challenge');
    assert.equal(acmeChallengeName('mc.example.com'), '_acme-challenge');
    assert.equal(acmeChallengeName('host.example.com'), '_acme-challenge');
  });
});
