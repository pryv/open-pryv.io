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
      resolveCaUrl: async () => CA_URL,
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
    assert.equal(ledger.get('core-b').certs.length, 2);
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
      overrides: { isCaHolder: () => false, resolveCaUrl: async () => CA_URL, httpPost: holderPost(), probe: null, reportNotAfter: null }
    });
    try {
      assert.match(lines.pop(), /^log \[node-cert\] the node certificate \(Raft TLS\) is valid until/);
      const out = await handle.runNow();
      assert.equal(out.action, 'renewed', JSON.stringify(out) + lines.join('\n'));
    } finally {
      handle.stop();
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
