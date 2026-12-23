/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for ClusterCA.
 *
 * Uses the system `openssl` binary for certificate work (same approach as
 * the production code). Skips the whole suite when openssl is missing.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;
const { nodeCertDaysProblem, nodeCertDaysFromConfig } = require('../../src/bootstrap/ClusterCA.ts');
const NodeKey = require('../../src/bootstrap/NodeKey.ts');

describe('[CLUSTERCA] ClusterCA', function () {
  this.timeout(20_000);

  let tmpDir;

  before(function () {
    try {
      execFileSync('openssl', ['version'], { stdio: 'ignore' });
    } catch {
      console.log('  skipping: openssl not available');
      this.skip();
    }
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-clusterca-'));
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** A CA holder: the CA created (`ensure()`), as `init-ca-holder` does. */
  function holder () {
    const ca = new ClusterCA({ dir: tmpDir });
    ca.ensure();
    return ca;
  }

  describe('ensure()', () => {
    it('creates ca.key and ca.crt on first call', () => {
      const ca = new ClusterCA({ dir: tmpDir });
      const res = ca.ensure();
      assert.equal(res.created, true);
      assert(fs.existsSync(path.join(tmpDir, 'ca.key')));
      assert(fs.existsSync(path.join(tmpDir, 'ca.crt')));
    });

    it('is idempotent — second call reports created:false and leaves files untouched', () => {
      const ca = new ClusterCA({ dir: tmpDir });
      ca.ensure();
      const mtime1 = fs.statSync(path.join(tmpDir, 'ca.crt')).mtimeMs;
      const res = ca.ensure();
      assert.equal(res.created, false);
      const mtime2 = fs.statSync(path.join(tmpDir, 'ca.crt')).mtimeMs;
      assert.equal(mtime1, mtime2);
    });

    it('sets 0600 permissions on the CA private key', () => {
      const ca = new ClusterCA({ dir: tmpDir });
      ca.ensure();
      const mode = fs.statSync(path.join(tmpDir, 'ca.key')).mode & 0o777;
      assert.equal(mode, 0o600);
    });
  });

  describe('getCACertPem()', () => {
    it('returns a PEM-encoded CA cert', () => {
      const ca = new ClusterCA({ dir: tmpDir });
      ca.ensure();
      const pem = ca.getCACertPem();
      assert(pem.startsWith('-----BEGIN CERTIFICATE-----'));
      // Sanity-check: parseable as X.509
      const x509 = new crypto.X509Certificate(pem);
      assert.equal(x509.subject, 'CN=pryv-cluster-ca');
      assert.equal(x509.issuer, 'CN=pryv-cluster-ca', 'CA cert is self-signed');
    });

    it('throws before ensure() has been called', () => {
      const ca = new ClusterCA({ dir: tmpDir });
      assert.throws(() => ca.getCACertPem(), /not found.*call ensure/);
    });
  });

  describe('issueNodeCert()', () => {
    it('returns a PEM cert + key pair', () => {
      const ca = holder();
      const { certPem, keyPem } = ca.issueNodeCert({ coreId: 'core-b' });
      assert(certPem.startsWith('-----BEGIN CERTIFICATE-----'));
      assert(keyPem.includes('PRIVATE KEY'));
    });

    it('signs node cert with the cluster CA', () => {
      const ca = holder();
      const { certPem } = ca.issueNodeCert({ coreId: 'core-b' });
      const x509 = new crypto.X509Certificate(certPem);
      const caX509 = new crypto.X509Certificate(ca.getCACertPem());
      assert.equal(x509.subject, 'CN=core-b');
      assert.equal(x509.issuer, 'CN=pryv-cluster-ca');
      assert.equal(x509.checkIssued(caX509), true, 'cert is issued by the CA');
      assert.equal(x509.verify(caX509.publicKey), true, 'cert signature verifies against CA pubkey');
    });

    it('includes the coreId as a DNS SAN', () => {
      const ca = holder();
      const { certPem } = ca.issueNodeCert({ coreId: 'core-b' });
      const x509 = new crypto.X509Certificate(certPem);
      assert(/DNS:core-b/.test(x509.subjectAltName), `SAN=${x509.subjectAltName}`);
    });

    it('includes an IP SAN when ip is given', () => {
      const ca = holder();
      const { certPem } = ca.issueNodeCert({ coreId: 'core-b', ip: '10.0.0.5' });
      const x509 = new crypto.X509Certificate(certPem);
      assert(/IP Address:10\.0\.0\.5/.test(x509.subjectAltName), `SAN=${x509.subjectAltName}`);
    });

    it('includes a hostname SAN when different from coreId', () => {
      const ca = holder();
      const { certPem } = ca.issueNodeCert({ coreId: 'core-b', hostname: 'core-b.mc.example.com' });
      const x509 = new crypto.X509Certificate(certPem);
      assert(/DNS:core-b\.mc\.example\.com/.test(x509.subjectAltName), `SAN=${x509.subjectAltName}`);
    });

    it('[CLNC1] refuses without a CA and never creates one (only ensure() does)', () => {
      const ca = new ClusterCA({ dir: tmpDir });
      assert.throws(() => ca.issueNodeCert({ coreId: 'core-b' }), /no cluster CA in .*ca\.key.*ensure\(\)/);
      assert.deepEqual(fs.readdirSync(tmpDir), [], 'nothing written');
      fs.rmSync(tmpDir, { recursive: true, force: true });
      assert.throws(() => ca.issueNodeCert({ coreId: 'core-b' }), /no cluster CA/);
      assert.equal(fs.existsSync(tmpDir), false, 'no directory created');
    });

    it('produces distinct key pairs for distinct cores', () => {
      const ca = holder();
      const certA = ca.issueNodeCert({ coreId: 'core-a' });
      const certB = ca.issueNodeCert({ coreId: 'core-b' });
      assert.notEqual(certA.keyPem, certB.keyPem);
      assert.notEqual(certA.certPem, certB.certPem);
    });

    it('does not leave temporary files in the CA directory', () => {
      const ca = holder();
      ca.issueNodeCert({ coreId: 'core-b' });
      // After issuance the CA dir must contain only ca.key + ca.crt; ca.srl
      // is OpenSSL's serial file and may or may not be present depending on
      // the OpenSSL version (1.x always emits it; 3.x sometimes does not).
      // The intent here is to verify no .csr / .key.tmp / .ext leaks.
      const allowed = new Set(['ca.crt', 'ca.key', 'ca.srl']);
      const unexpected = fs.readdirSync(tmpDir).filter(e => !allowed.has(e));
      assert.deepEqual(unexpected, [], `unexpected files in CA dir: ${unexpected.join(', ')}`);
    });

    it('throws when coreId is missing', () => {
      const ca = new ClusterCA({ dir: tmpDir });
      assert.throws(() => ca.issueNodeCert({}), /coreId/);
    });
  });

  describe('[CLCX] extensions', () => {
    const text = (pem) => execFileSync('openssl', ['x509', '-noout', '-text'], { input: pem }).toString();

    it('[CLCX1] the CA is a CA limited to end-entity certs (pathlen 0) that signs certs and CRLs only', () => {
      const ca = new ClusterCA({ dir: tmpDir });
      ca.ensure();
      const t = text(ca.getCACertPem());
      assert.match(t, /Basic Constraints: critical\s+CA:TRUE, pathlen:0/);
      assert.match(t, /Key Usage: critical\s+Certificate Sign, CRL Sign/);
      assert.equal(new crypto.X509Certificate(ca.getCACertPem()).ca, true);
    });

    it('[CLCX2] a node cert is an end entity for TLS server and client use, signed digitally only', () => {
      const ca = holder();
      const { certPem } = ca.issueNodeCert({ coreId: 'core-b', ip: '10.0.0.5', hostname: 'core-b.mc.example.com' });
      const t = text(certPem);
      assert.match(t, /Basic Constraints: critical\s+CA:FALSE/);
      assert.match(t, /Key Usage: critical\s+Digital Signature\s/);
      assert.match(t, /Extended Key Usage:\s+TLS Web Server Authentication, TLS Web Client Authentication/);
      assert.match(t, /Authority Key Identifier/);
      const x509 = new crypto.X509Certificate(certPem);
      assert.equal(x509.ca, false);
      assert.match(x509.subjectAltName, /DNS:core-b, DNS:core-b\.mc\.example\.com, IP Address:10\.0\.0\.5/);
    });

    it('[CLCX4] refuses a coreId, hostname or ip that is not a plain name or address', () => {
      const ca = holder();
      assert.throws(() => ca.issueNodeCert({ coreId: 'core-b\nbasicConstraints = CA:TRUE' }), /invalid coreId/);
      assert.throws(() => ca.issueNodeCert({ coreId: 'core-b, DNS:evil.example' }), /invalid coreId/);
      assert.throws(() => ca.issueNodeCert({ coreId: 'core-b', hostname: 'x/CN=evil' }), /invalid hostname/);
      assert.throws(() => ca.issueNodeCert({ coreId: 'core-b', ip: '10.0.0.5, DNS:evil' }), /invalid ip/);
      assert.ok(ca.issueNodeCert({ coreId: 'core-b', hostname: 'core-b.mc.example.com', ip: '2001:db8::1' }).certPem);
    });

    it('[CLCX3] a node cert cannot sign another cert that a TLS peer would accept', () => {
      const ca = holder();
      const node = ca.issueNodeCert({ coreId: 'core-b' });
      const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-clcx-'));
      try {
        // A cert "issued" by the node cert, then verified against the cluster CA.
        fs.writeFileSync(path.join(nodeDir, 'node.crt'), node.certPem);
        fs.writeFileSync(path.join(nodeDir, 'node.key'), node.keyPem);
        execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', path.join(nodeDir, 'leaf.key')]);
        execFileSync('openssl', ['req', '-new', '-key', path.join(nodeDir, 'leaf.key'), '-subj', '/CN=rogue', '-out', path.join(nodeDir, 'leaf.csr')]);
        execFileSync('openssl', ['x509', '-req', '-in', path.join(nodeDir, 'leaf.csr'), '-CA', path.join(nodeDir, 'node.crt'),
          '-CAkey', path.join(nodeDir, 'node.key'), '-CAcreateserial', '-CAserial', path.join(nodeDir, 'node.srl'),
          '-days', '1', '-out', path.join(nodeDir, 'leaf.crt')]);
        fs.writeFileSync(path.join(nodeDir, 'ca.crt'), ca.getCACertPem());
        assert.throws(() => execFileSync('openssl', ['verify', '-CAfile', path.join(nodeDir, 'ca.crt'),
          '-untrusted', path.join(nodeDir, 'node.crt'), path.join(nodeDir, 'leaf.crt')], { stdio: 'pipe' }),
        'a chain through a node cert must not verify');
        // The node cert itself does.
        execFileSync('openssl', ['verify', '-CAfile', path.join(nodeDir, 'ca.crt'), path.join(nodeDir, 'node.crt')], { stdio: 'pipe' });
      } finally {
        fs.rmSync(nodeDir, { recursive: true, force: true });
      }
    });
  });

  describe('validity periods', () => {
    it('respects caValidityDays + nodeValidityDays overrides', () => {
      const ca = new ClusterCA({ dir: tmpDir, caValidityDays: 7, nodeValidityDays: 3 });
      const caPem = ca.ensure() && ca.getCACertPem();
      const nodePem = ca.issueNodeCert({ coreId: 'core-b' }).certPem;
      const caX509 = new crypto.X509Certificate(caPem);
      const nodeX509 = new crypto.X509Certificate(nodePem);
      const caLifetimeDays = (Date.parse(caX509.validToDate) - Date.parse(caX509.validFromDate)) / 86_400_000;
      const nodeLifetimeDays = (Date.parse(nodeX509.validToDate) - Date.parse(nodeX509.validFromDate)) / 86_400_000;
      // openssl rounds to the nearest day; allow ±1 day slack
      assert(Math.abs(caLifetimeDays - 7) <= 1, `CA lifetime ${caLifetimeDays}`);
      assert(Math.abs(nodeLifetimeDays - 3) <= 1, `Node lifetime ${nodeLifetimeDays}`);
    });
  });

  describe('[CLSG] signCsr()', () => {
    const lifetimeDays = (pem) => {
      const x = new crypto.X509Certificate(pem);
      return (Date.parse(x.validTo) - Date.parse(x.validFrom)) / 86_400_000;
    };

    it('[CLSG1] signs a request made elsewhere: the certificate is for the requester\'s key, issued by the CA, CN=<coreId>', () => {
      const ca = holder();
      const joiner = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      const issued = ca.signCsr({ csrPem: joiner.csrPem, coreId: 'core-b', ip: '10.0.0.5', hostname: 'core-b.mc.example.com' });
      const x509 = new crypto.X509Certificate(issued.certPem);
      const caX509 = new crypto.X509Certificate(ca.getCACertPem());
      assert.equal(NodeKey.certMatchesKey(issued.certPem, joiner.keyPem), true);
      assert.equal(x509.checkIssued(caX509), true);
      assert.equal(x509.verify(caX509.publicKey), true);
      assert.equal(x509.subject, 'CN=core-b');
      assert.equal(x509.subjectAltName, 'DNS:core-b, DNS:core-b.mc.example.com, IP Address:10.0.0.5');
      assert.equal(issued.fingerprint, x509.fingerprint256);
      assert.equal(issued.serial, x509.serialNumber);
      assert.equal(issued.notAfter, Date.parse(x509.validTo));
      assert.equal(issued.keyHash, NodeKey.checkRequest(joiner.csrPem, { coreId: 'core-b' }).keyHash);
    });

    // Mutation caught: the extensions of the request copied into the certificate (`-copy_extensions`).
    it('[CLSG2] the names and extensions come from the caller, never from the request', () => {
      const ca = holder();
      const keyPath = path.join(tmpDir, 'evil.key');
      execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath], { stdio: 'pipe' });
      const csrPem = execFileSync('openssl', ['req', '-new', '-key', keyPath, '-subj', '/CN=core-b',
        '-addext', 'subjectAltName = DNS:evil.example, IP:192.0.2.66', '-addext', 'basicConstraints = critical, CA:TRUE',
        '-addext', 'crlDistributionPoints = URI:http://evil.example/crl'], { stdio: 'pipe' }).toString();
      const { certPem } = ca.signCsr({ csrPem, coreId: 'core-b' });
      const x509 = new crypto.X509Certificate(certPem);
      assert.equal(x509.subjectAltName, 'DNS:core-b');
      assert.equal(x509.ca, false);
      const t = execFileSync('openssl', ['x509', '-noout', '-text'], { input: certPem }).toString();
      assert.doesNotMatch(t, /evil|CRL Distribution/);
    });

    // Mutation caught: signCsr without the request check.
    it('[CLSG3] refuses a request for another core id, or not self-signed, and writes nothing', () => {
      const ca = holder();
      const other = NodeKey.createKeyAndRequest({ coreId: 'core-c' });
      assert.throws(() => ca.signCsr({ csrPem: other.csrPem, coreId: 'core-b' }), /certificate request refused \(subject\)/);
      assert.throws(() => ca.signCsr({ csrPem: 'garbage', coreId: 'core-b' }), /certificate request refused \(malformed\)/);
      assert.deepEqual(fs.readdirSync(tmpDir).sort(), ['ca.crt', 'ca.key']);
    });

    it('[CLSG4] refuses invalid names, and never creates a CA', () => {
      const ca = holder();
      const { csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      assert.throws(() => ca.signCsr({ csrPem, coreId: 'core-b', hostname: 'x\nDNS:evil' }), /signCsr: invalid hostname/);
      assert.throws(() => ca.signCsr({ csrPem, coreId: 'core-b', ip: '10.0.0.5, DNS:evil' }), /signCsr: invalid ip/);
      const empty = new ClusterCA({ dir: path.join(tmpDir, 'none') });
      assert.throws(() => empty.signCsr({ csrPem, coreId: 'core-b' }), /signCsr: no cluster CA/);
      assert.equal(fs.existsSync(path.join(tmpDir, 'none')), false);
    });

    it('[CLSG5] lifetime: `days` when given, else nodeValidityDays; an unusable value is refused', () => {
      const ca = new ClusterCA({ dir: tmpDir, nodeValidityDays: 30 });
      ca.ensure();
      const { csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      assert.ok(Math.abs(lifetimeDays(ca.signCsr({ csrPem, coreId: 'core-b' }).certPem) - 30) <= 1);
      assert.ok(Math.abs(lifetimeDays(ca.signCsr({ csrPem, coreId: 'core-b', days: 7 }).certPem) - 7) <= 1);
      assert.ok(Math.abs(lifetimeDays(ca.issueNodeCert({ coreId: 'core-b' }).certPem) - 30) <= 1, 'issueNodeCert uses it too');
      for (const days of [0, -3, 1.5, 4000]) {
        assert.throws(() => ca.signCsr({ csrPem, coreId: 'core-b', days }), /nodeCertDays must be a whole number/, String(days));
      }
    });

    // Mutation caught: a fixed serial.
    it('[CLSG6] random serial numbers of up to 128 bits, no serial file', () => {
      const ca = holder();
      const { csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      const serials = new Set();
      for (let i = 0; i < 4; i++) serials.add(ca.signCsr({ csrPem, coreId: 'core-b' }).serial);
      assert.equal(serials.size, 4);
      for (const s of serials) {
        const n = BigInt('0x' + s);
        assert.ok(n > 0n && n < (1n << 128n), s);
      }
      assert.equal(fs.existsSync(path.join(tmpDir, 'ca.srl')), false);
    });

    // Mutation caught: openssl handed the request text as received instead of the checked DER.
    it('[CLSG7] openssl signs the canonical PEM of the DER that was checked, never the text it was given', () => {
      const ca = holder();
      const joiner = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      // The same request, written otherwise: CRLF line breaks, one line for the body.
      const der = NodeKey.checkRequest(joiner.csrPem, { coreId: 'core-b' }).der;
      const given = '-----BEGIN CERTIFICATE REQUEST-----\r\n' + der.toString('base64') + '\r\n-----END CERTIFICATE REQUEST-----\r\n';
      // An `openssl` first on the PATH that keeps a copy of the request handed to `x509 -req`, then runs the real one.
      const real = execFileSync('sh', ['-c', 'command -v openssl']).toString().trim();
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-fake-openssl-'));
      const capture = path.join(binDir, 'captured.csr');
      fs.writeFileSync(path.join(binDir, 'openssl'), [
        '#!/bin/sh',
        'if [ "$1" = "x509" ]; then prev=""; for a in "$@"; do [ "$prev" = "-in" ] && cp "$a" "$PRYV_TEST_OPENSSL_CAPTURE"; prev="$a"; done; fi',
        `exec ${JSON.stringify(real)} "$@"`,
        ''
      ].join('\n'), { mode: 0o755 });
      const savedPath = process.env.PATH;
      process.env.PATH = binDir + path.delimiter + savedPath;
      process.env.PRYV_TEST_OPENSSL_CAPTURE = capture;
      let issued;
      try {
        issued = ca.signCsr({ csrPem: given, coreId: 'core-b' });
      } finally {
        process.env.PATH = savedPath;
        delete process.env.PRYV_TEST_OPENSSL_CAPTURE;
      }
      try {
        const handed = fs.readFileSync(capture, 'utf8');
        assert.equal(handed, NodeKey.requestPemOf(der));
        assert.notEqual(handed, given);
        assert.equal(NodeKey.certMatchesKey(issued.certPem, joiner.keyPem), true);
      } finally {
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    });
  });

  describe('[CLND] cluster.ca.nodeCertDays', () => {
    it('[CLND1] unset is 365; a whole number of days from 1 to 3650 (or its digits); anything else is a problem', () => {
      assert.equal(nodeCertDaysFromConfig(undefined), 365);
      assert.equal(nodeCertDaysFromConfig(null), 365);
      assert.equal(nodeCertDaysFromConfig(30), 30);
      assert.equal(nodeCertDaysFromConfig('90'), 90);
      assert.equal(nodeCertDaysProblem(3650), null);
      assert.equal(nodeCertDaysProblem(1), null);
      for (const bad of [0, 3651, -1, 2.5, 'x', '30d', true, {}]) {
        assert.match(nodeCertDaysProblem(bad), /cluster\.ca\.nodeCertDays must be a whole number of days from 1 to 3650/, String(bad));
        assert.throws(() => nodeCertDaysFromConfig(bad), /nodeCertDays/);
      }
    });

    it('[CLND2] the boot\'s config check reports an unusable value, and only that', () => {
      const { checkNodeCertDays } = require('../../../../config/plugins/config-validation.js');
      const run = (value) => {
        const problems = [];
        checkNodeCertDays({ get: (key) => key === 'cluster:ca:nodeCertDays' ? value : undefined }, problems);
        return problems;
      };
      assert.deepEqual(run(undefined), []);
      assert.deepEqual(run(30), []);
      const [problem] = run(0);
      assert.deepEqual(problem.path, ['cluster', 'ca', 'nodeCertDays']);
      assert.match(problem.message, /from 1 to 3650/);
    });
  });
});
