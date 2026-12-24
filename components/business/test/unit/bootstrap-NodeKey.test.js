/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for NodeKey: a node's own key and certificate request, and the
 * check a request passes before the CA holder signs it.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const NodeKey = require('../../src/bootstrap/NodeKey.ts');
const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;

describe('[NODEKEY] NodeKey', function () {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-nodekey-test-'));
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** A request made with openssl directly: `keyArgs` for `req -newkey`, the subject, optional extensions. */
  function opensslRequest ({ newkey = 'ec', curve = 'prime256v1', subj = '/CN=core-b', addext = [] } = {}) {
    const keyPath = path.join(tmpDir, `k-${crypto.randomUUID()}.key`);
    const csrPath = keyPath.replace(/\.key$/, '.csr');
    if (newkey === 'ec') {
      execFileSync('openssl', ['ecparam', '-name', curve, '-genkey', '-noout', '-out', keyPath], { stdio: 'pipe' });
    } else {
      execFileSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', keyPath], { stdio: 'pipe' });
    }
    const ext = addext.flatMap((e) => ['-addext', e]);
    execFileSync('openssl', ['req', '-new', '-sha256', '-key', keyPath, '-subj', subj, ...ext, '-out', csrPath], { stdio: 'pipe' });
    return { keyPem: fs.readFileSync(keyPath, 'utf8'), csrPem: fs.readFileSync(csrPath, 'utf8') };
  }

  describe('[NKCR] createKeyAndRequest()', () => {
    it('[NKCR1] makes an EC P-256 key and a request for it, subject CN=<coreId>, that passes the check', () => {
      const { keyPem, csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      const key = crypto.createPrivateKey(keyPem);
      assert.equal(key.asymmetricKeyType, 'ec');
      assert.equal(key.asymmetricKeyDetails.namedCurve, 'prime256v1');
      const check = NodeKey.checkRequest(csrPem, { coreId: 'core-b' });
      assert.equal(check.ok, true, JSON.stringify(check));
      assert.equal(check.keyHash, NodeKey.publicKeyHash(crypto.createPublicKey(key)), 'the request is for that key');
      assert.ok(Buffer.isBuffer(check.der) && check.der[0] === 0x30);
    });

    it('[NKCR2] two calls give two different keys', () => {
      const a = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      const b = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      assert.notEqual(a.keyPem, b.keyPem);
    });

    it('[NKCR3] refuses a core id that is not a plain name', () => {
      assert.throws(() => NodeKey.createKeyAndRequest({ coreId: 'core-b/O=evil' }), /invalid coreId/);
      assert.throws(() => NodeKey.createKeyAndRequest({ coreId: '' }), /invalid coreId/);
    });
  });

  describe('[NKCK] checkRequest()', () => {
    it('[NKCK1] accepts a request made by openssl for the right name, its extensions included', () => {
      const { csrPem } = opensslRequest({ addext: ['subjectAltName = DNS:evil.example', 'basicConstraints = critical, CA:TRUE'] });
      assert.equal(NodeKey.checkRequest(csrPem, { coreId: 'core-b' }).ok, true);
    });

    it('[NKCK2] refuses a request for another core id', () => {
      const { csrPem } = opensslRequest({ subj: '/CN=core-c' });
      const check = NodeKey.checkRequest(csrPem, { coreId: 'core-b' });
      assert.deepEqual([check.ok, check.reason], [false, 'subject']);
    });

    it('[NKCK3] refuses a subject with more than the common name', () => {
      for (const subj of ['/CN=core-b/O=Pryv', '/O=Pryv/CN=core-b', '/CN=core-b/CN=core-c', '/O=core-b']) {
        const check = NodeKey.checkRequest(opensslRequest({ subj }).csrPem, { coreId: 'core-b' });
        assert.deepEqual([check.ok, check.reason], [false, 'subject'], subj);
      }
    });

    it('[NKCK4] refuses a request whose signature is not made by its own key (no proof of possession)', () => {
      const a = opensslRequest();
      const b = opensslRequest();
      // b's request info (b's key) with a's signature
      const [infoB] = children(pemToDer(b.csrPem));
      const [, algA, sigA] = children(pemToDer(a.csrPem));
      const forged = derToPem(seq([infoB, algA, sigA]));
      const check = NodeKey.checkRequest(forged, { coreId: 'core-b' });
      assert.deepEqual([check.ok, check.reason], [false, 'signature']);
    });

    it('[NKCK5] refuses a request altered after it was signed', () => {
      const der = pemToDer(opensslRequest().csrPem);
      const at = der.indexOf(Buffer.from('core-b'));
      assert.ok(at > 0);
      der[at + 5] = 'c'.charCodeAt(0);
      const check = NodeKey.checkRequest(derToPem(der), { coreId: 'core-c' });
      assert.deepEqual([check.ok, check.reason], [false, 'signature']);
    });

    it('[NKCK6] refuses a key that is not EC P-256', () => {
      for (const opts of [{ newkey: 'rsa' }, { curve: 'secp384r1' }]) {
        const check = NodeKey.checkRequest(opensslRequest(opts).csrPem, { coreId: 'core-b' });
        assert.equal(check.ok, false, JSON.stringify(opts));
        assert.ok(['key-type', 'algorithm'].includes(check.reason), check.reason);
      }
      // an RSA request is refused on its signature algorithm before its key is read
      assert.equal(NodeKey.checkRequest(opensslRequest({ newkey: 'rsa' }).csrPem, { coreId: 'core-b' }).reason, 'algorithm');
      assert.equal(NodeKey.checkRequest(opensslRequest({ curve: 'secp384r1' }).csrPem, { coreId: 'core-b' }).reason, 'key-type');
    });

    it('[NKCK7] refuses what is not exactly one certificate request', () => {
      const { csrPem } = opensslRequest();
      const der = pemToDer(csrPem);
      const malformed = [
        null,
        42,
        '',
        'hello',
        csrPem + csrPem,
        csrPem.replace(/CERTIFICATE REQUEST/g, 'CERTIFICATE'),
        csrPem.replace(/\n[A-Za-z0-9+/]{8}/, '\n!!!!!!!!'),
        derToPem(Buffer.concat([der, Buffer.from([0x05, 0x00])])), // trailing bytes
        derToPem(der.subarray(0, der.length - 10)), // truncated
        '-----BEGIN CERTIFICATE REQUEST-----\n' + 'A'.repeat(9000) + '\n-----END CERTIFICATE REQUEST-----\n'
      ];
      for (const value of malformed) {
        const check = NodeKey.checkRequest(value, { coreId: 'core-b' });
        assert.equal(check.ok, false, String(value).slice(0, 40));
      }
      assert.equal(NodeKey.checkRequest(derToPem(der.subarray(0, der.length - 10)), { coreId: 'core-b' }).reason, 'malformed');
    });

    it('[NKCK8] refuses a body that decoders could read differently: padding inside it, or base64 that is not canonical; the join request\'s shape check reads it the same way', () => {
      const JoinGrant = require('../../src/bootstrap/JoinGrant.ts');
      const a = opensslRequest();
      const b = opensslRequest({ subj: '/CN=core-c' });
      const bodyOf = (pem) => pem.replace(/-----[^-]+-----/g, '').trim();
      // Node's decoder stops at the first `=` (it would read request A alone), openssl's goes on.
      const twoInOne = '-----BEGIN CERTIFICATE REQUEST-----\n' + bodyOf(a.csrPem) + '\n====\n' + bodyOf(b.csrPem) + '\n-----END CERTIFICATE REQUEST-----\n';
      const b64 = pemToDer(a.csrPem).toString('base64');
      const notCanonical = b64.endsWith('=') ? b64.replace(/=+$/, '') : b64 + 'A';
      const notCanonicalPem = '-----BEGIN CERTIFICATE REQUEST-----\n' + notCanonical + '\n-----END CERTIFICATE REQUEST-----\n';
      for (const pem of [twoInOne, notCanonicalPem]) {
        const check = NodeKey.checkRequest(pem, { coreId: 'core-b' });
        assert.deepEqual([check.ok, check.reason], [false, 'malformed']);
        assert.equal(NodeKey.requestPemDer(pem), null);
        assert.equal(JoinGrant.requestDer(pem), null);
        const body = { v: 1, tokenId: JoinGrant.newJoinToken().tokenId, coreId: 'core-b', csrPem: pem, ephPub: 'A'.repeat(43), ts: Date.now(), nonce: 'A'.repeat(22), mac: 'A'.repeat(43) };
        assert.match(JoinGrant.requestShapeProblem(body), /csrPem is not one PEM certificate request/);
      }
      // Line breaks of any width and CRLF are the same bytes: accepted, and re-encoded canonically for the signer.
      const crlf = a.csrPem.replace(/\n/g, '\r\n');
      const check = NodeKey.checkRequest(crlf, { coreId: 'core-b' });
      assert.equal(check.ok, true, JSON.stringify(check));
      assert.deepEqual(check.der, pemToDer(a.csrPem));
      assert.equal(NodeKey.requestPemOf(check.der), derToPem(check.der));
    });
  });

  describe('[NKMK] certMatchesKey()', () => {
    it('[NKMK1] true for a certificate and its key, false for another key or unreadable input', () => {
      const caDir = path.join(tmpDir, 'ca');
      const ca = new ClusterCA({ dir: caDir });
      ca.ensure();
      const node = ca.issueNodeCert({ coreId: 'core-b' });
      const other = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      assert.equal(NodeKey.certMatchesKey(node.certPem, node.keyPem), true);
      assert.equal(NodeKey.certMatchesKey(node.certPem, other.keyPem), false);
      assert.equal(NodeKey.certMatchesKey('not a cert', node.keyPem), false);
      assert.equal(NodeKey.certMatchesKey(node.certPem, 'not a key'), false);
    });
  });
});

// --- DER helpers for building altered requests ---

function pemToDer (pem) {
  return Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
}

function derToPem (der) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE REQUEST-----\n${b64}\n-----END CERTIFICATE REQUEST-----\n`;
}

function header (buf, offset) {
  let len = buf[offset + 1];
  let contentStart = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | buf[contentStart + i];
    contentStart += n;
  }
  return { contentStart, end: contentStart + len };
}

/** The raw elements inside the outer SEQUENCE of `der`. */
function children (der) {
  const outer = header(der, 0);
  const out = [];
  for (let off = outer.contentStart; off < outer.end;) {
    const h = header(der, off);
    out.push(der.subarray(off, h.end));
    off = h.end;
  }
  return out;
}

function seq (parts) {
  const content = Buffer.concat(parts);
  const n = content.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([0x30]), len, content]);
}
