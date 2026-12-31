/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * The rotation of `letsEncrypt.atRestKey`: the rows still sealed under
 * `letsEncrypt.atRestKeyPrevious` are read, and rewritten under the key in
 * effect by the core that writes them; a row under neither key is reported
 * once, with the operator's fix, and nothing is removed.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const AtRestEncryption = require('../../src/acme/AtRestEncryption.ts');
const { CertRenewer, AT_REST_PURPOSE, atRestRowsReport } = require('../../src/acme/CertRenewer.ts');
const { AcmeOrchestrator } = require('../../src/acme/AcmeOrchestrator.ts');
const { atRestKeyPreviousProblems, atRestKeyPreviousOf, decodeAtRestKey, removeCertificateRows } = require('../../src/acme/atRestKeys.ts');
const { createMasterAcmeStart } = require('../../src/acme/masterAcme.ts');

const PROD = 'https://acme-v02.api.letsencrypt.org/directory';
const STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';
const ACCOUNT_PEM = '-----BEGIN RSA PRIVATE KEY-----\nACCOUNT\n-----END RSA PRIVATE KEY-----';
const TLS_PEM = '-----BEGIN PRIVATE KEY-----\nTLS\n-----END PRIVATE KEY-----';

function v2 (plaintext, key, context) {
  return AtRestEncryption.encrypt(plaintext, AtRestEncryption.deriveKey(key, AT_REST_PURPOSE), context, AtRestEncryption.ENVELOPE_VERSION);
}
function v1 (plaintext, key) {
  return AtRestEncryption.encrypt(plaintext, key, '', AtRestEncryption.LEGACY_ENVELOPE_VERSION);
}
function opensUnder (encoded, key, context) {
  try {
    const legacy = AtRestEncryption.envelopeVersion(encoded) === AtRestEncryption.LEGACY_ENVELOPE_VERSION;
    return (legacy ? AtRestEncryption.decrypt(encoded, key) : AtRestEncryption.decrypt(encoded, AtRestEncryption.deriveKey(key, AT_REST_PURPOSE), context)).toString('utf8');
  } catch {
    return null;
  }
}

/** A platform store in memory: the rows as the engines store them (JSON), with or without the conditional write. */
function makeDB ({ conditional = false } = {}) {
  const kv = new Map();
  const calls = [];
  const db = {
    async getAcmeAccount () { const v = kv.get('tls-acme-account'); return v == null ? null : JSON.parse(v); },
    async setAcmeAccount (acc) { calls.push('setAcmeAccount'); kv.set('tls-acme-account', JSON.stringify(acc)); },
    async getCertificate (host) { const v = kv.get('tls-cert/' + host); return v == null ? null : JSON.parse(v); },
    async setCertificate (host, cert) { calls.push('setCertificate'); kv.set('tls-cert/' + host, JSON.stringify(cert)); },
    async listCertificates () {
      return [...kv.keys()].filter((k) => k.startsWith('tls-cert/')).map((k) => ({ hostname: k.slice('tls-cert/'.length) }));
    },
    async getDnsRecord () { return null; },
    async setDnsRecord () {},
    async deleteDnsRecord () {},
    _kv: kv,
    _calls: calls
  };
  if (conditional) {
    db.getPlatformKv = async (key) => kv.get(key) ?? null;
    db.replacePlatformKvIfValue = async (key, expected, next) => {
      calls.push('replacePlatformKvIfValue');
      if (kv.get(key) !== expected) return false;
      kv.set(key, next);
      return true;
    };
  }
  return db;
}

function storeCert (db, host, keyPem, expiresAt = 2) {
  db._kv.set('tls-cert/' + host, JSON.stringify({ certPem: 'CERT-' + host, chainPem: '', keyPem, issuedAt: 1, expiresAt }));
}

/** A renewer orchestrator over `certRenewer`, started and stopped around `run`; its log lines go to `lines`. */
async function withOrchestrator ({ certRenewer, commonName, lines, isRenewer = true, atRestReminderMs, intervalMs = 3600000, waitMs = 50 }, run) {
  const orchestrator = new AcmeOrchestrator({
    hostSpec: { commonName, altNames: [], challenge: 'dns-01' },
    certRenewer,
    fileMaterializer: { checkOnce: () => certRenewer.getCertificate(commonName).then(() => ({ rotated: false, reason: 'unchanged' })) },
    dnsWriter: {},
    isRenewer,
    renewIntervalMs: intervalMs,
    initialRetryIntervalMs: intervalMs,
    materializeIntervalMs: intervalMs,
    ...(atRestReminderMs != null ? { atRestReminderMs } : {}),
    log: (l) => lines.push(l)
  });
  orchestrator.start();
  try {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    await orchestrator.whenIdle();
    await run?.(orchestrator);
  } finally {
    orchestrator.stop();
  }
}

describe('[ARKP] letsEncrypt.atRestKeyPrevious: the rotation of the at-rest key', () => {
  let current, previous, other;
  beforeEach(() => {
    current = crypto.randomBytes(32);
    previous = crypto.randomBytes(32);
    other = crypto.randomBytes(32);
  });

  it('[ARKP1] a certificate row under the previous key (version 2) opens; the writer rewrites it under the key in effect once, logged without a value', async () => {
    const db = makeDB();
    storeCert(db, 'a.test', v2(TLS_PEM, previous, 'tls-cert:a.test'));
    const lines = [];
    const renewer = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: true, log: (l) => lines.push(l) });
    const cert = await renewer.getCertificate('a.test');
    assert.equal(cert.keyPem, TLS_PEM);
    assert.equal(cert.certPem, 'CERT-a.test', 'the rest of the row as it was');
    const stored = JSON.parse(db._kv.get('tls-cert/a.test'));
    assert.equal(opensUnder(stored.keyPem, current, 'tls-cert:a.test'), TLS_PEM, 'rewritten under the key in effect');
    assert.equal(opensUnder(stored.keyPem, previous, 'tls-cert:a.test'), null);
    assert.equal(stored.certPem, 'CERT-a.test');
    assert.deepEqual(lines, ['[acme] the certificate row tls-cert/a.test was sealed under letsEncrypt.atRestKeyPrevious: rewritten under letsEncrypt.atRestKey']);
    // read again: under the key in effect now, nothing written, nothing logged
    assert.equal((await renewer.getCertificate('a.test')).keyPem, TLS_PEM);
    assert.equal(db._calls.filter((c) => c === 'setCertificate').length, 1);
    assert.equal(lines.length, 1);
    for (const key of [current, previous]) assert.ok(!lines.join('\n').includes(key.toString('base64')));
  });

  it('[ARKP2] rows of the first version under the previous key (configured key, no context) open, and are rewritten: the certificate and every key of the account row', async () => {
    const db = makeDB();
    storeCert(db, 'b.test', v1(TLS_PEM, previous));
    db._kv.set('tls-acme-account', JSON.stringify({
      accountKey: v1(ACCOUNT_PEM, previous),
      accountUrl: 'https://acme-v02.api.letsencrypt.org/acme/acct/1',
      email: null,
      directories: { [STAGING]: { accountKey: v2('STAGING-KEY', previous, 'acme-account:' + STAGING), accountUrl: 'https://acme-staging-v02.api.letsencrypt.org/acme/acct/2', email: null } }
    }));
    const lines = [];
    const renewer = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: true, directoryUrl: PROD, log: (l) => lines.push(l) });
    assert.equal((await renewer.getCertificate('b.test')).keyPem, TLS_PEM);
    const cert = JSON.parse(db._kv.get('tls-cert/b.test'));
    assert.equal(AtRestEncryption.envelopeVersion(cert.keyPem), 2, 'written in the current version');
    assert.equal(opensUnder(cert.keyPem, current, 'tls-cert:b.test'), TLS_PEM);

    const account = await renewer.ensureAccount({ create: false });
    assert.equal(account.accountKey, ACCOUNT_PEM);
    const row = JSON.parse(db._kv.get('tls-acme-account'));
    assert.equal(opensUnder(row.accountKey, current, 'acme-account'), ACCOUNT_PEM, 'the top-level account');
    assert.equal(opensUnder(row.directories[PROD].accountKey, current, 'acme-account:' + PROD), ACCOUNT_PEM, 'taken over by its directory');
    assert.equal(opensUnder(row.directories[STAGING].accountKey, current, 'acme-account:' + STAGING), 'STAGING-KEY', 'the other directory moved too');
    assert.ok(lines.some((l) => /the ACME account row tls-acme-account held 2 key\(s\) sealed under letsEncrypt\.atRestKeyPrevious: rewritten/.test(l)), lines.join('\n'));
    const report = await atRestRowsReport(db, { atRestKey: current, atRestKeyPrevious: previous });
    assert.deepEqual(report.map((r) => r.state), ['current', 'current', 'current', 'current']);
  });

  it('[ARKP3] a core that only reads (not the renewer) opens the row and leaves it for the writer, said once', async () => {
    const db = makeDB();
    const envelope = v2(TLS_PEM, previous, 'tls-cert:c.test');
    storeCert(db, 'c.test', envelope);
    const lines = [];
    const reader = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: false, log: (l) => lines.push(l) });
    assert.equal((await reader.getCertificate('c.test')).keyPem, TLS_PEM);
    assert.equal((await reader.getCertificate('c.test')).keyPem, TLS_PEM);
    assert.deepEqual(await reader.resealPreviousRows(), [], 'nor at start');
    assert.deepEqual(db._calls, [], 'nothing written');
    assert.equal(JSON.parse(db._kv.get('tls-cert/c.test')).keyPem, envelope);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /tls-cert\/c\.test opens under letsEncrypt\.atRestKeyPrevious only: the certRenewer core rewrites it/);
    // without the option: a core that only reads (a call site that forgets it writes nothing)
    const unsaid = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, log: () => {} });
    assert.equal((await unsaid.getCertificate('c.test')).keyPem, TLS_PEM);
    assert.deepEqual(await unsaid.resealPreviousRows(), []);
    assert.deepEqual(db._calls, [], 'nothing written without writer: true');
  });

  it('[ARKP4] a row under neither key: an error naming the row and the fix, logged once per row (not at every read); nothing removed', async () => {
    const db = makeDB();
    storeCert(db, 'd.test', v2(TLS_PEM, other, 'tls-cert:d.test'));
    db._kv.set('tls-acme-account', JSON.stringify({ accountKey: v2(ACCOUNT_PEM, other, 'acme-account'), accountUrl: 'https://acme-v02.api.letsencrypt.org/acme/acct/9', email: null }));
    const lines = [];
    const renewer = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: true, directoryUrl: PROD, log: (l) => lines.push(l) });
    for (let i = 0; i < 3; i++) {
      await assert.rejects(renewer.getCertificate('d.test'), (err) => err.name === 'AtRestKeyError' && err.row === 'tls-cert/d.test');
    }
    await assert.rejects(renewer.ensureAccount(), (err) => err.name === 'AtRestKeyError' && err.row === 'tls-acme-account');
    await assert.rejects(renewer.ensureAccount(), (err) => err.name === 'AtRestKeyError');
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], /^\[acme\] ERROR: the certificate row tls-cert\/d\.test of the platform store opens neither under letsEncrypt\.atRestKey nor under letsEncrypt\.atRestKeyPrevious: .*not renewed.*set letsEncrypt\.atRestKeyPrevious to the key it was sealed under.*node bin\/certificates\.js drop --yes --hostname 'd\.test'` \(and the ACME account row with `drop --yes --account-only` too when .*status` shows it under neither key\).*Nothing is removed automatically/);
    assert.match(lines[1], /the ACME account row tls-acme-account .*No certificate is issued while it stays.*drop --yes --account-only` \(the certificate rows are kept\)/);
    assert.ok(db._kv.has('tls-cert/d.test') && db._kv.has('tls-acme-account'), 'nothing removed');
    assert.deepEqual(db._calls, [], 'nothing written');
    for (const key of [current, previous, other]) assert.ok(!lines.join('\n').includes(key.toString('base64')));
    // a core that only reads says what it does not do
    const readerLines = [];
    const reader = new CertRenewer({ platformDB: db, atRestKey: current, writer: false, log: (l) => readerLines.push(l) });
    storeCert(db, 'e.test', v2(TLS_PEM, other, 'tls-cert:e.test'));
    await assert.rejects(reader.getCertificate('e.test'), (err) => err.name === 'AtRestKeyError');
    assert.match(readerLines[0], /nor under letsEncrypt\.atRestKeyPrevious \(not set\): .*not written to disk on this core while it stays/);
  });

  it('[ARKP5] without letsEncrypt.atRestKeyPrevious: rows under the key in effect read as before and nothing is written by a read', async () => {
    const db = makeDB();
    storeCert(db, 'f.test', v2(TLS_PEM, current, 'tls-cert:f.test'));
    storeCert(db, 'g.test', v1(TLS_PEM, current));
    const lines = [];
    for (const renewer of [new CertRenewer({ platformDB: db, atRestKey: current, log: (l) => lines.push(l) }),
      new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: current, log: (l) => lines.push(l) })]) {
      assert.equal((await renewer.getCertificate('f.test')).keyPem, TLS_PEM);
      assert.equal((await renewer.getCertificate('g.test')).keyPem, TLS_PEM);
    }
    assert.deepEqual(db._calls, []);
    assert.deepEqual(lines, []);
    // a row under the former key does not open without it
    storeCert(db, 'h.test', v2(TLS_PEM, previous, 'tls-cert:h.test'));
    await assert.rejects(new CertRenewer({ platformDB: db, atRestKey: current, log: () => {} }).getCertificate('h.test'), (err) => err.name === 'AtRestKeyError');
    assert.throws(() => new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: Buffer.alloc(16) }), /atRestKeyPrevious must be a 32-byte Buffer/);
  });

  it('[ARKP6] with the platform store\'s conditional write: one conditional write; a renewal meanwhile is kept, not overwritten', async () => {
    const db = makeDB({ conditional: true });
    storeCert(db, 'i.test', v2(TLS_PEM, previous, 'tls-cert:i.test'));
    const lines = [];
    const renewer = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: true, log: (l) => lines.push(l) });
    assert.equal((await renewer.getCertificate('i.test')).keyPem, TLS_PEM);
    assert.deepEqual(db._calls, ['replacePlatformKvIfValue']);
    assert.equal(opensUnder(JSON.parse(db._kv.get('tls-cert/i.test')).keyPem, current, 'tls-cert:i.test'), TLS_PEM);
    assert.equal(lines.length, 1);

    // the row changes between the read and the write (a renewal on this core): the new row stays
    storeCert(db, 'j.test', v2(TLS_PEM, previous, 'tls-cert:j.test'));
    const renewed = JSON.stringify({ certPem: 'RENEWED', chainPem: '', keyPem: v2('NEW-KEY', current, 'tls-cert:j.test'), issuedAt: 3, expiresAt: 4 });
    const getPlatformKv = db.getPlatformKv;
    db.getPlatformKv = async (key) => { db._kv.set(key, renewed); return getPlatformKv(key); };
    assert.equal((await renewer.getCertificate('j.test')).keyPem, TLS_PEM);
    assert.equal(db._kv.get('tls-cert/j.test'), renewed, 'the renewal is kept');
    assert.equal(lines.length, 1, 'no rewrite to report');
  });

  it('[ARKP7] a failed rewrite is logged once and tried again at the next read', async () => {
    const db = makeDB();
    storeCert(db, 'k.test', v2(TLS_PEM, previous, 'tls-cert:k.test'));
    const lines = [];
    let fail = true;
    const setCertificate = db.setCertificate;
    db.setCertificate = async (host, cert) => { if (fail) throw new Error('leader not found'); return setCertificate(host, cert); };
    const renewer = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: true, log: (l) => lines.push(l) });
    assert.equal((await renewer.getCertificate('k.test')).keyPem, TLS_PEM);
    assert.equal((await renewer.getCertificate('k.test')).keyPem, TLS_PEM);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /could not be rewritten under letsEncrypt\.atRestKey \(tried again at the next read\): leader not found/);
    fail = false;
    await renewer.getCertificate('k.test');
    assert.match(lines[1], /rewritten under letsEncrypt\.atRestKey/);
    assert.equal(opensUnder(JSON.parse(db._kv.get('tls-cert/k.test')).keyPem, current, 'tls-cert:k.test'), TLS_PEM);
  });

  it('[ARKP8] the report of the rows: under the key in effect, the previous key, neither, or unreadable', async () => {
    const db = makeDB();
    storeCert(db, 'l.test', v2(TLS_PEM, current, 'tls-cert:l.test'));
    storeCert(db, 'm.test', v2(TLS_PEM, previous, 'tls-cert:m.test'));
    storeCert(db, 'n.test', v2(TLS_PEM, other, 'tls-cert:n.test'));
    storeCert(db, 'o.test', Buffer.from([9, ...crypto.randomBytes(40)]).toString('base64'));
    const report = await atRestRowsReport(db, { atRestKey: current, atRestKeyPrevious: previous });
    const byRow = Object.fromEntries(report.map((r) => [r.row, r.state]));
    assert.deepEqual(byRow, { 'tls-cert/l.test': 'current', 'tls-cert/m.test': 'previous', 'tls-cert/n.test': 'neither', 'tls-cert/o.test': 'unreadable' });
    assert.match(report.find((r) => r.row === 'tls-cert/o.test').detail, /unsupported envelope version 9/);
    const without = await atRestRowsReport(db, { atRestKey: current });
    assert.equal(without.find((r) => r.row === 'tls-cert/m.test').state, 'neither');
    assert.deepEqual(db._calls, [], 'reads only');
  });

  it('[ARKP9] the orchestrator does not log such a row again at every tick (the renewer reported it once)', async () => {
    const lines = [];
    const db = makeDB();
    storeCert(db, 'p.test', v2(TLS_PEM, other, 'tls-cert:p.test'));
    const certRenewer = new CertRenewer({ platformDB: db, atRestKey: current, writer: true, log: (l) => lines.push(l) });
    const orchestrator = new AcmeOrchestrator({
      hostSpec: { commonName: 'p.test', altNames: [], challenge: 'dns-01' },
      certRenewer,
      fileMaterializer: { checkOnce: () => certRenewer.getCertificate('p.test').then(() => ({ rotated: false, reason: 'unchanged' })) },
      dnsWriter: {},
      isRenewer: true,
      renewIntervalMs: 3600000,
      initialRetryIntervalMs: 3600000,
      materializeIntervalMs: 3600000,
      log: (l) => lines.push(l)
    });
    orchestrator.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await orchestrator.triggerMaterialize().catch(() => {});
      await orchestrator.triggerRenewCheck().catch(() => {});
    } finally {
      orchestrator.stop();
    }
    const errors = lines.filter((l) => /ERROR|error/.test(l));
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /tls-cert\/p\.test .*opens neither/);
  });

  const FAR = () => Date.now() + 60 * 24 * 3600 * 1000;

  it('[ARKP10] at the start of the renewer, every certificate row under the previous key is sealed again, a row of another hostname (which nothing reads) included; not on another core', async () => {
    const db = makeDB({ conditional: true });
    storeCert(db, 'served.test', v2(TLS_PEM, previous, 'tls-cert:served.test'), FAR());
    storeCert(db, 'former.test', v2('FORMER-' + TLS_PEM, previous, 'tls-cert:former.test'), FAR());
    storeCert(db, 'kept.test', v2(TLS_PEM, current, 'tls-cert:kept.test'), FAR());
    storeCert(db, 'lost.test', v2(TLS_PEM, other, 'tls-cert:lost.test'), FAR());
    const readerLines = [];
    const reader = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: false, log: (l) => readerLines.push(l) });
    await withOrchestrator({ certRenewer: reader, commonName: 'served.test', lines: readerLines, isRenewer: false });
    assert.deepEqual(db._calls, [], 'another core writes nothing');
    const lines = [];
    const renewer = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: true, log: (l) => lines.push(l) });
    await withOrchestrator({ certRenewer: renewer, commonName: 'served.test', lines });
    assert.equal(opensUnder(JSON.parse(db._kv.get('tls-cert/former.test')).keyPem, current, 'tls-cert:former.test'), 'FORMER-' + TLS_PEM);
    assert.equal(opensUnder(JSON.parse(db._kv.get('tls-cert/served.test')).keyPem, current, 'tls-cert:served.test'), TLS_PEM);
    assert.equal(JSON.parse(db._kv.get('tls-cert/former.test')).certPem, 'CERT-former.test', 'the rest of the row as it was');
    const rewritten = lines.filter((l) => /was sealed under letsEncrypt\.atRestKeyPrevious: rewritten under letsEncrypt\.atRestKey/.test(l));
    assert.deepEqual(rewritten.map((l) => l.match(/tls-cert\/[a-z.]+/)[0]).sort(), ['tls-cert/former.test', 'tls-cert/served.test'], 'one line per row: ' + lines.join('\n'));
    assert.ok(db._calls.includes('replacePlatformKvIfValue') && !db._calls.includes('setCertificate'), 'the conditional write: ' + db._calls.join(','));
    assert.ok(!lines.some((l) => /lost\.test/.test(l)), 'a row under neither key that nothing serves is left to the report');
    const report = await atRestRowsReport(db, { atRestKey: current, atRestKeyPrevious: previous });
    assert.deepEqual(Object.fromEntries(report.map((r) => [r.row, r.state])),
      { 'tls-cert/served.test': 'current', 'tls-cert/former.test': 'current', 'tls-cert/kept.test': 'current', 'tls-cert/lost.test': 'neither' });
  });

  it('[ARKP11] at the start of the renewer, the account row is sealed again although only another directory has an account (none is created); nothing is left under the previous key', async () => {
    const db = makeDB({ conditional: true });
    storeCert(db, 'acct.test', v2(TLS_PEM, current, 'tls-cert:acct.test'), FAR());
    const stagingUrl = 'https://acme-staging-v02.api.letsencrypt.org/acme/acct/7';
    db._kv.set('tls-acme-account', JSON.stringify({
      accountKey: v2('STAGING-TOP', previous, 'acme-account'),
      accountUrl: stagingUrl,
      email: null,
      directories: { [STAGING]: { accountKey: v2('STAGING-KEY', previous, 'acme-account:' + STAGING), accountUrl: stagingUrl, email: null } }
    }));
    const lines = [];
    const renewer = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: true, directoryUrl: PROD, log: (l) => lines.push(l) });
    await withOrchestrator({ certRenewer: renewer, commonName: 'acct.test', lines });
    const row = JSON.parse(db._kv.get('tls-acme-account'));
    assert.equal(opensUnder(row.accountKey, current, 'acme-account'), 'STAGING-TOP');
    assert.equal(opensUnder(row.directories[STAGING].accountKey, current, 'acme-account:' + STAGING), 'STAGING-KEY');
    assert.deepEqual(Object.keys(row.directories), [STAGING], 'no account created for the directory in use');
    assert.equal(row.accountUrl, stagingUrl);
    assert.equal(lines.filter((l) => /the ACME account row tls-acme-account held 2 key\(s\) sealed under letsEncrypt\.atRestKeyPrevious: rewritten/.test(l)).length, 1, lines.join('\n'));
    assert.ok(db._calls.includes('replacePlatformKvIfValue') && !db._calls.includes('setAcmeAccount'), 'the conditional write: ' + db._calls.join(','));
    assert.equal(await renewer.ensureAccount({ create: false }), null);
    const report = await atRestRowsReport(db, { atRestKey: current, atRestKeyPrevious: previous });
    assert.deepEqual(report.map((r) => r.state), ['current', 'current', 'current']);
  });

  it('[ARKP12] an account row removed between the read and the rewrite is not written back; a new account is written on the row read again', async () => {
    const dropOnRead = (db) => {
      const getPlatformKv = db.getPlatformKv;
      let once = true;
      db.getPlatformKv = async (key) => {
        const raw = await getPlatformKv(key);
        if (once && key === 'tls-acme-account') { once = false; db._kv.delete(key); }
        return raw;
      };
    };
    const db = makeDB({ conditional: true });
    const entry = { accountKey: v2(ACCOUNT_PEM, previous, 'acme-account:' + PROD), accountUrl: 'https://acme-v02.api.letsencrypt.org/acme/acct/5', email: null };
    db._kv.set('tls-acme-account', JSON.stringify({ ...entry, accountKey: v2(ACCOUNT_PEM, previous, 'acme-account'), directories: { [PROD]: entry } }));
    dropOnRead(db);
    const renewer = new CertRenewer({ platformDB: db, atRestKey: current, atRestKeyPrevious: previous, writer: true, directoryUrl: PROD, log: () => {} });
    assert.equal(await renewer.ensureAccount({ create: false }), null, 'read again: the directory has no account any more');
    assert.equal(db._kv.has('tls-acme-account'), false, 'not written back');
    assert.ok(!db._calls.includes('setAcmeAccount'));

    const db2 = makeDB({ conditional: true });
    const stagingUrl = 'https://acme-staging-v02.api.letsencrypt.org/acme/acct/8';
    db2._kv.set('tls-acme-account', JSON.stringify({ accountKey: v2('OLD', current, 'acme-account'), accountUrl: stagingUrl, email: null, directories: { [STAGING]: { accountKey: v2('OLD', current, 'acme-account:' + STAGING), accountUrl: stagingUrl, email: null } } }));
    dropOnRead(db2);
    const acmeLib = {
      crypto: { async createPrivateKey () { return ACCOUNT_PEM; } },
      Client: class { async createAccount () { return { status: 'valid' }; } getAccountUrl () { return 'https://acme-v02.api.letsencrypt.org/acme/acct/6'; } }
    };
    const fresh = new CertRenewer({ platformDB: db2, atRestKey: current, writer: true, directoryUrl: PROD, acmeLib, log: () => {} });
    assert.equal((await fresh.ensureAccount()).accountUrl, 'https://acme-v02.api.letsencrypt.org/acme/acct/6');
    const row = JSON.parse(db2._kv.get('tls-acme-account'));
    assert.deepEqual(Object.keys(row.directories), [PROD], 'the new account is kept, the removed entries stay removed');
    assert.equal(opensUnder(row.directories[PROD].accountKey, current, 'acme-account:' + PROD), ACCOUNT_PEM);
  });

  it('[ARKP13] a renewer that cannot renew does not go silent: a short line naming the row and the fix, at most once per reminder period', async () => {
    for (const [atRestReminderMs, expectReminder] of [[0, true], [undefined, false]]) {
      const db = makeDB();
      storeCert(db, 'q.test', v2(TLS_PEM, other, 'tls-cert:q.test'));
      const lines = [];
      const certRenewer = new CertRenewer({ platformDB: db, atRestKey: current, writer: true, log: (l) => lines.push(l) });
      await withOrchestrator({ certRenewer, commonName: 'q.test', lines, atRestReminderMs, intervalMs: 20, waitMs: 150 });
      const full = lines.filter((l) => /^\[acme\] ERROR: the certificate row tls-cert\/q\.test/.test(l));
      assert.equal(full.length, 1, 'the full line once: ' + lines.join('\n'));
      const reminders = lines.filter((l) => /still opens neither/.test(l));
      if (!expectReminder) {
        assert.deepEqual(reminders, [], 'none within the period');
        continue;
      }
      const renew = reminders.find((l) => /^ERROR: renew tick: /.test(l));
      assert.ok(renew != null, lines.join('\n'));
      assert.match(renew, /the certificate row tls-cert\/q\.test still opens neither under letsEncrypt\.atRestKey nor under letsEncrypt\.atRestKeyPrevious: no certificate is issued nor renewed for q\.test\. Fix: set letsEncrypt\.atRestKeyPrevious .*drop --yes --hostname 'q\.test'` \(and the ACME account row/);
      assert.ok(reminders.some((l) => /materialize tick: .*not written to this core's disk/.test(l)), lines.join('\n'));
      for (const key of [current, other]) assert.ok(!lines.join('\n').includes(key.toString('base64')));
    }
  });

  it('[ARKP14] a removal that stops part way says what it removed, so that it is recorded as far as it went', async () => {
    const stopped = await removeCertificateRows({
      async deleteCertificate (h) { if (h === 'b.test') throw new Error('leader not found'); },
      async deletePlatformKv () {}
    }, ['a.test', 'b.test', 'c.test'], true);
    assert.deepEqual({ ...stopped, error: stopped.error?.message }, { rows: ['tls-cert/a.test'], hostnames: ['a.test'], account: false, error: 'leader not found' });
    const whole = await removeCertificateRows({ async deleteCertificate () {}, async deletePlatformKv () {} }, ['a.test'], true);
    assert.deepEqual(whole, { rows: ['tls-cert/a.test', 'tls-acme-account'], hostnames: ['a.test'], account: true, error: null });
  });

  it('[ARKP15] a wrong key is told by the error code of the decryption, not by its message', () => {
    const envelope = v2(TLS_PEM, other, 'tls-cert:x');
    assert.throws(() => AtRestEncryption.decrypt(envelope, AtRestEncryption.deriveKey(current, AT_REST_PURPOSE), 'tls-cert:x'),
      (err) => err.code === AtRestEncryption.AUTH_FAILED);
    assert.throws(() => AtRestEncryption.decrypt(Buffer.from([9, ...crypto.randomBytes(40)]).toString('base64'), current),
      (err) => err.code === undefined && /unsupported envelope version/.test(err.message));
  });

  it('[ARKP16] once the rows are removed, the renewer issues at its first check', async () => {
    const renewed = [];
    const lines = [];
    const certRenewer = {
      async getCertificate () { return null; },
      async renew ({ hostname }) { renewed.push(hostname); return { hostname, expiresAt: Date.now() + 1e9 }; }
    };
    await withOrchestrator({ certRenewer, commonName: 'r.test', lines });
    assert.deepEqual(renewed, ['r.test']);
    assert.ok(lines.some((l) => /no cert for r\.test/.test(l)), lines.join('\n'));
  });

  describe('[ARKPC] the setting', () => {
    const get = (values) => (key) => values[key];
    const b64 = (k) => k.toString('base64');

    it('[ARKPC1] its problems: not base64 of 32 bytes, not a string, equal to the key in effect; none unset or for a placeholder (the secret rule says it)', () => {
      assert.deepEqual(atRestKeyPreviousProblems(get({ 'letsEncrypt:atRestKey': b64(current) })), []);
      assert.deepEqual(atRestKeyPreviousProblems(get({ 'letsEncrypt:atRestKey': b64(current), 'letsEncrypt:atRestKeyPrevious': '' })), []);
      assert.deepEqual(atRestKeyPreviousProblems(get({ 'letsEncrypt:atRestKey': b64(current), 'letsEncrypt:atRestKeyPrevious': b64(previous) })), []);
      assert.deepEqual(atRestKeyPreviousProblems(get({ 'letsEncrypt:atRestKeyPrevious': 'REPLACE ME' })), []);
      assert.match(atRestKeyPreviousProblems(get({ 'letsEncrypt:atRestKeyPrevious': 'c2hvcnQ=' }))[0], /does not decode \(base64\) to 32 bytes/);
      assert.match(atRestKeyPreviousProblems(get({ 'letsEncrypt:atRestKeyPrevious': 42 }))[0], /must be a string/);
      // equal once decoded (another spelling of the same bytes)
      const same = atRestKeyPreviousProblems(get({ 'letsEncrypt:atRestKey': b64(current), 'letsEncrypt:atRestKeyPrevious': current.toString('base64url') }));
      assert.match(same[0], /equals letsEncrypt\.atRestKey/);
      assert.ok(!same[0].includes(b64(current)));
    });

    it('[ARKPC2] decoded for the orchestrator: null unset or equal to the key in effect, refused when malformed', () => {
      assert.equal(atRestKeyPreviousOf(get({}), current), null);
      assert.equal(atRestKeyPreviousOf(get({ 'letsEncrypt:atRestKeyPrevious': b64(current) }), current), null);
      assert.ok(atRestKeyPreviousOf(get({ 'letsEncrypt:atRestKeyPrevious': b64(previous) }), current).equals(previous));
      assert.throws(() => atRestKeyPreviousOf(get({ 'letsEncrypt:atRestKeyPrevious': 'c2hvcnQ=' }), current), /must be base64 of 32 bytes/);
      assert.equal(decodeAtRestKey('REPLACE ME'), null);
    });

    it('[ARKPC3] the master hands it to the orchestrator; a malformed one stops the start with the fix, as a malformed letsEncrypt.atRestKey does', async () => {
      const values = { 'letsEncrypt:atRestKey': b64(current), 'letsEncrypt:atRestKeyPrevious': b64(previous) };
      const config = { get: (key) => values[key] };
      const lines = [];
      const built = [];
      const start = createMasterAcmeStart({
        config,
        log: (l) => lines.push(l),
        platformDB: async () => makeDB(),
        http01Port: 0,
        http01Host: '127.0.0.1',
        ensurePlaceholder: () => ({ written: false, restored: false }),
        build: (opts) => { built.push(opts); return { start () {}, stop () {} }; }
      });
      const running = await start();
      assert.ok(running != null);
      if (running.close != null) await running.close();
      assert.ok(built[0].atRestKeyPrevious.equals(previous));
      assert.ok(lines.some((l) => /letsEncrypt\.atRestKeyPrevious is set/.test(l)));
      values['letsEncrypt:atRestKeyPrevious'] = 'c2hvcnQ=';
      assert.equal(await start(), null);
      assert.ok(lines.some((l) => /FAILED to start: letsEncrypt\.atRestKeyPrevious must be base64 of 32 bytes/.test(l)), lines.join('\n'));
      assert.equal(built.length, 1);
    });
  });
});
