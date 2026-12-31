/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Acceptance-style tests for bootstrap CLI orchestration.
 *
 * Exercises the same code path the operator-facing `bin/bootstrap.js` calls,
 * with everything externally-stateful injected: a fake PlatformDB, tmp dirs
 * for the cluster CA + token store + bundle output. No boiler, no rqlited.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const cliOps = require('../../src/bootstrap/cliOps.ts');
const Bundle = require('../../src/bootstrap/Bundle.ts');
const BundleEncryption = require('../../src/bootstrap/BundleEncryption.ts');
const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;

function makeFakeDB () {
  const coreInfos = new Map();
  const dns = new Map();
  return {
    async setCoreInfo (id, info) { coreInfos.set(id, info); },
    async getCoreInfo (id) { return coreInfos.get(id) ?? null; },
    async deleteCoreInfo (id) { coreInfos.delete(id); },
    async setDnsRecord (sub, records) { dns.set(sub, records); },
    async getDnsRecord (sub) { return dns.get(sub) ?? null; },
    async deleteDnsRecord (sub) { dns.delete(sub); },
    async getAllCoreInfos () { return [...coreInfos.values()]; },
    _coreInfos: coreInfos,
    _dns: dns
  };
}

function baseOpts (overrides) {
  return {
    caDir: overrides.caDir,
    tokensPath: overrides.tokensPath,
    dnsDomain: 'mc.example.com',
    ackUrlBase: 'https://core-a.mc.example.com',
    secrets: {
      adminAccessKey: 'admin-key-0123456789abcdef0123',
      filesReadTokenSecret: 'files-secret-0123456789abcdef0'
    },
    rqlite: { raftPort: 4002, httpPort: 4001 },
    coreId: 'core-b',
    ip: '203.0.113.7',
    url: null,
    hosting: 'us-east-1',
    outPath: overrides.outPath,
    platformDB: overrides.platformDB
  };
}

describe('[BOOTSTRAPCLI] cliOps', function () {
  this.timeout(20_000);

  let tmp;

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      console.log('  skipping: openssl not available');
      this.skip();
    }
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-bootstrap-cli-'));
    // This core holds the cluster CA (`init-ca-holder`): new-core never creates one.
    new ClusterCA({ dir: path.join(tmp, 'ca') }).ensure();
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe('newCore()', () => {
    const nothingSigned = () => !fs.existsSync(path.join(tmp, 'ca', 'ca.srl'));

    function optsIn (dir, db, extra) {
      return Object.assign(baseOpts({
        caDir: path.join(dir, 'ca'),
        tokensPath: path.join(dir, 'tokens.json'),
        outPath: path.join(dir, 'bundle.age'),
        platformDB: db
      }), extra);
    }

    it('[BNCV1] refuses a core id outside the grammar before writing anything', async () => {
      for (const coreId of ['Core-B', 'core_b', 'evil.example.org/x', '-core', 'a'.repeat(64)]) {
        const db = makeFakeDB();
        await assert.rejects(cliOps.newCore(optsIn(tmp, db, { coreId })), /core id .* is invalid/, coreId);
        assert.equal(db._coreInfos.size, 0, coreId);
        assert(nothingSigned(), 'no certificate signed for ' + coreId);
      }
    });

    it('[BNCV2] refuses an http, credential-bearing or path-carrying --url; http only with the insecure flag', async () => {
      for (const url of ['http://b.example.com', 'https://user:pw@b.example.com', 'https://b.example.com/api', 'https://b.example.com/#x']) {
        const db = makeFakeDB();
        await assert.rejects(cliOps.newCore(optsIn(tmp, db, { url })), /core URL/, url);
        assert.equal(db._coreInfos.size, 0, url);
      }
      const db = makeFakeDB();
      await cliOps.newCore(optsIn(tmp, db, { url: 'http://127.0.0.1:3001', allowInsecurePeerUrl: true }));
      assert.equal(db._coreInfos.get('core-b').url, 'http://127.0.0.1:3001');
    });

    it('[DLJNA] without dns.domain: refuses a bundle with no Raft join address before writing anything, carries the one given', async () => {
      const db = makeFakeDB();
      for (const rqlite of [{ raftPort: 4002, httpPort: 4001 }, { raftPort: 4002, httpPort: 4001, joinAddresses: [] }]) {
        await assert.rejects(cliOps.newCore(optsIn(tmp, db, { dnsDomain: null, rqlite })), /no dns\.domain \(DNSless multi-core\) and no core\.ip/);
        assert.equal(db._coreInfos.size, 0);
        assert(nothingSigned(), 'no certificate signed');
        assert.equal(fs.existsSync(path.join(tmp, 'bundle.age')), false);
      }
      const result = await cliOps.newCore(optsIn(tmp, db, {
        dnsDomain: null, url: 'https://core-b.example.com', rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses: ['10.0.0.5:4002'] }
      }));
      const bundle = Bundle.validate(BundleEncryption.decrypt(fs.readFileSync(result.outPath, 'utf8'), result.passphrase));
      assert.equal(bundle.cluster.domain, '');
      assert.deepEqual(bundle.rqlite.joinAddresses, ['10.0.0.5:4002']);
    });

    it('writes a decryptable, schema-valid bundle and pre-registers in PlatformDB + DNS', async () => {
      const db = makeFakeDB();
      const out = path.join(tmp, 'bundle.age');
      const result = await cliOps.newCore(baseOpts({
        caDir: path.join(tmp, 'ca'),
        tokensPath: path.join(tmp, 'tokens.json'),
        outPath: out,
        platformDB: db
      }));

      // Returned summary
      assert.equal(result.outPath, out);
      assert.match(result.passphrase, /^[A-Za-z0-9_-]{4}(-[A-Za-z0-9_-]{1,4})+$/);
      assert.ok(result.expiresAt > Date.now());
      assert.equal(result.joinUrl, 'https://core-a.mc.example.com/system/admin/cores/join');
      assert.equal(result.caHandedTo, null, 'not run as root: the CA directory is left as it is');

      // Bundle on disk decrypts + validates round-trip: a version 8 request ticket
      assert.ok(fs.existsSync(out));
      const armored = fs.readFileSync(out, 'utf8');
      const decoded = BundleEncryption.decrypt(armored, result.passphrase);
      Bundle.validate(decoded);
      assert.equal(decoded.version, 8);
      assert.equal(decoded.node.id, 'core-b');
      assert.equal(decoded.node.ip, '203.0.113.7');
      assert.equal(decoded.node.hosting, 'us-east-1');
      assert.equal(decoded.cluster.domain, 'mc.example.com');
      assert.equal(decoded.cluster.joinUrl, 'https://core-a.mc.example.com/system/admin/cores/join');
      assert.equal(decoded.cluster.ca.certPem, fs.readFileSync(path.join(tmp, 'ca', 'ca.crt'), 'utf8'));
      assert.equal(decoded.platformSecrets, undefined, 'no platform secret');
      assert.equal(decoded.node.certPem, undefined, 'no node certificate');
      assert.equal(decoded.node.keyPem, undefined, 'no node key');
      assert.ok(!armored.includes('admin-key') && !JSON.stringify(decoded).includes('admin-key'));

      // PlatformDB pre-registration
      const info = db._coreInfos.get('core-b');
      assert.ok(info);
      assert.equal(info.available, false);
      assert.equal(info.ip, '203.0.113.7');
      assert.deepEqual(db._dns.get('core-b'), { a: ['203.0.113.7'] });
      assert.deepEqual(db._dns.get('lsc'), { a: ['203.0.113.7'] });

      // Bundle file written 0600 (operator owns secret material)
      const mode = fs.statSync(out).mode & 0o777;
      assert.equal(mode, 0o600);

      // Token persisted (one active row, this coreId)
      const active = cliOps.listTokens({ tokensPath: path.join(tmp, 'tokens.json') });
      assert.equal(active.length, 1);
      assert.equal(active[0].coreId, 'core-b');
    });

    it('[BV46] the bundle carries none of the issuing core\'s platform secrets, whatever it holds (they go into the join grant)', async () => {
      const values = {
        peer: { peerKey: 'a-core-to-core-key-0123456789abcdef', peerAuth: 'signed' },
        rqliteAuth: { username: 'pryv', password: 'an-rqlite-password-0123456789abcdef', enforce: false },
        ledgerHmacKey: Buffer.alloc(32, 9).toString('base64'),
        keyRoot: 'the-key-root-of-core-a-0123456789abcdef',
        keyRootPrevious: 'the-previous-root-of-core-a-0123456789',
        totpSecretsKey: Buffer.alloc(32, 7).toString('base64'),
        transferIdentitySecretsKey: Buffer.alloc(32, 8).toString('base64'),
        letsEncryptAtRestKey: Buffer.alloc(32, 5).toString('base64'),
        piiHmacKey: Buffer.alloc(32, 6).toString('base64')
      };
      const opts = optsIn(tmp, makeFakeDB(), {});
      opts.secrets = Object.assign({}, opts.secrets, values);
      const result = await cliOps.newCore(opts);
      const armored = fs.readFileSync(opts.outPath, 'utf8');
      const decoded = Bundle.validate(BundleEncryption.decrypt(armored, result.passphrase));
      assert.equal(decoded.version, 8);
      const text = JSON.stringify(decoded);
      const secretStrings = [opts.secrets.adminAccessKey, opts.secrets.filesReadTokenSecret, values.peer.peerKey, values.rqliteAuth.password,
        values.ledgerHmacKey, values.keyRoot, values.keyRootPrevious, values.totpSecretsKey, values.transferIdentitySecretsKey,
        values.letsEncryptAtRestKey, values.piiHmacKey];
      for (const s of secretStrings) assert.ok(!text.includes(s), 'not in the bundle: ' + s.slice(0, 8));
      assert.ok(!text.includes('PRIVATE KEY'), 'no private key');
    });

    it('[KRCN] this core\'s platform secrets a joining core would refuse are refused before anything is written', async () => {
      const db = makeFakeDB();
      for (const bad of [
        { totpSecretsKey: 'not-a-32-byte-key' },
        { keyRoot: 'the-same-root-0123456789abcdef01', keyRootPrevious: 'the-same-root-0123456789abcdef01' },
        { peer: { peerKey: 'k', peerAuth: 'other' } }
      ]) {
        const opts = optsIn(tmp, db, {});
        opts.secrets = Object.assign({}, opts.secrets, bad);
        await assert.rejects(cliOps.newCore(opts), /new-core: this core's platform secrets are not usable by a joining core: platformSecrets\./, JSON.stringify(bad));
      }
      assert.equal(db._coreInfos.size, 0);
      assert.equal(cliOps.listTokens({ tokensPath: path.join(tmp, 'tokens.json') }).length, 0);
      assert.equal(fs.existsSync(path.join(tmp, 'bundle.age')), false);
    });

    it('[BNCA1] a core that does not hold the cluster CA is refused before anything is written; no CA is created', async () => {
      const db = makeFakeDB();
      const caDir = path.join(tmp, 'not-the-ca-holder');
      await assert.rejects(cliOps.newCore(optsIn(tmp, db, { caDir })),
        /new-core: this core does not hold the cluster CA \(.*ca\.key and .*ca\.crt not found\)\. Run new-core on the CA holder.*init-ca-holder/);
      assert.equal(fs.existsSync(caDir), false, 'no CA created');
      // Only the certificate without the key: still not the holder.
      fs.mkdirSync(caDir);
      fs.copyFileSync(path.join(tmp, 'ca', 'ca.crt'), path.join(caDir, 'ca.crt'));
      await assert.rejects(cliOps.newCore(optsIn(tmp, db, { caDir })), /does not hold the cluster CA \(.*ca\.key not found\)/);
      assert.deepEqual(fs.readdirSync(caDir), ['ca.crt']);
      assert.equal(db._coreInfos.size, 0);
      assert.equal(db._dns.size, 0);
      assert.equal(cliOps.listTokens({ tokensPath: path.join(tmp, 'tokens.json') }).length, 0);
      assert.equal(fs.existsSync(path.join(tmp, 'bundle.age')), false);
      // --replace refused for the CA keeps the earlier tokens of that id (refused before they are revoked).
      await cliOps.newCore(optsIn(tmp, db));
      await assert.rejects(cliOps.newCore(optsIn(tmp, db, { caDir, replace: true, outPath: path.join(tmp, 'b2.age') })), /does not hold the cluster CA/);
      assert.equal(cliOps.listTokens({ tokensPath: path.join(tmp, 'tokens.json') }).length, 1);
    });

    it('[BNCA3] CA files this user cannot read are reported as such, not as "not the CA holder"', async function () {
      if (typeof process.getuid === 'function' && process.getuid() === 0) this.skip();
      const db = makeFakeDB();
      fs.chmodSync(path.join(tmp, 'ca'), 0o000);
      try {
        await assert.rejects(cliOps.newCore(optsIn(tmp, db)),
          /new-core: cannot read the cluster CA in .* \(.*ca\.key: EACCES\): run new-core as the user that owns the CA directory/);
      } finally {
        fs.chmodSync(path.join(tmp, 'ca'), 0o700);
      }
      assert.equal(db._coreInfos.size, 0);
      assert(nothingSigned());
    });

    it('[BNCA2] the CA must be the one this core\'s rqlited trusts (storages.engines.rqlite.tls.caFile): another one, or an unreadable file, is refused before anything is written', async () => {
      const db = makeFakeDB();
      const otherCa = new ClusterCA({ dir: path.join(tmp, 'other-ca') });
      otherCa.ensure();
      const trusted = path.join(tmp, 'tls-ca.crt');
      fs.copyFileSync(otherCa.caCertPath, trusted);
      await assert.rejects(cliOps.newCore(optsIn(tmp, db, { trustedCaFile: trusted })),
        /new-core: the CA in .* is not the cluster CA this core's rqlited trusts \(storages\.engines\.rqlite\.tls\.caFile .*tls-ca\.crt\)/);
      await assert.rejects(cliOps.newCore(optsIn(tmp, db, { trustedCaFile: path.join(tmp, 'missing.crt') })),
        /cannot read the CA certificate this core's rqlited trusts/);
      assert(nothingSigned());
      assert.equal(db._coreInfos.size, 0);
      assert.equal(cliOps.listTokens({ tokensPath: path.join(tmp, 'tokens.json') }).length, 0);
      // The same CA (another copy of its certificate): issued, signed by it.
      fs.copyFileSync(path.join(tmp, 'ca', 'ca.crt'), trusted);
      const result = await cliOps.newCore(optsIn(tmp, db, { trustedCaFile: trusted }));
      const decoded = BundleEncryption.decrypt(fs.readFileSync(result.outPath, 'utf8'), result.passphrase);
      assert.equal(decoded.cluster.ca.certPem, fs.readFileSync(trusted, 'utf8'));
      // Another core id with the same CA reuses it.
      await cliOps.newCore(optsIn(tmp, db, { trustedCaFile: trusted, coreId: 'core-c', ip: '203.0.113.8', outPath: path.join(tmp, 'c.age') }));
      assert.equal(fs.readFileSync(path.join(tmp, 'ca', 'ca.crt'), 'utf8'), fs.readFileSync(trusted, 'utf8'));
      // A trusted file holding several CA certificates (a CA rotation), text around them: any one matches.
      const bundle = path.join(tmp, 'tls-ca-bundle.crt');
      fs.writeFileSync(bundle, '# old and new CA\n' + fs.readFileSync(otherCa.caCertPath, 'utf8') + '\n' + fs.readFileSync(path.join(tmp, 'ca', 'ca.crt'), 'utf8'));
      await cliOps.newCore(optsIn(tmp, db, { trustedCaFile: bundle, coreId: 'core-d', ip: '203.0.113.9', outPath: path.join(tmp, 'd.age') }));
      fs.writeFileSync(bundle, fs.readFileSync(otherCa.caCertPath, 'utf8') + fs.readFileSync(otherCa.caCertPath, 'utf8'));
      await assert.rejects(cliOps.newCore(optsIn(tmp, db, { trustedCaFile: bundle, coreId: 'core-e', ip: '203.0.113.10', outPath: path.join(tmp, 'e.age') })),
        /is not the cluster CA this core's rqlited trusts/);
    });

    it('rolls back DNS + PlatformDB + token when bundle write fails', async () => {
      const db = makeFakeDB();
      const tokensPath = path.join(tmp, 'tokens.json');
      // outPath is a directory, not a file → fs.writeFileSync throws.
      const badOut = path.join(tmp, 'is-a-dir');
      fs.mkdirSync(badOut);

      await assert.rejects(
        cliOps.newCore(baseOpts({
          caDir: path.join(tmp, 'ca'),
          tokensPath,
          outPath: badOut,
          platformDB: db
        })),
        /EISDIR|illegal operation/
      );

      // PlatformDB rolled back: lsc record gone, per-core record gone, coreInfo gone.
      assert.equal(db._coreInfos.get('core-b'), undefined);
      assert.equal(db._dns.get('core-b'), undefined);
      assert.equal(db._dns.get('lsc'), undefined);
      // Token revoked.
      assert.equal(cliOps.listTokens({ tokensPath }).length, 0);
    });

    it('[BNCX1] refuses an id that is already registered and leaves its rows, tokens and output untouched', async () => {
      const db = makeFakeDB();
      const live = { id: 'core-b', ip: '198.51.100.2', url: null, hosting: 'eu', available: true };
      db._coreInfos.set('core-b', live);
      db._dns.set('core-b', { a: ['198.51.100.2'] });
      db._dns.set('lsc', { a: ['198.51.100.1', '198.51.100.2'] });
      const tokensPath = path.join(tmp, 'tokens.json');

      await assert.rejects(cliOps.newCore(optsIn(tmp, db)), /already registered[\s\S]*--replace/);
      assert.deepEqual(db._coreInfos.get('core-b'), live);
      assert.deepEqual(db._dns.get('core-b'), { a: ['198.51.100.2'] });
      assert.deepEqual(db._dns.get('lsc'), { a: ['198.51.100.1', '198.51.100.2'] });
      assert.equal(cliOps.listTokens({ tokensPath }).length, 0);
      assert.equal(fs.existsSync(path.join(tmp, 'bundle.age')), false);
    });

    it('[BNCX4] refuses a new core id an account holds, before writing anything', async () => {
      const db = makeFakeDB();
      const asked = [];
      const isNameHeldByAccount = async (name) => { asked.push(name); return name === 'core-b'; };
      await assert.rejects(cliOps.newCore(optsIn(tmp, db, { isNameHeldByAccount })), /an account holds the name "core-b"/);
      assert.equal(db._coreInfos.size, 0);
      assert.equal(db._dns.size, 0);
      assert(nothingSigned());
      // another id goes through
      await cliOps.newCore(optsIn(tmp, db, { isNameHeldByAccount, coreId: 'core-c' }));
      assert.ok(db._coreInfos.get('core-c'));
      assert.deepEqual(asked, ['core-b', 'core-c']);
    });

    it('[BNCX2] --replace re-issues for a registered id and revokes its earlier token', async () => {
      const db = makeFakeDB();
      const tokensPath = path.join(tmp, 'tokens.json');
      await cliOps.newCore(optsIn(tmp, db));
      await cliOps.newCore(optsIn(tmp, db, { replace: true, outPath: path.join(tmp, 'bundle2.age') }));
      assert.equal(cliOps.listTokens({ tokensPath }).length, 1);
      assert.equal(db._coreInfos.get('core-b').available, false);
    });

    it('[BNCX3] a failed --replace restores the previous rows; a failed issue revokes only the token it minted', async () => {
      const TokenStore = require('../../src/bootstrap/TokenStore.ts').default;
      const db = makeFakeDB();
      const live = { id: 'core-b', ip: '198.51.100.2', url: null, hosting: 'eu', available: true };
      db._coreInfos.set('core-b', live);
      db._dns.set('core-b', { a: ['198.51.100.2'] });
      db._dns.set('lsc', { a: ['198.51.100.2'] });
      const badOut = path.join(tmp, 'is-a-dir');
      fs.mkdirSync(badOut);

      await assert.rejects(cliOps.newCore(optsIn(tmp, db, { replace: true, outPath: badOut })), /EISDIR|illegal operation/);
      assert.deepEqual(db._coreInfos.get('core-b'), live);
      assert.deepEqual(db._dns.get('core-b'), { a: ['198.51.100.2'] });
      assert.deepEqual(db._dns.get('lsc'), { a: ['198.51.100.2'] });

      // Fresh id with an unrelated active token for it: the rollback keeps it.
      const tokensPath = path.join(tmp, 'tokens2.json');
      new TokenStore({ path: tokensPath }).mint({ coreId: 'core-c' });
      await assert.rejects(cliOps.newCore(optsIn(tmp, makeFakeDB(), { coreId: 'core-c', tokensPath, outPath: badOut })), /EISDIR|illegal operation/);
      assert.equal(cliOps.listTokens({ tokensPath }).length, 1);
    });

    it('[BNCX5] --replace with another IP removes the previous IP from lsc unless another core has it', async () => {
      const db = makeFakeDB();
      db._coreInfos.set('core-a', { id: 'core-a', ip: '198.51.100.1', url: null, hosting: 'eu', available: true });
      db._dns.set('lsc', { a: ['198.51.100.1'] });
      await cliOps.newCore(optsIn(tmp, db, { ip: '203.0.113.7' }));
      assert.deepEqual(db._dns.get('lsc'), { a: ['198.51.100.1', '203.0.113.7'] });
      await cliOps.newCore(optsIn(tmp, db, { replace: true, ip: '203.0.113.8', outPath: path.join(tmp, 'bundle2.age') }));
      assert.deepEqual(db._dns.get('lsc'), { a: ['198.51.100.1', '203.0.113.8'] });
      assert.deepEqual(db._dns.get('core-b'), { a: ['203.0.113.8'] });
      // An IP another core also has stays listed.
      db._coreInfos.set('core-c', { id: 'core-c', ip: '203.0.113.8', url: null, hosting: 'eu', available: true });
      await cliOps.newCore(optsIn(tmp, db, { replace: true, ip: '203.0.113.9', outPath: path.join(tmp, 'bundle3.age') }));
      assert.deepEqual(db._dns.get('lsc'), { a: ['198.51.100.1', '203.0.113.8', '203.0.113.9'] });
    });

    it('[BFPR3] the token is a join entry: the certificate names fixed at issuance, the derived keys, never the token\'s secret', async () => {
      const JoinGrant = require('../../src/bootstrap/JoinGrant.ts');
      const db = makeFakeDB();
      const result = await cliOps.newCore(optsIn(tmp, db));
      const decoded = BundleEncryption.decrypt(fs.readFileSync(result.outPath, 'utf8'), result.passphrase);
      const { tokenId, secret } = JoinGrant.parseJoinToken(decoded.cluster.joinToken);
      const text = fs.readFileSync(path.join(tmp, 'tokens.json'), 'utf8');
      const onDisk = JSON.parse(text);
      assert.deepEqual(Object.keys(onDisk.tokens), ['id:' + tokenId]);
      const entry = onDisk.tokens['id:' + tokenId];
      assert.equal(entry.kind, 'join');
      assert.equal(entry.coreId, 'core-b');
      assert.deepEqual(entry.san, { ip: '203.0.113.7', hostname: 'core-b.mc.example.com' });
      assert.equal(entry.macKey, JoinGrant.deriveTokenKeys(tokenId, secret).macKey.toString('base64'));
      assert.ok(!text.includes(secret), 'the secret is not stored');
      assert.ok(Math.abs(entry.expiresAt - result.expiresAt) === 0);
    });

    it('[BCAH1] run as root, the CA directory and its files are handed to the owner of the token store\'s directory; nothing otherwise', async () => {
      const caDir = path.join(tmp, 'ca');
      const tokensPath = path.join(tmp, 'tokens', 'tokens.json');
      fs.mkdirSync(path.dirname(tokensPath));
      fs.symlinkSync(path.join(caDir, 'ca.crt'), path.join(caDir, 'link.crt'));
      // A hard link to a file outside the CA directory (the server's user
      // could plant one to a root-owned file): left as it is.
      const outside = path.join(tmp, 'outside.txt');
      fs.writeFileSync(outside, 'not the CA');
      fs.linkSync(outside, path.join(caDir, 'hard.crt'));
      // A file of root's moved in under another name (one link only): only ca.key and ca.crt are handed over.
      const movedFrom = path.join(tmp, 'roots-secret.txt');
      fs.writeFileSync(movedFrom, 'a secret of root\'s', { mode: 0o600 });
      const renamedIn = path.join(caDir, 'renamed.pem');
      fs.renameSync(movedFrom, renamedIn);
      // A FIFO would block a plain open: skipped without blocking.
      const { execFileSync } = require('node:child_process');
      execFileSync('mkfifo', [path.join(caDir, 'pipe')]);
      const real = fs.lstatSync;
      const SERVER = { uid: 1000, gid: 1000 };
      // Owners faked by inode: the files are handed over by descriptor.
      const owners = new Map();
      const ownerOf = (st) => owners.get(st.ino) ?? { uid: 0, gid: 0 };
      const asOwnerStat = (st, fake) => ({ uid: fake.uid, gid: fake.gid, nlink: st.nlink, isFile: () => st.isFile(), isDirectory: () => st.isDirectory(), isSymbolicLink: () => st.isSymbolicLink() });
      const lstat = (p) => {
        const st = real(p);
        return asOwnerStat(st, p === path.dirname(tokensPath) ? SERVER : ownerOf(st));
      };
      const fstat = (fd) => { const st = fs.fstatSync(fd); return asOwnerStat(st, ownerOf(st)); };
      const chowned = [];
      const chown = (p, uid, gid) => { const st = real(p); chowned.push(st.ino); owners.set(st.ino, { uid, gid }); };
      const fchown = (fd, uid, gid) => { const st = fs.fstatSync(fd); chowned.push(st.ino); owners.set(st.ino, { uid, gid }); };
      const deps = { lstat, chown, fstat, fchown };
      const ino = (p) => real(p).ino;
      // A file created after an unlink may get the freed inode number (Linux does): it starts as root's.
      const created = (p) => { owners.delete(ino(p)); return p; };
      assert.equal(cliOps.handCaToServerUser({ caDir, tokensPath }, { uid: 1001, ...deps }), null, 'not root: nothing');
      assert.deepEqual(chowned, []);
      assert.equal(cliOps.handCaToServerUser({ caDir, tokensPath }, { uid: 0, ...deps }), 1000);
      assert.deepEqual(chowned.sort(), [ino(caDir), ino(path.join(caDir, 'ca.crt')), ino(path.join(caDir, 'ca.key'))].sort(),
        'the symbolic link, the hard link, the renamed-in file and the FIFO are left');
      assert.ok(!chowned.includes(ino(outside)), 'the hard-linked file is not handed over');
      assert.ok(!chowned.includes(ino(renamedIn)), 'the renamed-in file is not handed over');
      assert.equal(cliOps.handCaToServerUser({ caDir, tokensPath }, { uid: 0, ...deps }), null, 'already handed over');
      // ca.crt itself replaced by a hard link to a file elsewhere: left as it is.
      const caCrt = path.join(caDir, 'ca.crt');
      const caCrtText = fs.readFileSync(caCrt);
      const elsewhere = path.join(tmp, 'elsewhere.txt');
      fs.writeFileSync(elsewhere, 'a file of root\'s elsewhere');
      created(elsewhere);
      fs.rmSync(caCrt);
      fs.linkSync(elsewhere, caCrt);
      chowned.length = 0;
      assert.equal(cliOps.handCaToServerUser({ caDir, tokensPath }, { uid: 0, ...deps }), null);
      assert.deepEqual(chowned, [], 'a CA file name with two links is not handed over');
      // The race the descriptor closes: the name swapped for a link to another file between the check and the act.
      const swapped = caCrt;
      fs.rmSync(caCrt);
      fs.writeFileSync(swapped, caCrtText);
      created(swapped);
      const victim = path.join(tmp, 'victim.txt');
      fs.writeFileSync(victim, 'a file of root\'s elsewhere');
      created(victim);
      const swapIno = ino(swapped);
      let swappedOnce = false;
      const swapping = (fd) => {
        const st = fs.fstatSync(fd);
        if (st.ino === swapIno && !swappedOnce) {
          swappedOnce = true;
          fs.unlinkSync(swapped);
          fs.linkSync(victim, swapped);
        }
        return asOwnerStat(st, ownerOf(st));
      };
      chowned.length = 0;
      assert.equal(cliOps.handCaToServerUser({ caDir, tokensPath }, { uid: 0, ...deps, fstat: swapping }), 1000);
      assert.ok(swappedOnce);
      assert.deepEqual(chowned, [swapIno], 'the file that was checked is the one handed over');
      assert.ok(!chowned.includes(ino(victim)), 'never the file the name points to afterwards');
      // A token directory of root's, or missing: nothing.
      const rootOwned = (p) => asOwnerStat(real(p), { uid: 0, gid: 0 });
      assert.equal(cliOps.handCaToServerUser({ caDir, tokensPath }, { uid: 0, ...deps, lstat: rootOwned }), null);
      assert.equal(cliOps.handCaToServerUser({ caDir, tokensPath: path.join(tmp, 'missing', 't.json') }, { uid: 0, ...deps }), null);
      assert.equal(cliOps.handCaToServerUser({ caDir, tokensPath: null }, { uid: 0, ...deps }), null);
    });

    it('[BCAH2] a cluster CA the server\'s user cannot read is said, with the fix; nothing without a CA or with a readable one', () => {
      const caDir = path.join(tmp, 'ca-access');
      const tokensPath = path.join(tmp, 'tokens-access', 'tokens.json');
      const denied = (code) => () => { const e = new Error(code); e.code = code; throw e; };
      // Not root: this process is the server's user, its own access is tried.
      assert.equal(cliOps.caAccessProblem({ caDir, tokensPath }, { uid: 1000, gid: 1000, access: denied('ENOENT') }), null, 'no CA here');
      assert.equal(cliOps.caAccessProblem({ caDir, tokensPath }, { uid: 1000, gid: 1000, access: () => {} }), null, 'readable');
      const own = cliOps.caAccessProblem({ caDir, tokensPath }, { uid: 1000, gid: 1001, access: denied('EACCES') });
      assert.match(own, /the server's user \(uid 1000, this process\) cannot read the cluster CA in .*ca-access \(.*ca\.key: EACCES\)/);
      assert.match(own, /signs no node certificate/);
      assert.ok(own.includes(`chown -R 1000:1001 ${caDir}`), own);
      assert.ok(own.includes(`docker exec <container> chown -R node:node ${caDir}`), own);
      assert.match(own, /SINGLE-TO-MULTIPLE\.md, "Upgrading a multi-core platform to this release"/);
      // Run as root: the server's user is the owner of the token store's directory, its access read from the mode bits.
      const DIR = 0o040000;
      const FILE = 0o100000;
      const statWith = (layout) => (p) => {
        if (p === path.dirname(tokensPath)) return layout.tokens ?? { uid: 1000, gid: 1000, mode: DIR | 0o755 };
        if (p === caDir) return layout.dir;
        if (p.startsWith(caDir + path.sep) && layout.file != null) return layout.file;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      };
      const rootLeft = statWith({ dir: { uid: 0, gid: 0, mode: DIR | 0o700 }, file: { uid: 0, gid: 0, mode: FILE | 0o600 } });
      const asRoot = cliOps.caAccessProblem({ caDir, tokensPath }, { uid: 0, gid: 0, stat: rootLeft });
      assert.ok(asRoot.includes(`the server's user (uid 1000, the owner of ${path.dirname(tokensPath)}) cannot read the cluster CA`), asRoot);
      assert.ok(asRoot.includes(`${caDir}: owner uid 0, mode 700`), asRoot);
      assert.ok(asRoot.includes(`chown -R 1000:1000 ${caDir}`), asRoot);
      const keyOnly = statWith({ dir: { uid: 1000, gid: 1000, mode: DIR | 0o700 }, file: { uid: 0, gid: 0, mode: FILE | 0o600 } });
      assert.match(cliOps.caAccessProblem({ caDir, tokensPath }, { uid: 0, stat: keyOnly }), /ca\.key: owner uid 0, mode 600; .*ca\.crt: owner uid 0, mode 600/);
      const handed = statWith({ dir: { uid: 1000, gid: 1000, mode: DIR | 0o700 }, file: { uid: 1000, gid: 1000, mode: FILE | 0o600 } });
      assert.equal(cliOps.caAccessProblem({ caDir, tokensPath }, { uid: 0, stat: handed }), null, 'handed over');
      const byGroup = statWith({ dir: { uid: 0, gid: 1000, mode: DIR | 0o750 }, file: { uid: 0, gid: 1000, mode: FILE | 0o640 } });
      assert.equal(cliOps.caAccessProblem({ caDir, tokensPath }, { uid: 0, stat: byGroup }), null, 'readable through its group');
      const rootStore = statWith({ tokens: { uid: 0, gid: 0, mode: DIR | 0o755 }, dir: { uid: 0, gid: 0, mode: DIR | 0o700 }, file: { uid: 0, gid: 0, mode: FILE | 0o600 } });
      assert.equal(cliOps.caAccessProblem({ caDir, tokensPath }, { uid: 0, stat: rootStore }), null, 'no server\'s user to name');
      assert.equal(cliOps.caAccessProblem({ caDir, tokensPath }, { uid: 0, stat: statWith({ dir: { uid: 0, gid: 0, mode: DIR | 0o700 } }) }), null, 'no ca.key: no CA here');
      assert.equal(cliOps.caAccessProblem({ caDir, tokensPath: null }, { uid: 0, stat: rootLeft }), null);
    });

    describe('[BNUS] a platform store without the values a joining core requires at its first boot', () => {
      const MISSING = ['service.name', 'auth.trustedApps'];
      const tokensOf = () => cliOps.listTokens({ tokensPath: path.join(tmp, 'tokens.json') });

      it('[BNUS1] refuses, naming the missing keys and the ways to seed them, before any token, row or bundle', async () => {
        const db = makeFakeDB();
        await assert.rejects(cliOps.newCore(optsIn(tmp, db, { unseededBootKeys: async () => ({ ignored: false, missing: MISSING }) })), (err) => {
          assert.match(err.message, /^new-core: the platform store holds no value for service\.name, auth\.trustedApps, which a joining core requires at its first boot/);
          assert.match(err.message, /"Take over from the files"/);
          assert.match(err.message, /node bin\/platform-config\.js seed/);
          assert.match(err.message, /SINGLE-TO-MULTIPLE\.md/);
          assert.match(err.message, /pass --allow-unseeded-store/);
          return true;
        });
        assert.equal(db._coreInfos.size, 0);
        assert.equal(db._dns.size, 0);
        assert.deepEqual(tokensOf(), [], 'no join token minted');
        assert.equal(fs.existsSync(path.join(tmp, 'tokens.json')), false, 'the token store is not even written');
        assert.equal(fs.existsSync(path.join(tmp, 'bundle.age')), false);
      });

      it('[BNUS2] a store that cannot be read refuses the same way', async () => {
        const db = makeFakeDB();
        const unreachable = async () => { throw new Error('rqlite: connection refused'); };
        await assert.rejects(cliOps.newCore(optsIn(tmp, db, { unseededBootKeys: unreachable })),
          /^Error: new-core: the platform store could not be read to check the values a joining core requires at its first boot \(rqlite: connection refused\)\. .*--allow-unseeded-store/);
        assert.equal(db._coreInfos.size, 0);
        assert.deepEqual(tokensOf(), []);
      });

      it('[BNUS3] issues once nothing is missing (or the store is ignored here), without a warning', async () => {
        for (const answer of [{ ignored: false, missing: [] }, { ignored: true, missing: [] }]) {
          const db = makeFakeDB();
          const result = await cliOps.newCore(optsIn(tmp, db, { unseededBootKeys: async () => answer }));
          assert.equal(result.unseededWarning, null);
          assert.ok(fs.existsSync(result.outPath));
          assert.ok(db._coreInfos.get('core-b'));
        }
      });

      it('[BNUS4] --allow-unseeded-store issues anyway, the problem returned as a warning', async () => {
        const db = makeFakeDB();
        const result = await cliOps.newCore(optsIn(tmp, db, { unseededBootKeys: async () => ({ ignored: false, missing: MISSING }), allowUnseededStore: true }));
        assert.match(result.unseededWarning, /^the platform store holds no value for service\.name, auth\.trustedApps/);
        assert.ok(fs.existsSync(result.outPath));
        assert.equal(tokensOf().length, 1);
        const unreachable = await cliOps.newCore(optsIn(tmp, makeFakeDB(), {
          unseededBootKeys: async () => { throw new Error('down'); }, allowUnseededStore: true, outPath: path.join(tmp, 'bundle2.age')
        }));
        assert.match(unreachable.unseededWarning, /could not be read .*\(down\)/);
      });

      it('[BNUS5] the earlier refusals come first: an id already registered, an invalid id', async () => {
        const db = makeFakeDB();
        await db.setCoreInfo('core-b', { id: 'core-b', ip: '203.0.113.7' });
        let read = 0;
        const unseeded = async () => { read++; return { ignored: false, missing: MISSING }; };
        await assert.rejects(cliOps.newCore(optsIn(tmp, db, { unseededBootKeys: unseeded })), /core "core-b" is already registered/);
        await assert.rejects(cliOps.newCore(optsIn(tmp, makeFakeDB(), { unseededBootKeys: unseeded, coreId: 'Core-B' })), /is invalid/);
        assert.equal(read, 0, 'the store is not read for a request refused anyway');
        // --replace: the same check.
        await assert.rejects(cliOps.newCore(optsIn(tmp, db, { unseededBootKeys: unseeded, replace: true })), /holds no value for service\.name/);
        assert.equal(read, 1);
      });
    });

    it('rejects ttlMs that is not a positive integer', async () => {
      await assert.rejects(
        cliOps.newCore({
          ...baseOpts({
            caDir: path.join(tmp, 'ca'),
            tokensPath: path.join(tmp, 'tokens.json'),
            outPath: path.join(tmp, 'b.age'),
            platformDB: makeFakeDB()
          }),
          ttlMs: -5
        }),
        /ttlMs must be a positive integer/
      );
    });
  });

  describe('listTokens()', () => {
    it('returns [] when the store does not exist yet', () => {
      const rows = cliOps.listTokens({ tokensPath: path.join(tmp, 'never.json') });
      assert.deepEqual(rows, []);
    });
  });

  describe('revokeToken()', () => {
    it('removes the token but keeps DNS state when no platformDB/ip given', async () => {
      const tokensPath = path.join(tmp, 'tokens.json');
      const db = makeFakeDB();
      await cliOps.newCore(baseOpts({
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        outPath: path.join(tmp, 'b.age'),
        platformDB: db
      }));
      assert.equal(cliOps.listTokens({ tokensPath }).length, 1);

      const result = await cliOps.revokeToken({ tokensPath, coreId: 'core-b' });
      assert.equal(result.tokensRevoked, 1);
      assert.equal(result.unregister, null);
      // DNS untouched — caller deliberately scoped to token-only undo.
      assert.deepEqual(db._dns.get('lsc'), { a: ['203.0.113.7'] });
    });

    it('full undo with platformDB + ip removes coreInfo, per-core record and lsc entry', async () => {
      const tokensPath = path.join(tmp, 'tokens.json');
      const db = makeFakeDB();
      await cliOps.newCore(baseOpts({
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        outPath: path.join(tmp, 'b.age'),
        platformDB: db
      }));

      const result = await cliOps.revokeToken({
        tokensPath, coreId: 'core-b', platformDB: db, ip: '203.0.113.7'
      });
      assert.equal(result.tokensRevoked, 1);
      assert.equal(result.unregister.coreInfoDeleted, true);
      assert.equal(result.unregister.perCoreDeleted, true);
      assert.deepEqual(result.unregister.lscIpsAfter, []);
      assert.equal(db._coreInfos.get('core-b'), undefined);
      assert.equal(db._dns.get('core-b'), undefined);
      assert.equal(db._dns.get('lsc'), undefined);
    });

    it('[BRVK2] revoke-token with an ip leaves a core that joined and was closed by an administrator whole', async () => {
      const tokensPath = path.join(tmp, 'tokens.json');
      const db = makeFakeDB();
      await cliOps.newCore(baseOpts({
        caDir: path.join(tmp, 'ca'),
        tokensPath,
        outPath: path.join(tmp, 'b.age'),
        platformDB: db
      }));
      const row = db._coreInfos.get('core-b');
      db._coreInfos.set('core-b', { ...row, release: '2.0.0', available: false, closed: { at: 1, by: 'admin-key' } });
      const result = await cliOps.revokeToken({ tokensPath, coreId: 'core-b', platformDB: db, ip: '203.0.113.7' });
      assert.equal(result.unregister.coreInfoDeleted, false);
      assert.equal(result.unregister.perCoreDeleted, false);
      assert.equal(db._coreInfos.get('core-b').release, '2.0.0', 'the row stays');
      assert.deepEqual(db._dns.get('core-b'), { a: ['203.0.113.7'] });
      assert.deepEqual(db._dns.get('lsc'), { a: ['203.0.113.7'] });
    });

    it('[BRVK1] revoke-token says what it undid: the back-out of an unused version 8 bundle, the limits for a bundle of the earlier form, a token already used', async function () {
      this.timeout(60_000);
      const TokenStore = require('../../src/bootstrap/TokenStore.ts').default;
      assert.match(cliOps.REVOKE_WARNING, /does NOT invalidate/);
      const repoRoot = path.resolve(import.meta.dirname, '../../../..');
      const tokensPath = path.join(tmp, 'tokens.json');
      const cli = (coreId) => execFileSync(process.execPath, [
        path.join(repoRoot, 'bin/bootstrap.js'), 'revoke-token', coreId, '--tokens-path', tokensPath
      ], { cwd: repoRoot, encoding: 'utf8' });
      const store = new TokenStore({ path: tokensPath });

      // Nothing for this id.
      let out = cli('core-x');
      assert.match(out, /Revoked 0 unused token\(s\) for core-x/);
      assert.ok(out.includes(cliOps.REVOKE_NONE), out);

      // An unused version 8 token (expired ones included): the whole back-out.
      await cliOps.newCore(baseOpts({ caDir: path.join(tmp, 'ca'), tokensPath, outPath: path.join(tmp, 'b.age'), platformDB: makeFakeDB() }));
      store.mintJoin({ coreId: 'core-b', ttlMs: 1, now: Date.now() - 10 });
      const r1 = await cliOps.revokeToken({ tokensPath, coreId: 'core-b' });
      assert.equal(r1.tokensRevoked, 2);
      assert.deepEqual(r1.cases, ['back-out']);
      assert.equal(r1.warning, cliOps.REVOKE_BACKOUT);
      assert.match(r1.warning, /worth nothing now/);

      // The token of a bundle of the earlier form: its secrets are not invalidated.
      store.mint({ coreId: 'core-c' });
      out = cli('core-c');
      assert.match(out, /Revoked 1 unused token\(s\) for core-c/);
      assert.ok(out.includes(cliOps.REVOKE_WARNING), out);
      assert.match(out, /If a bundle may have been exposed/);

      // A token already used (a join answered), with an unused one re-issued: revoking does not undo the join.
      const used = store.mintJoin({ coreId: 'core-d' });
      assert.deepEqual(store.consumeJoin(used.tokenId, { requestHash: 'a'.repeat(64) }), { ok: true, replay: false });
      store.mintJoin({ coreId: 'core-d' });
      const r2 = await cliOps.revokeToken({ tokensPath, coreId: 'core-d' });
      assert.equal(r2.tokensRevoked, 1);
      assert.deepEqual(r2.cases, ['used']);
      assert.match(r2.warning, /already used[\s\S]*does not undo a join/);
      // A used token of the earlier form too.
      const legacy = store.mint({ coreId: 'core-e' });
      store.consume(legacy.token);
      assert.deepEqual((await cliOps.revokeToken({ tokensPath, coreId: 'core-e' })).cases, ['used']);
    });

    it('[BQBS1] bin/bootstrap.js refuses a flag the command does not take, a value flag without its value, and a stray argument', function () {
      this.timeout(60_000);
      const { spawnSync } = require('node:child_process');
      const repoRoot = path.resolve(import.meta.dirname, '../../../..');
      const tokensPath = path.join(tmp, 'bqbs1-tokens.json');
      const cli = (...args) => spawnSync(process.execPath, [path.join(repoRoot, 'bin/bootstrap.js'), ...args], { cwd: repoRoot, encoding: 'utf8' });
      for (const [args, message] of [
        [['list-tokens', '--force', '--tokens-path', tokensPath], /--force: not an option of list-tokens/],
        [['revoke-token', 'core-x', '--replace', '--tokens-path', tokensPath], /--replace: not an option of revoke-token/],
        [['promote-core', 'core-x', '--tokens-path', tokensPath], /--tokens-path: not an option of promote-core/],
        [['reissue-cert', 'core-x', '--allow-unseeded-store', '--tokens-path', tokensPath], /--allow-unseeded-store: not an option of reissue-cert/],
        [['new-core', '--id'], /--id needs a value/],
        [['revoke-token', 'core-x', 'core-y', '--tokens-path', tokensPath], /unexpected argument "core-y"/]
      ]) {
        const res = cli(...args);
        assert.equal(res.status, 1, args.join(' ') + ': ' + res.stdout + res.stderr);
        assert.match(res.stderr, message, args.join(' '));
        assert.doesNotMatch(res.stdout, /Revoked/, args.join(' '));
      }
      // A flag and its value before the core id: still read as such.
      const ok = cli('revoke-token', '--tokens-path', tokensPath, 'core-x');
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /Revoked 0 unused token\(s\) for core-x/);
    });
  });

  describe('promoteCore()', function () {
    const LEADER = 'http://leader-host:4001';

    // Only the leader's own rqlite answers: a peer's HTTP API listens on
    // loopback and is never reachable from the leader.
    function makeFetch ({ nodes, leaderApplied = 100, removeStatus = 200 }) {
      const calls = { remove: null, removeCount: 0, urls: [] };
      const jsonRes = (obj) => ({ ok: true, status: 200, json: async () => obj });
      const fetchImpl = async (url, opts) => {
        calls.urls.push(url);
        if (!url.startsWith(LEADER)) throw new TypeError('fetch failed (unreachable: ' + url + ')');
        if (url.includes('/nodes')) return jsonRes(nodes);
        if (url.includes('/remove')) {
          calls.removeCount++;
          calls.remove = JSON.parse(opts.body);
          return { ok: removeStatus === 200, status: removeStatus };
        }
        if (url.includes('/status')) return jsonRes({ store: { raft: { applied_index: leaderApplied } } });
        throw new Error('unexpected url ' + url);
      };
      return { fetchImpl, calls };
    }

    const threeVoterNodes = {
      'core-a': { voter: true, reachable: true, api_addr: LEADER },
      'core-x': { voter: true, reachable: true },
      'core-b': { voter: false, reachable: true, api_addr: 'http://target-host:4001' }
    };

    it('[BPRC1] removes a reachable, caught-up non-voter when result is >=3 voters, without contacting the target', async () => {
      const { fetchImpl, calls } = makeFetch({ nodes: threeVoterNodes });
      const result = await cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', targetAppliedIndex: 98, fetchImpl });
      assert.equal(result.voterCountBefore, 2);
      assert.equal(result.voterCountAfter, 3);
      assert.equal(result.lag, 2);
      assert.equal(calls.removeCount, 1);
      assert.deepEqual(calls.remove, { id: 'core-b' });
      assert.deepEqual(calls.urls.filter((u) => !u.startsWith(LEADER)), [], 'no request to the target core');
    });

    it('[BPRC2] refuses without the target applied index (never fetches the target), unless --force', async () => {
      const { fetchImpl, calls } = makeFetch({ nodes: threeVoterNodes });
      await assert.rejects(cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', fetchImpl }),
        /applied-index.*--target-applied-index/);
      assert.equal(calls.removeCount, 0);
      assert.deepEqual(calls.urls.filter((u) => !u.startsWith(LEADER)), [], 'no request to the target core');
      const forced = await cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', force: true, fetchImpl });
      assert.equal(forced.lag, null);
      assert.equal(calls.removeCount, 1);
    });

    it('[BPRC3] refuses a malformed target applied index', async () => {
      const { fetchImpl, calls } = makeFetch({ nodes: threeVoterNodes });
      await assert.rejects(cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', targetAppliedIndex: -1, fetchImpl }),
        /non-negative integer/);
      assert.equal(calls.removeCount, 0);
    });

    it('[BPRC4] readAppliedIndex reads the local rqlite /status, or null', async () => {
      const { fetchImpl } = makeFetch({ nodes: threeVoterNodes, leaderApplied: 42 });
      assert.equal(await cliOps.readAppliedIndex(LEADER, fetchImpl), 42);
      assert.equal(await cliOps.readAppliedIndex('http://elsewhere:4001', fetchImpl), null);
    });

    it('[RQAUA] sends the rqlite credentials on /nodes, /status and /remove when given, none otherwise', async () => {
      const authHeader = 'Basic ' + Buffer.from('pryv:a-long-random-password-0123456789').toString('base64');
      for (const given of [authHeader, null, undefined]) {
        const seen = [];
        const { fetchImpl: inner } = makeFetch({ nodes: threeVoterNodes });
        const fetchImpl = async (url, opts) => {
          seen.push({ url, authorization: opts?.headers?.authorization });
          return inner(url, opts);
        };
        await cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', targetAppliedIndex: 98, authHeader: given, fetchImpl });
        assert.equal(await cliOps.readAppliedIndex(LEADER, fetchImpl, given), 100);
        const routes = seen.map((s) => new URL(s.url).pathname);
        assert.deepEqual(routes, ['/nodes', '/status', '/remove', '/status']);
        for (const s of seen) assert.equal(s.authorization, given ?? undefined, `${s.url} with ${given}`);
      }
      // A refused credential names the setting.
      const refusing = async () => ({ ok: false, status: 401, json: async () => ({}) });
      await assert.rejects(cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', force: true, fetchImpl: refusing }),
        /HTTP 401.*storages\.engines\.rqlite\.auth/);
    });

    it('refuses when the target is already a voter (no remove)', async () => {
      const nodes = { 'core-a': { voter: true, reachable: true, api_addr: LEADER }, 'core-b': { voter: true, reachable: true } };
      const { fetchImpl, calls } = makeFetch({ nodes });
      await assert.rejects(cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', fetchImpl }), /already a voter/);
      assert.equal(calls.removeCount, 0);
    });

    it('refuses when the target is not in the cluster', async () => {
      const { fetchImpl } = makeFetch({ nodes: { 'core-a': { voter: true, reachable: true, api_addr: LEADER } } });
      await assert.rejects(cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'ghost', fetchImpl }), /not in the cluster/);
    });

    it('refuses to create a 2-voter cluster without --force', async () => {
      const nodes = {
        'core-a': { voter: true, reachable: true, api_addr: LEADER },
        'core-b': { voter: false, reachable: true, api_addr: 'http://target-host:4001' }
      };
      const { fetchImpl, calls } = makeFetch({ nodes });
      await assert.rejects(cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', fetchImpl }), /2-voter cluster/);
      assert.equal(calls.removeCount, 0);
    });

    it('allows a 2-voter promotion with --force', async () => {
      const nodes = {
        'core-a': { voter: true, reachable: true, api_addr: LEADER },
        'core-b': { voter: false, reachable: true, api_addr: 'http://target-host:4001' }
      };
      const { fetchImpl, calls } = makeFetch({ nodes });
      const result = await cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', force: true, fetchImpl });
      assert.equal(result.voterCountAfter, 2);
      assert.equal(calls.removeCount, 1);
    });

    it('refuses an unreachable target without --force', async () => {
      const nodes = {
        'core-a': { voter: true, reachable: true, api_addr: LEADER },
        'core-x': { voter: true, reachable: true },
        'core-b': { voter: false, reachable: false, api_addr: 'http://target-host:4001' }
      };
      const { fetchImpl, calls } = makeFetch({ nodes });
      await assert.rejects(cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', fetchImpl }), /not reachable/);
      assert.equal(calls.removeCount, 0);
    });

    it('refuses a lagging target without --force', async () => {
      const { fetchImpl, calls } = makeFetch({ nodes: threeVoterNodes, leaderApplied: 1000 });
      await assert.rejects(cliOps.promoteCore({ rqliteBaseUrl: LEADER, coreId: 'core-b', targetAppliedIndex: 100, fetchImpl }), /behind the leader/);
      assert.equal(calls.removeCount, 0);
    });
  });
});
