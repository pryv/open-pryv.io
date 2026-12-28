/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * End-to-end test of the join by certificate request (a version 8 bundle)
 * across the modules that talk to each other in production:
 *
 *   1. CA holder  → cliOps.newCore() mints a join token, pre-registers the
 *                   core, writes a bundle with no secret and no key.
 *   2. New core   → consumer.consume() decrypts, generates its node key and
 *                   a certificate request, sends the join request.
 *   3. CA holder  → joinHandler checks the request, uses the token, signs
 *                   the certificate and seals the grant (certificate and
 *                   the platform secrets it runs with at that moment).
 *   4. New core   → opens and checks the grant, writes its files.
 *
 * No master.js, no rqlited: a real `http.createServer` carrying the join
 * route (and the root answer for the clock check) over a real token store,
 * cluster CA and node certificate ledger, and an in-memory PlatformDB. The
 * join with a bundle of the earlier form is in bootstrap-e2e-v7.test.js.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const yaml = require('js-yaml');

const TokenStore = require('../../src/bootstrap/TokenStore.ts').default;
const NodeCertLedger = require('../../src/bootstrap/NodeCertLedger.ts').default;
const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;
const BundleEncryption = require('../../src/bootstrap/BundleEncryption.ts');
const NodeKey = require('../../src/bootstrap/NodeKey.ts');
const JoinGrant = require('../../src/bootstrap/JoinGrant.ts');
const cliOps = require('../../src/bootstrap/cliOps.ts');
const consumer = require('../../src/bootstrap/consumer.ts');
const joinHandler = require('../../src/bootstrap/joinHandler.ts');
const applyBundleMod = require('../../src/bootstrap/applyBundle.ts');
const { platformSecretsOf } = require('../../src/bootstrap/resolveContext.ts');

const ISSUED_SECRETS = {
  adminAccessKey: 'admin-key-at-issuance-0123456789',
  filesReadTokenSecret: 'files-secret-0123456789abcdef0'
};

function makeFakeDB () {
  const cores = new Map();
  const dns = new Map();
  return {
    async setCoreInfo (id, info) { cores.set(id, info); },
    async getCoreInfo (id) { return cores.get(id) ?? null; },
    async deleteCoreInfo (id) { cores.delete(id); },
    async getAllCoreInfos () { return [...cores.values()]; },
    async setDnsRecord (sub, records) { dns.set(sub, records); },
    async getDnsRecord (sub) { return dns.get(sub) ?? null; },
    async deleteDnsRecord (sub) { dns.delete(sub); },
    _cores: cores,
    _dns: dns
  };
}

describe('[BOOTSTRAPE2E] join by certificate request (version 8 bundle), full flow', function () {
  this.timeout(30_000);

  let tmp, ca, tokensPath, tokenStore, platformDB, holder;

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      console.log('  skipping: openssl not available');
      this.skip();
    }
  });

  /**
   * The CA holder's join route on a real server. `state` changes what it
   * runs with between requests: its live secrets, whether it can sign, its
   * clock offset, a signer standing in for the CA (a holder gone wrong).
   */
  async function startHolder () {
    const state = {
      secrets: { ...ISSUED_SECRETS },
      caProblem: null,
      clockOffsetMs: 0,
      signer: null,
      requests: []
    };
    const ledger = new NodeCertLedger({ path: NodeCertLedger.pathFor(tokensPath) });
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ meta: { serverTime: (Date.now() + state.clockOffsetMs) / 1000 } }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/system/admin/cores/join') {
        res.statusCode = 404; res.end(); return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          state.requests.push(body);
          const signerCa = state.signer ?? ca;
          const handle = joinHandler.makeHandler({
            tokenStore,
            platformDB,
            ca: { signCsr: (o) => signerCa.signCsr(o), getCACertPem: () => ca.getCACertPem() },
            // A holder gone wrong signs without its ledger's key check.
            ledger: state.signer != null ? { issue: (_o, sign) => ({ ok: true, cert: sign() }) } : ledger,
            caProblem: () => state.caProblem ?? cliOps.issuingCaProblem(ca, null),
            grantContext: () => ({
              platformSecrets: platformSecretsOf(state.secrets),
              nodeCertDays: 30,
              caUrl: holder.baseUrl,
              rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: null }
            })
          });
          const result = await handle({ body, ip: req.socket.remoteAddress });
          res.statusCode = result.statusCode;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(result.body));
        } catch (err) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: { id: 'internal', message: err.message } }));
        }
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, state, baseUrl: `http://127.0.0.1:${server.address().port}`, ledger };
  }

  async function issue (extra = {}) {
    const outPath = path.join(tmp, extra.file ?? 'bundle.age');
    const issued = await cliOps.newCore({
      platformDB,
      caDir: ca.dir,
      tokensPath,
      dnsDomain: 'mc.example.com',
      ackUrlBase: holder.baseUrl,
      secrets: ISSUED_SECRETS,
      rqlite: { raftPort: 4002, httpPort: 4001 },
      coreId: 'core-b',
      ip: '203.0.113.7',
      url: 'https://core-b.mc.example.com',
      hosting: 'us-east-1',
      outPath,
      ...extra.opts
    });
    return { ...issued, outPath };
  }

  const joinerDirs = (name = 'b') => ({ configDir: path.join(tmp, name + '-config'), tlsDir: path.join(tmp, name + '-tls') });
  const consume = (opts) => consumer.consume({ joinRetryDelayMs: 0, log: () => {}, ...opts });

  /** Nothing of a join on the joining host: no config (no staging directory: it is made in there), no TLS directory. */
  function assertNothingWritten ({ configDir, tlsDir }) {
    assert.deepEqual(fs.existsSync(configDir) ? fs.readdirSync(configDir) : [], [], 'nothing in the config directory, no staged key');
    assert.equal(fs.existsSync(tlsDir), false, 'no TLS directory');
  }

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-e2e8-'));
    ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    ca.ensure();
    tokensPath = path.join(tmp, 'tokens.json');
    tokenStore = new TokenStore({ path: tokensPath });
    platformDB = makeFakeDB();
    holder = await startHolder();
  });

  afterEach(async () => {
    await new Promise((resolve) => holder.server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('[BE8J1] accepted: the core\'s own key, a certificate from the CA for it, the secrets the CA holder runs with at the join; the bundle carried neither', async () => {
    const issued = await issue();
    // The bundle: a request ticket, no secret, no key.
    const bundle = BundleEncryption.decrypt(fs.readFileSync(issued.outPath, 'utf8'), issued.passphrase);
    assert.equal(bundle.version, 8);
    assert.equal(bundle.platformSecrets, undefined);
    assert.equal(bundle.node.keyPem, undefined);
    assert.equal(bundle.node.certPem, undefined);
    assert.ok(!JSON.stringify(bundle).includes(ISSUED_SECRETS.adminAccessKey));
    // The admin key rotated between issuance and join: the grant carries the current one.
    holder.state.secrets.adminAccessKey = 'admin-key-rotated-before-the-join-01';

    const dirs = joinerDirs();
    const result = await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs });

    assert.equal(result.coreId, 'core-b');
    assert.equal(result.ackResponse, null);
    assert.equal(result.bundleDeleted, true);
    assert.equal(fs.existsSync(issued.outPath), false);
    assert.equal(holder.state.requests.length, 1);
    // The files: the key generated here, the certificate issued for it.
    const keyPem = fs.readFileSync(result.tlsPaths.keyFile, 'utf8');
    const certPem = fs.readFileSync(result.tlsPaths.certFile, 'utf8');
    assert.equal(fs.statSync(result.tlsPaths.keyFile).mode & 0o777, 0o600);
    assert.equal(NodeKey.certMatchesKey(certPem, keyPem), true);
    const cert = new crypto.X509Certificate(certPem);
    assert.equal(cert.subject, 'CN=core-b');
    assert.ok(cert.checkIssued(new crypto.X509Certificate(ca.getCACertPem())));
    assert.match(cert.subjectAltName, /DNS:core-b\.mc\.example\.com/);
    assert.match(cert.subjectAltName, /IP Address:203\.0\.113\.7/);
    const days = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 86400000;
    assert.ok(Math.abs(days - 30) < 1, 'lifetime from the CA holder\'s configuration: ' + days);
    assert.equal(fs.readFileSync(result.tlsPaths.caFile, 'utf8'), ca.getCACertPem());
    assert.equal(result.joinedCertFingerprint, cert.fingerprint256);
    // The record of this core's key and certificates.
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dirs.tlsDir, 'renewals.json'), 'utf8')),
      { version: 1, keyGeneratedHere: true, chain: [cert.fingerprint256] });
    // The configuration: the secrets of the grant, the identity of the bundle.
    const configText = fs.readFileSync(result.configPath, 'utf8');
    assert.ok(configText.includes('\n# Node certificate SHA-256: ' + cert.fingerprint256 + '\n'));
    const config = yaml.load(configText);
    assert.equal(config.auth.adminAccessKey, 'admin-key-rotated-before-the-join-01');
    assert.equal(config.auth.filesReadTokenSecret, ISSUED_SECRETS.filesReadTokenSecret);
    assert.equal(config.core.id, 'core-b');
    assert.equal(config.core.url, 'https://core-b.mc.example.com');
    assert.equal(config.dns.domain, 'mc.example.com');
    assert.equal(config.storages.engines.rqlite.tls.keyFile, result.tlsPaths.keyFile);
    // Where this core renews its node certificate: the CA holder's URL from the grant.
    assert.equal(config.cluster.ca.url, holder.baseUrl.replace(/\/+$/, ''));
    assert.ok(typeof config.core.secretsKey === 'string' && config.core.secretsKey.length >= 32);
    // The CA holder: the token used, the certificate in its ledger; the core still unavailable until it starts.
    assert.deepEqual(tokenStore.usageByCoreId('core-b').join, { unused: 0, expired: 0, used: 1 });
    assert.equal(holder.ledger.get('core-b').certs[0].fingerprint, cert.fingerprint256);
    assert.equal(platformDB._cores.get('core-b').available, false);
  });

  it('[ARKJ5] a join during a rotation of letsEncrypt.atRestKey: the joiner writes both keys; after it, the key in effect only', async () => {
    const AT_REST = Buffer.alloc(32, 11).toString('base64');
    const PREVIOUS = Buffer.alloc(32, 12).toString('base64');
    const joinWith = async (atRestKeyPrevious, name, coreId) => {
      holder.state.secrets = { ...ISSUED_SECRETS, letsEncryptAtRestKey: AT_REST, letsEncryptAtRestKeyPrevious: atRestKeyPrevious };
      const issued = await issue({ file: name + '.age', opts: { coreId, url: `https://${coreId}.mc.example.com` } });
      assert.ok(!fs.readFileSync(issued.outPath, 'utf8').includes(PREVIOUS));
      const result = await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...joinerDirs(name) });
      return yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    };
    const during = await joinWith(PREVIOUS, 'during', 'core-b');
    assert.deepEqual(during.letsEncrypt, { atRestKey: AT_REST, atRestKeyPrevious: PREVIOUS, certRenewer: false });
    // Another core joins once the rotation is over (the key removed on the CA holder).
    const after = await joinWith(null, 'after', 'core-c');
    assert.deepEqual(after.letsEncrypt, { atRestKey: AT_REST, certRenewer: false });
  });

  it('[BE8J2] revoke-token on an unused version 8 bundle is the whole back-out: the bundle joins nothing, nothing is written on the joining host', async () => {
    const issued = await issue();
    const revoked = await cliOps.revokeToken({ tokensPath, coreId: 'core-b', platformDB, ip: '203.0.113.7' });
    assert.deepEqual(revoked.cases, ['back-out']);
    assert.equal(revoked.unregister.coreInfoDeleted, true);
    const dirs = joinerDirs();
    await assert.rejects(consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs }),
      /join refused: HTTP 401[\s\S]*join-refused/);
    assertNothingWritten(dirs);
    assert.equal(fs.existsSync(issued.outPath), true, 'the bundle kept for the operator');
    assert.equal(platformDB._cores.get('core-b'), undefined);
  });

  it('[BE8J3] a CA holder that cannot sign answers 503: nothing written, the token unused, the same bundle joins once it can', async () => {
    const issued = await issue();
    holder.state.caProblem = 'the CA files cannot be read';
    const dirs = joinerDirs();
    await assert.rejects(consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs }),
      /join refused: HTTP 503[\s\S]*the join token was not used/);
    assertNothingWritten(dirs);
    assert.deepEqual(tokenStore.usageByCoreId('core-b').join, { unused: 1, expired: 0, used: 0 });
    holder.state.caProblem = null;
    const result = await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs });
    assert.equal(result.coreId, 'core-b');
  });

  it('[BE8J4] a lost answer: the same request is sent again and answered again; the join completes', async () => {
    const issued = await issue();
    let calls = 0;
    const logs = [];
    const httpClient = async (url, body, caPem) => {
      calls++;
      const answer = await consumer.defaultHttpClient(url, body, caPem);
      if (calls === 1) throw new Error('socket hang up (answer lost)');
      return answer;
    };
    const result = await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...joinerDirs(), httpClient, log: (m) => logs.push(m) });
    assert.equal(result.coreId, 'core-b');
    assert.equal(holder.state.requests.length, 2);
    assert.deepEqual(holder.state.requests[1], holder.state.requests[0], 'the same request');
    assert.match(logs.join('\n'), /sending the same request again \(retry 1 of 3\)/);
    const entry = tokenStore.getJoin(holder.state.requests[0].tokenId);
    assert.equal(entry.answers, 2);
    // Four failures in a row: stopped, nothing written, the advice names the token.
    const second = await issue({ file: 'second.age', opts: { replace: true } });
    const failing = async () => { throw new Error('connect ECONNREFUSED'); };
    const dirs = joinerDirs('c');
    await assert.rejects(consume({ bundlePath: second.outPath, passphrase: second.passphrase, ...dirs, httpClient: failing }),
      /join request to .* failed 4 times: connect ECONNREFUSED\. If the CA holder received one of them, the join token is used/);
    assertNothingWritten(dirs);
  });

  it('[BE8J13] a gateway answer (502, 504) is a lost answer: the same request is sent again; a 500 says the token was given back and the same bundle joins after', async () => {
    const issued = await issue();
    let calls = 0;
    const httpClient = async (url, body, caPem) => {
      calls++;
      const answer = await consumer.defaultHttpClient(url, body, caPem);
      // The CA holder served the first two; a proxy in front lost both answers.
      if (calls === 1) return { statusCode: 502, body: { raw: 'Bad Gateway' } };
      if (calls === 2) return { statusCode: 504, body: null };
      return answer;
    };
    const result = await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...joinerDirs(), httpClient });
    assert.equal(result.coreId, 'core-b');
    assert.equal(calls, 3);
    assert.equal(tokenStore.getJoin(holder.state.requests[0].tokenId).answers, 3);

    // A signing failure on the CA holder: 500, the use given back.
    const second = await issue({ file: 'second.age', opts: { replace: true } });
    holder.state.signer = { signCsr: () => { throw new Error('openssl x509 failed'); } };
    const dirs = joinerDirs('c');
    await assert.rejects(consume({ bundlePath: second.outPath, passphrase: second.passphrase, ...dirs }),
      /join refused: HTTP 500[\s\S]*failed while serving the join[\s\S]*gives the join token back, so run this command again/);
    assertNothingWritten(dirs);
    holder.state.signer = null;
    assert.equal((await consume({ bundlePath: second.outPath, passphrase: second.passphrase, ...dirs })).coreId, 'core-b');
  });

  it('[BE8J5] an answer that fails this core\'s checks (a certificate for another key, or from another CA) is refused: nothing written, the advice says the token is used', async () => {
    const issued = await issue();
    const dirs = joinerDirs();
    // A holder gone wrong: signs another key's request for this core id.
    const otherKey = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    holder.state.signer = { signCsr: (o) => ca.signCsr({ ...o, csrPem: otherKey.csrPem }) };
    await assert.rejects(consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs }),
      (err) => /join grant refused: the node certificate is not for the key this core generated/.test(err.message) &&
        /The join token is used: issue a new bundle .*new-core --id core-b --ip <ip> --replace/.test(err.message));
    assertNothingWritten(dirs);
    assert.equal(fs.existsSync(issued.outPath), true);

    // Another CA signs this core's own request.
    const other = new ClusterCA({ dir: path.join(tmp, 'other-ca') });
    other.ensure();
    holder.state.signer = other;
    const again = await issue({ file: 'again.age', opts: { replace: true } });
    await assert.rejects(consume({ bundlePath: again.outPath, passphrase: again.passphrase, ...dirs }),
      /join grant refused: the node certificate is not issued by the cluster CA of the bundle/);
    assertNothingWritten(dirs);
  });

  it('[BE8J6] a copy of a used bundle joins nothing: refused by the CA holder, nothing written on the replaying host', async () => {
    const issued = await issue();
    const copy = path.join(tmp, 'copy.age');
    fs.copyFileSync(issued.outPath, copy);
    await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...joinerDirs() });
    const dirs = joinerDirs('replay');
    await assert.rejects(consume({ bundlePath: copy, passphrase: issued.passphrase, ...dirs }), /join refused: HTTP 401/);
    assertNothingWritten(dirs);
  });

  it('[BE8J7] a restart after the join: the bundle gone, or still there on a read-only mount, goes on with no new request', async () => {
    const issued = await issue();
    const armored = fs.readFileSync(issued.outPath, 'utf8');
    const dirs = joinerDirs();
    const first = await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs });
    const configText = fs.readFileSync(first.configPath, 'utf8');
    const again = await consume({ bundlePath: issued.outPath, passphraseFile: path.join(tmp, 'deleted-pass'), ...dirs });
    assert.equal(again.alreadyApplied, true);
    fs.writeFileSync(issued.outPath, armored);
    const unlinkSync = fs.unlinkSync;
    fs.unlinkSync = (p) => {
      if (p === issued.outPath) throw Object.assign(new Error(`EROFS: read-only file system, unlink '${p}'`), { code: 'EROFS' });
      return unlinkSync(p);
    };
    const logs = [];
    try {
      const third = await consume({ bundlePath: issued.outPath, passphraseFile: path.join(tmp, 'deleted-pass'), ...dirs, log: (m) => logs.push(m) });
      assert.equal(third.alreadyApplied, true);
    } finally {
      fs.unlinkSync = unlinkSync;
    }
    assert.equal(holder.state.requests.length, 1, 'no new request');
    assert.equal(fs.readFileSync(first.configPath, 'utf8'), configText);
    assert.match(logs.join('\n'), /the same bundle file/);
  });

  it('[BE8J8] a restart after renewals: the certificate in place is reached from the recorded one through renewals.json; without that record it is refused', async () => {
    const issued = await issue();
    const dirs = joinerDirs();
    const first = await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs });
    const renewalsPath = path.join(dirs.tlsDir, 'renewals.json');
    const chain = JSON.parse(fs.readFileSync(renewalsPath, 'utf8')).chain;
    // Two renewals as the renewer does them: a new key, its certificate, the chain extended.
    for (let i = 0; i < 2; i++) {
      const { keyPem, csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      const signed = ca.signCsr({ csrPem, coreId: 'core-b', ip: '203.0.113.7', hostname: 'core-b.mc.example.com', days: 30 });
      fs.writeFileSync(first.tlsPaths.keyFile, keyPem, { mode: 0o600 });
      fs.writeFileSync(first.tlsPaths.certFile, signed.certPem);
      chain.push(signed.fingerprint);
      fs.writeFileSync(renewalsPath, applyBundleMod.renewalsText({ keyGeneratedHere: true, chain }));
    }
    const restart = () => consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs });
    assert.equal((await restart()).alreadyApplied, true);
    assert.equal(applyBundleMod.appliedBundle(dirs).coreId, 'core-b');
    // The chain in another order, or no record: refused.
    fs.writeFileSync(renewalsPath, applyBundleMod.renewalsText({ keyGeneratedHere: true, chain: [...chain].reverse() }));
    await assert.rejects(restart(), /is not the node certificate the --bootstrap that wrote .* installed .* no renewal recorded in .*renewals\.json leads from one to the other/);
    fs.writeFileSync(renewalsPath, '{"version":1,"chain":"x"}');
    await assert.rejects(restart(), /renewals\.json is not a record of node certificates/);
    fs.rmSync(renewalsPath);
    await assert.rejects(restart(), /no renewal recorded/);
    assert.equal(holder.state.requests.length, 1);
  });

  it('[BE8J9] a skewed clock or a wrong passphrase stops the join before any request: the token unused', async () => {
    const issued = await issue();
    const dirs = joinerDirs();
    await assert.rejects(consume({ bundlePath: issued.outPath, passphrase: 'wrong-pass', ...dirs }), /authentication failed/);
    holder.state.clockOffsetMs = 120_000;
    await assert.rejects(consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs }), /clock skew of -1(19|20)\.\ds[\s\S]*the join token was not used/);
    assert.equal(holder.state.requests.length, 0);
    assertNothingWritten(dirs);
    assert.deepEqual(tokenStore.usageByCoreId('core-b').join, { unused: 1, expired: 0, used: 0 });
  });

  it('[BE8J10] an override-config.yml setting a key a grant may set is refused before the request (the token unused), accepted with force', async () => {
    const issued = await issue();
    const dirs = joinerDirs();
    fs.mkdirSync(dirs.configDir);
    fs.writeFileSync(path.join(dirs.configDir, 'override-config.yml'), 'cluster:\n  peerKey: mine\n');
    await assert.rejects(consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs }),
      /sets keys the bundle provides, which would keep winning over it: cluster\.peerKey/);
    assert.equal(holder.state.requests.length, 0);
    const result = await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs, force: true });
    assert.equal(result.coreId, 'core-b');
  });

  it('[BE8J11] a bundle re-issued for a core already joined is a new join: it replaces the key, the certificate and the record once answered', async () => {
    const issued = await issue();
    const dirs = joinerDirs();
    const first = await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...dirs });
    const firstKey = fs.readFileSync(first.tlsPaths.keyFile, 'utf8');
    const secretsKey = yaml.load(fs.readFileSync(first.configPath, 'utf8')).core.secretsKey;
    const reissued = await issue({ file: 'reissued.age', opts: { replace: true } });
    const logs = [];
    const second = await consume({ bundlePath: reissued.outPath, passphrase: reissued.passphrase, ...dirs, log: (m) => logs.push(m) });
    assert.equal(second.alreadyApplied, undefined);
    assert.match(logs.join('\n'), /is a version 8 bundle for core core-b, not the bundle file the earlier --bootstrap applied/);
    assert.notEqual(fs.readFileSync(first.tlsPaths.keyFile, 'utf8'), firstKey);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dirs.tlsDir, 'renewals.json'), 'utf8')).chain, [second.joinedCertFingerprint]);
    assert.equal(yaml.load(fs.readFileSync(first.configPath, 'utf8')).core.secretsKey, secretsKey, 'this core\'s own key kept');
    // A bundle of another core id over it: refused before the request.
    const other = await cliOps.newCore({
      platformDB,
      caDir: ca.dir,
      tokensPath,
      dnsDomain: 'mc.example.com',
      ackUrlBase: holder.baseUrl,
      secrets: ISSUED_SECRETS,
      rqlite: { raftPort: 4002, httpPort: 4001 },
      coreId: 'core-c',
      ip: '203.0.113.8',
      outPath: path.join(tmp, 'c.age')
    });
    await assert.rejects(consume({ bundlePath: other.outPath, passphrase: other.passphrase, ...dirs }),
      /is a bundle for core core-c, and this host already holds the bundle applied for core core-b[\s\S]*the join token of core-c is unused/);
    assert.equal(holder.state.requests.length, 2);
  });

  it('[BE8J12] the join request carries no token and no secret; its answer opens only with this core\'s keys', async () => {
    const issued = await issue();
    const bundle = BundleEncryption.decrypt(fs.readFileSync(issued.outPath, 'utf8'), issued.passphrase);
    const { secret } = JoinGrant.parseJoinToken(bundle.cluster.joinToken);
    const answers = [];
    const httpClient = async (url, body, caPem) => {
      const answer = await consumer.defaultHttpClient(url, body, caPem);
      answers.push(answer.body);
      return answer;
    };
    await consume({ bundlePath: issued.outPath, passphrase: issued.passphrase, ...joinerDirs(), httpClient });
    const sent = JSON.stringify(holder.state.requests[0]);
    assert.ok(!sent.includes(secret) && !sent.includes(bundle.cluster.joinToken), 'no token in the request');
    assert.ok(!sent.includes('PRIVATE KEY'), 'no key in the request');
    const received = JSON.stringify(answers[0]);
    assert.ok(!received.includes(ISSUED_SECRETS.adminAccessKey) && !received.includes('BEGIN CERTIFICATE'), 'the answer is sealed');
    // Another ephemeral key with the right token does not open it.
    const otherRequest = JoinGrant.createJoinRequest({ token: bundle.cluster.joinToken, coreId: 'core-b', csrPem: holder.state.requests[0].csrPem });
    assert.throws(() => JoinGrant.openGrant(answers[0], otherRequest), /does not open/);
  });
});
