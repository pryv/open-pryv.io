/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [SCCR] POST /system/admin/cores/cert, the renewal of a node certificate,
 * on a core that holds a cluster CA (a temp directory): reached without the
 * admin key (the request signed with the core's current node key is the
 * credential), an accepted renewal answers a certificate for the new key and
 * is in the platform trail with the core id and the fingerprints, every
 * refusal is one 401 body and stored nowhere, a second key for one
 * certificate is refused. And the core-info fields the renewal relies on
 * (`caHolder`, `caUrl`, `nodeCertNotAfter`) are kept by the platform store
 * and listed by GET /system/admin/cores.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const timestamp = require('unix-timestamp');
const { injectTestConfigSnapshot } = require('test-helpers');
const { ClusterCA, NodeKey, CertRenewal, NodeCertLedger, nodeCertRenewer } = require('business/src/bootstrap/index.ts');
const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
const coreJoinBudget = require('../src/routes/coreJoinBudget.ts');

/* global initTests, initCore, coreRequest, assert, cuid */

const REFUSED = { error: { id: 'renewal-refused', message: 'renewal request refused' } };

describe('[SCCR] node certificate renewal: POST /system/admin/cores/cert', function () {
  this.timeout(60000);

  let tmp, restoreConfig, ca, ledger, db, coreId, k1, k2, k3, current, caUrl, adminKey, auditActive, auditStorage;

  before(async function () {
    await initTests();
    await initCore();
    const config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    auditActive = config.get('audit:active') === true;
    auditStorage = require('storages').auditStorage;
    db = require('storages').platformDB;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-sccr-'));
    ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    ca.ensure();
    const tokensPath = path.join(tmp, 'tokens.json');
    ledger = new NodeCertLedger({ path: NodeCertLedger.pathFor(tokensPath) });
    // The CA this core's rqlited trusts (only the route reads it here): a certificate of no CA in it is refused first.
    restoreConfig = injectTestConfigSnapshot({
      cluster: { ca: { path: ca.dir, nodeCertDays: 30 }, tokens: { path: tokensPath } },
      storages: { engines: { rqlite: { tls: { caFile: ca.caCertPath } } } }
    });
    // A request is signed for one of this core's names.
    const host = nodeCertRenewer.renewalCaHosts(config)[0];
    assert.ok(host != null, 'this test core has a public URL');
    caUrl = 'https://' + host;
    coreId = 'sccr-' + cuid().slice(-8).toLowerCase();
    await db.setCoreInfo(coreId, { id: coreId, ip: '10.0.0.9', available: false });
    k1 = NodeKey.createKeyAndRequest({ coreId });
    k2 = NodeKey.createKeyAndRequest({ coreId });
    k3 = NodeKey.createKeyAndRequest({ coreId });
    // Its current certificate, issued before the ledger knew it (a core joined by an earlier release).
    current = ca.signCsr({ csrPem: k1.csrPem, coreId, ip: '10.0.0.9', days: 365 });
  });

  after(async function () {
    if (restoreConfig != null) restoreConfig();
    if (db != null && coreId != null) await db.deleteCoreInfo(coreId);
    if (tmp != null) fs.rmSync(tmp, { recursive: true, force: true });
  });

  const nowSeconds = () => timestamp.now();
  async function trail (methodId, since, atLeast = 1) {
    const deadline = Date.now() + 5000;
    for (;;) {
      const store = await auditStorage.forUser(PLATFORM_TRAIL_USER_ID);
      const rows = (await store.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + methodId] }]] }] }))
        .filter((e) => e.time >= since);
      if (rows.length >= atLeast || Date.now() > deadline) return rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  const renewal = ({ keyPem = k1.keyPem, csrPem = k2.csrPem, url = caUrl } = {}) =>
    CertRenewal.createRenewalRequest({ coreId, certPem: current.certPem, keyPem, csrPem, caUrl: url });
  const post = (body) => coreRequest.post('/system/admin/cores/cert').send(body);

  it('[SCCR1] an accepted renewal, without the admin key: a certificate for the new key from this core\'s CA, names copied; recorded with the core id and the fingerprints', async () => {
    await coreJoinBudget.clear();
    const since = nowSeconds();
    const res = await post(renewal());
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const cert = CertRenewal.checkReceivedCert({ certPem: res.body.certPem, answerCaCertPem: res.body.caCertPem, caCertPem: ca.getCACertPem(), coreId, keyPem: k2.keyPem });
    assert.equal(cert.subjectAltName, `DNS:${coreId}, IP Address:10.0.0.9`);
    const days = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 86400000;
    assert.ok(Math.abs(days - 30) < 1, 'cluster.ca.nodeCertDays: ' + days);
    assert.equal(ledger.get(coreId).certs[0].parent, current.fingerprint);

    if (!auditActive) return;
    const rows = await trail('system.cores.cert', since);
    assert.equal(rows.length, 1);
    const record = rows[0].content.record;
    assert.deepEqual(record.target, { coreId });
    assert.deepEqual(record.subject, {}, 'no credential recorded');
    assert.equal(record.result.certFingerprint, cert.fingerprint256);
    assert.equal(record.result.certSerial, cert.serialNumber);
    assert.equal(record.result.renewedFingerprint, current.fingerprint);
  });

  it('[SCCR2] refusals: a body of another shape (400), a request signed by another key or for another host (one 401 body, an admin key changes nothing); not stored', async () => {
    await coreJoinBudget.clear();
    const since = nowSeconds();
    const bad = await post({ ...renewal(), sig: 1 });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.id, 'invalid-body');
    for (const body of [renewal({ keyPem: k3.keyPem }), renewal({ url: 'https://evil.example.com' })]) {
      const res = await post(body).set('authorization', adminKey);
      assert.equal(res.status, 401, JSON.stringify(res.body));
      assert.deepEqual(res.body, REFUSED);
    }
    if (!auditActive) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await trail('system.cores.cert', since, 0)).length, 0, 'a refusal is a log line, never a stored record');
  });

  it('[SCCR3] one child key per certificate: the same key again is answered, another key for the certificate already renewed is refused', async () => {
    await coreJoinBudget.clear();
    assert.equal((await post(renewal())).status, 200, 'the same key again (a lost answer)');
    assert.equal(ledger.get(coreId).certs.length, 1, 'the certificate already issued, answered again');
    const fork = await post(renewal({ csrPem: k3.csrPem }));
    assert.equal(fork.status, 401);
    assert.deepEqual(fork.body, REFUSED);
    assert.ok(ledger.get(coreId).certs.every((c) => c.keyHash === ledger.get(coreId).certs[0].keyHash), 'no certificate for the other key');
    await coreJoinBudget.clear();
  });

  it('[SCCR5] a certificate of no cluster CA this core trusts, on a core that cannot sign: the counted 401 (never a 503), then 429 past the budget', async () => {
    await coreJoinBudget.clear();
    const restore = injectTestConfigSnapshot({ cluster: { ca: { path: path.join(tmp, 'no-ca-here') } } });
    try {
      // Self-signed for the core id, its own signature valid: it proves possession of its key only.
      const dir = fs.mkdtempSync(path.join(tmp, 'self-'));
      fs.writeFileSync(path.join(dir, 'k.pem'), k3.keyPem, { mode: 0o600 });
      execFileSync('openssl', ['req', '-x509', '-new', '-key', path.join(dir, 'k.pem'), '-subj', '/CN=' + coreId, '-days', '2', '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
      const own = fs.readFileSync(path.join(dir, 'c.pem'), 'utf8');
      const body = CertRenewal.createRenewalRequest({ coreId, certPem: own, keyPem: k3.keyPem, csrPem: k2.csrPem, caUrl });
      for (let i = 0; i < coreJoinBudget.REFUSALS_PER_WINDOW; i++) {
        const res = await post(body);
        assert.equal(res.status, 401, `request ${i + 1}: ` + JSON.stringify(res.body));
        assert.deepEqual(res.body, REFUSED);
      }
      const spent = await post(body);
      assert.equal(spent.status, 429);
      assert.equal(spent.body.error.id, 'too-many-attempts');
    } finally {
      restore();
      await coreJoinBudget.clear();
    }
  });

  // The listing of these fields (GET /system/admin/cores) is [MCNC1] in reg-multicore.test.js.
  it('[SCCR4] the platform store keeps the node certificate fields of a core-info row', async () => {
    const notAfter = current.notAfter;
    await db.setCoreInfo(coreId, { id: coreId, ip: '10.0.0.9', available: false, nodeCertNotAfter: notAfter, caHolder: true, caUrl });
    const stored = await db.getCoreInfo(coreId);
    assert.equal(stored.nodeCertNotAfter, notAfter);
    assert.equal(stored.caHolder, true);
    assert.equal(stored.caUrl, caUrl);
    assert.ok((await db.getAllCoreInfos()).some((c) => c.id === coreId && c.nodeCertNotAfter === notAfter && c.caHolder === true));
  });
});
