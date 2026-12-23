/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * End-to-end test for the join with a bundle of the earlier form (versions
 * 1 to 7: platform secrets, node certificate and key, ack token), which a
 * joining core still consumes (a CA holder of an earlier release, a bundle
 * issued before the upgrade):
 *
 *   1. Issuing core    → `issueV7Bundle` (what new-core did before version 8)
 *                        mints the ack token, pre-registers in PlatformDB,
 *                        writes the bundle to disk.
 *   2. New core        → consumer.consume() decrypts, applies, POSTs ack.
 *   3. Issuing core    → ackHandler verifies and consumes the token; the
 *                        core stays available:false until it starts.
 *
 * No master.js, no rqlited — we run a real `http.createServer` carrying
 * the ack route and a shared in-memory PlatformDB so the issuer and the
 * ack endpoint see the same state. The version 8 join is in
 * bootstrap-e2e.test.js.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const TokenStore = require('../../src/bootstrap/TokenStore.ts').default;
const cliOps = require('../../src/bootstrap/cliOps.ts');
const consumer = require('../../src/bootstrap/consumer.ts');
const ackHandler = require('../../src/bootstrap/ackHandler.ts');
const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;
const Bundle = require('../../src/bootstrap/Bundle.ts');
const BundleEncryption = require('../../src/bootstrap/BundleEncryption.ts');
const DnsRegistration = require('../../src/bootstrap/DnsRegistration.ts');
const { sha256Fingerprint } = require('../../src/bootstrap/applyBundle.ts');
const { platformSecretsOf } = require('../../src/bootstrap/resolveContext.ts');

/**
 * A bundle of the earlier form, issued as new-core did before version 8:
 * node certificate and key from the CA, an ack token bound to the
 * certificate's fingerprint, the pre-registration, the platform secrets.
 */
async function issueV7Bundle ({ platformDB, caDir, tokensPath, dnsDomain, ackUrlBase, secrets, rqlite, coreId, ip, url = null, hosting = null, outPath, ttlMs }) {
  const ca = new ClusterCA({ dir: caDir });
  const { certPem, keyPem } = ca.issueNodeCert({ coreId, ip, hostname: dnsDomain ? `${coreId}.${dnsDomain}` : coreId });
  const minted = new TokenStore({ path: tokensPath }).mint({ coreId, certFingerprint: sha256Fingerprint(certPem), ...(ttlMs != null ? { ttlMs } : {}) });
  await DnsRegistration.registerNewCore({ platformDB, coreId, ip, url, hosting, replacedIp: null });
  const bundle = Bundle.assemble({
    cluster: { domain: dnsDomain || '', ackUrl: ackUrlBase + cliOps.ACK_PATH, joinToken: minted.token, caCertPem: ca.getCACertPem() },
    node: { id: coreId, ip, hosting, url, certPem, keyPem },
    platformSecrets: platformSecretsOf(secrets),
    rqlite
  });
  const passphrase = BundleEncryption.generatePassphrase();
  fs.writeFileSync(outPath, BundleEncryption.encrypt(bundle, passphrase), { mode: 0o600 });
  return { outPath, passphrase, expiresAt: minted.expiresAt };
}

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

/**
 * Spin up a tiny http server that mounts the ack handler at
 * /system/admin/cores/ack — mirrors the route wired in api-server's
 * routes/system.js but without the full express stack.
 */
async function startAckServer ({ tokenStore, platformDB, clock = { offsetMs: 0 } }) {
  const handle = ackHandler.makeHandler({ tokenStore, platformDB });
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      // root answer of a core: meta.serverTime in Unix seconds
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ meta: { serverTime: (Date.now() + clock.offsetMs) / 1000 } }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/system/admin/cores/ack') {
      res.statusCode = 404; res.end(); return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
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
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

describe('[BOOTSTRAPE2EV7] bootstrap full flow, a bundle of the earlier form (version 7)', function () {
  this.timeout(30_000);

  let tmp;

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      console.log('  skipping: openssl not available');
      this.skip();
    }
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-e2e-'));
    // The issuing core holds the cluster CA (`init-ca-holder`): new-core never creates one.
    new ClusterCA({ dir: path.join(tmp, 'ca') }).ensure();
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('happy path: issue → consume → ack consumes the token (the core stays unavailable until it starts), bundle deleted', async () => {
    const platformDB = makeFakeDB();
    const tokensPath = path.join(tmp, 'issuer-tokens.json');
    const tokenStore = new TokenStore({ path: tokensPath });
    const { server, baseUrl } = await startAckServer({ tokenStore, platformDB });

    try {
      // 1. Issue a bundle on core-a
      const outPath = path.join(tmp, 'bundle.age');
      const issued = await issueV7Bundle({
        platformDB,
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        dnsDomain: 'mc.example.com',
        ackUrlBase: baseUrl,
        secrets: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        rqlite: { raftPort: 4002, httpPort: 4001 },
        coreId: 'core-b',
        ip: '203.0.113.7',
        url: 'https://core-b.mc.example.com',
        hosting: 'us-east-1',
        outPath
      });
      // Pre-registration in place, available:false
      assert.equal(platformDB._cores.get('core-b').available, false);
      assert.deepEqual(platformDB._dns.get('lsc'), { a: ['203.0.113.7'] });

      // 2. Consume the bundle on core-b
      const result = await consumer.consume({
        bundlePath: outPath,
        passphrase: issued.passphrase,
        configDir: path.join(tmp, 'consumer-config'),
        tlsDir: path.join(tmp, 'consumer-tls'),
        log: () => {}
      });

      // 3. Ack landed: token burned, snapshot returned; the row is left
      //    unavailable (its Raft join comes after the ack and may fail)
      assert.equal(result.coreId, 'core-b');
      assert.equal(platformDB._cores.get('core-b').available, false);
      assert.equal(result.bundleDeleted, true);
      assert.equal(fs.existsSync(outPath), false);
      assert.equal(result.ackResponse.ok, true);
      assert.deepEqual(
        result.ackResponse.cluster.cores.map(c => c.id).sort(),
        ['core-b']
      );
      // Token was burned (replay protection)
      assert.equal(tokenStore.listActive().length, 0);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('[ACKRV] a core acked whose join then failed (never started) is unavailable, and revoke-token --ip removes it', async () => {
    const platformDB = makeFakeDB();
    const tokensPath = path.join(tmp, 'tokens.json');
    const tokenStore = new TokenStore({ path: tokensPath });
    const { server, baseUrl } = await startAckServer({ tokenStore, platformDB });
    try {
      const outPath = path.join(tmp, 'bundle.age');
      const issued = await issueV7Bundle({
        platformDB,
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        dnsDomain: 'mc.example.com',
        ackUrlBase: baseUrl,
        secrets: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        rqlite: { raftPort: 4002, httpPort: 4001 },
        coreId: 'core-b',
        ip: '203.0.113.7',
        outPath
      });
      await consumer.consume({
        bundlePath: outPath, passphrase: issued.passphrase, configDir: path.join(tmp, 'cfg'), tlsDir: path.join(tmp, 'tls'), log: () => {}
      });
      assert.equal(platformDB._cores.get('core-b').available, false);
      const revoked = await cliOps.revokeToken({ tokensPath, coreId: 'core-b', platformDB, ip: '203.0.113.7' });
      assert.equal(revoked.unregister.coreInfoDeleted, true);
      assert.equal(platformDB._cores.get('core-b'), undefined);
      assert.equal(platformDB._dns.get('lsc'), undefined);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('[BFPR2] the ack is bound to the issued node certificate: another fingerprint is refused, the issued one joins', async () => {
    const platformDB = makeFakeDB();
    const tokensPath = path.join(tmp, 'tokens.json');
    const tokenStore = new TokenStore({ path: tokensPath });
    const { server, baseUrl } = await startAckServer({ tokenStore, platformDB });

    try {
      const outPath = path.join(tmp, 'bundle.age');
      const issued = await issueV7Bundle({
        platformDB,
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        dnsDomain: 'mc.example.com',
        ackUrlBase: baseUrl,
        secrets: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        rqlite: { raftPort: 4002, httpPort: 4001 },
        coreId: 'core-b',
        ip: '203.0.113.7',
        outPath
      });
      const consumeOpts = {
        bundlePath: outPath,
        passphrase: issued.passphrase,
        configDir: path.join(tmp, 'cfg'),
        tlsDir: path.join(tmp, 'tls'),
        log: () => {}
      };
      const otherFingerprint = 'AB:'.repeat(31) + 'AB';
      await assert.rejects(consumer.consume({
        ...consumeOpts,
        httpClient: (url, body, ca) => consumer.defaultHttpClient(url, { ...body, tlsFingerprint: otherFingerprint }, ca)
      }), /ack failed: HTTP 401[\s\S]*ack-refused/);
      assert.equal(tokenStore.listActive().length, 1, 'token not consumed');
      assert.equal(platformDB._cores.get('core-b').available, false);

      await consumer.consume(consumeOpts);
      assert.equal(tokenStore.listActive().length, 0);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('replay: a second consume of the same (re-created) bundle fails at ack', async () => {
    // The bundle file is deleted on first consume, so we copy it aside
    // first to simulate an attacker re-presenting the same payload.
    const platformDB = makeFakeDB();
    const tokensPath = path.join(tmp, 'tokens.json');
    const tokenStore = new TokenStore({ path: tokensPath });
    const { server, baseUrl } = await startAckServer({ tokenStore, platformDB });

    try {
      const outPath = path.join(tmp, 'bundle.age');
      const issued = await issueV7Bundle({
        platformDB,
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        dnsDomain: 'mc.example.com',
        ackUrlBase: baseUrl,
        secrets: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        rqlite: { raftPort: 4002, httpPort: 4001 },
        coreId: 'core-b',
        ip: '203.0.113.7',
        outPath
      });
      const stash = path.join(tmp, 'bundle-copy.age');
      fs.copyFileSync(outPath, stash);

      // First consume succeeds
      await consumer.consume({
        bundlePath: outPath,
        passphrase: issued.passphrase,
        configDir: path.join(tmp, 'cfg-1'),
        tlsDir: path.join(tmp, 'tls-1'),
        log: () => {}
      });

      // Second consume of the stashed copy — same token, should be rejected
      await assert.rejects(
        consumer.consume({
          bundlePath: stash,
          passphrase: issued.passphrase,
          configDir: path.join(tmp, 'cfg-2'),
          tlsDir: path.join(tmp, 'tls-2'),
          log: () => {}
        }),
        /ack failed: HTTP 401[\s\S]*ack-refused/
      );
      // The replayed bundle was kept (operator can investigate)
      assert.equal(fs.existsSync(stash), true);
      // and nothing of it was written on the replaying host
      assert.equal(fs.existsSync(path.join(tmp, 'cfg-2', 'bootstrap-config.yml')), false);
      assert.equal(fs.existsSync(path.join(tmp, 'tls-2')), false);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('wrong passphrase: consumer fails before any ack POST', async () => {
    const platformDB = makeFakeDB();
    const tokensPath = path.join(tmp, 'tokens.json');
    const tokenStore = new TokenStore({ path: tokensPath });
    let ackHits = 0;
    // Wrap the handler to count POSTs that get past JSON parsing
    const baseHandler = ackHandler.makeHandler({ tokenStore, platformDB });
    const server = http.createServer((req, res) => {
      ackHits++;
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const r = await baseHandler({ body });
        res.statusCode = r.statusCode;
        res.end(JSON.stringify(r.body));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const outPath = path.join(tmp, 'bundle.age');
      await issueV7Bundle({
        platformDB,
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        dnsDomain: 'mc.example.com',
        ackUrlBase: baseUrl,
        secrets: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        rqlite: { raftPort: 4002, httpPort: 4001 },
        coreId: 'core-b',
        ip: '203.0.113.7',
        outPath
      });

      await assert.rejects(
        consumer.consume({
          bundlePath: outPath,
          passphrase: 'wrong-pass',
          configDir: path.join(tmp, 'cfg'),
          tlsDir: path.join(tmp, 'tls'),
          log: () => {}
        }),
        /authentication failed/
      );

      // Ack endpoint was never hit — consumer rejected before the POST
      assert.equal(ackHits, 0);
      // Token still active (operator can retry with correct passphrase)
      assert.equal(tokenStore.listActive().length, 1);
      // Bundle still on disk
      assert.equal(fs.existsSync(outPath), true);
      // PlatformDB still pre-registered with available:false
      assert.equal(platformDB._cores.get('core-b').available, false);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('expired token: consume fails at ack with reason=expired', async () => {
    const platformDB = makeFakeDB();
    const tokensPath = path.join(tmp, 'tokens.json');
    const tokenStore = new TokenStore({ path: tokensPath });
    const { server, baseUrl } = await startAckServer({ tokenStore, platformDB });

    try {
      const outPath = path.join(tmp, 'bundle.age');
      const issued = await issueV7Bundle({
        platformDB,
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        dnsDomain: 'mc.example.com',
        ackUrlBase: baseUrl,
        secrets: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        rqlite: { raftPort: 4002, httpPort: 4001 },
        coreId: 'core-b',
        ip: '203.0.113.7',
        outPath,
        ttlMs: 1 // expires almost immediately
      });

      // Wait past the token's TTL
      await new Promise(resolve => setTimeout(resolve, 50));

      await assert.rejects(
        consumer.consume({
          bundlePath: outPath,
          passphrase: issued.passphrase,
          configDir: path.join(tmp, 'cfg'),
          tlsDir: path.join(tmp, 'tls'),
          log: () => {}
        }),
        /ack failed: HTTP 401[\s\S]*ack-refused/
      );
      assert.equal(platformDB._cores.get('core-b').available, false);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('v2 bundle round-trips letsEncrypt.atRestKey into consumer bootstrap-config', async () => {
    const ATKEY = 'cm91bmQtdHJpcC1hdC1yZXN0LWtleS1mb3ItYm9vdHN0cmFw';
    const platformDB = makeFakeDB();
    const tokensPath = path.join(tmp, 'tokens.json');
    const tokenStore = new TokenStore({ path: tokensPath });
    const { server, baseUrl } = await startAckServer({ tokenStore, platformDB });

    try {
      const outPath = path.join(tmp, 'bundle.age');
      const issued = await issueV7Bundle({
        platformDB,
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        dnsDomain: 'mc.example.com',
        ackUrlBase: baseUrl,
        secrets: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0',
          letsEncryptAtRestKey: ATKEY
        },
        rqlite: { raftPort: 4002, httpPort: 4001 },
        coreId: 'core-b',
        ip: '203.0.113.7',
        outPath
      });

      const configDir = path.join(tmp, 'cfg');
      await consumer.consume({
        bundlePath: outPath,
        passphrase: issued.passphrase,
        configDir,
        tlsDir: path.join(tmp, 'tls'),
        log: () => {}
      });

      const yaml = require('js-yaml');
      const configPath = path.join(configDir, 'bootstrap-config.yml');
      const parsed = yaml.load(fs.readFileSync(configPath, 'utf8'));
      // certRenewer: false stamped explicitly — the joiner is a materialize-only
      // follower; deriveHostnames uses the explicit false to watch the cluster
      // wildcard instead of the auto-derived per-core hostname.
      assert.deepEqual(parsed.letsEncrypt, { atRestKey: ATKEY, certRenewer: false });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('revoke-token after issuing: consume fails at ack with reason=unknown', async () => {
    const platformDB = makeFakeDB();
    const tokensPath = path.join(tmp, 'tokens.json');
    const tokenStore = new TokenStore({ path: tokensPath });
    const { server, baseUrl } = await startAckServer({ tokenStore, platformDB });

    try {
      const outPath = path.join(tmp, 'bundle.age');
      const issued = await issueV7Bundle({
        platformDB,
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        dnsDomain: 'mc.example.com',
        ackUrlBase: baseUrl,
        secrets: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        rqlite: { raftPort: 4002, httpPort: 4001 },
        coreId: 'core-b',
        ip: '203.0.113.7',
        outPath
      });

      // Operator changes their mind and revokes
      await cliOps.revokeToken({
        tokensPath, coreId: 'core-b', platformDB, ip: '203.0.113.7'
      });

      await assert.rejects(
        consumer.consume({
          bundlePath: outPath,
          passphrase: issued.passphrase,
          configDir: path.join(tmp, 'cfg'),
          tlsDir: path.join(tmp, 'tls'),
          log: () => {}
        }),
        /ack failed: HTTP 401[\s\S]*ack-refused/
      );
      // Pre-registration also gone
      assert.equal(platformDB._cores.get('core-b'), undefined);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('[CKE3] a skewed joiner is refused before the ack, and the same bundle joins once the clock is right', async () => {
    const platformDB = makeFakeDB();
    const tokensPath = path.join(tmp, 'tokens.json');
    const tokenStore = new TokenStore({ path: tokensPath });
    const clock = { offsetMs: 120_000 };
    const { server, baseUrl } = await startAckServer({ tokenStore, platformDB, clock });

    try {
      const outPath = path.join(tmp, 'bundle.age');
      const issued = await issueV7Bundle({
        platformDB,
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        dnsDomain: 'mc.example.com',
        ackUrlBase: baseUrl,
        secrets: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        rqlite: { raftPort: 4002, httpPort: 4001 },
        coreId: 'core-b',
        ip: '203.0.113.7',
        outPath
      });
      const consumeOpts = {
        bundlePath: outPath,
        passphrase: issued.passphrase,
        configDir: path.join(tmp, 'cfg'),
        tlsDir: path.join(tmp, 'tls'),
        log: () => {}
      };

      await assert.rejects(consumer.consume(consumeOpts), /clock skew of -1(19|20)\.\ds/);
      assert.equal(tokenStore.listActive().length, 1, 'join token not burned');
      assert.equal(fs.existsSync(outPath), true, 'bundle kept');

      clock.offsetMs = 0;
      const result = await consumer.consume(consumeOpts);
      assert.equal(result.coreId, 'core-b');
      assert.equal(tokenStore.listActive().length, 0);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
