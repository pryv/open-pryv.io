/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * [NCRNW] the renewer of a core's node certificate (nodeCertRenewer.ts), the
 * reissue path (cliOps.reissueCert, requestCert, the token kind) and the
 * boot / check lines, against a real cluster CA, ledger and handlers in a
 * temp directory (the CA holder's routes called in-process). No rqlited: the
 * served certificate is a fake probe.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;
const NodeCertLedger = require('../../src/bootstrap/NodeCertLedger.ts').default;
const TokenStore = require('../../src/bootstrap/TokenStore.ts').default;
const NodeKey = require('../../src/bootstrap/NodeKey.ts');
const applyBundle = require('../../src/bootstrap/applyBundle.ts');
const certRenewHandler = require('../../src/bootstrap/certRenewHandler.ts');
const joinHandler = require('../../src/bootstrap/joinHandler.ts');
const cliOps = require('../../src/bootstrap/cliOps.ts');
const renewer = require('../../src/bootstrap/nodeCertRenewer.ts');

const CA_URL = 'https://core-a.mc.example.com';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

describe('[NCRNW] node certificate renewer', function () {
  this.timeout(60000);

  let tmp, ca, ledger, tokensPath, files, db, logs, k1;
  before(() => { k1 = NodeKey.createKeyAndRequest({ coreId: 'core-b' }); });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-renewer-'));
    ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    ca.ensure();
    tokensPath = path.join(tmp, 'holder', 'tokens.json');
    ledger = new NodeCertLedger({ path: NodeCertLedger.pathFor(tokensPath) });
    db = { async getCoreInfo (id) { return id === 'core-b' ? { id, ip: '10.0.0.7' } : null; } };
    logs = [];
    files = installCore(path.join(tmp, 'tls'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  /** A core's TLS directory with a certificate of `days` (no renewals.json: a core joined before this release). */
  function installCore (tlsDir, { days = 365, keyPem = k1.keyPem, csrPem = k1.csrPem } = {}) {
    fs.mkdirSync(tlsDir, { recursive: true });
    const issued = ca.signCsr({ csrPem, coreId: 'core-b', ip: '10.0.0.7', hostname: 'core-b.mc.example.com', days });
    fs.writeFileSync(path.join(tlsDir, 'ca.crt'), ca.getCACertPem());
    fs.writeFileSync(path.join(tlsDir, 'node.crt'), issued.certPem);
    fs.writeFileSync(path.join(tlsDir, 'node.key'), keyPem, { mode: 0o600 });
    return renewer.bootstrapLayout({ caFile: path.join(tlsDir, 'ca.crt'), certFile: path.join(tlsDir, 'node.crt'), keyFile: path.join(tlsDir, 'node.key') });
  }

  /** The CA holder's renewal route, in-process. */
  function holderPost ({ before: hook = null } = {}) {
    const handle = certRenewHandler.makeHandler({
      platformDB: db,
      ca,
      ledger,
      caProblem: () => null,
      trustedCa: () => ca.getCACertPem(),
      renewContext: () => ({ nodeCertDays: 30, caHosts: ['core-a.mc.example.com'] }),
      log: (m) => logs.push('holder: ' + m)
    });
    const calls = [];
    const post = async (url, body) => {
      calls.push({ url, body });
      if (hook) await hook(calls.length);
      const res = await handle({ body: JSON.parse(JSON.stringify(body)), ip: '10.0.0.7' });
      return { statusCode: res.statusCode, body: res.body };
    };
    post.calls = calls;
    return post;
  }

  function deps (over = {}) {
    return {
      coreId: 'core-b',
      files,
      isCaHolder: () => false,
      signLocally: () => { throw new Error('not the holder'); },
      resolveCaUrls: async () => [CA_URL],
      httpPost: holderPost(),
      probe: null,
      reportNotAfter: null,
      log: (m) => logs.push(m),
      warn: (m) => logs.push('warn: ' + m),
      error: (m) => logs.push('error: ' + m),
      probeWaitMs: 0,
      ...over
    };
  }

  const read = (name) => fs.readFileSync(path.join(files.tlsDir, name), 'utf8');
  const fingerprintOf = (pem) => new crypto.X509Certificate(pem).fingerprint256;

  it('[NCRN1] the bootstrap layout: ca.crt, node.crt and node.key of one directory, nothing else', () => {
    const t = { caFile: '/x/ca.crt', certFile: '/x/node.crt', keyFile: '/x/node.key' };
    assert.deepEqual(renewer.bootstrapLayout(t), { tlsDir: '/x', ...t });
    for (const bad of [null, {}, { ...t, caFile: '/y/ca.crt' }, { ...t, keyFile: '/x/other.key' }, { ...t, certFile: 1 }]) {
      assert.equal(renewer.bootstrapLayout(bad), null, JSON.stringify(bad));
    }
  });

  it('[NCRN2] a core whose key was not generated here: renewed at the first run with a new key, installed in order, renewals.json records the chain', async () => {
    const before = read('node.crt');
    const reported = [];
    const probed = [];
    const start = Date.now();
    const out = await renewer.renewOnce(deps({
      reportNotAfter: async (t) => reported.push(t),
      probe: async ({ certPem }) => { probed.push(certPem); return fingerprintOf(certPem); }
    }));
    assert.equal(out.action, 'renewed', JSON.stringify(out) + logs.join('\n'));
    assert.equal(out.locally, false);
    const after = read('node.crt');
    assert.notEqual(after, before);
    assert.equal(NodeKey.certMatchesKey(after, read('node.key')), true, 'key and certificate in place match');
    assert.notEqual(read('node.key'), k1.keyPem, 'a new key');
    assert.equal(fs.existsSync(path.join(files.tlsDir, 'node.key.next')), false);
    assert.equal(fs.existsSync(path.join(files.tlsDir, 'node.crt.next')), false);
    assert.ok(fs.statSync(files.certFile).mtimeMs >= start - 1000, 'a new file (rqlited reloads on a newer modification time)');
    assert.equal((fs.statSync(files.keyFile).mode & 0o777), 0o600);
    const renewals = applyBundle.readRenewals(files.tlsDir);
    assert.deepEqual(renewals, { keyGeneratedHere: true, chain: [fingerprintOf(before), fingerprintOf(after)] });
    assert.equal(reported[0], Date.parse(new crypto.X509Certificate(after).validTo));
    assert.equal(probed.length, 1);
    assert.ok(logs.some((l) => /its key was not generated on this core/.test(l)));
    assert.ok(logs.some((l) => /rqlited serves the renewed certificate/.test(l)));
    // Recorded on the holder as a child of the certificate presented.
    assert.equal(ledger.get('core-b').certs[0].parent, fingerprintOf(before));
  });

  it('[NCRN3] a key generated here: kept until a third of the lifetime passed, then renewed', async () => {
    assert.equal((await renewer.renewOnce(deps())).action, 'renewed');
    const cert = new crypto.X509Certificate(read('node.crt'));
    const from = Date.parse(cert.validFrom);
    const life = Date.parse(cert.validTo) - from;
    const post = holderPost();
    const early = await renewer.renewOnce(deps({ httpPost: post, now: () => from + life * 0.3 }));
    assert.equal(early.action, 'none');
    assert.equal(post.calls.length, 0, 'nothing sent');
    // Due: a request is sent (the holder, on its own clock, refuses a request time days ahead: not this test's point).
    await renewer.renewOnce(deps({ httpPost: post, now: () => from + life * 0.34 }));
    assert.equal(post.calls.length, 1, 'asked once due');
    assert.ok(logs.some((l) => /at most 2\/3 of its lifetime left/.test(l)));
  });

  // Mutation caught: a new key at each attempt (the second key of one parent is a fork, refused for ever).
  it('[NCRN4] a lost answer: the key is kept in node.key.next and asked again; the CA holder answers the same key again, no fork', async () => {
    const post = holderPost({ before: async () => {} });
    let lose = true;
    const lossy = async (url, body) => {
      const res = await post(url, body);
      if (lose) { lose = false; throw new Error('socket hang up'); }
      return res;
    };
    const first = await renewer.renewOnce(deps({ httpPost: lossy }));
    assert.equal(first.action, 'failed');
    assert.match(first.reason, /socket hang up/);
    const kept = read('node.key.next');
    assert.equal(read('node.key'), k1.keyPem, 'nothing installed');
    assert.equal(ledger.get('core-b').certs.length, 1, 'the holder signed (the answer was lost)');
    const second = await renewer.renewOnce(deps({ httpPost: lossy }));
    assert.equal(second.action, 'renewed', JSON.stringify(second) + logs.join('\n'));
    assert.equal(read('node.key'), kept, 'the same key');
    assert.equal(ledger.get('core-b').certs.length, 1, 'the certificate already issued, answered again');
    assert.equal(ledger.get('core-b').certs[0].fingerprint, fingerprintOf(read('node.crt')));
  });

  it('[NCRN5] an answer for another key or from another CA, or a refusal: nothing installed, the files unchanged', async () => {
    const other = new ClusterCA({ dir: path.join(tmp, 'ca2') });
    other.ensure();
    const k9 = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const before = [read('node.crt'), read('node.key')];
    renewer.prepareNextKey(files, 'core-b');
    for (const [what, answer, re] of [
      ['another key', { statusCode: 200, body: { certPem: ca.signCsr({ csrPem: k9.csrPem, coreId: 'core-b' }).certPem, caCertPem: ca.getCACertPem() } }, /not for the key this core generated/],
      ['another CA', { statusCode: 200, body: { certPem: other.signCsr({ csrPem: NodeKey.createRequestForKey({ coreId: 'core-b', keyPem: read('node.key.next') }), coreId: 'core-b' }).certPem } }, /not issued by the cluster CA/],
      ['refused', { statusCode: 401, body: {} }, /HTTP 401/],
      ['earlier release', { statusCode: 404, body: {} }, /upgrade it first/]
    ]) {
      const out = await renewer.renewOnce(deps({ httpPost: async () => answer }));
      assert.equal(out.action, 'failed', what);
      assert.match(out.reason, re, what);
      assert.deepEqual([read('node.crt'), read('node.key')], before, what);
    }
  });

  it('[NCRN6] on the CA holder: signed here through the ledger, nothing sent', async () => {
    const out = await renewer.renewOnce(deps({
      isCaHolder: () => true,
      httpPost: async () => { throw new Error('sent'); },
      signLocally: ({ current, csrPem, keyHash, now }) => certRenewHandler.issueRenewal({ ca, ledger, coreId: 'core-b', current, csrPem, keyHash, nodeCertDays: 30, now })
    }));
    assert.equal(out.action, 'renewed', JSON.stringify(out));
    assert.equal(out.locally, true);
    assert.equal(ledger.get('core-b').certs.length, 1);
    assert.equal(new crypto.X509Certificate(read('node.crt')).subjectAltName, 'DNS:core-b, DNS:core-b.mc.example.com, IP Address:10.0.0.7');
  });

  it('[NCRN7] an install cut between its steps is finished at the next run; check-config sees the mismatch', () => {
    const k2 = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const c2 = ca.signCsr({ csrPem: k2.csrPem, coreId: 'core-b' }).certPem;
    // Cut before both renames.
    fs.writeFileSync(path.join(files.tlsDir, 'node.key.next'), k2.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(files.tlsDir, 'node.crt.next'), c2);
    assert.match(renewer.completeInterruptedInstall(files), /renewed key and certificate/);
    assert.equal(read('node.crt'), c2);
    assert.equal(read('node.key'), k2.keyPem);
    assert.ok(applyBundle.readRenewals(files.tlsDir).chain.includes(fingerprintOf(c2)));
    // Cut after the key: key and certificate of different generations.
    const k3 = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const c3 = ca.signCsr({ csrPem: k3.csrPem, coreId: 'core-b' }).certPem;
    fs.writeFileSync(files.keyFile, k3.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(files.tlsDir, 'node.crt.next'), c3);
    assert.match(renewer.interruptedInstallProblem(files), /is not the key of .*node\.crt.*node\.crt\.next is the certificate for the key in place/);
    assert.match(renewer.completeInterruptedInstall(files), /its key was in place/);
    assert.equal(read('node.crt'), c3);
    assert.equal(renewer.interruptedInstallProblem(files), null);
    // A leftover for no key there.
    fs.writeFileSync(path.join(files.tlsDir, 'node.crt.next'), c2);
    assert.match(renewer.completeInterruptedInstall(files), /removed/);
    assert.equal(read('node.crt'), c3);
    assert.equal(renewer.completeInterruptedInstall(files), null);
  });

  it('[NCRN8] rqlited still serving the earlier certificate: the files are touched, then an error line', async () => {
    const old = fingerprintOf(read('node.crt'));
    let probes = 0;
    const out = await renewer.renewOnce(deps({ probe: async () => { probes++; return old; } }));
    assert.equal(out.action, 'renewed');
    assert.equal(probes, 6);
    assert.ok(logs.some((l) => /^error: .*still serves the certificate .* restart the core/.test(l)), logs.join('\n'));
  });

  it('[NCRN9] an expired certificate is not sent anywhere; the status lines: info, warning at a third left, error under 7 days and once expired', async () => {
    const cert = new crypto.X509Certificate(read('node.crt'));
    const from = Date.parse(cert.validFrom);
    const to = Date.parse(cert.validTo);
    const post = holderPost();
    assert.equal((await renewer.renewOnce(deps({ httpPost: post, now: () => to + MIN }))).action, 'expired');
    assert.equal(post.calls.length, 0);
    assert.equal(renewer.certStatus(cert, from + DAY).level, 'info');
    assert.equal(renewer.certStatus(cert, to - 100 * DAY).level, 'warn');
    assert.equal(renewer.certStatus(cert, to - 6 * DAY).level, 'error');
    assert.match(renewer.certStatus(cert, to + 1).message, /expired.*reissue-cert.*request-cert/);
  });

  // Mutation caught: appliedBundle ignoring renewals.json (a restart with --bootstrap after a renewal).
  it('[NCRNA] a restart with --bootstrap after renewals is accepted (the chain leads from the recorded certificate), also for a core joined before this release', async () => {
    const recorded = fingerprintOf(read('node.crt'));
    const configDir = path.join(tmp, 'config');
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(configDir, 'bootstrap-config.yml'),
      '# Written by `bin/master.js --bootstrap` on 2026-01-01T00:00:00.000Z.\n# Node certificate SHA-256: ' + recorded + '\n\n' +
      `core:\n  id: core-b\nstorages:\n  engines:\n    rqlite:\n      tls:\n        caFile: ${files.caFile}\n        certFile: ${files.certFile}\n        keyFile: ${files.keyFile}\n`);
    assert.equal('problem' in applyBundle.appliedBundle({ configDir, tlsDir: files.tlsDir }), false);
    assert.equal((await renewer.renewOnce(deps())).action, 'renewed');
    const done = applyBundle.appliedBundle({ configDir, tlsDir: files.tlsDir });
    assert.equal('problem' in done, false, JSON.stringify(done));
    assert.equal(done.recordedFingerprint, recorded);
    assert.equal(done.nodeCertFingerprint, fingerprintOf(read('node.crt')));
  });

  it('[NCRNB] startFromConfig: nothing without the bootstrap layout; with it, the status at once and a run on demand', async () => {
    const lines = [];
    const sink = { log: (m) => lines.push('log ' + m), warn: (m) => lines.push('warn ' + m), error: (m) => lines.push('error ' + m) };
    const conf = (values) => ({ get: (k) => values[k] });
    assert.equal(renewer.startFromConfig({ config: conf({ 'core:id': 'core-b' }), ...sink }), null);
    assert.equal(renewer.startFromConfig({ config: conf({ 'core:id': 'core-b', 'storages:engines:rqlite:tls': { caFile: '/a/ca.crt', certFile: '/b/node.crt', keyFile: '/b/node.key' } }), ...sink }), null);
    assert.match(lines.pop(), /its renewal is the operator's/);
    const handle = renewer.startFromConfig({
      config: conf({ 'core:id': 'core-b', 'storages:engines:rqlite:tls': { caFile: files.caFile, certFile: files.certFile, keyFile: files.keyFile } }),
      ...sink,
      firstRunDelayMs: 60 * 60 * 1000,
      overrides: { isCaHolder: () => false, resolveCaUrls: async () => [CA_URL], httpPost: holderPost(), probe: null, reportNotAfter: null }
    });
    try {
      assert.match(lines.pop(), /^log \[node-cert\] the node certificate \(Raft TLS\) is valid until/);
      const out = await handle.runNow();
      assert.equal(out.action, 'renewed', JSON.stringify(out) + lines.join('\n'));
    } finally {
      handle.stop();
    }
  });

  it('[NCRCA] at boot, a cluster CA directory the server cannot read is an error line naming the fix; nothing for a core without one', function () {
    if (process.getuid?.() === 0) this.skip(); // root reads every file
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-ncrca-'));
    const caDir = path.join(dir, 'ca');
    try {
      new ClusterCA({ dir: caDir }).ensure();
      const lines = [];
      const sink = { log: (m) => lines.push('log ' + m), warn: (m) => lines.push('warn ' + m), error: (m) => lines.push('error ' + m) };
      const conf = (values) => ({ get: (k) => values[k] });
      const config = conf({ 'core:id': 'core-a', 'cluster:ca:path': caDir, 'cluster:tokens:path': path.join(dir, 'tokens.json') });
      assert.equal(renewer.startFromConfig({ config, ...sink }), null);
      assert.deepEqual(lines, [], 'a readable CA: nothing said');
      assert.equal(renewer.caAccessProblemOf(config), null);
      fs.chmodSync(caDir, 0o000); // left to another user, 0700
      assert.equal(renewer.startFromConfig({ config, ...sink }), null);
      assert.equal(lines.length, 1, lines.join('\n'));
      assert.match(lines[0], /^error \[node-cert\] the server's user \(uid \d+, this process\) cannot read the cluster CA in .*\/ca \(.*ca\.key: EACCES\)/);
      assert.match(lines[0], new RegExp(`chown -R ${process.getuid()}:${process.getgid()} `));
      assert.equal(renewer.caAccessProblemOf(conf({ 'cluster:ca:path': path.join(dir, 'none') })), null, 'no CA directory: not the CA holder');
    } finally {
      try { fs.chmodSync(caDir, 0o700); } catch { /* absent */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[NCRNC] the core-info fields: the end of validity, and caHolder with its URL on the core holding the CA its rqlited trusts', () => {
    const conf = (values) => ({ get: (k) => values[k] });
    const tls = { caFile: files.caFile, certFile: files.certFile, keyFile: files.keyFile };
    const notAfter = Date.parse(new crypto.X509Certificate(read('node.crt')).validTo);
    assert.deepEqual(renewer.coreInfoCertFields(conf({ 'storages:engines:rqlite:tls': tls, 'cluster:ca:path': path.join(tmp, 'none') })), { nodeCertNotAfter: notAfter });
    assert.deepEqual(renewer.coreInfoCertFields(conf({ 'storages:engines:rqlite:tls': tls, 'cluster:ca:path': ca.dir, 'core:url': CA_URL + '/' })),
      { nodeCertNotAfter: notAfter, caHolder: true, caUrl: CA_URL });
    const other = new ClusterCA({ dir: path.join(tmp, 'ca2') });
    other.ensure();
    assert.equal(renewer.coreInfoCertFields(conf({ 'storages:engines:rqlite:tls': tls, 'cluster:ca:path': other.dir })).caHolder, undefined, 'a CA its rqlited does not trust');
    assert.deepEqual(renewer.coreInfoCertFields(conf({})), {});
    assert.deepEqual(renewer.renewalCaHosts(conf({ 'core:url': 'https://Core-A.example.com/', 'dnsLess:publicUrl': 'https://pub.example.com:8443', 'core:id': 'core-a', 'dns:domain': 'mc.example.com' })).sort(),
      ['core-a.example.com', 'core-a.mc.example.com', 'pub.example.com:8443']);
  });

  it('[NCRND] init-ca-holder records its node key as generated here: its renewer keeps it until the certificate is due', async () => {
    const tlsDir = path.join(tmp, 'holder-tls');
    await cliOps.initCaHolder({ caDir: ca.dir, tlsDir, coreId: 'core-a', writeConfig: false });
    const holderFiles = renewer.bootstrapLayout({ caFile: path.join(tlsDir, 'ca.crt'), certFile: path.join(tlsDir, 'node.crt'), keyFile: path.join(tlsDir, 'node.key') });
    const local = renewer.readLocalNodeCert(holderFiles);
    assert.equal(local.keyGeneratedHere, true);
    const days = (Date.parse(local.cert.validTo) - Date.parse(local.cert.validFrom)) / DAY;
    assert.ok(Math.abs(days - 30) < 1, 'the default lifetime: ' + days);
    const out = await renewer.renewOnce({ ...deps(), coreId: 'core-a', files: holderFiles, isCaHolder: () => true });
    assert.equal(out.action, 'none');
  });

  const conf = (values) => ({ get: (k) => values[k] });
  const tlsConf = () => ({ 'core:id': 'core-b', 'storages:engines:rqlite:tls': { caFile: files.caFile, certFile: files.certFile, keyFile: files.keyFile } });

  // Mutation caught: no repair before rqlited starts (the core does not start after a cut between the renames).
  it('[NCRNE] before rqlited starts: a cut after the key rename is finished (the pair matches); never throws, nothing without the bootstrap layout', () => {
    const k2 = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const c2 = ca.signCsr({ csrPem: k2.csrPem, coreId: 'core-b' }).certPem;
    // The key renamed in, the certificate not yet.
    fs.writeFileSync(files.keyFile, k2.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(files.tlsDir, 'node.crt.next'), c2);
    assert.equal(NodeKey.certMatchesKey(read('node.crt'), read('node.key')), false);
    const warnings = [];
    assert.match(renewer.repairBeforeStart({ config: conf(tlsConf()), warn: (m) => warnings.push(m) }), /its key was in place/);
    assert.equal(NodeKey.certMatchesKey(read('node.crt'), read('node.key')), true);
    assert.equal(read('node.crt'), c2);
    assert.match(warnings.pop(), /before starting rqlited/);
    assert.equal(applyBundle.readRenewals(files.tlsDir).keyGeneratedHere, true, 'the pair in place: the key generated here');
    // Nothing to do, another layout, unreadable files: no throw.
    assert.equal(renewer.repairBeforeStart({ config: conf(tlsConf()), warn: (m) => warnings.push(m) }), null);
    assert.equal(renewer.repairBeforeStart({ config: conf({}), warn: (m) => warnings.push(m) }), null);
    assert.equal(renewer.repairBeforeStart({ config: { get: () => { throw new Error('config broken'); } }, warn: (m) => warnings.push(m) }), null);
    assert.match(warnings.pop(), /could not check .* config broken/);
    fs.writeFileSync(path.join(files.tlsDir, 'node.crt.next'), c2);
    fs.rmSync(files.caFile);
    assert.equal(renewer.repairBeforeStart({ config: conf(tlsConf()), warn: (m) => warnings.push(m) }), null);
    assert.equal(fs.existsSync(path.join(files.tlsDir, 'node.crt.next')), true, 'kept while the CA cannot be read');
  });

  // Mutation caught: the repair before rqlited gives up on a lock left by a killed install (rqlited then fails on the pair).
  it('[NCRNO] before rqlited starts: a lock on node.crt left by a killed install is waited out until stale, then the cut is finished; a pair nothing can repair is named', () => {
    const k2 = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const c2 = ca.signCsr({ csrPem: k2.csrPem, coreId: 'core-b' }).certPem;
    fs.writeFileSync(files.keyFile, k2.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(files.tlsDir, 'node.crt.next'), c2);
    // The lock of the killed install: no one releases it.
    const lock = files.certFile + '.lock';
    fs.writeFileSync(lock, '');
    const warnings = [];
    const t0 = Date.now();
    assert.match(renewer.repairBeforeStart({ config: conf(tlsConf()), warn: (m) => warnings.push(m), staleLockMs: 1500 }) ?? warnings.join('\n'), /its key was in place/);
    assert.ok(Date.now() - t0 >= 1400, 'waited until the lock was stale');
    assert.match(warnings[0], /node\.crt\.lock is held .*waiting for it, up to 7 s/, 'the wait is said before it');
    assert.equal(NodeKey.certMatchesKey(read('node.crt'), read('node.key')), true);
    assert.equal(fs.existsSync(lock), false);
    // A pair that does not match, with nothing left to move in: named, with the way out.
    const k3 = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    fs.writeFileSync(files.keyFile, k3.keyPem, { mode: 0o600 });
    warnings.length = 0;
    assert.equal(renewer.repairBeforeStart({ config: conf(tlsConf()), warn: (m) => warnings.push(m) }), null);
    assert.match(warnings.pop(), /is not the key of .*rqlited cannot start on this pair.*reissue-cert core-b, then request-cert here/);
  });

  it('[NCRNP] a node.crt.next issued before the matching pair in place (left by hand) is removed, not moved in', async () => {
    const kOld = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const older = ca.signCsr({ csrPem: kOld.csrPem, coreId: 'core-b' }).certPem;
    await new Promise((resolve) => setTimeout(resolve, 1100)); // certificate times are whole seconds
    const kNew = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const newer = ca.signCsr({ csrPem: kNew.csrPem, coreId: 'core-b' }).certPem;
    fs.writeFileSync(files.certFile, newer);
    fs.writeFileSync(files.keyFile, kNew.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(files.tlsDir, 'node.key.next'), kOld.keyPem, { mode: 0o600 });
    fs.writeFileSync(path.join(files.tlsDir, 'node.crt.next'), older);
    assert.match(renewer.completeInterruptedInstall(files, { coreId: 'core-b' }), /issued before the matching pair in place/);
    assert.equal(read('node.crt'), newer);
    assert.equal(read('node.key'), kNew.keyPem);
    assert.equal(fs.existsSync(path.join(files.tlsDir, 'node.crt.next')), false);
  });

  // Mutation caught: init-ca-holder signing outside the ledger (its renewals refused after a CA rotation or a lost TLS directory).
  it('[NCRNN] init-ca-holder records its certificate as the live root: it renews after a re-run on a lost TLS directory and after a CA rotation; the earlier one does not', async () => {
    fs.mkdirSync(path.dirname(tokensPath), { recursive: true });
    const holderCa = path.join(tmp, 'holder-ca');
    const tlsDir = path.join(tmp, 'holder-tls');
    const init = () => cliOps.initCaHolder({ caDir: holderCa, tokensPath, tlsDir, coreId: 'core-a', writeConfig: false });
    const certIn = () => new crypto.X509Certificate(fs.readFileSync(path.join(tlsDir, 'node.crt'), 'utf8'));
    const [ka, kb, kc] = [1, 2, 3].map(() => NodeKey.createKeyAndRequest({ coreId: 'core-a' }));
    const renew = (current, k, caObj) => certRenewHandler.issueRenewal({
      ca: caObj, ledger, coreId: 'core-a', current, csrPem: k.csrPem, keyHash: NodeKey.checkRequest(k.csrPem, { coreId: 'core-a' }).keyHash, nodeCertDays: 30, now: Date.now()
    });
    const first = await init();
    assert.equal(first.ledgerKept, null);
    const c1 = certIn();
    assert.equal(ledger.get('core-a').root, c1.fingerprint256, 'recorded as the live root');
    const ca1 = new ClusterCA({ dir: holderCa });
    assert.equal(renew(c1, ka, ca1).ok, true, 'its first renewal');
    // A lost TLS directory: init-ca-holder run again, same CA.
    fs.rmSync(tlsDir, { recursive: true });
    assert.equal((await init()).tlsCreated, true);
    const c2 = certIn();
    assert.equal(ledger.get('core-a').root, c2.fingerprint256);
    const r2 = renew(c2, kb, ca1);
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.deepEqual(renew(c1, ka, ca1), { ok: false, reason: 'node-cert-superseded' }, 'the earlier certificate no longer renews');
    // The documented CA rotation: the CA and TLS directories moved aside, the ledger kept.
    fs.renameSync(holderCa, holderCa + '.old');
    fs.renameSync(tlsDir, tlsDir + '.old');
    const rotated = await init();
    assert.equal(rotated.caCreated, true);
    assert.equal(rotated.ledgerKept, NodeCertLedger.pathFor(tokensPath));
    const r3 = renew(certIn(), kc, new ClusterCA({ dir: holderCa }));
    assert.equal(r3.ok, true, 'renewed after the rotation: ' + JSON.stringify(r3));
    // A core id the ledger denies: refused, nothing written.
    ledger.deny('core-x');
    await assert.rejects(cliOps.initCaHolder({ caDir: holderCa, tokensPath, tlsDir: path.join(tmp, 'x-tls'), coreId: 'core-x', writeConfig: false }),
      /refuses core "core-x" \(denied/);
    assert.equal(fs.existsSync(path.join(tmp, 'x-tls')), false);
  });

  // Mutation caught: keyGeneratedHere written true before the renames.
  it('[NCRNF] an install whose key rename fails: renewals.json gains the fingerprint but does not record the key as generated here', () => {
    const next = renewer.prepareNextKey(files, 'core-b');
    const certPem = ca.signCsr({ csrPem: next.csrPem, coreId: 'core-b' }).certPem;
    // A rename onto a non-empty directory fails (the key file swapped for one).
    const keyPem = read('node.key');
    fs.rmSync(files.keyFile);
    fs.mkdirSync(path.join(files.keyFile, 'x'), { recursive: true });
    assert.throws(() => renewer.installNodeCert(files, { certPem }));
    const record = applyBundle.readRenewals(files.tlsDir);
    assert.equal(record.keyGeneratedHere, false);
    assert.ok(record.chain.includes(fingerprintOf(certPem)));
    fs.rmSync(files.keyFile, { recursive: true });
    fs.writeFileSync(files.keyFile, keyPem, { mode: 0o600 });
    assert.equal(renewer.readLocalNodeCert(files).keyGeneratedHere, false, 'the key from the CA holder is still replaced');
    // Finished at the next run: then recorded.
    assert.match(renewer.completeInterruptedInstall(files, { coreId: 'core-b' }), /renewed key and certificate/);
    assert.equal(renewer.readLocalNodeCert(files).keyGeneratedHere, true);
  });

  it('[NCRNL] a node.crt.next left behind that is not of the trusted CA, or of another core id, is removed, not moved in', () => {
    const other = new ClusterCA({ dir: path.join(tmp, 'ca2') });
    other.ensure();
    const next = renewer.prepareNextKey(files, 'core-b');
    const before = read('node.crt');
    for (const [what, certPem, re] of [
      ['another CA', other.signCsr({ csrPem: next.csrPem, coreId: 'core-b' }).certPem, /not issued by the cluster CA/],
      ['another core id', ca.signCsr({ csrPem: NodeKey.createRequestForKey({ coreId: 'core-c', keyPem: next.keyPem }), coreId: 'core-c' }).certPem, /not for core core-b/]
    ]) {
      fs.writeFileSync(path.join(files.tlsDir, 'node.crt.next'), certPem);
      assert.match(renewer.completeInterruptedInstall(files, { coreId: 'core-b' }), re, what);
      assert.equal(read('node.crt'), before, what);
      assert.equal(fs.existsSync(path.join(files.tlsDir, 'node.crt.next')), false, what);
    }
  });

  // Mutation caught: only the first CA holder URL tried.
  it('[NCRNG] several CA holder URLs: one that does not answer (or answers 404 / 503) gives way to the next; the order and the rows', async () => {
    const post = holderPost();
    const tried = [];
    const out = await renewer.renewOnce(deps({
      resolveCaUrls: async () => ['https://gone.mc.example.com', 'https://old.mc.example.com', CA_URL],
      httpPost: async (url, body, caPem) => {
        tried.push(url);
        if (url.startsWith('https://gone.')) throw new Error('connect ECONNREFUSED');
        if (url.startsWith('https://old.')) return { statusCode: 404, body: {} };
        return post(url, body, caPem);
      }
    }));
    assert.equal(out.action, 'renewed', JSON.stringify(out) + logs.join('\n'));
    assert.equal(tried.length, 3);
    // All fail: every reason said.
    const failed = await renewer.renewOnce(deps({ resolveCaUrls: async () => ['https://a.example.com', 'https://b.example.com'], httpPost: async () => ({ statusCode: 503, body: {} }), now: () => Date.now() + 20 * DAY }));
    assert.match(failed.reason, /a\.example\.com.*HTTP 503.*b\.example\.com.*HTTP 503/);
    // The candidates: cluster.ca.url first, then each holder row by id (not this core), a row's caUrl through peerUrlProblem.
    const urls = await renewer.caHolderUrls({
      configured: 'https://configured.example.com/',
      coreId: 'core-b',
      rows: [
        { id: 'core-z', caHolder: true, caUrl: 'https://z.example.com' },
        { id: 'core-b', caHolder: true, caUrl: 'https://self.example.com' },
        { id: 'core-c', caHolder: false, caUrl: 'https://c.example.com' },
        { id: 'core-a', caHolder: true, caUrl: 'https://user:pw@a.example.com' },
        { id: 'core-y', caHolder: true, caUrl: 'https://configured.example.com' }
      ],
      resolveUrl: async (id) => `https://${id}.mc.example.com/`
    });
    assert.deepEqual(urls, ['https://configured.example.com', 'https://core-a.mc.example.com', 'https://z.example.com']);
    assert.deepEqual(await renewer.caHolderUrls({ configured: null, coreId: 'core-b', rows: [], resolveUrl: async () => null }), []);
  });

  it('[NCRNH] the transport trust of a renewal: the host\'s default CA certificates (NODE_EXTRA_CA_CERTS, system store) plus the cluster CA', async () => {
    let given = null;
    const post = holderPost();
    await renewer.renewOnce(deps({ httpPost: async (url, body, caPem) => { given = caPem; return post(url, body, caPem); } }));
    const defaults = require('node:tls').getCACertificates('default');
    assert.ok(defaults.length > 0);
    assert.deepEqual(renewer.defaultCaCertificates(), defaults);
    for (const pem of [defaults[0], defaults[defaults.length - 1], ca.getCACertPem().trim()]) assert.ok(given.includes(pem.trim()));
    // A CA installed with NODE_EXTRA_CA_CERTS (read at process start: a child process) is among them.
    const extra = new ClusterCA({ dir: path.join(tmp, 'extra-ca') });
    extra.ensure();
    const script = 'const r = require(process.argv[1]); const pem = require("node:fs").readFileSync(process.argv[2], "utf8").trim(); ' +
      'process.stdout.write(String(r.defaultCaCertificates().some((c) => c.trim() === pem)));';
    const modulePath = require.resolve('../../src/bootstrap/nodeCertRenewer.ts');
    const out = require('node:child_process').execFileSync(process.execPath, ['-e', script, modulePath, extra.caCertPath], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: extra.caCertPath },
      cwd: path.resolve(path.dirname(modulePath), '..', '..')
    }).toString();
    assert.equal(out, 'true');
  });

  // Mutation caught: a refusal logged as an info line before the warning window.
  it('[NCRNI] a refusal (401) or no CA holder known: a warning at once, with where to look; a 404 before the warning window stays an info line', async () => {
    const levels = () => logs.filter((l) => /renewal failed/.test(l)).map((l) => l.split(':')[0]);
    logs = [];
    await renewer.renewOnce(deps({ httpPost: async () => ({ statusCode: 401, body: {} }) }));
    assert.deepEqual(levels(), ['warn']);
    assert.match(logs.find((l) => /renewal failed/.test(l)), /HTTP 401 \(see the CA holder's log: the name this core used for it, a certificate already renewed by another holder/);
    logs = [];
    await renewer.renewOnce(deps({ resolveCaUrls: async () => [] }));
    assert.deepEqual(levels(), ['warn']);
    logs = [];
    await renewer.renewOnce(deps({ httpPost: async () => ({ statusCode: 404, body: {} }) }));
    assert.equal(levels()[0].startsWith('[node-cert] renewal failed'), true, 'an info line: ' + logs.join('\n'));
  });

  it('[NCRNJ] startFromConfig never throws: an unusable configuration is an error line, no renewer', () => {
    const lines = [];
    const out = renewer.startFromConfig({ config: { get: () => { throw new Error('bad type'); } }, log: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push('error ' + m) });
    assert.equal(out, null);
    assert.match(lines.pop(), /^error \[node-cert\] the node certificate renewer did not start: bad type/);
  });

  // Mutation caught: every failure transient (a refusal retried), or none (the platform store down at boot costs a 12-hour run).
  it('[NCRNQ] the failures retried soon: no answer from the platform store or the CA holder (503, 502, 504, a network error); not a refusal, a 404, a TLS refusal or a local problem', async () => {
    const transientOf = async (over) => (await renewer.renewOnce(deps(over))).transient;
    const refused = (code) => async () => { throw Object.assign(new Error(code), { code }); };
    assert.equal(await transientOf({ resolveCaUrls: async () => { throw new Error('rqlite POST /db/query: HTTP 503: leader not found'); } }), true);
    assert.equal(await transientOf({ httpPost: refused('ECONNREFUSED') }), true);
    assert.equal(await transientOf({ httpPost: refused('ETIMEDOUT') }), true);
    for (const statusCode of [503, 502, 504]) assert.equal(await transientOf({ httpPost: async () => ({ statusCode, body: {} }) }), true, String(statusCode));
    // One URL that does not answer among others that refuse: tried again (the one that did not answer may be the holder).
    assert.equal(await transientOf({ resolveCaUrls: async () => ['https://a.example.com', 'https://b.example.com'], httpPost: async (url) => url.startsWith('https://a.') ? { statusCode: 404, body: {} } : { statusCode: 503, body: {} } }), true);
    for (const statusCode of [400, 401, 403, 404, 500]) assert.equal(await transientOf({ httpPost: async () => ({ statusCode, body: {} }) }), false, String(statusCode));
    assert.equal(await transientOf({ httpPost: refused('UNABLE_TO_VERIFY_LEAF_SIGNATURE') }), false);
    assert.equal(await transientOf({ httpPost: refused('ERR_TLS_CERT_ALTNAME_INVALID') }), false);
    assert.equal(await transientOf({ resolveCaUrls: async () => [] }), false, 'no CA holder known');
    assert.equal(await transientOf({ httpPost: async () => ({ statusCode: 200, body: { certPem: 'x' } }) }), false, 'an unusable answer');
    assert.equal(await transientOf({ isCaHolder: () => true, signLocally: () => ({ ok: false, reason: 'node-cert-superseded' }) }), false, 'refused by the ledger here');
    fs.writeFileSync(files.certFile, 'not a certificate');
    assert.equal(await transientOf({}), false, 'a local file problem');
  });

  /** A renewer started at once, its scheduled attempts recorded; `post` answers each. */
  function startScheduled ({ post, retryDelaysMs = [20, 20, 20] }) {
    const lines = [];
    const sink = { log: (m) => lines.push('log ' + m), warn: (m) => lines.push('warn ' + m), error: (m) => lines.push('error ' + m) };
    const calls = [];
    const handle = renewer.startFromConfig({
      config: conf(tlsConf()),
      ...sink,
      firstRunDelayMs: 1,
      retryDelaysMs,
      overrides: { isCaHolder: () => false, resolveCaUrls: async () => [CA_URL], httpPost: async (...a) => { calls.push(a[0]); return post(calls.length, ...a); }, probe: null, reportNotAfter: null }
    });
    return { handle, lines, calls };
  }
  const until = async (cond, ms = 5000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const failures = (lines) => lines.filter((l) => /renewal failed/.test(l));

  // Mutation caught: no new attempt after a transient failure of the boot run (the next one 12 hours later).
  it('[NCRNR] a transient failure at boot is tried again soon, at the level of the failure line, and the renewal then succeeds', async () => {
    const holder = holderPost();
    const csrs = [];
    const { handle, lines, calls } = startScheduled({
      post: async (n, url, body, caPem) => {
        csrs.push(body.csrPem);
        if (n <= 2) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        return holder(url, body, caPem);
      }
    });
    try {
      await until(() => lines.some((l) => /node certificate renewed/.test(l)));
      assert.equal(calls.length, 3);
      assert.deepEqual(failures(lines).map((l) => l.split(' ')[0]), ['log', 'log'], 'info lines outside the warning window: ' + lines.join('\n'));
      assert.match(failures(lines)[0], /ECONNREFUSED.*; retried in 20 ms$/);
      assert.equal(NodeKey.certMatchesKey(read('node.crt'), read('node.key')), true);
      assert.notEqual(read('node.key'), k1.keyPem);
      // The same new key asked each time (node.key.next kept between the attempts).
      assert.equal(new Set(csrs.map((c) => NodeKey.checkRequest(c, { coreId: 'core-b' }).keyHash)).size, 1);
      assert.equal(csrs.length, 3);
    } finally {
      handle.stop();
    }
  });

  // Mutation caught: a refusal retried like a transient failure.
  it('[NCRNS] a refusal at boot is not tried again before the 12-hour run; nor is a transient failure of runNow()', async () => {
    const { handle, lines, calls } = startScheduled({ post: async () => ({ statusCode: 401, body: {} }) });
    try {
      await until(() => failures(lines).length === 1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(calls.length, 1, lines.join('\n'));
      assert.match(failures(lines)[0], /HTTP 401.*; retried at the next run$/);
    } finally {
      handle.stop();
    }
    const lines2 = [];
    const sink = { log: (m) => lines2.push('log ' + m), warn: (m) => lines2.push('warn ' + m), error: (m) => lines2.push('error ' + m) };
    let posts = 0;
    const later = renewer.startFromConfig({
      config: conf(tlsConf()),
      ...sink,
      firstRunDelayMs: 60 * 60 * 1000,
      retryDelaysMs: [20],
      overrides: { isCaHolder: () => false, resolveCaUrls: async () => [CA_URL], httpPost: async () => { posts++; throw new Error('connect ECONNREFUSED'); }, probe: null, reportNotAfter: null }
    });
    try {
      const out = await later.runNow();
      assert.equal(out.transient, true);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(posts, 1, 'one attempt');
      assert.match(failures(lines2)[0], /; retried at the next run$/);
    } finally {
      later.stop();
    }
  });

  // Mutation caught: retries without a bound (the CA holder down for hours asked every few minutes).
  it('[NCRNT] retries exhausted: one attempt per delay, then the 12-hour schedule', async () => {
    const { handle, lines, calls } = startScheduled({ post: async () => ({ statusCode: 503, body: {} }), retryDelaysMs: [20, 20, 20] });
    try {
      await until(() => failures(lines).length === 4);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(calls.length, 4, 'the boot run and 3 retries: ' + lines.join('\n'));
      const f = failures(lines);
      for (const l of f.slice(0, 3)) assert.match(l, /HTTP 503.*; retried in 20 ms$/);
      assert.match(f[3], /; retried at the next run$/);
      // The status line once the attempts end, not before each retry.
      assert.equal(lines.filter((l) => /is valid until/.test(l)).length, 2, 'at start, then once: ' + lines.join('\n'));
    } finally {
      handle.stop();
    }
  });

  describe('[NCRI] reissue (an expired or refused certificate)', () => {
    function joinPost () {
      const handle = joinHandler.makeHandler({
        tokenStore: new TokenStore({ path: tokensPath }),
        platformDB: { getCoreInfo: db.getCoreInfo },
        ca,
        ledger,
        caProblem: () => null,
        grantContext: () => ({ platformSecrets: {}, nodeCertDays: 30, caUrl: CA_URL, rqlite: {} }),
        log: (m) => logs.push('holder: ' + m)
      });
      return async (url, body) => {
        const res = await handle({ body: JSON.parse(JSON.stringify(body)) });
        return { statusCode: res.statusCode, body: res.body };
      };
    }
    function platformRows (rows) {
      return { async getCoreInfo (id) { return rows[id] ?? null; } };
    }

    it('[BRIS1] reissue-cert writes a one-hour reissue token for a registered core (0600); refused without a row, for a denied core, off the CA holder', async () => {
      const outPath = path.join(tmp, 'out', 'reissue-core-b.json');
      const opts = { platformDB: platformRows({ 'core-b': { id: 'core-b', ip: '10.0.0.7' } }), caDir: ca.dir, tokensPath, dnsDomain: 'mc.example.com', ackUrlBase: CA_URL + '/', coreId: 'core-b', outPath };
      const res = await cliOps.reissueCert(opts);
      assert.equal(res.joinUrl, CA_URL + '/system/admin/cores/join');
      assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
      const ticket = renewer.parseReissueTicket(fs.readFileSync(outPath, 'utf8'));
      assert.equal(ticket.coreId, 'core-b');
      assert.ok(Math.abs(ticket.expiresAt - Date.now() - 60 * MIN) < MIN);
      const entry = new TokenStore({ path: tokensPath }).getJoin(ticket.joinToken.split('.')[0]);
      assert.equal(entry.kind, 'reissue');
      assert.deepEqual(entry.san, { ip: '10.0.0.7', hostname: 'core-b.mc.example.com' });
      await assert.rejects(cliOps.reissueCert({ ...opts, coreId: 'core-z' }), /no core-info row/);
      ledger.deny('core-b');
      await assert.rejects(cliOps.reissueCert(opts), /removed from the cluster/);
      await assert.rejects(cliOps.reissueCert({ ...opts, caDir: path.join(tmp, 'none') }), /does not hold the cluster CA/);
    });

    it('[NCRI1] request-cert: a new key, a certificate only, installed as a renewal is; the chain gains it; the token serves once', async () => {
      const outPath = path.join(tmp, 'reissue.json');
      await cliOps.reissueCert({ platformDB: platformRows({ 'core-b': { id: 'core-b', ip: '10.0.0.7' } }), caDir: ca.dir, tokensPath, ackUrlBase: CA_URL, coreId: 'core-b', outPath });
      const ticket = renewer.parseReissueTicket(fs.readFileSync(outPath, 'utf8'));
      const before = fingerprintOf(read('node.crt'));
      const res = await renewer.requestCert({ ticket, files, coreId: 'core-b', httpPost: joinPost(), retryDelayMs: 0 });
      assert.equal(fingerprintOf(read('node.crt')), res.fingerprint);
      assert.equal(NodeKey.certMatchesKey(read('node.crt'), read('node.key')), true);
      assert.notEqual(read('node.key'), k1.keyPem);
      assert.deepEqual(applyBundle.readRenewals(files.tlsDir).chain, [before, res.fingerprint]);
      assert.equal(new crypto.X509Certificate(read('node.crt')).subjectAltName, 'DNS:core-b, IP Address:10.0.0.7');
      // The token is used: the same file again is refused.
      await assert.rejects(renewer.requestCert({ ticket, files, coreId: 'core-b', httpPost: joinPost(), retryDelayMs: 0 }), /HTTP 401/);
    });

    it('[NCRNM] reissue-cert writes a new file: an existing file of a wider mode, or a link, at that path is replaced, never written through', async () => {
      const outPath = path.join(tmp, 'reissue-old.json');
      const target = path.join(tmp, 'elsewhere.txt');
      fs.writeFileSync(target, 'kept\n', { mode: 0o644 });
      fs.symlinkSync(target, outPath);
      const opts = { platformDB: platformRows({ 'core-b': { id: 'core-b', ip: '10.0.0.7' } }), caDir: ca.dir, tokensPath, ackUrlBase: CA_URL, coreId: 'core-b', outPath };
      await cliOps.reissueCert(opts);
      assert.equal(fs.readFileSync(target, 'utf8'), 'kept\n', 'the link target untouched');
      assert.equal(fs.lstatSync(outPath).isSymbolicLink(), false);
      assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
      fs.chmodSync(outPath, 0o644);
      await cliOps.reissueCert(opts);
      assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
    });

    it('[NCRNK] request-cert while the master\'s renewer installs a renewal for the same new key: the pair in place is kept, no failure', async () => {
      const outPath = path.join(tmp, 'reissue.json');
      await cliOps.reissueCert({ platformDB: platformRows({ 'core-b': { id: 'core-b', ip: '10.0.0.7' } }), caDir: ca.dir, tokensPath, ackUrlBase: CA_URL, coreId: 'core-b', outPath });
      const ticket = renewer.parseReissueTicket(fs.readFileSync(outPath, 'utf8'));
      const join = joinPost();
      const racing = async (url, body) => {
        const res = await join(url, body);
        // Meanwhile, the renewer takes node.key.next with a certificate of its own for that key.
        const keyPem = read('node.key.next');
        renewer.installNodeCert(files, { certPem: ca.signCsr({ csrPem: NodeKey.createRequestForKey({ coreId: 'core-b', keyPem }), coreId: 'core-b' }).certPem });
        return res;
      };
      const lines = [];
      const res = await renewer.requestCert({ ticket, files, coreId: 'core-b', httpPost: racing, retryDelayMs: 0, log: (m) => lines.push(m) });
      assert.equal(res.fingerprint, fingerprintOf(read('node.crt')));
      assert.equal(NodeKey.certMatchesKey(read('node.crt'), read('node.key')), true);
      assert.match(lines.pop(), /installed a certificate for the same new key meanwhile/);
    });

    it('[NCRI2] refused for another core id, an expired ticket, a file of another kind', async () => {
      const ticket = { version: 1, kind: 'reissue', coreId: 'core-b', joinUrl: CA_URL + '/system/admin/cores/join', joinToken: 'A'.repeat(22) + '.' + 'B'.repeat(43), expiresAt: Date.now() + MIN };
      assert.deepEqual(renewer.parseReissueTicket(JSON.stringify(ticket)), ticket);
      await assert.rejects(renewer.requestCert({ ticket, files, coreId: 'core-c', httpPost: joinPost() }), /for core core-b, this core is core-c/);
      await assert.rejects(renewer.requestCert({ ticket: { ...ticket, expiresAt: Date.now() - 1 }, files, coreId: 'core-b', httpPost: joinPost() }), /expired/);
      for (const bad of ['x', JSON.stringify({ ...ticket, kind: 'join' }), JSON.stringify({ ...ticket, joinToken: 'x' }), JSON.stringify({ ...ticket, joinUrl: 'ftp://x/' })]) {
        assert.throws(() => renewer.parseReissueTicket(bad), /reissue token file/);
      }
      assert.equal(fs.existsSync(path.join(files.tlsDir, 'node.key.next')), false, 'nothing prepared');
    });

    it('[TKRI1] the token store: a reissue entry is a join entry of its own kind (read, used, revoked as one); another kind is refused', () => {
      const store = new TokenStore({ path: tokensPath });
      const minted = store.mintJoin({ coreId: 'core-b', kind: 'reissue', ttlMs: MIN });
      assert.equal(store.getJoin(minted.tokenId).kind, 'reissue');
      assert.deepEqual(store.consumeJoin(minted.tokenId, { requestHash: 'a'.repeat(64) }), { ok: true, replay: false });
      assert.equal(store.usageByCoreId('core-b').join.used, 1);
      assert.throws(() => store.mintJoin({ coreId: 'core-b', kind: 'other' }), /kind must be join or reissue/);
      const unused = store.mintJoin({ coreId: 'core-b', kind: 'reissue' });
      assert.equal(store.revokeByCoreId('core-b'), 1);
      assert.equal(store.getJoin(unused.tokenId), null);
    });
  });
});
