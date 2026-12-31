/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * A mock ACME server on 127.0.0.1 (RFC 8555 subset: directory, nonces,
 * accounts, their update and deactivation, orders, http-01 authorizations
 * validated by fetching the challenge from `challengePort`, finalize,
 * certificate, revocation). Like a CA, it verifies every JWS signature,
 * accepts a `kid` of its own accounts only (else `accountDoesNotExist`) and
 * of a valid account only (a deactivated one: `unauthorized`), and serves
 * account URLs from the origin of its directory. A revocation is accepted
 * signed with the certificate's own key (JWK) or by the account that
 * ordered it; a second one answers `alreadyRevoked`.
 *
 * `issueDirect({ names })` signs a certificate for `names` (subject
 * alternative names) without an order, as one issued earlier: its key and
 * certificate as a CA would have handed them, known to the revocation.
 *
 * Not proven here: the behaviour of Let's Encrypt itself (its account URLs,
 * its answer to a foreign `kid`, the wording of its refusals).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const thumbprint = (jwk) => crypto.createHash('sha256').update(JSON.stringify(jwk)).digest('base64url');

function openssl (args, dir) {
  return execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Whether `openssl` (OpenSSL 3, as the mock calls it) can be run. */
export function hasOpenssl () {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

/** A mock ACME server on 127.0.0.1 (see the file header). */
export async function startMockCa ({ challengePort = 80 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-mockca-'));
  openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '30', '-subj', '/CN=Mock CA ' + crypto.randomBytes(4).toString('hex')], dir);
  const caPem = fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8');
  const nonces = new Set();
  const accounts = new Map(); // url -> { jwk, key, contact, status }
  const byThumb = new Map();
  const orders = new Map();
  const authzs = new Map();
  const challenges = new Map();
  const certs = new Map();
  const issued = new Map(); // DER hex -> { account, spki, serial, revoked: null | { reason } }
  const requests = [];
  let seq = 0;
  let base = '';

  const nonce = () => { const n = b64u(crypto.randomBytes(12)); nonces.add(n); return n; };
  const problem = (res, status, type, detail) => {
    res.writeHead(status, { 'Content-Type': 'application/problem+json', 'Replay-Nonce': nonce() });
    // acme-client reports the detail only: it names the type too.
    res.end(JSON.stringify({ type: 'urn:ietf:params:acme:error:' + type, detail: type + ': ' + detail }));
  };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Replay-Nonce': nonce(), ...headers });
    res.end(JSON.stringify(body));
  };
  const orderView = (o) => {
    const all = o.authorizations.map((u) => authzs.get(u));
    if (o.status === 'pending' && all.every((a) => a.status === 'valid')) o.status = 'ready';
    if (all.some((a) => a.status === 'invalid')) o.status = 'invalid';
    return { status: o.status, identifiers: o.identifiers, authorizations: o.authorizations, finalize: o.finalize, ...(o.certificate ? { certificate: o.certificate } : {}) };
  };
  const authzView = (a) => ({ status: a.status, identifier: a.identifier, challenges: a.challenges.map((u) => { const c = challenges.get(u); return { type: c.type, url: u, token: c.token, status: c.status }; }) });
  const spkiOf = (key) => (key instanceof crypto.KeyObject ? key : crypto.createPublicKey(key)).export({ type: 'spki', format: 'der' }).toString('hex');
  const remember = (certPem, account) => {
    const x = new crypto.X509Certificate(certPem);
    issued.set(x.raw.toString('hex'), { account, spki: spkiOf(x.publicKey), serial: x.serialNumber, revoked: null });
    return x;
  };

  async function validate (challenge, account) {
    const authz = authzs.get(challenge.authz);
    const expected = challenge.token + '.' + thumbprint(account.jwk);
    const got = await new Promise((resolve) => {
      http.get({ host: authz.identifier.value, port: challengePort, path: '/.well-known/acme-challenge/' + challenge.token, agent: false }, (r) => {
        let body = '';
        r.on('data', (d) => { body += d; });
        r.on('end', () => resolve(r.statusCode === 200 ? body : null));
      }).on('error', () => resolve(null));
    });
    challenge.status = got === expected ? 'valid' : 'invalid';
    authz.status = challenge.status;
  }

  function revoke (res, header, payload) {
    const der = Buffer.from(String(payload?.certificate ?? ''), 'base64url');
    const entry = issued.get(der.toString('hex'));
    if (entry == null) return problem(res, 404, 'malformed', 'unknown certificate');
    if (header.kid != null) {
      if (entry.account !== header.kid) return problem(res, 403, 'unauthorized', 'not the account that ordered it');
    } else if (spkiOf({ key: header.jwk, format: 'jwk' }) !== entry.spki) {
      return problem(res, 403, 'unauthorized', 'not signed with the key of the certificate');
    }
    if (entry.revoked != null) return problem(res, 400, 'alreadyRevoked', 'certificate already revoked');
    entry.revoked = { reason: payload.reason ?? 0 };
    res.writeHead(200, { 'Replay-Nonce': nonce() });
    return res.end();
  }

  async function handle (req, res) {
    const url = base + req.url;
    if (req.method === 'GET' && req.url === '/dir') {
      return send(res, 200, { newNonce: base + '/nonce', newAccount: base + '/new-acct', newOrder: base + '/new-order', revokeCert: base + '/revoke', keyChange: base + '/key-change', meta: { termsOfService: base + '/terms' } });
    }
    if (req.url === '/nonce') { res.writeHead(200, { 'Replay-Nonce': nonce(), 'Cache-Control': 'no-store' }); return res.end(); }
    if (req.method !== 'POST') return problem(res, 405, 'malformed', 'POST only');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const jws = JSON.parse(raw);
    const header = JSON.parse(Buffer.from(jws.protected, 'base64url').toString('utf8'));
    if (!nonces.delete(header.nonce)) return problem(res, 400, 'badNonce', 'unknown nonce');
    if (header.url !== url) return problem(res, 400, 'unauthorized', 'url mismatch');
    let account = null;
    let keyObject;
    if (header.kid != null) {
      account = accounts.get(header.kid);
      if (account == null) return problem(res, 400, 'accountDoesNotExist', 'no account of this CA has the key id ' + header.kid);
      if (account.status !== 'valid') return problem(res, 401, 'unauthorized', 'Account is not valid, has status "' + account.status + '"');
      keyObject = account.key;
    } else {
      if (req.url !== '/new-acct' && req.url !== '/revoke') return problem(res, 400, 'malformed', 'kid required');
      keyObject = crypto.createPublicKey({ key: header.jwk, format: 'jwk' });
    }
    const signed = Buffer.from(jws.protected + '.' + jws.payload);
    const sig = Buffer.from(jws.signature, 'base64url');
    const ok = header.alg === 'RS256'
      ? crypto.verify('sha256', signed, { key: keyObject, padding: crypto.constants.RSA_PKCS1_PADDING }, sig)
      : crypto.verify('sha256', signed, { key: keyObject, dsaEncoding: 'ieee-p1363' }, sig);
    if (!ok) return problem(res, 400, 'malformed', 'JWS verification error');
    const payload = jws.payload === '' ? null : JSON.parse(Buffer.from(jws.payload, 'base64url').toString('utf8'));
    requests.push({ path: req.url, kid: header.kid ?? null, jwk: header.jwk != null, payload });

    if (req.url === '/revoke') return revoke(res, header, payload);
    if (req.url === '/new-acct') {
      const thumb = thumbprint(header.jwk);
      const existing = byThumb.get(thumb);
      if (existing) return send(res, 200, { status: accounts.get(existing).status, contact: accounts.get(existing).contact }, { Location: existing });
      if (payload?.onlyReturnExisting) return problem(res, 400, 'accountDoesNotExist', 'no account');
      const acctUrl = base + '/acct/' + (++seq);
      accounts.set(acctUrl, { jwk: header.jwk, key: keyObject, contact: payload?.contact ?? [], status: 'valid' });
      byThumb.set(thumb, acctUrl);
      return send(res, 201, { status: 'valid', contact: payload?.contact ?? [] }, { Location: acctUrl });
    }
    if (accounts.has(url)) {
      if (header.kid !== url) return problem(res, 403, 'unauthorized', 'not this account');
      if (payload?.contact != null) account.contact = payload.contact;
      if (payload?.status === 'deactivated') account.status = 'deactivated';
      return send(res, 200, { status: account.status, contact: account.contact });
    }
    if (req.url === '/new-order') {
      const id = ++seq;
      const order = { account: header.kid, status: 'pending', identifiers: payload.identifiers, authorizations: [], finalize: base + '/order/' + id + '/finalize' };
      for (const identifier of payload.identifiers) {
        const authzUrl = base + '/authz/' + (++seq);
        const challUrl = base + '/chall/' + (++seq);
        challenges.set(challUrl, { type: 'http-01', token: b64u(crypto.randomBytes(16)), status: 'pending', authz: authzUrl });
        authzs.set(authzUrl, { status: 'pending', identifier, challenges: [challUrl], account: header.kid });
        order.authorizations.push(authzUrl);
      }
      orders.set(base + '/order/' + id, order);
      return send(res, 201, orderView(order), { Location: base + '/order/' + id });
    }
    if (authzs.has(url)) {
      const a = authzs.get(url);
      if (a.account !== header.kid) return problem(res, 403, 'unauthorized', 'not your authorization');
      if (payload?.status === 'deactivated') a.status = 'deactivated';
      return send(res, 200, authzView(a));
    }
    if (challenges.has(url)) {
      const c = challenges.get(url);
      if (authzs.get(c.authz).account !== header.kid) return problem(res, 403, 'unauthorized', 'not your challenge');
      if (payload != null && c.status === 'pending') await validate(c, account);
      return send(res, 200, { type: c.type, url, token: c.token, status: c.status });
    }
    if (url.endsWith('/finalize') && orders.has(url.slice(0, -'/finalize'.length))) {
      const orderUrl = url.slice(0, -'/finalize'.length);
      const o = orders.get(orderUrl);
      if (o.account !== header.kid) return problem(res, 403, 'unauthorized', 'not your order');
      if (orderView(o).status !== 'ready') return problem(res, 403, 'orderNotReady', 'order is ' + o.status);
      const work = fs.mkdtempSync(path.join(dir, 'csr-'));
      const der = Buffer.from(payload.csr, 'base64url');
      fs.writeFileSync(path.join(work, 'csr.pem'), '-----BEGIN CERTIFICATE REQUEST-----\n' + der.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE REQUEST-----\n');
      openssl(['x509', '-req', '-in', path.join(work, 'csr.pem'), '-CA', path.join(dir, 'ca.pem'), '-CAkey', path.join(dir, 'ca.key'), '-set_serial', String(1000 + seq), '-days', '90', '-out', path.join(work, 'cert.pem')], dir);
      const certPem = fs.readFileSync(path.join(work, 'cert.pem'), 'utf8');
      remember(certPem, header.kid);
      const certUrl = base + '/cert/' + (++seq);
      certs.set(certUrl, certPem + caPem);
      o.status = 'valid';
      o.certificate = certUrl;
      return send(res, 200, orderView(o));
    }
    if (orders.has(url)) {
      const o = orders.get(url);
      if (o.account !== header.kid) return problem(res, 403, 'unauthorized', 'not your order');
      return send(res, 200, orderView(o));
    }
    if (certs.has(url)) {
      res.writeHead(200, { 'Content-Type': 'application/pem-certificate-chain', 'Replay-Nonce': nonce() });
      return res.end(certs.get(url));
    }
    return problem(res, 404, 'malformed', 'unknown resource ' + req.url);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => problem(res, 500, 'serverInternal', err.message));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  return {
    directoryUrl: base + '/dir',
    origin: base,
    accounts,
    requests,
    issued,
    /** A certificate for `names` signed by this CA, without an order (`serial`: a decimal serial of your own): `{ certPem (leaf), chainPem, keyPem, serial }`. */
    issueDirect ({ names, days = 90, serial = null }) {
      const work = fs.mkdtempSync(path.join(dir, 'direct-'));
      fs.writeFileSync(path.join(work, 'ext.cnf'), 'subjectAltName=' + names.map((n) => 'DNS:' + n).join(','));
      openssl(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc', '-keyout', 'key.pem', '-out', 'csr.pem', '-subj', '/CN=' + names[0]], work);
      openssl(['x509', '-req', '-in', 'csr.pem', '-CA', path.join(dir, 'ca.pem'), '-CAkey', path.join(dir, 'ca.key'), '-set_serial', String(serial ?? 5000 + (++seq)), '-days', String(days), '-extfile', 'ext.cnf', '-out', 'cert.pem'], work);
      const certPem = fs.readFileSync(path.join(work, 'cert.pem'), 'utf8');
      const x = remember(certPem, null);
      return { certPem, chainPem: caPem, keyPem: fs.readFileSync(path.join(work, 'key.pem'), 'utf8'), serial: x.serialNumber };
    },
    /** The revocation of the certificate `certPem` (`{ reason }`), or null when not revoked. */
    revocationOf (certPem) {
      return issued.get(new crypto.X509Certificate(certPem).raw.toString('hex'))?.revoked ?? null;
    },
    async close () {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}
