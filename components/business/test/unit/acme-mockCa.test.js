/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ACMK] The CA account per ACME directory, with the real acme-client over
 * HTTP against two mock ACME servers (RFC 8555 subset: directory, nonces,
 * accounts and their update, orders, http-01 authorizations validated by
 * fetching the challenge from this process's http-01 listener, finalize,
 * certificate). Like a CA, a mock verifies every JWS signature, accepts a
 * `kid` of its own accounts only (else `accountDoesNotExist`) and serves
 * account URLs from the origin of its directory. Two mocks on two ports stand
 * for the staging and production directories.
 *
 * Not proven here: the behaviour of Let's Encrypt itself (its account URLs,
 * its answer to a foreign `kid`, whether it still stores a contact).
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const acme = require('acme-client');
const AcmeClient = require('../../src/acme/AcmeClient.ts');
const { CertRenewer } = require('../../src/acme/CertRenewer.ts');
const { AcmeOrchestrator } = require('../../src/acme/AcmeOrchestrator.ts');
const { Http01ChallengeStore } = require('../../src/acme/Http01ChallengeStore.ts');
const { createHttp01Server } = require('../../src/acme/Http01Server.ts');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const thumbprint = (jwk) => crypto.createHash('sha256').update(JSON.stringify(jwk)).digest('base64url');

function openssl (args, dir) {
  return execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A mock ACME server on 127.0.0.1 (see the file header). */
async function startMockCa ({ challengePort }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-mockca-'));
  openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '30', '-subj', '/CN=Mock CA'], dir);
  const caPem = fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8');
  const nonces = new Set();
  const accounts = new Map(); // url -> { jwk, key, contact }
  const byThumb = new Map();
  const orders = new Map();
  const authzs = new Map();
  const challenges = new Map();
  const certs = new Map();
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
      keyObject = account.key;
    } else {
      if (req.url !== '/new-acct') return problem(res, 400, 'malformed', 'kid required');
      keyObject = crypto.createPublicKey({ key: header.jwk, format: 'jwk' });
    }
    const signed = Buffer.from(jws.protected + '.' + jws.payload);
    const sig = Buffer.from(jws.signature, 'base64url');
    const ok = header.alg === 'RS256'
      ? crypto.verify('sha256', signed, { key: keyObject, padding: crypto.constants.RSA_PKCS1_PADDING }, sig)
      : crypto.verify('sha256', signed, { key: keyObject, dsaEncoding: 'ieee-p1363' }, sig);
    if (!ok) return problem(res, 400, 'malformed', 'JWS verification error');
    const payload = jws.payload === '' ? null : JSON.parse(Buffer.from(jws.payload, 'base64url').toString('utf8'));
    requests.push({ path: req.url, kid: header.kid ?? null, payload });

    if (req.url === '/new-acct') {
      const thumb = thumbprint(header.jwk);
      const existing = byThumb.get(thumb);
      if (existing) return send(res, 200, { status: 'valid', contact: accounts.get(existing).contact }, { Location: existing });
      if (payload?.onlyReturnExisting) return problem(res, 400, 'accountDoesNotExist', 'no account');
      const acctUrl = base + '/acct/' + (++seq);
      accounts.set(acctUrl, { jwk: header.jwk, key: keyObject, contact: payload?.contact ?? [] });
      byThumb.set(thumb, acctUrl);
      return send(res, 201, { status: 'valid', contact: payload?.contact ?? [] }, { Location: acctUrl });
    }
    if (accounts.has(url)) {
      if (header.kid !== url) return problem(res, 403, 'unauthorized', 'not this account');
      if (payload?.contact != null) account.contact = payload.contact;
      return send(res, 200, { status: 'valid', contact: account.contact });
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
      const certUrl = base + '/cert/' + (++seq);
      certs.set(certUrl, fs.readFileSync(path.join(work, 'cert.pem'), 'utf8') + caPem);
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
    async close () {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function memoryPlatformDB () {
  const kv = new Map();
  return {
    async setAcmeAccount (a) { kv.set('acme-account', structuredClone(a)); },
    async getAcmeAccount () { return kv.has('acme-account') ? structuredClone(kv.get('acme-account')) : null; },
    async setCertificate (h, c) { kv.set('cert/' + h, c); },
    async getCertificate (h) { return kv.get('cert/' + h) ?? null; },
    async getDnsRecord () { return null; },
    async setDnsRecord () {},
    async deleteDnsRecord () {},
    _kv: kv
  };
}

describe('[ACMK] the CA account per ACME directory, against mock ACME servers', function () {
  this.timeout(60_000);
  const atRestKey = crypto.randomBytes(32);
  let staging, production, listener, store, savedPort;

  before(async function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      console.log('  skipping: openssl not available');
      this.skip();
    }
    store = new Http01ChallengeStore();
    listener = createHttp01Server({ store, port: 0, host: '127.0.0.1' });
    const { port } = await listener.listenAsync();
    // acme-client checks the challenge itself before telling the CA: on this port, not 80.
    savedPort = acme.axios.defaults.acmeSettings.httpChallengePort;
    acme.axios.defaults.acmeSettings.httpChallengePort = port;
    staging = await startMockCa({ challengePort: port });
    production = await startMockCa({ challengePort: port });
  });

  after(async () => {
    if (savedPort != null) acme.axios.defaults.acmeSettings.httpChallengePort = savedPort;
    await listener?.closeAsync().catch(() => {});
    await staging?.close();
    await production?.close();
  });

  const renewerOn = (directory, db, email = 'ops@example.com', log = () => {}) =>
    new CertRenewer({ platformDB: db, atRestKey, email, directoryUrl: directory.directoryUrl, log });
  const issue = (renewer) => renewer.renew({ hostname: 'localhost', http01Store: store, challengePriority: ['http-01'] });

  it('[ACMK1] an account of one directory cannot order on the other (the defect of one stored account); each directory issues with its own, both kept', async () => {
    const db = memoryPlatformDB();
    // An account as an earlier release stored it: created on the staging directory.
    const legacy = await AcmeClient.createAccount({ email: 'ops@example.com', directoryUrl: staging.directoryUrl });
    await assert.rejects(
      AcmeClient.issueCert({ commonName: 'localhost', account: legacy, directoryUrl: production.directoryUrl, challengePriority: ['http-01'], challengeCreateFn: async () => {}, challengeRemoveFn: async () => {} }),
      /accountDoesNotExist/,
      'the other directory refuses the order'
    );
    const AtRestEncryption = require('../../src/acme/AtRestEncryption.ts');
    const { AT_REST_PURPOSE } = require('../../src/acme/CertRenewer.ts');
    const derivedKey = AtRestEncryption.deriveKey(atRestKey, AT_REST_PURPOSE);
    await db.setAcmeAccount({ accountKey: AtRestEncryption.encrypt(legacy.accountKey, derivedKey, 'acme-account', 2), accountUrl: legacy.accountUrl, email: legacy.email });

    // Staging in use: the account of the earlier release is its own (same origin), and issues.
    const onStaging = await issue(renewerOn(staging, db));
    assert.equal(onStaging.hostname, 'localhost');
    assert.ok(staging.requests.some((r) => r.path === '/new-order' && r.kid === legacy.accountUrl));
    // Production (the staging flag flipped): an account of its own, created there, then an issuance.
    const accountsBefore = production.accounts.size;
    const onProduction = await issue(renewerOn(production, db));
    assert.ok(onProduction.expiresAt > Date.now());
    assert.equal(production.accounts.size, accountsBefore + 1, 'one account created on production');
    const row = db._kv.get('acme-account');
    assert.deepEqual(Object.keys(row.directories).sort(), [production.directoryUrl, staging.directoryUrl].sort(), 'both kept');
    assert.equal(row.directories[staging.directoryUrl].accountUrl, legacy.accountUrl);
    assert.ok(row.directories[production.directoryUrl].accountUrl.startsWith(production.origin));
    assert.equal(row.accountUrl, legacy.accountUrl, 'the top-level account an earlier release reads is unchanged');
    // And back: staging issues again with its account, no new one.
    const stagingAccounts = staging.accounts.size;
    await issue(renewerOn(staging, db));
    assert.equal(staging.accounts.size, stagingAccounts);
  });

  it('[ACMK2] a changed letsEncrypt.email reaches the CA as an account update (RFC 8555 7.3.2), the same account kept; no email: an empty contact', async () => {
    const db = memoryPlatformDB();
    const first = await renewerOn(production, db, 'old@example.com').ensureAccount();
    assert.deepEqual(production.accounts.get(first.accountUrl).contact, ['mailto:old@example.com']);
    const count = production.accounts.size;
    const updated = await renewerOn(production, db, 'new@example.com').ensureAccount();
    assert.equal(updated.accountUrl, first.accountUrl);
    assert.equal(production.accounts.size, count, 'no new account');
    assert.deepEqual(production.accounts.get(first.accountUrl).contact, ['mailto:new@example.com']);
    await renewerOn(production, db, null).ensureAccount();
    assert.deepEqual(production.accounts.get(first.accountUrl).contact, []);
    // The other directory, without an account yet: created with the contact configured then.
    const other = await renewerOn(staging, db, 'new@example.com').ensureAccount();
    assert.deepEqual(staging.accounts.get(other.accountUrl).contact, ['mailto:new@example.com']);
  });

  it('[ACMK3] the orchestrator rebuilt with a new email updates the contact when it starts on the renewing core, before any issuance', async () => {
    const db = memoryPlatformDB();
    const account = await renewerOn(production, db, 'before@example.com').ensureAccount();
    // A certificate far from expiry: the start issues nothing.
    await db.setCertificate('localhost', { certPem: 'x', chainPem: '', keyPem: 'x', issuedAt: Date.now(), expiresAt: Date.now() + 80 * 24 * 3600 * 1000 });
    const lines = [];
    const orchestrator = new AcmeOrchestrator({
      hostSpec: { commonName: 'localhost', altNames: [], challenge: 'http-01' },
      certRenewer: renewerOn(production, db, 'after@example.com', (l) => lines.push(l)),
      fileMaterializer: { checkOnce: async () => ({ rotated: false }) },
      dnsWriter: {},
      http01Store: store,
      isRenewer: true,
      log: (l) => lines.push(l)
    });
    const ordersBefore = production.requests.filter((r) => r.path === '/new-order').length;
    orchestrator.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await orchestrator.whenIdle();
      assert.deepEqual(production.accounts.get(account.accountUrl).contact, ['mailto:after@example.com'], lines.join('\n'));
      assert.equal(production.requests.filter((r) => r.path === '/new-order').length, ordersBefore, 'nothing ordered');
    } finally {
      orchestrator.stop();
    }
    // Stopped: a tick does nothing.
    assert.deepEqual(await orchestrator.triggerRenewCheck(), { skipped: true, reason: 'stopped' });
  });
});
