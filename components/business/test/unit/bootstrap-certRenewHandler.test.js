/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * [CRNHD] the renewal of a node certificate: the request and its checks
 * (CertRenewal.ts), and the CA holder's handler (certRenewHandler.ts) with a
 * real cluster CA and ledger in a temp directory and a fake platform store:
 * the accepted renewal, every refusal (nothing signed), the fork rule, the
 * deny. No express.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;
const NodeCertLedger = require('../../src/bootstrap/NodeCertLedger.ts').default;
const NodeKey = require('../../src/bootstrap/NodeKey.ts');
const CertRenewal = require('../../src/bootstrap/CertRenewal.ts');
const certRenewHandler = require('../../src/bootstrap/certRenewHandler.ts');

const REFUSED = { error: { id: 'renewal-refused', message: 'renewal request refused' } };
const CA_URL = 'https://core-a.mc.example.com';
const CA_HOST = 'core-a.mc.example.com';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

describe('[CRNHD] node certificate renewal', function () {
  this.timeout(30000);

  // Keys and requests for the whole file (openssl is slow).
  let k1, k2, k3, kc;
  before(() => {
    k1 = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    k2 = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    k3 = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    kc = NodeKey.createKeyAndRequest({ coreId: 'core-c' });
  });

  let tmp, ca, ledger, db, logs, forks, clock, caProblem, renewContext, current;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-renew-'));
    ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    ca.ensure();
    ledger = new NodeCertLedger({ path: path.join(tmp, 'node-certs.json') });
    db = { async getCoreInfo (id) { return id === 'core-b' || id === 'core-c' ? { id } : null; } };
    logs = [];
    forks = [];
    clock = Date.now();
    caProblem = () => null;
    renewContext = () => ({ nodeCertDays: 30, caHosts: [CA_HOST] });
    // The core's current certificate (signed outside the ledger: as one issued before it existed).
    current = ca.signCsr({ csrPem: k1.csrPem, coreId: 'core-b', ip: '10.0.0.7', hostname: 'core-b.mc.example.com', days: 365 });
    clock = Date.now();
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function handler (over = {}) {
    return certRenewHandler.makeHandler({ platformDB: db, ca, ledger, caProblem, renewContext, log: (m) => logs.push(m), logFork: (m) => forks.push(m), now: () => clock, ...over });
  }

  function renewal ({ coreId = 'core-b', certPem = current.certPem, keyPem = k1.keyPem, csrPem = k2.csrPem, caUrl = CA_URL, at = clock } = {}) {
    return CertRenewal.createRenewalRequest({ coreId, certPem, keyPem, csrPem, caUrl, now: at });
  }

  function assertNothingSigned () {
    assert.equal(ledger.get('core-b'), null, 'nothing signed');
  }

  describe('[CRRQ] the request and the checks (CertRenewal.ts)', () => {
    it('[CRRQ1] the signature verifies with the current certificate\'s key for the host it was made for only, and covers every field', () => {
      const body = renewal();
      const cert = new crypto.X509Certificate(current.certPem);
      assert.equal(CertRenewal.renewalShapeProblem(body), null);
      assert.equal(CertRenewal.signedForHost(body, cert, ['other.example.com', CA_HOST]), CA_HOST);
      assert.equal(CertRenewal.signedForHost(body, cert, ['other.example.com']), null, 'made for another host');
      for (const [field, value] of [['coreId', 'core-c'], ['csrPem', k3.csrPem], ['ts', body.ts + 1], ['nonce', 'A'.repeat(22)]]) {
        assert.equal(CertRenewal.signedForHost({ ...body, [field]: value }, cert, [CA_HOST]), null, field);
      }
      const otherCert = new crypto.X509Certificate(ca.signCsr({ csrPem: k3.csrPem, coreId: 'core-b' }).certPem);
      assert.equal(CertRenewal.signedForHost(body, otherCert, [CA_HOST]), null, 'another certificate');
      assert.equal(CertRenewal.caHostOf('https://Core-A.example.com:8443/x'), 'core-a.example.com:8443');
    });

    it('[CRRQ2] the shape of a body', () => {
      const body = renewal();
      for (const bad of [null, [], 'x', { ...body, v: 2 }, { ...body, coreId: 'a b' }, { ...body, certPem: 'x' }, { ...body, certPem: body.certPem + body.certPem },
        { ...body, csrPem: 'x' }, { ...body, ts: 1.5 }, { ...body, nonce: 'short' }, { ...body, sig: '' }]) {
        assert.notEqual(CertRenewal.renewalShapeProblem(bad), null, JSON.stringify(bad)?.slice(0, 60));
      }
    });

    it('[CRRQ3] timing: renewal due once a third of the lifetime passed, a warning from 2/3, an error under 7 days', () => {
      const cert = new crypto.X509Certificate(current.certPem);
      const from = Date.parse(cert.validFrom);
      const life = Date.parse(cert.validTo) - from;
      let t = CertRenewal.certTiming(cert, from + life * 0.3);
      assert.deepEqual([t.renewDue, t.warn, t.urgent, t.expired], [false, false, false, false]);
      t = CertRenewal.certTiming(cert, from + life * 0.34);
      assert.deepEqual([t.renewDue, t.warn, t.urgent, t.expired], [true, false, false, false]);
      t = CertRenewal.certTiming(cert, from + life * 0.67);
      assert.deepEqual([t.renewDue, t.warn, t.urgent, t.expired], [true, true, false, false]);
      t = CertRenewal.certTiming(cert, from + life - 6 * DAY);
      assert.deepEqual([t.renewDue, t.warn, t.urgent, t.expired], [true, true, true, false]);
      t = CertRenewal.certTiming(cert, from + life + 1);
      assert.equal(t.expired, true);
    });

    it('[CRRQ4] a received certificate: refused for another key, CA, core id, outside its validity, or an answer naming another CA', () => {
      const issued = ca.signCsr({ csrPem: k2.csrPem, coreId: 'core-b' });
      const caCertPem = ca.getCACertPem();
      const ok = { certPem: issued.certPem, caCertPem, coreId: 'core-b', keyPem: k2.keyPem, now: clock };
      assert.equal(CertRenewal.checkReceivedCert(ok).fingerprint256, issued.fingerprint);
      const other = new ClusterCA({ dir: path.join(tmp, 'ca2') });
      other.ensure();
      const cases = [
        [{ keyPem: k3.keyPem }, /not for the key this core generated/],
        [{ certPem: other.signCsr({ csrPem: k2.csrPem, coreId: 'core-b' }).certPem }, /not issued by the cluster CA/],
        [{ coreId: 'core-c' }, /not for core core-c/],
        [{ now: clock + 31 * DAY }, /not valid now/],
        [{ now: clock - 10 * MIN }, /not valid now/],
        [{ answerCaCertPem: other.getCACertPem() }, /another cluster CA/],
        [{ certPem: 'x' }, /cannot be read/],
        [{ certPem: undefined }, /no node certificate/]
      ];
      for (const [over, re] of cases) assert.throws(() => CertRenewal.checkReceivedCert({ ...ok, ...over }), re, JSON.stringify(Object.keys(over)));
      assert.equal(CertRenewal.checkReceivedCert({ ...ok, answerCaCertPem: caCertPem }).subject, 'CN=core-b');
    });

    it('[CRRQ5] the names of a certificate: the core id, one host name and one address at most', () => {
      assert.deepEqual(CertRenewal.namesOf(new crypto.X509Certificate(current.certPem), 'core-b'), { ip: '10.0.0.7', hostname: 'core-b.mc.example.com' });
      assert.deepEqual(CertRenewal.namesOf(new crypto.X509Certificate(ca.signCsr({ csrPem: k2.csrPem, coreId: 'core-b' }).certPem), 'core-b'), { ip: null, hostname: null });
      // Signed by the CA key with other names (not something signCsr issues).
      const dir = fs.mkdtempSync(path.join(tmp, 'odd-'));
      fs.writeFileSync(path.join(dir, 'r.csr'), k2.csrPem);
      fs.writeFileSync(path.join(dir, 'e.ext'), 'subjectAltName = DNS:core-b, DNS:a.example.com, DNS:b.example.com\n');
      execFileSync('openssl', ['x509', '-req', '-in', path.join(dir, 'r.csr'), '-CA', ca.caCertPath, '-CAkey', ca.caKeyPath, '-set_serial', '7', '-days', '5', '-extfile', path.join(dir, 'e.ext'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
      const odd = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'c.pem')));
      assert.ok('problem' in CertRenewal.namesOf(odd, 'core-b'));
      assert.match(CertRenewal.namesOf(new crypto.X509Certificate(ca.signCsr({ csrPem: k2.csrPem, coreId: 'core-b' }).certPem), 'core-c').problem, /does not name the core id/);
    });
  });

  describe('[CRNH] the handler (certRenewHandler.ts)', () => {
    it('[CRHK1] an accepted renewal: a certificate for the new key, names copied from the current one, lifetime from cluster.ca.nodeCertDays, recorded as its child', async () => {
      const res = await handler()({ body: renewal(), ip: '10.0.0.7' });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      const cert = CertRenewal.checkReceivedCert({ certPem: res.body.certPem, answerCaCertPem: res.body.caCertPem, caCertPem: ca.getCACertPem(), coreId: 'core-b', keyPem: k2.keyPem, now: clock });
      assert.equal(cert.subjectAltName, 'DNS:core-b, DNS:core-b.mc.example.com, IP Address:10.0.0.7');
      const days = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / DAY;
      assert.ok(Math.abs(days - 30) < 1, 'lifetime ' + days);
      const recorded = ledger.get('core-b').certs;
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].fingerprint, cert.fingerprint256);
      assert.equal(recorded[0].parent, current.fingerprint, 'the certificate presented, unknown to the ledger, is its root');
      assert.equal(recorded[0].parentNotAfter, current.notAfter);
      assert.deepEqual(res.issued, { fingerprint: cert.fingerprint256, serial: cert.serialNumber, parent: current.fingerprint });
      assert.match(logs.pop(), /issued to coreId "core-b" from 10\.0\.0\.7, renewing/);
    });

    it('[CRHK2] the same key asking again is answered again (a lost answer); the renewed certificate renews in turn', async () => {
      const first = await handler()({ body: renewal() });
      assert.equal(first.statusCode, 200);
      const again = await handler()({ body: renewal() });
      assert.equal(again.statusCode, 200, JSON.stringify(again.body));
      assert.equal(ledger.get('core-b').certs.length, 2);
      const next = await handler()({ body: renewal({ certPem: again.body.certPem, keyPem: k2.keyPem, csrPem: k3.csrPem }) });
      assert.equal(next.statusCode, 200, JSON.stringify(next.body));
      assert.equal(ledger.get('core-b').certs[2].parent, new crypto.X509Certificate(again.body.certPem).fingerprint256);
    });

    it('[CRHB1] a body of another shape: 400, nothing signed', async () => {
      for (const body of [null, {}, { ...renewal(), v: 2 }, { ...renewal(), sig: 1 }]) {
        const res = await handler()({ body });
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error.id, 'invalid-body');
      }
      assertNothingSigned();
    });

    // Mutations caught: each check skipped in turn.
    it('[CRHF1] each refusal: one uniform 401, the reason logged, nothing signed', async () => {
      const other = new ClusterCA({ dir: path.join(tmp, 'ca2') });
      other.ensure();
      const foreign = other.signCsr({ csrPem: k1.csrPem, coreId: 'core-b' });
      const forCoreC = ca.signCsr({ csrPem: kc.csrPem, coreId: 'core-c' });
      const expiredClock = current.notAfter + MIN;
      const forgedCsr = renewal({ csrPem: NodeKey.createKeyAndRequest({ coreId: 'core-x' }).csrPem });
      const cases = [
        ['another CA', { body: renewal({ certPem: foreign.certPem }) }, /not issued by this cluster CA/],
        ['another core\'s certificate', { body: renewal({ certPem: forCoreC.certPem, keyPem: kc.keyPem }) }, /not for that core id/],
        ['expired', { body: renewal({ at: expiredClock }), clock: expiredClock }, /not valid now.*reissue-cert/],
        ['signed by another key', { body: renewal({ keyPem: k3.keyPem }) }, /signature does not verify/],
        ['made for another host', { body: renewal({ caUrl: 'https://evil.example.com' }) }, /signature does not verify/],
        ['request swapped after signing', { body: { ...renewal(), csrPem: k3.csrPem } }, /signature does not verify/],
        ['stale', { body: renewal({ at: clock - 6 * MIN }) }, /more than 5 minutes/],
        ['no core-info row', { body: renewal(), db: { async getCoreInfo () { return null; } } }, /no core-info row/],
        ['request for another core id', { body: forgedCsr }, /certificate request refused \(subject\)/]
      ];
      for (const [what, { body, clock: at = clock, db: otherDb = db }, re] of cases) {
        logs = [];
        const res = await handler({ now: () => at, platformDB: otherDb })({ body });
        assert.equal(res.statusCode, 401, what + ' ' + JSON.stringify(res.body));
        assert.deepEqual(res.body, REFUSED, what);
        assert.match(logs.pop(), re, what);
        assertNothingSigned();
      }
    });

    // Mutation caught: a second child key accepted for one parent.
    it('[CRHF2] one child key per parent: a renewal of a certificate already renewed for another key is refused as node-cert-fork', async () => {
      assert.equal((await handler()({ body: renewal() })).statusCode, 200);
      const fork = await handler()({ body: renewal({ csrPem: k3.csrPem }), ip: '198.51.100.4' });
      assert.equal(fork.statusCode, 401);
      assert.deepEqual(fork.body, REFUSED);
      assert.equal(forks.length, 1);
      assert.match(forks[0], /^node-cert-fork: .*core-b.*198\.51\.100\.4.*already renewed for another key/);
      assert.equal(ledger.get('core-b').certs.length, 1, 'nothing more signed');
    });

    // Mutation caught: a denied core renewed.
    it('[CRHF3] a denied core is refused', async () => {
      ledger.deny('core-b', { now: clock });
      const res = await handler()({ body: renewal() });
      assert.equal(res.statusCode, 401);
      assert.match(logs.pop(), /node certificate ledger: denied/);
      assert.equal(ledger.get('core-b').certs.length, 0);
    });

    it('[CRHU1] this core cannot sign, or cannot read its settings: 503, nothing signed', async () => {
      caProblem = () => 'no CA here';
      let res = await handler()({ body: renewal() });
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.error.id, 'ca-unavailable');
      assert.match(logs.pop(), /cannot sign: no CA here/);
      caProblem = () => null;
      renewContext = () => { throw new Error('bad setting'); };
      res = await handler()({ body: renewal() });
      assert.equal(res.statusCode, 503);
      assert.match(logs.pop(), /bad setting/);
      assertNothingSigned();
    });
  });
});
